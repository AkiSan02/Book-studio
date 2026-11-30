import { eq } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import type { PrinterSpec } from "../db/schema";
import type { PrintifyShipping, PrintifyVariant } from "../providers/printify";
import { SANDBOX_INTERIOR_PAGES, SANDBOX_PAGE_PX } from "../providers/sandbox";

/** SAMPLE spec used until a real printer product is selected. Clearly labeled; blocks live production. */
export const SAMPLE_SPEC: PrinterSpec = {
  trimWidthIn: 8.5,
  trimHeightIn: 8.5,
  bleedIn: 0.125,
  safeMarginIn: 0.375,
  dpi: 300,
  minPages: SANDBOX_INTERIOR_PAGES,
  maxPages: SANDBOX_INTERIOR_PAGES,
  pageMultiple: 2,
  fileFormat: "jpeg",
  maxFileBytes: 4_800_000,
  placeholders: ["front_cover", ...Array.from({ length: SANDBOX_INTERIOR_PAGES }, (_, i) => `page_${i + 1}`), "back_cover"].map((position) => ({ position, widthPx: SANDBOX_PAGE_PX, heightPx: SANDBOX_PAGE_PX })),
  provenance: { trimWidthIn: "sample", trimHeightIn: "sample", bleedIn: "sample", safeMarginIn: "sample", dpi: "sample", pages: "sample", placeholders: "sample" },
};

const COVER_POSITIONS = new Set(["front", "back", "front_cover", "back_cover", "cover"]);

/** Interior (non-cover) page count the printer expects. */
export function interiorPageCount(spec: PrinterSpec) {
  const interior = spec.placeholders.filter((p) => !COVER_POSITIONS.has(p.position)).length;
  return interior || spec.minPages;
}

/**
 * Story beats needed so the interior fits the printer page count exactly (no unexpected blank pages).
 * text_panel: title + dedication + N story pages + end.  facing_text: title + dedication + keepsake + N×(art page + text page) + end.
 */
export function storyPagesForSpec(spec: PrinterSpec, layout: "text_panel" | "facing_text" = "text_panel"): number {
  const interior = interiorPageCount(spec);
  if (layout === "facing_text") {
    if ((interior - 4) % 2 !== 0) throw new Error(`The printer needs ${interior} interior pages, which can't be filled with art/text spreads. Use the text-panel layout.`);
    return (interior - 4) / 2;
  }
  return interior - 3;
}

export type PrintArea = { position: string; pageNumbers: number[]; wrap: boolean; widthPx: number; heightPx: number };

/**
 * Maps rendered book pages to the printer's print areas. With a cover wrap, the back cover (left) and front cover
 * (right) become one image; interior pages map in order to the remaining areas.
 */
export function mapToPrintAreas(spec: PrinterSpec, pages: { pageNumber: number; kind: string }[]): { ok: true; areas: PrintArea[] } | { ok: false; error: string } {
  if (spec.placeholders.length === 0) return { ok: false, error: "This product exposes no per-page print areas." };
  if (spec.coverWrap) {
    const front = pages.find((p) => p.kind === "front_cover");
    const back = pages.find((p) => p.kind === "back_cover");
    if (!front || !back) return { ok: false, error: "Book needs a front and back cover for the cover wrap." };
    const interiorPages = pages.filter((p) => p.kind !== "front_cover" && p.kind !== "back_cover");
    const interiorAreas = spec.placeholders.filter((p) => p.position !== spec.coverWrap!.position);
    if (interiorAreas.length !== interiorPages.length) return { ok: false, error: `Printer has ${interiorAreas.length} interior print areas but the book has ${interiorPages.length} interior pages.` };
    return {
      ok: true,
      areas: [
        { position: spec.coverWrap.position, pageNumbers: [back.pageNumber, front.pageNumber], wrap: true, widthPx: spec.coverWrap.widthPx, heightPx: spec.coverWrap.heightPx },
        ...interiorAreas.map((a, i) => ({ position: a.position, pageNumbers: [interiorPages[i]!.pageNumber], wrap: false, widthPx: a.widthPx, heightPx: a.heightPx })),
      ],
    };
  }
  if (spec.placeholders.length !== pages.length) return { ok: false, error: `Printer has ${spec.placeholders.length} print areas but the book has ${pages.length} pages.` };
  return { ok: true, areas: spec.placeholders.map((a, i) => ({ position: a.position, pageNumbers: [pages[i]!.pageNumber], wrap: false, widthPx: a.widthPx, heightPx: a.heightPx })) };
}

export async function specForTemplate(db: Db, template: typeof schema.bookTemplates.$inferSelect) {
  if (template.printerProductId) {
    const [p] = await db.select().from(schema.printerProducts).where(eq(schema.printerProducts.id, template.printerProductId));
    if (p) return { spec: p.spec, product: p };
  }
  return { spec: SAMPLE_SPEC, product: null };
}

/**
 * Builds a spec from live catalog data. Printify returns placeholder pixel sizes, not trim/bleed/dpi,
 * so those are marked "assumed" until the user confirms them from the product's print guidelines.
 */
export function specFromCatalog(variant: PrintifyVariant, opts: { sandbox: boolean; dpiGuess?: number }): PrinterSpec {
  const dpi = opts.dpiGuess ?? 300;
  const covers = COVER_POSITIONS;
  const ordered = [...variant.placeholders].sort((a, b) => {
    const rank = (p: string) => (p === "cover" || /front/.test(p) ? -1 : /back/.test(p) ? 1e6 : Number(p.match(/\d+/)?.[0] ?? 5e5));
    return rank(a.position) - rank(b.position);
  });
  const first = ordered.find((p) => !covers.has(p.position)) ?? ordered[0];
  const wIn = first ? first.width / dpi : 0;
  const hIn = first ? first.height / dpi : 0;
  const wrapPh = ordered.find((p) => p.position === "cover" && p.width > p.height * 1.5);
  const interior = ordered.filter((p) => !covers.has(p.position)).length;
  const prov = opts.sandbox ? "sample" : "assumed";
  return {
    trimWidthIn: Math.round((wIn - 0.25) * 1000) / 1000,
    trimHeightIn: Math.round((hIn - 0.25) * 1000) / 1000,
    bleedIn: 0.125,
    safeMarginIn: 0.375,
    dpi,
    minPages: interior,
    maxPages: interior,
    pageMultiple: 2,
    fileFormat: "jpeg",
    maxFileBytes: 4_800_000,
    placeholders: ordered.map((p) => ({ position: p.position, widthPx: p.width, heightPx: p.height })),
    coverWrap: wrapPh ? { position: wrapPh.position, widthPx: wrapPh.width, heightPx: wrapPh.height } : null,
    provenance: {
      trimWidthIn: prov,
      trimHeightIn: prov,
      bleedIn: prov,
      safeMarginIn: prov,
      dpi: prov,
      pages: opts.sandbox ? "sample" : "provider",
      placeholders: opts.sandbox ? "sample" : "provider",
    },
  };
}

export function shippingFirstItemCents(s: PrintifyShipping, variantId: number, country = "US"): number | null {
  const prof = s.profiles.find((p) => p.variant_ids.includes(variantId) && (p.countries.includes(country) || p.countries.includes("REST_OF_THE_WORLD")));
  return prof ? prof.first_item.cost : null;
}
