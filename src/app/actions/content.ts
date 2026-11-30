"use server";

import { revalidatePath } from "next/cache";
import { and, desc, eq } from "drizzle-orm";
import sharp from "sharp";
import { schema } from "@/lib/db/client";
import { requireRole } from "@/lib/auth";
import { run, str, int, cents } from "@/lib/action";
import { enqueue } from "@/lib/jobs/queue";
import { runJobNow } from "@/lib/jobs/worker";
import { audit } from "@/lib/audit";
import { isThemeId, THEMES } from "@/lib/book/themes";
import { manuscriptSchema, type Manuscript } from "@/lib/book/manuscript";
import { saveAsset } from "@/lib/assets";
import { MAX_UPLOAD_BYTES, cleanText, safeFileName, sniffImageMime } from "@/lib/security/validate";
import { createLocalListing, composeListing } from "@/lib/workflows/listings";
import { importResearchCsv, scoreOpportunity, type CriteriaKey } from "@/lib/workflows/research";
import { specForTemplate, storyPagesForSpec } from "@/lib/workflows/spec";
import { configuredProviders } from "@/lib/config/env";

// ---------------------------------------------------------------- templates & books
export async function createTemplateAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const theme = str(fd, "theme");
    if (!isThemeId(theme)) throw new Error("Choose a theme");
    const printerProductId = str(fd, "printerProductId", 60) || null;
    let pageCount = int(fd, "pageCount") ?? 9;
    const layoutStyle = str(fd, "layoutStyle") === "facing_text" ? "facing_text" : "text_panel";
    if (printerProductId) {
      const [p] = await u.db.select().from(schema.printerProducts).where(and(eq(schema.printerProducts.id, printerProductId), eq(schema.printerProducts.workspaceId, u.workspaceId)));
      if (!p) throw new Error("Printer product not found");
      if (p.spec.placeholders.length) pageCount = storyPagesForSpec(p.spec, layoutStyle);
    }
    if (pageCount < 2 || pageCount > THEMES[theme].beats.length) throw new Error(`This theme supports 2–${THEMES[theme].beats.length} story pages (the selected printer product needs ${pageCount}).`);
    const story = str(fd, "storyProvider") as "template" | "anthropic" | "manual";
    const ill = str(fd, "illustrationProvider") as "sample" | "openai" | "gemini" | "manual";
    const cp = configuredProviders();
    if (story === "anthropic" && !cp.anthropic) throw new Error("ANTHROPIC_API_KEY is not configured.");
    if (ill === "openai" && !cp.openai) throw new Error("OPENAI_API_KEY is not configured.");
    if (ill === "gemini" && !cp.gemini) throw new Error("GEMINI_API_KEY is not configured.");
    const [t] = await u.db
      .insert(schema.bookTemplates)
      .values({
        workspaceId: u.workspaceId,
        name: cleanText(str(fd, "name", 80), 80) || THEMES[theme].label,
        theme,
        pageCount,
        printerProductId,
        storyProvider: ["template", "anthropic"].includes(story) ? story : "template",
        illustrationProvider: ["sample", "openai", "gemini", "manual"].includes(ill) ? ill : "sample",
        layoutStyle,
        styleNotes: cleanText(str(fd, "styleNotes", 300), 300),
      })
      .returning();
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "template.created", entityType: "template", entityId: t!.id });
    revalidatePath("/workspace/books");
    return "Template created. Generate a sample book to proof it.";
  });
}

export async function generateSampleAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const templateId = str(fd, "templateId", 60);
    const [t] = await u.db.select().from(schema.bookTemplates).where(and(eq(schema.bookTemplates.id, templateId), eq(schema.bookTemplates.workspaceId, u.workspaceId)));
    if (!t) throw new Error("Template not found");
    const [b] = await u.db.insert(schema.books).values({ workspaceId: u.workspaceId, templateId: t.id, kind: "sample", isSample: true, title: `Sample: ${t.name}` }).returning();
    await u.db.update(schema.bookTemplates).set({ sampleBookId: b!.id }).where(eq(schema.bookTemplates.id, t.id));
    const { job } = await enqueue(u.db, { workspaceId: u.workspaceId, workflowId: "book.generate", idempotencyKey: `book:${b!.id}:v1`, payload: { bookId: b!.id }, concurrencyKey: `book:${b!.id}`, entityType: "book", entityId: b!.id, createdBy: u.userId });
    const done = await runJobNow(u.db, job.id);
    revalidatePath("/workspace/books");
    return done?.status === "succeeded" ? "Sample book generated." : `Generation status: ${done?.status ?? "queued"}${done?.lastError ? ` — ${done.lastError}` : ""}`;
  });
}

export async function approveTemplateAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const [t] = await u.db.select().from(schema.bookTemplates).where(and(eq(schema.bookTemplates.id, str(fd, "templateId", 60)), eq(schema.bookTemplates.workspaceId, u.workspaceId)));
    if (!t) throw new Error("Template not found");
    if (!t.sampleBookId) throw new Error("Generate and review a sample book first.");
    const [v] = await u.db.select().from(schema.bookVersions).where(eq(schema.bookVersions.bookId, t.sampleBookId)).orderBy(desc(schema.bookVersions.version)).limit(1);
    const qa = v?.qaReport as { passed?: boolean } | null;
    const pf = v?.preflightReport as { passed?: boolean } | null;
    if (!qa?.passed || !pf?.passed) throw new Error("The sample must pass story QA and preflight before approval.");
    await u.db.update(schema.bookTemplates).set({ status: "approved", approvedAt: new Date(), approvedBy: u.userId, version: t.version + (t.status === "approved" ? 0 : 0), updatedAt: new Date() }).where(eq(schema.bookTemplates.id, t.id));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "template.approved", entityType: "template", entityId: t.id, data: { sampleVersion: v?.version } });
    revalidatePath("/workspace/books");
    return "Template approved for listing.";
  });
}

/** Human edit of the manuscript → new version (re-runs QA, render and preflight; unchanged art is reused). */
export async function editManuscriptAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const bookId = str(fd, "bookId", 60);
    const [book] = await u.db.select().from(schema.books).where(and(eq(schema.books.id, bookId), eq(schema.books.workspaceId, u.workspaceId)));
    if (!book) throw new Error("Book not found");
    const [v] = await u.db.select().from(schema.bookVersions).where(eq(schema.bookVersions.bookId, book.id)).orderBy(desc(schema.bookVersions.version)).limit(1);
    if (!v) throw new Error("No version to edit");
    const m = v.manuscript as unknown as Manuscript;
    const pages = m.pages.map((p) => ({ ...p, text: fd.has(`page_${p.pageNumber}`) ? cleanText(str(fd, `page_${p.pageNumber}`, 2000), 2000) : p.text }));
    const edited = manuscriptSchema.parse({ ...m, title: cleanText(str(fd, "title", 80), 80) || m.title, pages });
    edited.pages[0]!.text = edited.title;
    const { job } = await enqueue(u.db, { workspaceId: u.workspaceId, workflowId: "book.generate", idempotencyKey: `book:${book.id}:edit:${Date.now()}`, payload: { bookId: book.id, manuscript: edited }, concurrencyKey: `book:${book.id}`, entityType: "book", entityId: book.id, createdBy: u.userId, isTest: book.isSample });
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "manuscript.edited", entityType: "book", entityId: book.id });
    const done = await runJobNow(u.db, job.id);
    revalidatePath(`/workspace/books/${book.id}`);
    return `New version: ${done?.status ?? "queued"}${done?.lastError ? ` — ${done.lastError}` : ""}`;
  });
}

/** Manual illustration import (Midjourney, Canva, a human artist…). Requires license/source notes. */
export async function uploadIllustrationAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const bookId = str(fd, "bookId", 60);
    const page = int(fd, "pageNumber");
    const file = fd.get("file");
    const licensor = cleanText(str(fd, "licensor", 120), 120);
    const license = cleanText(str(fd, "license", 300), 300);
    if (!(file instanceof File) || file.size === 0) throw new Error("Choose an image file");
    if (file.size > MAX_UPLOAD_BYTES) throw new Error("File is larger than 25 MB");
    if (!licensor || !license) throw new Error("Record where the art came from and your license to use it.");
    const [book] = await u.db.select().from(schema.books).where(and(eq(schema.books.id, bookId), eq(schema.books.workspaceId, u.workspaceId)));
    if (!book || page == null) throw new Error("Book/page not found");
    const buf = Buffer.from(await file.arrayBuffer());
    const mime = sniffImageMime(buf);
    if (!mime) throw new Error("Only PNG, JPEG or WebP images are accepted");
    const png = await sharp(buf, { limitInputPixels: 100_000_000 }).rotate().png().toBuffer();
    const meta = await sharp(png).metadata();
    await saveAsset(u.db, { workspaceId: u.workspaceId, kind: "illustration", data: png, fileName: safeFileName(file.name || `page-${page}.png`), mime: "image/png", license: { source: "manual_upload", licensor, license, notes: cleanText(str(fd, "notes", 500), 500) }, bookId: book.id, pageNumber: page, orderId: book.orderId ?? undefined, sourceWidthPx: meta.width, sourceHeightPx: meta.height, isSample: book.isSample });
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "illustration.uploaded", entityType: "book", entityId: book.id, data: { page, licensor } });
    revalidatePath(`/workspace/books/${book.id}`);
    return `Uploaded page ${page} (${meta.width}×${meta.height}px).`;
  });
}

// ---------------------------------------------------------------- listings
export async function createListingAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const [t] = await u.db.select().from(schema.bookTemplates).where(and(eq(schema.bookTemplates.id, str(fd, "templateId", 60)), eq(schema.bookTemplates.workspaceId, u.workspaceId)));
    if (!t) throw new Error("Template not found");
    if (t.status !== "approved") throw new Error("Approve the template first (its sample must pass QA and preflight).");
    const l = await createLocalListing(u.db, u.workspaceId, t.id);
    revalidatePath("/workspace/listings");
    return `Local draft listing created (${l.id.slice(0, 8)}). Complete the Etsy fields, then sync.`;
  });
}

export async function updateListingAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const id = str(fd, "listingId", 60);
    const [l] = await u.db.select().from(schema.listings).where(and(eq(schema.listings.id, id), eq(schema.listings.workspaceId, u.workspaceId)));
    if (!l) throw new Error("Listing not found");
    const tags = str(fd, "tags", 600).split(",").map((t) => cleanText(t, 20).toLowerCase()).filter(Boolean);
    if (tags.length > 13) throw new Error("Etsy allows at most 13 tags");
    const title = cleanText(str(fd, "title", 140), 140);
    const description = cleanText(str(fd, "description", 20000), 20000);
    if (!description.includes(l.disclosures.ai ?? "")) throw new Error("The AI disclosure must stay in the description.");
    if (!description.includes(l.disclosures.productionPartner ?? "")) throw new Error("The production partner disclosure must stay in the description.");
    if (/\b(hand[- ]?made by me|hand[- ]?painted|hand[- ]?drawn|handmade)\b/i.test(description + title)) throw new Error("Don't describe AI-assisted, partner-printed books as handmade/hand-drawn.");
    const priceCents = cents(fd, "price") ?? l.priceCents;
    if (priceCents < 100) throw new Error("Price must be at least $1.00");
    await u.db
      .update(schema.listings)
      .set({
        title,
        description,
        tags,
        priceCents,
        taxonomyId: int(fd, "taxonomyId"),
        shippingProfileId: str(fd, "shippingProfileId", 30) || null,
        returnPolicyId: str(fd, "returnPolicyId", 30) || null,
        readinessStateId: str(fd, "readinessStateId", 30) || null,
        productionPartnerIds: str(fd, "productionPartnerIds", 200).split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)),
        updatedAt: new Date(),
      })
      .where(eq(schema.listings.id, l.id));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "listing.updated", entityType: "listing", entityId: l.id });
    revalidatePath(`/workspace/listings/${l.id}`);
    return "Listing saved locally (not yet sent to Etsy).";
  });
}

export async function regenerateListingCopyAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const [l] = await u.db.select().from(schema.listings).where(and(eq(schema.listings.id, str(fd, "listingId", 60)), eq(schema.listings.workspaceId, u.workspaceId)));
    if (!l?.templateId) throw new Error("Listing not found");
    const [t] = await u.db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, l.templateId));
    const [p] = await u.db.select().from(schema.preferences).where(eq(schema.preferences.workspaceId, u.workspaceId));
    const { parseSettings } = await import("@/lib/settings");
    const { spec } = await specForTemplate(u.db, t!);
    const c = composeListing({ theme: t!.theme as "fairy_tale", templateName: t!.name, storyPages: t!.pageCount, spec, settings: parseSettings(p?.settings), appName: p?.appName ?? "Book Studio", specIsSample: Object.values(spec.provenance).includes("sample") });
    await u.db.update(schema.listings).set({ title: c.title, description: c.description, tags: c.tags, disclosures: c.disclosures, personalization: c.personalization, updatedAt: new Date() }).where(eq(schema.listings.id, l.id));
    revalidatePath(`/workspace/listings/${l.id}`);
    return "Listing copy regenerated from current settings.";
  });
}

export async function syncListingAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const id = str(fd, "listingId", 60);
    const [l] = await u.db.select().from(schema.listings).where(and(eq(schema.listings.id, id), eq(schema.listings.workspaceId, u.workspaceId)));
    if (!l) throw new Error("Listing not found");
    const { job } = await enqueue(u.db, { workspaceId: u.workspaceId, workflowId: "listing.sync_draft", idempotencyKey: `listing:${id}:sync:${l.updatedAt.toISOString()}`, payload: { listingId: id }, concurrencyKey: `etsy:${u.workspaceId}`, entityType: "listing", entityId: id, createdBy: u.userId });
    const done = await runJobNow(u.db, job.id);
    revalidatePath(`/workspace/listings/${id}`);
    return done?.status === "waiting_approval" ? "Preview sent to the Approvals inbox." : `Status: ${done?.status ?? job.status}${done?.lastError ? ` — ${done.lastError}` : ""}`;
  });
}

export async function publishListingAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const id = str(fd, "listingId", 60);
    const [l] = await u.db.select().from(schema.listings).where(and(eq(schema.listings.id, id), eq(schema.listings.workspaceId, u.workspaceId)));
    if (!l) throw new Error("Listing not found");
    const { job } = await enqueue(u.db, { workspaceId: u.workspaceId, workflowId: "listing.publish", idempotencyKey: `listing:${id}:publish:${l.updatedAt.toISOString()}`, payload: { listingId: id }, entityType: "listing", entityId: id, createdBy: u.userId });
    const done = await runJobNow(u.db, job.id);
    revalidatePath(`/workspace/listings/${id}`);
    return done?.status === "waiting_approval" ? "Publishing request sent to the Approvals inbox." : `Status: ${done?.status}${done?.lastError ? ` — ${done.lastError}` : ""}`;
  });
}

// ---------------------------------------------------------------- research
export async function researchSearchAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const kw = cleanText(str(fd, "keywords", 100), 100);
    if (kw.length < 3) throw new Error("Enter at least 3 characters");
    const hour = new Date().toISOString().slice(0, 13);
    const { job } = await enqueue(u.db, { workspaceId: u.workspaceId, workflowId: "research.etsy_search", idempotencyKey: `research:${kw.toLowerCase()}:${hour}`, payload: { keywords: kw }, concurrencyKey: `etsy:${u.workspaceId}`, createdBy: u.userId });
    const done = await runJobNow(u.db, job.id);
    revalidatePath("/workspace/research");
    const r = (done?.result ?? job.result ?? {}) as { stored?: number; sandbox?: boolean };
    return `${r.stored ?? 0} listings stored${r.sandbox ? " (SANDBOX sample results — connect Etsy for real data)" : ""}.`;
  });
}

export async function importResearchAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const file = fd.get("file");
    if (!(file instanceof File) || file.size === 0) throw new Error("Choose a CSV file");
    if (file.size > 2_000_000) throw new Error("CSV larger than 2 MB");
    const n = await importResearchCsv(u.db, u.workspaceId, await file.text());
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "research.imported", data: { rows: n } });
    revalidatePath("/workspace/research");
    return `${n} rows imported (estimate columns are labeled as estimates).`;
  });
}

export async function createOpportunityAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const keys: CriteriaKey[] = ["demand", "competition", "margin", "seasonality", "personalizationComplexity", "originalWork"];
    const criteria = Object.fromEntries(keys.map((k) => [k, Number(str(fd, k)) || 0]));
    const s = scoreOpportunity(criteria);
    await u.db.insert(schema.opportunities).values({ workspaceId: u.workspaceId, title: cleanText(str(fd, "title", 120), 120) || "Untitled idea", concept: cleanText(str(fd, "concept", 500), 500), differentiatedAngle: cleanText(str(fd, "angle", 500), 500), criteria: s.criteria, totalScore: s.total });
    revalidatePath("/workspace/research");
    return `Scored ${s.total}/100.`;
  });
}
