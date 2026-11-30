/**
 * Canonical workflow catalog. Every workflow has a stable ID, trigger, inputs/outputs, permissions, default mode,
 * cost model, rate limit, retry/timeout policy, idempotency key, approval gate, audit and recovery plan.
 */
export type ActionId =
  | "ai.generate_story"
  | "ai.generate_illustrations"
  | "etsy.create_draft_listing"
  | "etsy.update_listing"
  | "etsy.publish_listing"
  | "printify.create_order"
  | "printify.send_to_production"
  | "etsy.add_tracking";

export interface ConsequentialAction {
  id: ActionId;
  label: string;
  costScope: "ai" | "production" | "shipping" | null;
  /** Actions that may never run without a human, regardless of mode. */
  alwaysHuman?: boolean;
  /** Auto mode is allowed only after an explicit per-action opt-in AND a successful dry run. */
  autoEligible: boolean;
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  trigger: string;
  inputs: string[];
  outputs: string[];
  permissions: string[];
  actions: ConsequentialAction[];
  defaultScheduleMinutes?: number;
  cost: string;
  rateLimit: string;
  retry: { maxAttempts: number; backoff: string };
  timeoutMs: number;
  idempotencyKey: string;
  approvalGate: string;
  recovery: string;
}

export const WORKFLOWS: WorkflowDefinition[] = [
  {
    id: "research.etsy_search",
    name: "Etsy market research",
    description: "Searches public active listings through Etsy's official findAllListingsActive endpoint and stores public signals with provenance.",
    trigger: "Manual (Research → Search) or optional schedule",
    inputs: ["keywords", "price range", "taxonomy"],
    outputs: ["research_items (source=etsy_api, provenance=public)"],
    permissions: ["Etsy API key only (no OAuth scope)"],
    actions: [],
    cost: "Free (counts against Etsy QPD)",
    rateLimit: "Etsy per-key QPS/QPD; honors retry-after",
    retry: { maxAttempts: 4, backoff: "exponential 5 s → 1 h with jitter" },
    timeoutMs: 120_000,
    idempotencyKey: "research:{keywords}:{yyyy-mm-dd-hh}",
    approvalGate: "None (read-only)",
    recovery: "Re-run; results are upserted by Etsy listing_id.",
  },
  {
    id: "book.generate",
    name: "Generate book (sample or proof)",
    description: "Writes the story, runs QA, builds the character bible, illustrates every page, renders print files and runs preflight.",
    trigger: "Manual (Books → New) or template sample",
    inputs: ["template", "personalization (sample placeholder name for samples)"],
    outputs: ["book_versions", "book_pages", "illustration/page_image/print_pdf assets", "QA + preflight reports"],
    permissions: ["AI provider keys if a live provider is selected"],
    actions: [
      { id: "ai.generate_story", label: "Paid AI story generation", costScope: "ai", autoEligible: true },
      { id: "ai.generate_illustrations", label: "Paid AI illustration generation", costScope: "ai", autoEligible: true },
    ],
    cost: "Template writer + sample illustrator: $0. Live AI: estimated per call, reserved against AI budget.",
    rateLimit: "One concurrent generation per book (concurrency key book:{id})",
    retry: { maxAttempts: 4, backoff: "exponential; completed steps are memoized" },
    timeoutMs: 900_000,
    idempotencyKey: "book:{bookId}:v{version}",
    approvalGate: "Paid AI calls need approval unless auto is opted in; QA warnings require human proof approval.",
    recovery: "Resume: finished pages/assets are reused (assets are unique per idempotency key).",
  },
  {
    id: "listing.sync_draft",
    name: "Create/update Etsy draft listing",
    description: "Creates or updates a DRAFT listing with title, description, tags, price, shipping/return/processing profiles, production partner, personalization question and images.",
    trigger: "Manual (Listings → Sync to Etsy)",
    inputs: ["listing (local draft)", "approved template"],
    outputs: ["etsy_listing_id", "uploaded image ids"],
    permissions: ["listings_w", "shops_r"],
    actions: [
      { id: "etsy.create_draft_listing", label: "Create Etsy draft listing", costScope: null, autoEligible: true },
      { id: "etsy.update_listing", label: "Update Etsy listing / upload images", costScope: null, autoEligible: true },
    ],
    cost: "Etsy charges a listing fee when a listing is published (configured assumption shown in margin view).",
    rateLimit: "Etsy QPS; concurrency key etsy:{workspace}",
    retry: { maxAttempts: 5, backoff: "exponential, honors retry-after" },
    timeoutMs: 300_000,
    idempotencyKey: "listing:{listingId}:draft / listing:{listingId}:image:{assetId}",
    approvalGate: "Approval mode: preview of copy, disclosures and images before anything is sent to Etsy.",
    recovery: "Interrupted create → dead-lettered for reconciliation (Etsy has no idempotency key); image uploads are per-asset idempotent.",
  },
  {
    id: "listing.publish",
    name: "Publish Etsy listing",
    description: "Sets an Etsy draft to active (public). First public release of every listing always requires a human.",
    trigger: "Manual",
    inputs: ["listing with etsy_listing_id"],
    outputs: ["listing state=active"],
    permissions: ["listings_w"],
    actions: [{ id: "etsy.publish_listing", label: "Make listing public on Etsy", costScope: null, alwaysHuman: true, autoEligible: false }],
    cost: "Etsy listing fee (assumption) — charged by Etsy on publish",
    rateLimit: "Etsy QPS",
    retry: { maxAttempts: 4, backoff: "exponential" },
    timeoutMs: 120_000,
    idempotencyKey: "listing:{listingId}:publish",
    approvalGate: "Always human for first release; requires disclosures, production partner and approved template.",
    recovery: "Re-run is safe (setting state=active twice is idempotent).",
  },
  {
    id: "order.ingest",
    name: "Ingest Etsy orders",
    description: "Receives order.paid webhooks (signature-verified) or polls receipts, stores the order once per receipt id, and parses personalization.",
    trigger: "Etsy webhook order.paid; fallback poll every N minutes",
    inputs: ["Etsy receipt"],
    outputs: ["orders", "personalizations", "order.prepare job or clarification draft"],
    permissions: ["transactions_r"],
    actions: [],
    defaultScheduleMinutes: 30,
    cost: "Free",
    rateLimit: "Etsy QPS; poll uses min_created window + pagination",
    retry: { maxAttempts: 6, backoff: "exponential" },
    timeoutMs: 120_000,
    idempotencyKey: "order:ingest:{receiptId}",
    approvalGate: "None (read-only). Missing/invalid personalization → needs_clarification + drafted buyer message.",
    recovery: "Unique (workspace, receipt_id) prevents duplicates on webhook retries.",
  },
  {
    id: "order.prepare",
    name: "Prepare personalized book",
    description: "Generates the personalized manuscript and art, renders print files, runs QA + preflight, calculates margin and requests production approval.",
    trigger: "After ingest with valid personalization; or after clarification is resolved",
    inputs: ["order", "personalization", "template"],
    outputs: ["book + print files", "production approval request"],
    permissions: ["AI keys if live providers selected"],
    actions: [
      { id: "ai.generate_story", label: "Paid AI story generation", costScope: "ai", autoEligible: true },
      { id: "ai.generate_illustrations", label: "Paid AI illustration generation", costScope: "ai", autoEligible: true },
    ],
    cost: "AI usage (estimate, reserved per order)",
    rateLimit: "Concurrency key order:{orderId}",
    retry: { maxAttempts: 4, backoff: "exponential; memoized steps" },
    timeoutMs: 900_000,
    idempotencyKey: "order:{orderId}:prepare",
    approvalGate: "Ends by requesting printify.create_order approval (or auto, if opted in and within caps).",
    recovery: "Resume from last completed step; assets are unique per (order, page, version).",
  },
  {
    id: "order.submit_production",
    name: "Create Printify order",
    description: "Uploads print files and creates the Printify order with a stable external_id. Does NOT send to production.",
    trigger: "Approval of the production request",
    inputs: ["approved order", "rendered page files", "recipient address"],
    outputs: ["printify_order_id"],
    permissions: ["Printify uploads.write, orders.write"],
    actions: [{ id: "printify.create_order", label: "Create order at Printify", costScope: "production", autoEligible: true }],
    cost: "Live catalog product cost + shipping (reserved against production budget; settled with Printify's returned cost)",
    rateLimit: "Printify 600/min global; concurrency key printify:{workspace}",
    retry: { maxAttempts: 5, backoff: "exponential" },
    timeoutMs: 600_000,
    idempotencyKey: "printify:order:{orderId} (also Printify external_id → HTTP 409 on duplicates)",
    approvalGate: "Approval mode by default; auto only after opt-in, dry run, passing preflight, and within per-order + daily caps.",
    recovery: "Interrupted create is reconciled through Printify's external_id conflict response.",
  },
  {
    id: "order.send_to_production",
    name: "Send Printify order to production",
    description: "Calls send_to_production for an existing Printify order. This is the step where Printify charges the merchant.",
    trigger: "Approval (or auto after opt-in)",
    inputs: ["printify_order_id"],
    outputs: ["order status in-production"],
    permissions: ["Printify orders.write"],
    actions: [{ id: "printify.send_to_production", label: "Send to production (charges your Printify account)", costScope: "production", autoEligible: true }],
    cost: "Charged by Printify (amount from the order's line item cost + shipping)",
    rateLimit: "Printify 600/min",
    retry: { maxAttempts: 4, backoff: "exponential" },
    timeoutMs: 120_000,
    idempotencyKey: "printify:send:{printifyOrderId}",
    approvalGate: "Approval; auto only with opt-in and hard caps.",
    recovery: "If interrupted, order status is re-read from Printify before retrying.",
  },
  {
    id: "order.sync_tracking",
    name: "Sync tracking to Etsy",
    description: "When Printify reports a shipment, adds tracking to the Etsy receipt (Etsy notifies the buyer).",
    trigger: "Printify webhook order:shipment:created or poll",
    inputs: ["printify order shipments"],
    outputs: ["Etsy receipt shipment"],
    permissions: ["transactions_w"],
    actions: [{ id: "etsy.add_tracking", label: "Add tracking to Etsy receipt (buyer is notified)", costScope: null, autoEligible: true }],
    cost: "Free",
    rateLimit: "Etsy QPS",
    retry: { maxAttempts: 6, backoff: "exponential" },
    timeoutMs: 120_000,
    idempotencyKey: "etsy:tracking:{orderId}:{trackingNumber}",
    approvalGate: "Approval by default (it triggers a customer notification).",
    recovery: "Idempotent per tracking number.",
  },
  {
    id: "retention.sweep",
    name: "Data retention sweep",
    description: "Deletes child personalization, child photos, intermediates and order PII after their retention period.",
    trigger: "Every 60 minutes",
    inputs: ["retention policies"],
    outputs: ["deleted/anonymized records", "audit events"],
    permissions: ["local only"],
    actions: [],
    defaultScheduleMinutes: 60,
    cost: "Free",
    rateLimit: "n/a",
    retry: { maxAttempts: 3, backoff: "exponential" },
    timeoutMs: 300_000,
    idempotencyKey: "retention:{yyyy-mm-dd-hh}",
    approvalGate: "None (local deletion per your policy)",
    recovery: "Re-run is safe.",
  },
  {
    id: "integrations.maintain",
    name: "Token refresh & health checks",
    description: "Refreshes Etsy access tokens before expiry and warns about expiring refresh tokens / Printify tokens.",
    trigger: "Every 30 minutes",
    inputs: ["integration connections"],
    outputs: ["refreshed grants", "notifications"],
    permissions: ["Etsy OAuth refresh"],
    actions: [],
    defaultScheduleMinutes: 30,
    cost: "Free",
    rateLimit: "Etsy QPS",
    retry: { maxAttempts: 3, backoff: "exponential" },
    timeoutMs: 120_000,
    idempotencyKey: "integrations:{yyyy-mm-dd-hh-mm/30}",
    approvalGate: "None",
    recovery: "If refresh fails with invalid_grant, the connection is marked expired and you are asked to reconnect.",
  },
];

export const workflowById = (id: string) => WORKFLOWS.find((w) => w.id === id);
export const actionById = (id: ActionId) => WORKFLOWS.flatMap((w) => w.actions).find((a) => a.id === id);
