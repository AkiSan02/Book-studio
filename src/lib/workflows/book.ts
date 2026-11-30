import "../server-guard";
import crypto from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import type { JobContext, JobOutcome } from "../jobs/queue";
import { writeFromTemplate, structurePages, pageNeedsArt, type Manuscript, manuscriptSchema } from "../book/manuscript";
import { runStoryQa, type QaReport } from "../book/qa";
import { buildCharacterBible, illustrationPrompt, type CharacterBible } from "../book/bible";
import { geometry, layoutText } from "../book/layout";
import { buildPdf, renderMockup, renderPage, type RenderedPage } from "../book/render";
import { runPreflight, type PreflightReport } from "../book/preflight";
import { THEMES, isThemeId, type ThemeId } from "../book/themes";
import type { AgeRange, Pronouns } from "../book/personalization";
import { illustrationProvider, renderCharacterSheet } from "../providers/illustration";
import { AnthropicStoryProvider } from "../providers/story-ai";
import { readAsset, saveAsset } from "../assets";
import { evaluateAction } from "../automation/gate";
import { requestApproval } from "../automation/approvals";
import { releaseReservation, reserveBudget, settleReservation } from "../automation/budget";
import { BlockedError, PermanentError } from "../errors";
import { getPreferences } from "../settings";
import { timeline } from "../audit";
import { specForTemplate } from "./spec";
import { decOpt } from "../security/crypto";

export interface BookSubject {
  childFirstName: string;
  pronouns: Pronouns;
  ageRange: AgeRange;
  favorites: string | null;
  appearance: string | null;
  isSampleName: boolean;
}

export async function subjectForBook(db: Db, book: typeof schema.books.$inferSelect): Promise<BookSubject> {
  if (book.personalizationId) {
    const [p] = await db.select().from(schema.personalizations).where(eq(schema.personalizations.id, book.personalizationId));
    if (!p || p.status === "deleted") throw new PermanentError("Personalization data was deleted under the retention policy.");
    if (p.status !== "valid") throw new BlockedError("Personalization is not valid; resolve the customer clarification first.");
    const prefs = p.preferencesEnc ? (JSON.parse(decOpt(p.preferencesEnc)!) as { favorites?: string | null; appearance?: string | null }) : {};
    return { childFirstName: decOpt(p.childFirstNameEnc)!, pronouns: p.pronouns ?? "name_only", ageRange: p.ageRange ?? "3-5", favorites: prefs.favorites ?? null, appearance: prefs.appearance ?? null, isSampleName: false };
  }
  // Samples and proofs use a clearly fake placeholder name.
  return { childFirstName: "Sample", pronouns: "they", ageRange: "3-5", favorites: null, appearance: null, isSampleName: true };
}

const sceneKey = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

export interface GenerateResult {
  bookId: string;
  version: number;
  versionId: string;
  qa: QaReport;
  preflight: PreflightReport | null;
  aiCostCents: number;
  aiReservationKey: string | null;
}

/**
 * Full book pipeline, every stage a memoized job step (safe to retry/resume):
 * gate+budget → manuscript → QA → character bible → illustrations → render → preflight → mockup.
 */
export async function generateBook(ctx: JobContext, opts: { bookId: string; approvalId?: string | null; workflowId: string; orderId?: string; manuscriptOverride?: Manuscript | null }): Promise<GenerateResult | JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const [book] = await db.select().from(schema.books).where(and(eq(schema.books.id, opts.bookId), eq(schema.books.workspaceId, ws)));
  if (!book) throw new PermanentError("Book not found");
  const [template] = book.templateId ? await db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, book.templateId)) : [];
  if (!template) throw new PermanentError("Book template not found");
  if (!isThemeId(template.theme)) throw new PermanentError(`Unknown theme ${template.theme}`);
  const theme: ThemeId = template.theme;
  const prefs = await getPreferences(db, ws);
  const subject = await subjectForBook(db, book);
  const { spec } = await specForTemplate(db, template);
  const g = geometry(spec);
  const storyPages = template.pageCount;
  const manual = template.illustrationProvider === "manual";
  const useAiStory = template.storyProvider === "anthropic" && !opts.manuscriptOverride;
  const illProvider = manual ? null : illustrationProvider(template.illustrationProvider as "sample" | "openai" | "gemini");
  const layout = template.layoutStyle;
  const artPages = layout === "facing_text" ? storyPages + 2 : storyPages + 2; // covers + one art per story beat

  // ---- 1. paid-generation gate + budget reservation
  const ai = await ctx.step("ai_gate", async () => {
    let estimate = 0;
    const actions: ("ai.generate_story" | "ai.generate_illustrations")[] = [];
    if (useAiStory) {
      estimate += new AnthropicStoryProvider().estimateCostCents({ theme, childFirstName: subject.childFirstName, pronouns: subject.pronouns, ageRange: subject.ageRange, storyPageCount: storyPages, brandVoice: prefs.brandVoice, language: prefs.language });
      actions.push("ai.generate_story");
    }
    if (illProvider?.isPaid) {
      estimate += illProvider.estimateCostCents(artPages + 1);
      actions.push("ai.generate_illustrations");
    }
    if (actions.length === 0) return { needsApproval: false, estimate: 0, reservationKey: null as string | null, action: null as string | null };
    let needsApproval = false;
    const covering = opts.approvalId ? await coveringApproval(db, opts.approvalId, actions, book.id) : null;
    for (const a of covering ? [covering.action] : actions) {
      const d = await evaluateAction(db, { workspaceId: ws, workflowId: opts.workflowId, action: a, approvedApprovalId: covering?.id ?? null });
      if (d.decision === "paused") throw new BlockedError(d.reason);
      if (d.decision === "draft_only") throw new BlockedError("Draft mode: paid AI generation is skipped. Switch the template to the template writer / sample illustrator, or change the mode.");
      if (d.decision === "needs_approval") needsApproval = true;
    }
    return { needsApproval, estimate, reservationKey: `ai:${book.id}:${book.currentVersion + 1}`, action: actions[0]! };
  });
  if (ai.needsApproval) {
    const appr = await requestApproval(db, {
      workspaceId: ws,
      workflowId: opts.workflowId,
      action: ai.action as "ai.generate_story",
      title: `Paid AI generation for "${template.name}"${book.kind === "order" ? " (customer order)" : ""}`,
      summary: `Generate ${useAiStory ? "the story with Claude and " : ""}${illProvider?.isPaid ? `${artPages + 1} illustrations with ${illProvider.id}` : "illustrations locally"}.`,
      whatHappensNext: "The story and art are generated, checked by QA and preflight, and shown to you before anything is published or printed.",
      affectedAccount: [useAiStory ? "Anthropic API" : null, illProvider?.isPaid ? `${illProvider.id} API` : null].filter(Boolean).join(" + "),
      expectedCostCents: ai.estimate,
      costIsEstimate: true,
      preview: { template: template.name, theme, storyPages, provider: { story: template.storyProvider, illustration: template.illustrationProvider } },
      qa: {},
      entityType: "book",
      entityId: book.id,
      jobId: ctx.job.id,
      continuationWorkflowId: opts.workflowId,
      continuationPayload: { ...ctx.job.payload },
      dedupeKey: `ai:${book.id}:${book.currentVersion + 1}`,
      isTest: ctx.isTest,
    });
    return { status: "waiting_approval", approvalId: appr.id };
  }
  if (ai.reservationKey && ai.estimate > 0) {
    await ctx.step("ai_budget", () => reserveBudget(db, { workspaceId: ws, scope: "ai", amountCents: ai.estimate, reservationKey: ai.reservationKey!, orderId: opts.orderId, jobId: ctx.job.id, isTest: ctx.isTest, note: `AI generation for book ${book.id}` }).then((r) => r.reservationId));
  }

  // ---- 2. manuscript + version row
  const mv = await ctx.step("manuscript", async () => {
    let manuscript: Manuscript;
    let provider = "template";
    let usage: { inputTokens: number; outputTokens: number; model: string } | null = null;
    if (opts.manuscriptOverride) {
      manuscript = manuscriptSchema.parse(opts.manuscriptOverride);
      provider = "manual";
    } else if (useAiStory) {
      const p = new AnthropicStoryProvider();
      const r = await p.generate({ theme, childFirstName: subject.childFirstName, pronouns: subject.pronouns, ageRange: subject.ageRange, favorites: subject.favorites, storyPageCount: storyPages, brandVoice: prefs.brandVoice, language: prefs.language }, ctx.signal);
      manuscript = {
        title: r.story.title,
        premise: r.story.premise,
        synopsis: r.story.synopsis,
        dedication: r.story.dedication,
        backCoverCopy: r.story.backCoverCopy,
        pages: structurePages(r.story.storyPages, { title: r.story.title, dedication: r.story.dedication, backCoverCopy: r.story.backCoverCopy, endText: THEMES[theme].endText, name: subject.childFirstName }, layout),
      };
      provider = `anthropic:${r.model}`;
      usage = { ...r.usage, model: r.model };
    } else {
      manuscript = writeFromTemplate({ theme, childFirstName: subject.childFirstName, pronouns: subject.pronouns, ageRange: subject.ageRange, favorites: subject.favorites, storyPageCount: storyPages, brandVoice: prefs.brandVoice, language: prefs.language, layout });
    }
    const version = book.currentVersion + 1;
    const [v] = await db
      .insert(schema.bookVersions)
      .values({ bookId: book.id, version, manuscript: manuscript as unknown as Record<string, unknown>, storyProvider: provider })
      .onConflictDoUpdate({ target: [schema.bookVersions.bookId, schema.bookVersions.version], set: { manuscript: manuscript as unknown as Record<string, unknown>, storyProvider: provider } })
      .returning();
    for (const p of manuscript.pages) {
      await db
        .insert(schema.bookPages)
        .values({ bookVersionId: v!.id, pageNumber: p.pageNumber, kind: p.kind, text: p.text, sceneDescription: p.sceneDescription })
        .onConflictDoUpdate({ target: [schema.bookPages.bookVersionId, schema.bookPages.pageNumber], set: { kind: p.kind, text: p.text, sceneDescription: p.sceneDescription } });
    }
    await db.update(schema.books).set({ currentVersion: version, title: manuscript.title, status: "story_ready", updatedAt: new Date() }).where(eq(schema.books.id, book.id));
    return { versionId: v!.id, version, manuscript, usage };
  });
  const storyCost = mv.usage ? AnthropicStoryProvider.costCents(mv.usage.model, mv.usage) : 0;

  // ---- 3. QA
  const qa = await ctx.step("qa", async () => {
    const refs = await db.select({ t: schema.researchItems.referenceText }).from(schema.researchItems).where(eq(schema.researchItems.workspaceId, ws));
    const report = runStoryQa(mv.manuscript, {
      childFirstName: subject.childFirstName,
      pronouns: subject.pronouns,
      ageRange: subject.ageRange,
      expectedStoryPages: storyPages,
      referenceTexts: refs.map((r) => r.t).filter((t): t is string => Boolean(t)),
      allowedProperNouns: ["Cloud", "Queen", "Christmas", "Happy", "Birthday", "Kingdom"],
    });
    await db.update(schema.bookVersions).set({ qaReport: report as unknown as Record<string, unknown> }).where(eq(schema.bookVersions.id, mv.versionId));
    await timeline(db, { workspaceId: ws, entityType: "book", entityId: book.id, status: report.passed ? "qa_passed" : "qa_failed", message: `Story QA: ${report.errors.length} errors, ${report.warnings.length} warnings`, level: report.passed ? (report.warnings.length ? "warning" : "success") : "error" });
    return report;
  });
  if (!qa.passed) {
    await db.update(schema.books).set({ status: "draft", updatedAt: new Date() }).where(eq(schema.books.id, book.id));
    if (ai.reservationKey) await settleOrRelease(db, ws, ai.reservationKey, storyCost);
    throw new BlockedError(`Story QA failed: ${qa.errors.map((e) => e.message).join(" ")} Edit the manuscript in Books, then re-run.`, "qa_failed");
  }

  // ---- 4. character bible + reference sheet
  const bibleOut = await ctx.step("character_bible", async () => {
    const bible = buildCharacterBible({ theme, childName: subject.childFirstName, ageRange: subject.ageRange, appearance: subject.appearance, seedKey: book.id, styleNotes: template.styleNotes });
    let sheet: Buffer;
    let license = { source: "rendered", license: "Generated by Book Studio (owned by you)" } as { source: string; license?: string; licensor?: string; notes?: string };
    let src = { w: 1024, h: 1024 };
    if (illProvider?.isPaid) {
      const r = await illProvider.generate({ prompt: `${bible.styleBlock}. Character turnaround reference sheet on a plain white background: front, three-quarter and side views of ${bible.ageLook}; ${bible.appearance}; wearing ${bible.outfit}. Avoid: ${bible.negative}.`, scene: "character sheet", bible, widthPx: 1024, heightPx: 1024, pageNumber: 0, kind: "character_sheet", signal: ctx.signal });
      sheet = r.data;
      license = r.license;
      src = { w: r.sourceWidthPx, h: r.sourceHeightPx };
    } else {
      sheet = await renderCharacterSheet(bible);
    }
    const asset = await saveAsset(db, { workspaceId: ws, kind: "character_sheet", data: sheet, fileName: `character-sheet-v${mv.version}.png`, mime: "image/png", license, bookId: book.id, bookVersion: mv.version, orderId: opts.orderId, idempotencyKey: `sheet:${book.id}:${template.illustrationProvider}:${bible.seed}`, sourceWidthPx: src.w, sourceHeightPx: src.h, isSample: book.isSample });
    await db.update(schema.bookVersions).set({ characterBible: bible as unknown as Record<string, unknown> }).where(eq(schema.bookVersions.id, mv.versionId));
    return { bible, sheetAssetId: asset.id };
  });
  const bible: CharacterBible = bibleOut.bible;

  // ---- 5. illustrations (per page, memoized; unchanged scenes reuse earlier art)
  const pagesRows = await db.select().from(schema.bookPages).where(eq(schema.bookPages.bookVersionId, mv.versionId)).orderBy(schema.bookPages.pageNumber);
  const missing: number[] = [];
  const illustrationIds: Record<number, { assetId: string; srcW: number; srcH: number }> = {};
  let reference: Buffer | null = null;
  let lastArt: { assetId: string; srcW: number; srcH: number } | null = null;
  const deferred: number[] = [];
  for (const p of pagesRows) {
    if (!pageNeedsArt(p.kind, layout)) {
      // text-only pages reuse the nearest art as a faint background (no extra generation cost)
      if (lastArt) illustrationIds[p.pageNumber] = lastArt;
      else deferred.push(p.pageNumber);
      continue;
    }
    const key = `ill:${book.id}:${template.illustrationProvider}:p${p.pageNumber}:${sceneKey(p.sceneDescription + p.kind)}`;
    if (manual) {
      const [up] = await db
        .select()
        .from(schema.assets)
        .where(and(eq(schema.assets.workspaceId, ws), eq(schema.assets.bookId, book.id), eq(schema.assets.kind, "illustration"), eq(schema.assets.pageNumber, p.pageNumber), isNull(schema.assets.deletedAt)))
        .orderBy(schema.assets.createdAt);
      if (!up) missing.push(p.pageNumber);
      else illustrationIds[p.pageNumber] = lastArt = { assetId: up.id, srcW: up.sourceWidthPx ?? up.widthPx ?? 0, srcH: up.sourceHeightPx ?? up.heightPx ?? 0 };
      continue;
    }
    const out = await ctx.step(`illustrate:p${p.pageNumber}`, async () => {
      if (illProvider!.isPaid && !reference) reference = (await readAsset(db, ws, bibleOut.sheetAssetId)).data;
      const prompt = illustrationPrompt(bible, p.sceneDescription, { reserveTextArea: p.kind === "story" && layout === "text_panel", isCover: p.kind === "front_cover" });
      const r = await illProvider!.generate({ prompt, scene: p.sceneDescription, bible, widthPx: g.pageWPx, heightPx: g.pageHPx, pageNumber: p.pageNumber, kind: p.kind, reference, signal: ctx.signal });
      const a = await saveAsset(db, { workspaceId: ws, kind: "illustration", data: r.data, fileName: `illustration-p${p.pageNumber}.png`, mime: "image/png", license: r.license, bookId: book.id, bookVersion: mv.version, pageNumber: p.pageNumber, orderId: opts.orderId, idempotencyKey: key, sourceWidthPx: r.sourceWidthPx, sourceHeightPx: r.sourceHeightPx, isSample: book.isSample });
      await db.update(schema.bookPages).set({ illustrationPrompt: prompt, illustrationAssetId: a.id }).where(eq(schema.bookPages.id, p.id));
      return { assetId: a.id, srcW: r.sourceWidthPx, srcH: r.sourceHeightPx, costCents: r.costCents };
    });
    illustrationIds[p.pageNumber] = lastArt = out;
  }
  const firstArt = Object.values(illustrationIds)[0];
  for (const n of deferred) if (firstArt) illustrationIds[n] = firstArt;
  if (missing.length) {
    await db.update(schema.books).set({ status: "story_ready", updatedAt: new Date() }).where(eq(schema.books.id, book.id));
    throw new BlockedError(`Waiting for manual illustrations on pages ${missing.join(", ")}. Upload them in Books → Illustrations, then resume.`, "awaiting_manual_art");
  }
  await db.update(schema.books).set({ status: "illustrated", updatedAt: new Date() }).where(eq(schema.books.id, book.id));
  if (ai.reservationKey) {
    const illCost = illProvider?.isPaid ? illProvider.estimateCostCents(artPages + 1) : 0;
    await settleReservation(db, ws, ai.reservationKey, { amountCents: storyCost + illCost, status: "estimated", source: "provider_usage" });
  }

  // ---- 6. render pages + PDF (assets are idempotent per version/page)
  const rendered = await ctx.step("render", async () => {
    const out: { pageNumber: number; assetId: string }[] = [];
    const renderedPages: (RenderedPage & { sourceWidthPx: number; sourceHeightPx: number })[] = [];
    for (const p of pagesRows) {
      const ill = illustrationIds[p.pageNumber]!;
      const { data } = await readAsset(db, ws, ill.assetId);
      const rp = await renderPage({ pageNumber: p.pageNumber, kind: p.kind, text: p.text, illustration: data }, spec, template.layoutStyle);
      const a = await saveAsset(db, { workspaceId: ws, kind: "page_image", data: rp.image, fileName: `page-${String(p.pageNumber).padStart(2, "0")}.${rp.mime === "image/png" ? "png" : "jpg"}`, mime: rp.mime, license: { source: "rendered", license: "Rendered by Book Studio from your assets" }, bookId: book.id, bookVersion: mv.version, pageNumber: p.pageNumber, orderId: opts.orderId, idempotencyKey: `page:${book.id}:v${mv.version}:p${p.pageNumber}`, sourceWidthPx: ill.srcW, sourceHeightPx: ill.srcH, version: mv.version, isSample: book.isSample });
      await db.update(schema.bookPages).set({ renderedAssetId: a.id, layout: { sizePt: rp.text.sizePt, lines: rp.text.lines.length, overflow: rp.text.overflow } }).where(eq(schema.bookPages.id, p.id));
      out.push({ pageNumber: p.pageNumber, assetId: a.id });
      renderedPages.push({ ...rp, sourceWidthPx: ill.srcW, sourceHeightPx: ill.srcH });
    }
    const pdf = await buildPdf(renderedPages, spec, { title: mv.manuscript.title, author: prefs.appName });
    const pdfAsset = await saveAsset(db, { workspaceId: ws, kind: "print_pdf", data: pdf, fileName: `${book.kind}-${book.id.slice(0, 8)}-v${mv.version}.pdf`, mime: "application/pdf", license: { source: "rendered", license: "Rendered by Book Studio" }, bookId: book.id, bookVersion: mv.version, orderId: opts.orderId, idempotencyKey: `pdf:${book.id}:v${mv.version}`, version: mv.version, isSample: book.isSample });
    await db.update(schema.bookVersions).set({ printPdfAssetId: pdfAsset.id }).where(eq(schema.bookVersions.id, mv.versionId));
    await db.update(schema.books).set({ status: "rendered", updatedAt: new Date() }).where(eq(schema.books.id, book.id));
    return { pages: out, pdfAssetId: pdfAsset.id };
  });

  // ---- 7. preflight
  const preflight = await ctx.step("preflight", async () => {
    const pages = [];
    for (const r of rendered.pages) {
      const { data, asset } = await readAsset(db, ws, r.assetId);
      const row = pagesRows.find((p) => p.pageNumber === r.pageNumber)!;
      const layout = layoutText(row.kind, row.text, g, template.layoutStyle);
      pages.push({ pageNumber: r.pageNumber, kind: row.kind, image: data, text: layout, sourceWidthPx: asset.sourceWidthPx ?? 0, sourceHeightPx: asset.sourceHeightPx ?? 0 });
    }
    const pdf = (await readAsset(db, ws, rendered.pdfAssetId)).data;
    const report = await runPreflight({ spec, pages, pdf, minEffectiveDpi: prefs.parsed.production.minEffectiveDpi, allowUpscaledArt: prefs.parsed.production.allowUpscaledArt, maxUpscaleFactor: prefs.parsed.production.maxUpscaleFactor, maxPdfBytes: prefs.parsed.production.maxPdfBytes });
    await db.update(schema.bookVersions).set({ preflightReport: report as unknown as Record<string, unknown> }).where(eq(schema.bookVersions.id, mv.versionId));
    await db.update(schema.books).set({ status: report.passed ? "ready" : "preflight_failed", updatedAt: new Date() }).where(eq(schema.books.id, book.id));
    await timeline(db, { workspaceId: ws, entityType: "book", entityId: book.id, status: report.passed ? "preflight_passed" : "preflight_failed", message: `Preflight: ${report.checks.filter((c) => c.status === "fail").length} failed, ${report.checks.filter((c) => c.status === "warn").length} warnings`, level: report.passed ? "success" : "error" });
    return report;
  });

  // ---- 8. listing mockup (samples only)
  if (book.kind === "sample") {
    await ctx.step("mockup", async () => {
      const cover = await readAsset(db, ws, rendered.pages[0]!.assetId);
      const m = await renderMockup(cover.data);
      const a = await saveAsset(db, { workspaceId: ws, kind: "mockup", data: m, fileName: "listing-preview.jpg", mime: "image/jpeg", license: { source: "rendered", license: "Digital preview generated from your book; labeled as illustrative" }, bookId: book.id, bookVersion: mv.version, idempotencyKey: `mockup:${book.id}:v${mv.version}`, isSample: book.isSample });
      return a.id;
    });
  }

  return { bookId: book.id, version: mv.version, versionId: mv.versionId, qa, preflight, aiCostCents: storyCost, aiReservationKey: ai.reservationKey };
}

/** One approval covers all paid AI actions of the same book. */
async function coveringApproval(db: Db, id: string, actions: string[], bookId: string) {
  const [a] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
  if (!a || a.entityType !== "book" || a.entityId !== bookId || !actions.includes(a.action)) return null;
  return { id: a.id, action: a.action as "ai.generate_story" | "ai.generate_illustrations" };
}

async function settleOrRelease(db: Db, ws: string, key: string, cents: number) {
  if (cents > 0) await settleReservation(db, ws, key, { amountCents: cents, status: "estimated", source: "provider_usage" });
  else await releaseReservation(db, ws, key);
}

export function isOutcome(x: unknown): x is JobOutcome {
  return typeof x === "object" && x !== null && "status" in x && ["succeeded", "waiting_approval", "blocked"].includes((x as { status: string }).status);
}
