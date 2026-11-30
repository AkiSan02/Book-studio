import "../server-guard";
import { and, desc, eq, isNull } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import type { JobContext, JobOutcome } from "../jobs/queue";
import { withSideEffect } from "../jobs/side-effects";
import { THEMES, type ThemeId } from "../book/themes";
import { buyerInstructions } from "../book/personalization";
import type { Settings } from "../settings";
import { getPreferences } from "../settings";
import type { PrinterSpec } from "../db/schema";
import { evaluateAction } from "../automation/gate";
import { requestApproval, markApprovalExecuted } from "../automation/approvals";
import { etsyFor } from "../providers/connections";
import { readAsset } from "../assets";
import { BlockedError, PermanentError } from "../errors";
import { timeline } from "../audit";
import { fmt } from "../commerce/margin";

export type Listing = typeof schema.listings.$inferSelect;

/** Accurate, disclosure-complete listing copy. Never claims hand-made production or AI-free art. */
export function composeListing(opts: { theme: ThemeId; templateName: string; storyPages: number; spec: PrinterSpec; settings: Settings; appName: string; specIsSample: boolean }) {
  const t = THEMES[opts.theme];
  const s = opts.settings.listing;
  const size = `${opts.spec.trimWidthIn} × ${opts.spec.trimHeightIn} in`;
  const totalPages = opts.storyPages + 5;
  const title = `Personalized ${t.label.split(" (")[0]} Book with Child's Name — ${opts.templateName}`.slice(0, 140);
  const description = [
    `${t.premise.replaceAll("{name}", "your child")}`,
    "",
    "WHAT YOU RECEIVE",
    `• One printed, personalized picture book (${size}, ${totalPages} pages including covers)${opts.specIsSample ? " [SAMPLE spec — update before publishing]" : ""}.`,
    `• Your child's first name in the title and throughout an original ${opts.storyPages}-page story.`,
    "• Illustrations are stylized; the character is not a likeness of your child.",
    "",
    "PERSONALIZATION",
    "• Please give: first name, how to say it (optional), pronouns (she / he / they / name only), age range, optional favorites.",
    "• First names only: up to 30 letters; we never need a last name, birth date or photo.",
    "• If anything is unclear, we will message you before printing — nothing is printed until it's confirmed.",
    "",
    "PRODUCTION & SHIPPING",
    `• Made to order. Production takes about ${s.productionDaysMin}–${s.productionDaysMax} business days before shipping; shipping time depends on your location and the carrier.`,
    `• ${s.productionPartnerDisclosure}`,
    "",
    "HOW IT'S MADE (AI DISCLOSURE)",
    `• ${s.aiDisclosure}`,
    "",
    "RETURNS & CANCELLATIONS",
    `• ${s.returnsPolicySummary}`,
    "• Cancellations are possible until your book is sent to production.",
  ].join("\n");
  const tags = [...new Set(["personalized book", "custom name book", "kids storybook", "baby gift", "keepsake book", t.label.split(" ")[0]!.toLowerCase() + " book", "picture book", "name book", "gift for kids", opts.theme === "first_christmas" ? "first christmas" : opts.theme === "birthday" ? "birthday gift" : opts.theme === "bedtime" ? "bedtime story" : opts.theme === "fairy_tale" ? "fairy tale book" : "animal book"])]
    .map((x) => x.slice(0, 20))
    .slice(0, 13);
  return {
    title,
    description,
    tags,
    materials: ["paper", "ink"],
    personalization: { instructions: buyerInstructions(s.personalizationMaxChars), maxChars: s.personalizationMaxChars, required: true },
    disclosures: { ai: s.aiDisclosure, productionPartner: s.productionPartnerDisclosure, returns: s.returnsPolicySummary },
  };
}

export function listingReadiness(l: Listing): string[] {
  const missing: string[] = [];
  if (!l.title.trim()) missing.push("title");
  if (l.title.length > 140) missing.push("title ≤ 140 characters");
  if (l.tags.length > 13 || l.tags.some((t) => t.length > 20)) missing.push("max 13 tags of ≤ 20 characters");
  if (!l.taxonomyId) missing.push("Etsy category (taxonomy id)");
  if (!l.shippingProfileId) missing.push("shipping profile");
  if (!l.returnPolicyId) missing.push("return policy");
  if (!l.readinessStateId) missing.push("processing profile");
  if (l.productionPartnerIds.length === 0) missing.push("production partner");
  if (!l.disclosures.ai || !l.disclosures.productionPartner) missing.push("AI + production partner disclosures");
  if (!l.description.includes(l.disclosures.ai ?? "@@")) missing.push("AI disclosure text in description");
  if (l.imageAssetIds.length === 0) missing.push("at least one image");
  return missing;
}

async function loadListing(db: Db, ws: string, id: string) {
  const [l] = await db.select().from(schema.listings).where(and(eq(schema.listings.id, id), eq(schema.listings.workspaceId, ws)));
  if (!l) throw new PermanentError("Listing not found");
  return l;
}

export async function handleSyncDraft(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const p = ctx.job.payload as { listingId: string; approvalId?: string };
  const l = await loadListing(db, ws, p.listingId);
  const missing = listingReadiness(l);
  if (missing.length) throw new BlockedError(`Listing is missing: ${missing.join(", ")}`);
  const [template] = l.templateId ? await db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, l.templateId)) : [];
  if (!template || template.status !== "approved") throw new BlockedError("The book template must be approved (Books → Templates) before it can be listed.");
  const action = l.etsyListingId ? "etsy.update_listing" : "etsy.create_draft_listing";
  const d = await evaluateAction(db, { workspaceId: ws, workflowId: "listing.sync_draft", action, approvedApprovalId: p.approvalId ?? null, qaPassed: true });
  if (d.decision === "paused" || d.decision === "draft_only") throw new BlockedError(d.reason);
  const { client, shopId, account } = await etsyFor(db, ws, ctx.isTest);
  if (d.decision === "needs_approval") {
    const appr = await requestApproval(db, {
      workspaceId: ws,
      workflowId: "listing.sync_draft",
      action,
      title: `${l.etsyListingId ? "Update" : "Create"} Etsy DRAFT listing: ${l.title.slice(0, 60)}`,
      summary: `Price ${fmt(l.priceCents)}, ${l.tags.length} tags, ${l.imageAssetIds.length} image(s). Stays a draft — not visible to buyers.`,
      whatHappensNext: "The listing, personalization question and images are sent to Etsy as a draft. Publishing is a separate approval.",
      affectedAccount: account,
      expectedCostCents: 0,
      costIsEstimate: false,
      preview: { title: l.title, description: l.description, tags: l.tags, priceCents: l.priceCents, personalization: l.personalization, imageAssetIds: l.imageAssetIds },
      qa: { readiness: "complete" },
      editableFields: ["title", "description", "tags", "priceCents"],
      entityType: "listing",
      entityId: l.id,
      jobId: ctx.job.id,
      continuationWorkflowId: "listing.sync_draft",
      continuationPayload: { listingId: l.id },
      dedupeKey: `listing:${l.id}:sync:${l.updatedAt.toISOString()}`,
      isTest: ctx.isTest,
    });
    return { status: "waiting_approval", approvalId: appr.id };
  }
  // apply approved edits
  if (p.approvalId) {
    const [appr] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, p.approvalId));
    const e = (appr?.edits ?? {}) as Partial<{ title: string; description: string; tags: string[] | string; priceCents: number | string }>;
    if (Object.keys(e).length) {
      await db
        .update(schema.listings)
        .set({
          title: e.title ?? l.title,
          description: e.description ?? l.description,
          tags: typeof e.tags === "string" ? e.tags.split(",").map((t) => t.trim()).filter(Boolean).slice(0, 13) : e.tags ?? l.tags,
          priceCents: e.priceCents ? Number(e.priceCents) : l.priceCents,
          updatedAt: new Date(),
        })
        .where(eq(schema.listings.id, l.id));
    }
  }
  const cur = await loadListing(db, ws, l.id);
  const body = {
    quantity: cur.quantity,
    title: cur.title,
    description: cur.description,
    price: (cur.priceCents / 100).toFixed(2),
    who_made: cur.whoMade,
    when_made: "made_to_order",
    taxonomy_id: cur.taxonomyId,
    type: "physical",
    is_supply: false,
    shipping_profile_id: cur.shippingProfileId,
    return_policy_id: cur.returnPolicyId,
    readiness_state_id: cur.readinessStateId,
    production_partner_ids: cur.productionPartnerIds,
    tags: cur.tags,
    materials: cur.materials,
    should_auto_renew: false,
  };
  const sandbox = client.mode === "sandbox";
  const etsyId = await ctx.step("create_or_update", async () => {
    if (cur.etsyListingId) {
      await withSideEffect(db, { workspaceId: ws, key: `etsy:listing:${cur.id}:update:${cur.updatedAt.toISOString()}`, provider: "etsy", action: "updateListing", sandbox, jobId: ctx.job.id }, async () => ({ response: await client.updateListing(shopId, cur.etsyListingId!, body) }));
      return cur.etsyListingId;
    }
    // Etsy has no idempotency key for listing creation: an interrupted call is dead-lettered for manual reconciliation.
    const r = await withSideEffect(db, { workspaceId: ws, key: `etsy:listing:${cur.id}:create`, provider: "etsy", action: "createDraftListing", sandbox, jobId: ctx.job.id }, async () => {
      const res = await client.createDraftListing(shopId, body);
      return { externalId: String(res.listing_id), response: res };
    });
    await db.update(schema.listings).set({ etsyListingId: r.externalId, state: "etsy_draft", lastSyncedAt: new Date() }).where(eq(schema.listings.id, cur.id));
    return r.externalId!;
  });
  await ctx.step("personalization", () =>
    withSideEffect(db, { workspaceId: ws, key: `etsy:listing:${cur.id}:personalization:${cur.personalization.maxChars}:${cur.updatedAt.toISOString()}`, provider: "etsy", action: "updateListingPersonalization", sandbox, jobId: ctx.job.id }, async () => ({
      response: await client.updatePersonalization(shopId, etsyId, { question_text: "Child's first name & details", instructions: cur.personalization.instructions, required: cur.personalization.required, max_allowed_characters: cur.personalization.maxChars }),
    })).then(() => true),
  );
  const uploaded: Record<string, string> = { ...cur.uploadedImageIds };
  for (const [i, assetId] of cur.imageAssetIds.slice(0, 10).entries()) {
    if (uploaded[assetId]) continue;
    const id = await ctx.step(`image:${assetId}`, async () => {
      const { data, asset } = await readAsset(db, ws, assetId);
      const r = await withSideEffect(db, { workspaceId: ws, key: `etsy:listing:${cur.id}:image:${asset.sha256}`, provider: "etsy", action: "uploadListingImage", sandbox, jobId: ctx.job.id }, async () => {
        const res = await client.uploadListingImage(shopId, etsyId, data, asset.fileName, i + 1, `Digital preview of the personalized book "${cur.title.slice(0, 80)}" (illustrative)`);
        return { externalId: String(res.listing_image_id), response: res };
      });
      return r.externalId!;
    });
    uploaded[assetId] = id;
  }
  await db.update(schema.listings).set({ uploadedImageIds: uploaded, state: cur.state === "active" ? "active" : "etsy_draft", lastSyncedAt: new Date(), lastError: null }).where(eq(schema.listings.id, cur.id));
  if (p.approvalId) await markApprovalExecuted(db, p.approvalId, true);
  await timeline(db, { workspaceId: ws, entityType: "listing", entityId: cur.id, status: "etsy_draft", message: `Synced to Etsy as draft ${etsyId}${sandbox ? " (sandbox)" : ""}`, level: "success" });
  return { status: "succeeded", result: { etsyListingId: etsyId } };
}

export async function handlePublish(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const p = ctx.job.payload as { listingId: string; approvalId?: string };
  const l = await loadListing(db, ws, p.listingId);
  if (!l.etsyListingId) throw new BlockedError("Sync the listing to Etsy as a draft first.");
  const missing = listingReadiness(l);
  if (missing.length) throw new BlockedError(`Listing is missing: ${missing.join(", ")}`);
  const [template] = await db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, l.templateId!));
  if (template?.status !== "approved") throw new BlockedError("Template is not approved.");
  const d = await evaluateAction(db, { workspaceId: ws, workflowId: "listing.publish", action: "etsy.publish_listing", approvedApprovalId: p.approvalId ?? null, firstRelease: !l.firstPublishedAt });
  if (d.decision === "paused" || d.decision === "draft_only") throw new BlockedError(d.reason);
  const { client, shopId, account } = await etsyFor(db, ws, ctx.isTest);
  if (d.decision === "needs_approval") {
    const appr = await requestApproval(db, {
      workspaceId: ws,
      workflowId: "listing.publish",
      action: "etsy.publish_listing",
      title: `PUBLISH listing publicly: ${l.title.slice(0, 60)}`,
      summary: `Makes the listing visible to Etsy buyers at ${fmt(l.priceCents)}. Etsy charges its listing fee.`,
      whatHappensNext: "Buyers can purchase immediately. New orders follow your order automation settings (default: approval before printing).",
      affectedAccount: account,
      expectedCostCents: 20,
      costIsEstimate: true,
      preview: { title: l.title, description: l.description, tags: l.tags, priceCents: l.priceCents, disclosures: l.disclosures },
      qa: { readiness: "complete", firstRelease: !l.firstPublishedAt },
      entityType: "listing",
      entityId: l.id,
      jobId: ctx.job.id,
      continuationWorkflowId: "listing.publish",
      continuationPayload: { listingId: l.id },
      dedupeKey: `listing:${l.id}:publish:${l.updatedAt.toISOString()}`,
      isTest: ctx.isTest,
    });
    await db.update(schema.listings).set({ state: "pending_publish" }).where(eq(schema.listings.id, l.id));
    return { status: "waiting_approval", approvalId: appr.id };
  }
  await withSideEffect(db, { workspaceId: ws, key: `etsy:listing:${l.id}:publish:${l.updatedAt.toISOString()}`, provider: "etsy", action: "updateListing(state=active)", sandbox: client.mode === "sandbox", jobId: ctx.job.id }, async () => ({
    response: await client.updateListing(shopId, l.etsyListingId!, { state: "active" }),
  }));
  await db.update(schema.listings).set({ state: "active", firstPublishedAt: l.firstPublishedAt ?? new Date(), updatedAt: new Date() }).where(eq(schema.listings.id, l.id));
  if (p.approvalId) await markApprovalExecuted(db, p.approvalId, true);
  await timeline(db, { workspaceId: ws, entityType: "listing", entityId: l.id, status: "active", message: `Published on Etsy${client.mode === "sandbox" ? " (sandbox — not really public)" : ""}`, level: "success" });
  return { status: "succeeded" };
}

/** Creates a local draft listing for an approved template, using its sample book's mockup as the first image. */
export async function createLocalListing(db: Db, ws: string, templateId: string) {
  const [template] = await db.select().from(schema.bookTemplates).where(and(eq(schema.bookTemplates.id, templateId), eq(schema.bookTemplates.workspaceId, ws)));
  if (!template) throw new Error("Template not found");
  const prefs = await getPreferences(db, ws);
  const { specForTemplate } = await import("./spec");
  const { spec } = await specForTemplate(db, template);
  const c = composeListing({ theme: template.theme as ThemeId, templateName: template.name, storyPages: template.pageCount, spec, settings: prefs.parsed, appName: prefs.appName, specIsSample: Object.values(spec.provenance).includes("sample") });
  const images = template.sampleBookId
    ? await db.select({ id: schema.assets.id }).from(schema.assets).where(and(eq(schema.assets.bookId, template.sampleBookId), eq(schema.assets.kind, "mockup"), isNull(schema.assets.deletedAt))).orderBy(desc(schema.assets.createdAt)).limit(1)
    : [];
  const [l] = await db
    .insert(schema.listings)
    .values({
      workspaceId: ws,
      templateId,
      title: c.title,
      description: c.description,
      tags: c.tags,
      materials: c.materials,
      priceCents: prefs.parsed.pricing.listPriceCents,
      whoMade: prefs.parsed.listing.whoMade,
      personalization: c.personalization,
      disclosures: c.disclosures,
      imageAssetIds: images.map((i) => i.id),
      isSample: template.isSample,
    })
    .returning();
  return l!;
}
