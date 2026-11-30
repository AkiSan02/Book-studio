/**
 * Book Studio database schema (PostgreSQL). All timestamps are stored in UTC (timestamptz).
 * Every business table carries workspace_id for ownership and tenant isolation.
 * Columns ending in `_enc` hold AES-256-GCM ciphertext produced by src/lib/security/crypto.ts.
 */
import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  uuid,
  uniqueIndex,
  index,
  primaryKey,
  bigint,
  real,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();
const updatedAt = () => ts("updated_at").notNull().defaultNow();
const wsRef = () =>
  uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

// ---------------------------------------------------------------- identity
export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  name: text("name").notNull().default(""),
  passwordHash: text("password_hash").notNull(),
  createdAt: createdAt(),
  lastLoginAt: ts("last_login_at"),
});

export const workspaces = pgTable("workspaces", {
  id: id(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const memberships = pgTable(
  "memberships",
  {
    workspaceId: wsRef(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["owner", "admin", "operator", "viewer"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })],
);

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(), // sha256 of the opaque cookie token
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    workspaceId: wsRef(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  },
  (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expires_idx").on(t.expiresAt)],
);

// ---------------------------------------------------------------- preferences / settings
export const preferences = pgTable("preferences", {
  workspaceId: uuid("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  appName: text("app_name").notNull().default("Book Studio"),
  brandVoice: text("brand_voice").notNull().default("Warm, gentle, playful and reassuring."),
  targetAudience: text("target_audience").notNull().default("Parents, grandparents and gift-givers of children aged 0–6"),
  language: text("language").notNull().default("en-US"),
  timezone: text("timezone").notNull().default("UTC"),
  currency: text("currency").notNull().default("USD"),
  globalPaused: boolean("global_paused").notNull().default(false),
  testMode: boolean("test_mode").notNull().default(true),
  /** Free-form typed settings, validated by src/lib/settings.ts */
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: updatedAt(),
});

export const budgets = pgTable(
  "budgets",
  {
    id: id(),
    workspaceId: wsRef(),
    scope: text("scope", { enum: ["all", "ai", "production", "shipping"] }).notNull(),
    period: text("period", { enum: ["daily", "weekly", "monthly", "per_job", "per_order"] }).notNull(),
    limitCents: integer("limit_cents").notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("budgets_ws_scope_period").on(t.workspaceId, t.scope, t.period)],
);

export const retentionPolicies = pgTable(
  "retention_policies",
  {
    id: id(),
    workspaceId: wsRef(),
    dataClass: text("data_class", {
      enum: ["child_personalization", "child_photo", "generated_intermediates", "order_pii", "job_logs", "clarification_drafts"],
    }).notNull(),
    retainDays: integer("retain_days").notNull(),
    action: text("action", { enum: ["delete", "anonymize"] }).notNull().default("delete"),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("retention_ws_class").on(t.workspaceId, t.dataClass)],
);

// ---------------------------------------------------------------- integrations
export const integrationConnections = pgTable(
  "integration_connections",
  {
    id: id(),
    workspaceId: wsRef(),
    provider: text("provider", { enum: ["etsy", "printify", "anthropic", "openai", "gemini", "storage"] }).notNull(),
    status: text("status", { enum: ["not_connected", "connected", "error", "expired", "revoked", "sandbox"] })
      .notNull()
      .default("not_connected"),
    mode: text("mode", { enum: ["sandbox", "live"] }).notNull().default("sandbox"),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    externalAccountId: text("external_account_id"),
    externalShopId: text("external_shop_id"),
    displayName: text("display_name"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    lastSyncAt: ts("last_sync_at"),
    lastTestAt: ts("last_test_at"),
    lastTestOk: boolean("last_test_ok"),
    tokenExpiresAt: ts("token_expires_at"),
    refreshExpiresAt: ts("refresh_expires_at"),
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("integration_ws_provider").on(t.workspaceId, t.provider)],
);

export const oauthGrants = pgTable(
  "oauth_grants",
  {
    id: id(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => integrationConnections.id, { onDelete: "cascade" }),
    accessTokenEnc: text("access_token_enc").notNull(),
    refreshTokenEnc: text("refresh_token_enc"),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    expiresAt: ts("expires_at"),
    refreshExpiresAt: ts("refresh_expires_at"),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [index("oauth_grants_conn_idx").on(t.connectionId)],
);

export const oauthStates = pgTable("oauth_states", {
  stateHash: text("state_hash").primaryKey(),
  workspaceId: wsRef(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  codeVerifierEnc: text("code_verifier_enc").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
});

/** Provider-side objects created by the sandbox adapters (mock Etsy / Printify), so idempotency is realistic. */
export const sandboxObjects = pgTable(
  "sandbox_objects",
  {
    id: id(),
    workspaceId: wsRef(),
    provider: text("provider").notNull(),
    kind: text("kind").notNull(),
    externalId: text("external_id").notNull(),
    dedupeKey: text("dedupe_key"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("sandbox_provider_kind_ext").on(t.workspaceId, t.provider, t.kind, t.externalId),
    uniqueIndex("sandbox_provider_kind_dedupe").on(t.workspaceId, t.provider, t.kind, t.dedupeKey),
  ],
);

// ---------------------------------------------------------------- printer catalog
export type PrinterSpec = {
  trimWidthIn: number;
  trimHeightIn: number;
  bleedIn: number;
  safeMarginIn: number;
  dpi: number;
  minPages: number;
  maxPages: number;
  pageMultiple: number;
  fileFormat: "jpeg" | "png" | "pdf";
  maxFileBytes: number;
  colorProfile?: string | null;
  /** placeholder position names in page order, e.g. ["front_cover", "page_1", ...]. Empty => no per-page API mapping. */
  placeholders: { position: string; widthPx: number; heightPx: number }[];
  /** When the printer takes ONE cover image (back cover on the left, front on the right), e.g. Printify photo books' "cover". */
  coverWrap?: { position: string; widthPx: number; heightPx: number } | null;
  /** where each number came from; production is blocked while any value is "assumed". */
  provenance: Record<string, "provider" | "user_confirmed" | "assumed" | "sample">;
};

export const printerProducts = pgTable(
  "printer_products",
  {
    id: id(),
    workspaceId: wsRef(),
    provider: text("provider").notNull().default("printify"),
    blueprintId: integer("blueprint_id"),
    printProviderId: integer("print_provider_id"),
    variantId: integer("variant_id"),
    title: text("title").notNull(),
    printProviderTitle: text("print_provider_title"),
    spec: jsonb("spec").$type<PrinterSpec>().notNull(),
    productCostCents: integer("product_cost_cents"),
    shipping: jsonb("shipping").$type<Record<string, unknown>>().notNull().default({}),
    currency: text("currency").notNull().default("USD"),
    source: text("source", { enum: ["live", "sandbox", "manual", "sample"] }).notNull(),
    fetchedAt: ts("fetched_at").notNull().defaultNow(),
    isSample: boolean("is_sample").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("printer_products_ws_idx").on(t.workspaceId)],
);

// ---------------------------------------------------------------- research
export type Signal = {
  value: number | string | boolean | null;
  provenance: "measured" | "public" | "estimate";
  source: string;
  retrievedAt: string;
};

export const researchItems = pgTable(
  "research_items",
  {
    id: id(),
    workspaceId: wsRef(),
    kind: text("kind", { enum: ["listing", "shop", "keyword", "idea"] }).notNull(),
    title: text("title").notNull(),
    url: text("url"),
    externalId: text("external_id"),
    source: text("source", { enum: ["etsy_api", "manual", "csv_import", "sample"] }).notNull(),
    retrievedAt: ts("retrieved_at").notNull().defaultNow(),
    signals: jsonb("signals").$type<Record<string, Signal>>().notNull().default({}),
    /** Competitor text is stored only to detect accidental copying; it is never reused. */
    referenceText: text("reference_text"),
    notes: text("notes"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    isSample: boolean("is_sample").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index("research_ws_idx").on(t.workspaceId, t.kind),
    uniqueIndex("research_ws_source_ext").on(t.workspaceId, t.source, t.externalId),
  ],
);

export const opportunities = pgTable(
  "opportunities",
  {
    id: id(),
    workspaceId: wsRef(),
    title: text("title").notNull(),
    concept: text("concept").notNull(),
    differentiatedAngle: text("differentiated_angle").notNull().default(""),
    criteria: jsonb("criteria").$type<Record<string, { score: number; weight: number; note?: string }>>().notNull(),
    totalScore: real("total_score").notNull(),
    researchItemIds: jsonb("research_item_ids").$type<string[]>().notNull().default([]),
    status: text("status", { enum: ["idea", "shortlisted", "in_production", "rejected"] }).notNull().default("idea"),
    isSample: boolean("is_sample").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("opportunities_ws_idx").on(t.workspaceId)],
);

// ---------------------------------------------------------------- books
export const bookTemplates = pgTable(
  "book_templates",
  {
    id: id(),
    workspaceId: wsRef(),
    name: text("name").notNull(),
    theme: text("theme").notNull(),
    pageCount: integer("page_count").notNull(),
    printerProductId: uuid("printer_product_id").references(() => printerProducts.id, { onDelete: "set null" }),
    storyProvider: text("story_provider", { enum: ["template", "anthropic", "manual"] }).notNull().default("template"),
    illustrationProvider: text("illustration_provider", { enum: ["sample", "openai", "gemini", "manual"] })
      .notNull()
      .default("sample"),
    secondaryIllustrationProvider: text("secondary_illustration_provider"),
    layoutStyle: text("layout_style", { enum: ["text_panel", "facing_text"] }).notNull().default("text_panel"),
    styleNotes: text("style_notes").notNull().default(""),
    version: integer("version").notNull().default(1),
    status: text("status", { enum: ["draft", "pending_approval", "approved", "retired"] }).notNull().default("draft"),
    approvedAt: ts("approved_at"),
    approvedBy: uuid("approved_by").references(() => users.id, { onDelete: "set null" }),
    sampleBookId: uuid("sample_book_id"),
    isSample: boolean("is_sample").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("templates_ws_idx").on(t.workspaceId)],
);

export const personalizations = pgTable(
  "personalizations",
  {
    id: id(),
    workspaceId: wsRef(),
    orderId: uuid("order_id"),
    childFirstNameEnc: text("child_first_name_enc"),
    pronunciationEnc: text("pronunciation_enc"),
    pronouns: text("pronouns", { enum: ["she", "he", "they", "name_only"] }),
    ageRange: text("age_range", { enum: ["0-1", "1-3", "3-5", "5-7", "7-9"] }),
    theme: text("theme"),
    preferencesEnc: text("preferences_enc"),
    rawTextEnc: text("raw_text_enc"),
    photoAssetId: uuid("photo_asset_id"),
    photoConsentAt: ts("photo_consent_at"),
    photoConsentBy: text("photo_consent_by"),
    status: text("status", { enum: ["valid", "invalid", "deleted"] }).notNull(),
    issues: jsonb("issues").$type<{ field: string; code: string; message: string }[]>().notNull().default([]),
    deleteAfter: ts("delete_after"),
    deletedAt: ts("deleted_at"),
    isSample: boolean("is_sample").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("personalizations_ws_idx").on(t.workspaceId), index("personalizations_delete_idx").on(t.deleteAfter)],
);

export const books = pgTable(
  "books",
  {
    id: id(),
    workspaceId: wsRef(),
    templateId: uuid("template_id").references(() => bookTemplates.id, { onDelete: "set null" }),
    orderId: uuid("order_id"),
    personalizationId: uuid("personalization_id").references(() => personalizations.id, { onDelete: "set null" }),
    kind: text("kind", { enum: ["sample", "proof", "order"] }).notNull(),
    status: text("status", {
      enum: ["draft", "story_ready", "illustrated", "rendered", "preflight_failed", "ready", "approved", "archived"],
    })
      .notNull()
      .default("draft"),
    title: text("title").notNull().default(""),
    currentVersion: integer("current_version").notNull().default(0),
    isSample: boolean("is_sample").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("books_ws_idx").on(t.workspaceId), uniqueIndex("books_order_unique").on(t.orderId)],
);

export const bookVersions = pgTable(
  "book_versions",
  {
    id: id(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    manuscript: jsonb("manuscript").$type<Record<string, unknown>>().notNull(),
    characterBible: jsonb("character_bible").$type<Record<string, unknown>>(),
    qaReport: jsonb("qa_report").$type<Record<string, unknown>>(),
    preflightReport: jsonb("preflight_report").$type<Record<string, unknown>>(),
    printPdfAssetId: uuid("print_pdf_asset_id"),
    storyProvider: text("story_provider").notNull(),
    createdBy: text("created_by").notNull().default("system"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("book_versions_unique").on(t.bookId, t.version)],
);

export const bookPages = pgTable(
  "book_pages",
  {
    id: id(),
    bookVersionId: uuid("book_version_id")
      .notNull()
      .references(() => bookVersions.id, { onDelete: "cascade" }),
    pageNumber: integer("page_number").notNull(),
    kind: text("kind", { enum: ["front_cover", "title", "dedication", "keepsake", "illustration", "story", "end", "back_cover"] }).notNull(),
    text: text("text").notNull().default(""),
    sceneDescription: text("scene_description").notNull().default(""),
    illustrationPrompt: text("illustration_prompt").notNull().default(""),
    illustrationAssetId: uuid("illustration_asset_id"),
    renderedAssetId: uuid("rendered_asset_id"),
    layout: jsonb("layout").$type<Record<string, unknown>>(),
  },
  (t) => [uniqueIndex("book_pages_unique").on(t.bookVersionId, t.pageNumber)],
);

// ---------------------------------------------------------------- files / assets
export type LicenseInfo = {
  source: string; // e.g. "generated:openai", "manual_upload", "rendered", "sample"
  licensor?: string;
  license?: string;
  proofUrl?: string;
  notes?: string;
};

export const assets = pgTable(
  "assets",
  {
    id: id(),
    workspaceId: wsRef(),
    kind: text("kind", {
      enum: ["illustration", "character_sheet", "page_image", "print_pdf", "mockup", "upload", "child_photo", "export", "listing_image"],
    }).notNull(),
    storageKey: text("storage_key").notNull(),
    fileName: text("file_name").notNull(),
    mime: text("mime").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    widthPx: integer("width_px"),
    heightPx: integer("height_px"),
    sourceWidthPx: integer("source_width_px"),
    sourceHeightPx: integer("source_height_px"),
    sensitive: boolean("sensitive").notNull().default(false),
    encrypted: boolean("encrypted").notNull().default(false),
    license: jsonb("license").$type<LicenseInfo>().notNull(),
    bookId: uuid("book_id"),
    bookVersion: integer("book_version"),
    pageNumber: integer("page_number"),
    orderId: uuid("order_id"),
    version: integer("version").notNull().default(1),
    parentAssetId: uuid("parent_asset_id"),
    idempotencyKey: text("idempotency_key"),
    deleteAfter: ts("delete_after"),
    deletedAt: ts("deleted_at"),
    isSample: boolean("is_sample").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index("assets_ws_kind_idx").on(t.workspaceId, t.kind),
    index("assets_book_idx").on(t.bookId),
    index("assets_delete_idx").on(t.deleteAfter),
    uniqueIndex("assets_idem_unique").on(t.workspaceId, t.idempotencyKey),
  ],
);

// ---------------------------------------------------------------- listings
export const listings = pgTable(
  "listings",
  {
    id: id(),
    workspaceId: wsRef(),
    templateId: uuid("template_id").references(() => bookTemplates.id, { onDelete: "set null" }),
    etsyListingId: text("etsy_listing_id"),
    state: text("state", { enum: ["local_draft", "etsy_draft", "pending_publish", "active", "inactive", "error"] })
      .notNull()
      .default("local_draft"),
    title: text("title").notNull(),
    description: text("description").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    materials: jsonb("materials").$type<string[]>().notNull().default([]),
    priceCents: integer("price_cents").notNull(),
    quantity: integer("quantity").notNull().default(999),
    taxonomyId: integer("taxonomy_id"),
    shippingProfileId: text("shipping_profile_id"),
    returnPolicyId: text("return_policy_id"),
    readinessStateId: text("readiness_state_id"),
    productionPartnerIds: jsonb("production_partner_ids").$type<string[]>().notNull().default([]),
    whoMade: text("who_made", { enum: ["i_did", "someone_else", "collective"] }).notNull().default("i_did"),
    personalization: jsonb("personalization")
      .$type<{ instructions: string; maxChars: number; required: boolean }>()
      .notNull(),
    disclosures: jsonb("disclosures").$type<Record<string, string>>().notNull().default({}),
    imageAssetIds: jsonb("image_asset_ids").$type<string[]>().notNull().default([]),
    uploadedImageIds: jsonb("uploaded_image_ids").$type<Record<string, string>>().notNull().default({}),
    firstPublishedAt: ts("first_published_at"),
    lastSyncedAt: ts("last_synced_at"),
    lastError: text("last_error"),
    isSample: boolean("is_sample").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("listings_ws_idx").on(t.workspaceId), uniqueIndex("listings_etsy_unique").on(t.workspaceId, t.etsyListingId)],
);

// ---------------------------------------------------------------- orders
export const ORDER_STATUSES = [
  "received",
  "needs_clarification",
  "preparing",
  "qa_failed",
  "awaiting_production_approval",
  "submitting",
  "submitted",
  "awaiting_send_approval",
  "in_production",
  "shipped",
  "delivered",
  "canceled",
  "refunded",
  "failed",
  "reprint_requested",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const orders = pgTable(
  "orders",
  {
    id: id(),
    workspaceId: wsRef(),
    etsyReceiptId: text("etsy_receipt_id").notNull(),
    etsyTransactionId: text("etsy_transaction_id"),
    listingId: uuid("listing_id").references(() => listings.id, { onDelete: "set null" }),
    templateId: uuid("template_id").references(() => bookTemplates.id, { onDelete: "set null" }),
    status: text("status", { enum: ORDER_STATUSES }).notNull().default("received"),
    buyerNameEnc: text("buyer_name_enc"),
    shippingAddressEnc: text("shipping_address_enc"),
    shipBy: ts("ship_by"),
    grandTotalCents: integer("grand_total_cents"),
    currency: text("currency").notNull().default("USD"),
    personalizationId: uuid("personalization_id").references(() => personalizations.id, { onDelete: "set null" }),
    printifyOrderId: text("printify_order_id"),
    printifyExternalId: text("printify_external_id"),
    printifyStatus: text("printify_status"),
    tracking: jsonb("tracking").$type<{ carrier: string; number: string; url?: string }[]>().notNull().default([]),
    etsyTrackingSyncedAt: ts("etsy_tracking_synced_at"),
    piiDeleteAfter: ts("pii_delete_after"),
    piiDeletedAt: ts("pii_deleted_at"),
    isSample: boolean("is_sample").notNull().default(false),
    isTest: boolean("is_test").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("orders_ws_receipt").on(t.workspaceId, t.etsyReceiptId),
    uniqueIndex("orders_printify_external").on(t.printifyExternalId),
    index("orders_ws_status").on(t.workspaceId, t.status),
  ],
);

export const messageDrafts = pgTable(
  "message_drafts",
  {
    id: id(),
    workspaceId: wsRef(),
    orderId: uuid("order_id").references(() => orders.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["clarification", "shipping_update", "issue"] }).notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    status: text("status", { enum: ["draft", "approved", "marked_sent", "discarded"] }).notNull().default("draft"),
    deleteAfter: ts("delete_after"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("message_drafts_order_kind").on(t.orderId, t.kind)],
);

// ---------------------------------------------------------------- automation
export const automationDefinitions = pgTable(
  "automation_definitions",
  {
    workspaceId: wsRef(),
    workflowId: text("workflow_id").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    paused: boolean("paused").notNull().default(false),
    mode: text("mode", { enum: ["draft", "approval", "auto"] }).notNull().default("approval"),
    autoOptIn: jsonb("auto_opt_in").$type<string[]>().notNull().default([]),
    dryRunPassedAt: ts("dry_run_passed_at"),
    scheduleMinutes: integer("schedule_minutes"),
    lastScheduledAt: ts("last_scheduled_at"),
    maxAttempts: integer("max_attempts").notNull().default(5),
    timeoutMs: integer("timeout_ms").notNull().default(300_000),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.workflowId] })],
);

export const JOB_STATUSES = ["queued", "running", "succeeded", "failed", "dead", "canceled", "waiting_approval", "blocked"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    workspaceId: wsRef(),
    workflowId: text("workflow_id").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status", { enum: JOB_STATUSES }).notNull().default("queued"),
    priority: integer("priority").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    runAt: ts("run_at").notNull().defaultNow(),
    lockedBy: text("locked_by"),
    lockedUntil: ts("locked_until"),
    concurrencyKey: text("concurrency_key"),
    idempotencyKey: text("idempotency_key").notNull(),
    lastError: text("last_error"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    isTest: boolean("is_test").notNull().default(false),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    createdBy: text("created_by").notNull().default("system"),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    uniqueIndex("jobs_ws_idem").on(t.workspaceId, t.idempotencyKey),
    index("jobs_ready_idx").on(t.status, t.runAt),
    index("jobs_entity_idx").on(t.entityType, t.entityId),
  ],
);

export const jobSteps = pgTable(
  "job_steps",
  {
    id: id(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    status: text("status", { enum: ["running", "succeeded", "failed", "skipped"] }).notNull(),
    attempt: integer("attempt").notNull(),
    output: jsonb("output").$type<unknown>(),
    error: text("error"),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [uniqueIndex("job_steps_unique").on(t.jobId, t.name)],
);

/** Idempotency ledger for every external side effect. */
export const sideEffects = pgTable(
  "side_effects",
  {
    id: id(),
    workspaceId: wsRef(),
    key: text("key").notNull(),
    provider: text("provider").notNull(),
    action: text("action").notNull(),
    status: text("status", { enum: ["pending", "succeeded", "failed"] }).notNull(),
    sandbox: boolean("sandbox").notNull(),
    externalId: text("external_id"),
    response: jsonb("response").$type<unknown>(),
    error: text("error"),
    jobId: uuid("job_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("side_effects_ws_key").on(t.workspaceId, t.key)],
);

export const approvals = pgTable(
  "approvals",
  {
    id: id(),
    workspaceId: wsRef(),
    workflowId: text("workflow_id").notNull(),
    action: text("action").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    whatHappensNext: text("what_happens_next").notNull(),
    affectedAccount: text("affected_account").notNull(),
    expectedCostCents: integer("expected_cost_cents").notNull().default(0),
    costIsEstimate: boolean("cost_is_estimate").notNull().default(true),
    preview: jsonb("preview").$type<Record<string, unknown>>().notNull().default({}),
    qa: jsonb("qa").$type<Record<string, unknown>>().notNull().default({}),
    editableFields: jsonb("editable_fields").$type<string[]>().notNull().default([]),
    status: text("status", { enum: ["pending", "approved", "rejected", "expired", "executed", "failed"] })
      .notNull()
      .default("pending"),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    jobId: uuid("job_id"),
    continuationWorkflowId: text("continuation_workflow_id").notNull(),
    continuationPayload: jsonb("continuation_payload").$type<Record<string, unknown>>().notNull().default({}),
    dedupeKey: text("dedupe_key").notNull(),
    isTest: boolean("is_test").notNull().default(false),
    requestedAt: ts("requested_at").notNull().defaultNow(),
    decidedAt: ts("decided_at"),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decisionNote: text("decision_note"),
    edits: jsonb("edits").$type<Record<string, unknown>>(),
  },
  (t) => [uniqueIndex("approvals_ws_dedupe").on(t.workspaceId, t.dedupeKey), index("approvals_ws_status").on(t.workspaceId, t.status)],
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: id(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    actor: text("actor").notNull(), // user id or "system" / "webhook:etsy" etc.
    action: text("action").notNull(),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    ip: text("ip"),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [index("audit_ws_at").on(t.workspaceId, t.at)],
);

export const timelineEvents = pgTable(
  "timeline_events",
  {
    id: id(),
    workspaceId: wsRef(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    status: text("status").notNull(),
    message: text("message").notNull(),
    level: text("level", { enum: ["info", "success", "warning", "error"] }).notNull().default("info"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [index("timeline_entity_idx").on(t.entityType, t.entityId, t.at)],
);

export const costLedger = pgTable(
  "cost_ledger",
  {
    id: id(),
    workspaceId: wsRef(),
    kind: text("kind", { enum: ["revenue", "product_cost", "shipping_cost", "platform_fee", "payment_fee", "ai_generation", "refund", "tax", "discount", "other"] }).notNull(),
    scope: text("scope", { enum: ["ai", "production", "shipping", "sales", "other"] }).notNull(),
    /** positive = money in, negative = money out */
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("USD"),
    status: text("status", { enum: ["verified", "estimated", "pending", "reserved", "released", "hypothetical"] }).notNull(),
    source: text("source").notNull(),
    externalRef: text("external_ref"),
    orderId: uuid("order_id"),
    jobId: uuid("job_id"),
    reservationKey: text("reservation_key"),
    notes: text("notes"),
    isSample: boolean("is_sample").notNull().default(false),
    isTest: boolean("is_test").notNull().default(false),
    occurredAt: ts("occurred_at").notNull().defaultNow(),
  },
  (t) => [
    index("ledger_ws_time").on(t.workspaceId, t.occurredAt),
    uniqueIndex("ledger_reservation_unique").on(t.workspaceId, t.reservationKey),
    uniqueIndex("ledger_external_unique").on(t.workspaceId, t.kind, t.externalRef),
  ],
);

export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    workspaceId: wsRef(),
    level: text("level", { enum: ["info", "warning", "error"] }).notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    href: text("href"),
    dedupeKey: text("dedupe_key"),
    readAt: ts("read_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("notifications_ws_dedupe").on(t.workspaceId, t.dedupeKey), index("notifications_ws_created").on(t.workspaceId, t.createdAt)],
);

export const providerErrors = pgTable(
  "provider_errors",
  {
    id: id(),
    workspaceId: wsRef(),
    provider: text("provider").notNull(),
    operation: text("operation").notNull(),
    statusCode: integer("status_code"),
    code: text("code"),
    message: text("message").notNull(),
    retryable: boolean("retryable").notNull(),
    jobId: uuid("job_id"),
    at: ts("at").notNull().defaultNow(),
  },
  (t) => [index("provider_errors_ws_at").on(t.workspaceId, t.at)],
);

/** Webhook deliveries (for idempotency + troubleshooting). Raw bodies are not stored. */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: id(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    deliveryId: text("delivery_id").notNull(),
    eventType: text("event_type").notNull(),
    status: text("status", { enum: ["accepted", "rejected", "duplicate", "processed", "failed"] }).notNull(),
    reason: text("reason"),
    receivedAt: ts("received_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("webhook_provider_delivery").on(t.provider, t.deliveryId)],
);
