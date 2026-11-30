import { describe, it, expect } from "vitest";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { writeFromTemplate } from "@/lib/book/manuscript";
import { buildCharacterBible, illustrationPrompt } from "@/lib/book/bible";
import { geometry, layoutText } from "@/lib/book/layout";
import { buildPdf, renderPage } from "@/lib/book/render";
import { runPreflight } from "@/lib/book/preflight";
import { SampleIllustrator } from "@/lib/providers/illustration";
import { SAMPLE_SPEC, storyPagesForSpec, specFromCatalog } from "@/lib/workflows/spec";
import { calculateMargin } from "@/lib/commerce/margin";
import { settingsSchema } from "@/lib/settings";
import { composeListing } from "@/lib/workflows/listings";
import { parseCsv, scoreOpportunity } from "@/lib/workflows/research";
import type { PrinterSpec } from "@/lib/db/schema";

async function renderSample(spec: PrinterSpec, override?: (n: number) => Buffer | null) {
  const n = storyPagesForSpec(spec);
  const m = writeFromTemplate({ theme: "fairy_tale", childFirstName: "Sample", pronouns: "they", ageRange: "3-5", storyPageCount: n, brandVoice: "", language: "en" });
  const bible = buildCharacterBible({ theme: "fairy_tale", childName: "Sample", ageRange: "3-5", seedKey: "t" });
  const g = geometry(spec);
  const ill = new SampleIllustrator();
  const pages = [];
  for (const p of m.pages) {
    const art = override?.(p.pageNumber) ?? (await ill.generate({ prompt: illustrationPrompt(bible, p.sceneDescription, { reserveTextArea: true }), scene: p.sceneDescription, bible, widthPx: g.pageWPx, heightPx: g.pageHPx, pageNumber: p.pageNumber, kind: p.kind })).data;
    const meta = await sharp(art).metadata();
    const r = await renderPage({ pageNumber: p.pageNumber, kind: p.kind, text: p.text, illustration: art }, spec, "text_panel");
    pages.push({ ...r, sourceWidthPx: meta.width!, sourceHeightPx: meta.height! });
  }
  const pdf = await buildPdf(pages, spec, { title: m.title, author: "Test" });
  return { m, pages, pdf };
}

describe("square book rendering + preflight (SAMPLE spec)", () => {
  it("renders a complete book whose dimensions, resolution, bleed, safe area, fonts, page count and PDF pass preflight", async () => {
    const { pages, pdf } = await renderSample(SAMPLE_SPEC);
    const g = geometry(SAMPLE_SPEC);
    expect(pages).toHaveLength(SAMPLE_SPEC.placeholders.length);
    for (const p of pages) {
      const meta = await sharp(p.image).metadata();
      expect([meta.width, meta.height]).toEqual([g.pageWPx, g.pageHPx]);
      expect(meta.density).toBe(300);
    }
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBe(pages.length);
    expect(doc.getPage(0).getTrimBox().width).toBeCloseTo(SAMPLE_SPEC.trimWidthIn * 72, 1);
    const r = await runPreflight({ spec: SAMPLE_SPEC, pages, pdf, minEffectiveDpi: 300, allowUpscaledArt: false, maxUpscaleFactor: 2, maxPdfBytes: 300e6 });
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(r.passed).toBe(true);
    for (const id of ["page_count", "page_size", "resolution", "images_present", "text_fit", "safe_area", "pdf_integrity", "pdf_boxes", "fonts", "placeholders"]) expect(byId[id], id).toBe("pass");
    expect(byId.spec_confirmed).toBe("warn"); // SAMPLE spec is never treated as a confirmed printer spec
    expect(r.productionReady).toBe(false);
  }, 120_000);

  it("fails preflight for low-resolution art and unconfirmed specs", async () => {
    const low = await sharp({ create: { width: 600, height: 600, channels: 3, background: "#88aaff" } }).png().toBuffer();
    const spec: PrinterSpec = { ...SAMPLE_SPEC, provenance: { ...SAMPLE_SPEC.provenance, bleedIn: "assumed" } };
    const { pages, pdf } = await renderSample(spec, (n) => (n === 5 ? low : null));
    const r = await runPreflight({ spec, pages, pdf, minEffectiveDpi: 300, allowUpscaledArt: false, maxUpscaleFactor: 2, maxPdfBytes: 300e6 });
    expect(r.passed).toBe(false);
    expect(r.checks.find((c) => c.id === "resolution")!.status).toBe("fail");
    expect(r.checks.find((c) => c.id === "spec_confirmed")!.status).toBe("fail");
  }, 120_000);

  it("detects text that cannot fit (no clipped text)", () => {
    const g = geometry(SAMPLE_SPEC);
    const b = layoutText("story", "word ".repeat(400), g, "text_panel");
    expect(b.overflow).toBe(true);
    const ok = layoutText("story", "A short line.", g, "text_panel");
    expect(ok.overflow).toBe(false);
    expect(ok.bbox.x).toBeGreaterThanOrEqual(g.safeRect.x);
  });

  it("derives a spec from live catalog placeholders but marks trim/bleed/dpi as assumed", () => {
    const spec = specFromCatalog({ id: 1, title: "x", options: {}, placeholders: [{ position: "back_cover", width: 2475, height: 2475 }, { position: "page_2", width: 2475, height: 2475 }, { position: "front_cover", width: 2475, height: 2475 }, { position: "page_1", width: 2475, height: 2475 }] }, { sandbox: false });
    expect(spec.placeholders.map((p) => p.position)).toEqual(["front_cover", "page_1", "page_2", "back_cover"]);
    expect(spec.provenance.bleedIn).toBe("assumed");
    expect(spec.provenance.placeholders).toBe("provider");
  });
});

describe("margin", () => {
  const pricing = settingsSchema.parse({}).pricing;
  it("separates assumptions from actual/live costs", () => {
    const r = calculateMargin({ priceCents: 3999, buyerShippingCents: 0, productCost: { cents: 1250, basis: "sample" }, shippingCost: { cents: 499, basis: "sample" }, pricing });
    // fees: 20 + 260 (6.5%) + 120+25 (3% + 25c)
    expect(r.costsCents).toBe(20 + 260 + 145 + 1250 + 499);
    expect(r.netCents).toBe(3999 - r.costsCents);
    expect(r.lines.filter((l) => l.basis === "assumption").length).toBeGreaterThan(0);
    expect(r.assumptionsUsed.join(" ")).toMatch(/SAMPLE costs/);
  });
  it("uses actual Etsy fees when known", () => {
    const r = calculateMargin({ priceCents: 3999, buyerShippingCents: 0, productCost: { cents: 1250, basis: "live_catalog" }, shippingCost: { cents: 499, basis: "live_catalog" }, actualEtsyFeesCents: 400, pricing });
    expect(r.lines.find((l) => l.basis === "actual")!.amountCents).toBe(-400);
    expect(r.netCents).toBe(3999 - 400 - 1749);
  });
});

describe("listing copy", () => {
  it("includes what the buyer gets, personalization limits, timelines, returns, AI and production-partner disclosures", () => {
    const settings = settingsSchema.parse({});
    const c = composeListing({ theme: "bedtime", templateName: "Goodnight", storyPages: 9, spec: SAMPLE_SPEC, settings, appName: "Book Studio", specIsSample: true });
    expect(c.title.length).toBeLessThanOrEqual(140);
    expect(c.tags.length).toBeLessThanOrEqual(13);
    expect(c.tags.every((t) => t.length <= 20)).toBe(true);
    for (const s of ["WHAT YOU RECEIVE", "PERSONALIZATION", "PRODUCTION & SHIPPING", "AI DISCLOSURE", "RETURNS", settings.listing.aiDisclosure, settings.listing.productionPartnerDisclosure]) expect(c.description).toContain(s);
    expect(c.description).not.toMatch(/handmade/i);
    expect(c.description).toContain("never need a last name, birth date or photo");
  });
});

describe("research", () => {
  it("scores opportunities and parses quoted CSV", () => {
    expect(scoreOpportunity({ demand: 10, competition: 10, margin: 10, seasonality: 10, personalizationComplexity: 10, originalWork: 10 }).total).toBe(100);
    expect(parseCsv('title,price\n"A, quoted ""title""",12.5\n')).toEqual([["title", "price"], ['A, quoted "title"', "12.5"]]);
  });
});
