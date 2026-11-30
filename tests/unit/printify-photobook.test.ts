import { describe, it, expect } from "vitest";
import sharp from "sharp";
import { writeFromTemplate } from "@/lib/book/manuscript";
import { runStoryQa } from "@/lib/book/qa";
import { buildCharacterBible } from "@/lib/book/bible";
import { geometry } from "@/lib/book/layout";
import { buildPdf, composeCoverWrap, renderPage } from "@/lib/book/render";
import { runPreflight } from "@/lib/book/preflight";
import { SampleIllustrator } from "@/lib/providers/illustration";
import { mapToPrintAreas, specFromCatalog, storyPagesForSpec } from "@/lib/workflows/spec";

/** Placeholder layout returned by Printify's live catalog for "Softcover Photo Book" 8x8 (blueprint 2733, provider 99), 2026-11-29. */
const variant = {
  id: 149011,
  title: "8'' x 8'' / Matte",
  options: {},
  placeholders: [{ position: "cover", width: 4790, height: 2400 }, ...Array.from({ length: 20 }, (_, i) => ({ position: `page_${i + 1}`, width: 2400, height: 2400 }))],
};

describe("Printify softcover photo book (cover wrap + 20 interior pages)", () => {
  const spec = specFromCatalog(variant, { sandbox: false });

  it("derives a cover wrap and the art/text spread structure from the catalog", () => {
    expect(spec.coverWrap).toEqual({ position: "cover", widthPx: 4790, heightPx: 2400 });
    expect(spec.minPages).toBe(20);
    expect(storyPagesForSpec(spec, "facing_text")).toBe(8);
    expect(storyPagesForSpec(spec, "text_panel")).toBe(17);
    const m = writeFromTemplate({ theme: "bedtime", childFirstName: "Leo", pronouns: "he", ageRange: "1-3", storyPageCount: 8, brandVoice: "", language: "en", layout: "facing_text" });
    expect(m.pages).toHaveLength(22);
    expect(m.pages.filter((p) => p.kind === "illustration")).toHaveLength(8);
    expect(m.pages.filter((p) => p.kind === "illustration").every((p) => p.text === "")).toBe(true);
    expect(runStoryQa(m, { childFirstName: "Leo", pronouns: "he", ageRange: "1-3", expectedStoryPages: 8 }).errors).toEqual([]);
    const map = mapToPrintAreas(spec, m.pages);
    expect(map.ok).toBe(true);
    if (map.ok) {
      expect(map.areas).toHaveLength(21);
      expect(map.areas[0]).toMatchObject({ position: "cover", wrap: true, pageNumbers: [22, 1] });
      expect(map.areas[1]).toMatchObject({ position: "page_1", pageNumbers: [2] });
      expect(map.areas[20]).toMatchObject({ position: "page_20", pageNumbers: [21] });
    }
  });

  it("refuses page counts that would leave blank pages", () => {
    expect(() => storyPagesForSpec({ ...spec, placeholders: spec.placeholders.slice(0, 20) }, "facing_text")).toThrow(/can't be filled/);
    const m = writeFromTemplate({ theme: "bedtime", childFirstName: "Leo", pronouns: "he", ageRange: "1-3", storyPageCount: 7, brandVoice: "", language: "en", layout: "facing_text" });
    expect(mapToPrintAreas(spec, m.pages).ok).toBe(false);
  });

  it("renders, preflights and composes an exact-size cover wrap (back left, front right)", async () => {
    const confirmed = { ...spec, provenance: Object.fromEntries(Object.keys(spec.provenance).map((k) => [k, "user_confirmed" as const])) };
    const m = writeFromTemplate({ theme: "fairy_tale", childFirstName: "Amelia", pronouns: "she", ageRange: "3-5", storyPageCount: 8, brandVoice: "", language: "en", layout: "facing_text" });
    const g = geometry(confirmed);
    expect(g.pageWPx).toBe(2400);
    const bible = buildCharacterBible({ theme: "fairy_tale", childName: "Amelia", ageRange: "3-5", seedKey: "pb" });
    const ill = new SampleIllustrator();
    const pages = [];
    for (const p of m.pages) {
      const art = (await ill.generate({ prompt: "", scene: p.sceneDescription, bible, widthPx: g.pageWPx, heightPx: g.pageHPx, pageNumber: p.pageNumber, kind: p.kind })).data;
      pages.push({ ...(await renderPage({ pageNumber: p.pageNumber, kind: p.kind, text: p.text, illustration: art }, confirmed, "facing_text")), sourceWidthPx: 2400, sourceHeightPx: 2400 });
    }
    const pdf = await buildPdf(pages, confirmed, { title: m.title, author: "t" });
    const pf = await runPreflight({ spec: confirmed, pages, pdf, minEffectiveDpi: 300, allowUpscaledArt: false, maxUpscaleFactor: 2, maxPdfBytes: 3e8 });
    expect(pf.checks.filter((c) => c.status !== "pass")).toEqual([]);
    expect(pf.productionReady).toBe(true);
    const wrap = await composeCoverWrap(pages.at(-1)!.image, pages[0]!.image, { widthPx: 4790, heightPx: 2400 }, 300);
    const meta = await sharp(wrap).metadata();
    expect([meta.width, meta.height, meta.density]).toEqual([4790, 2400, 300]);
  }, 120_000);
});
