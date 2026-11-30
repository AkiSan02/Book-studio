import sharp from "sharp";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import type { PrinterSpec } from "../db/schema";
import { geometry, type Rect } from "./layout";
import type { RenderedPage } from "./render";
import { interiorPageCount, mapToPrintAreas } from "../workflows/spec";

export type CheckStatus = "pass" | "warn" | "fail";
export interface PreflightCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}
export interface PreflightReport {
  passed: boolean; // no fails
  productionReady: boolean; // no fails AND the spec is confirmed AND pages map to printer placeholders
  checks: PreflightCheck[];
  checkedAt: string;
  spec: PrinterSpec;
}

export interface PreflightInput {
  spec: PrinterSpec;
  pages: (Pick<RenderedPage, "pageNumber" | "kind" | "image" | "text"> & { sourceWidthPx: number; sourceHeightPx: number; illustrationMissing?: boolean })[];
  pdf: Buffer;
  minEffectiveDpi: number;
  allowUpscaledArt: boolean;
  maxUpscaleFactor: number;
  maxPdfBytes: number;
}

const inside = (a: Rect, b: Rect, tol = 1) => a.x >= b.x - tol && a.y >= b.y - tol && a.x + a.w <= b.x + b.w + tol && a.y + a.h <= b.y + b.h + tol;

export async function runPreflight(input: PreflightInput): Promise<PreflightReport> {
  const { spec, pages } = input;
  const g = geometry(spec);
  const checks: PreflightCheck[] = [];
  const add = (id: string, label: string, status: CheckStatus, detail: string) => checks.push({ id, label, status, detail });

  // 1. spec provenance
  const assumed = Object.entries(spec.provenance).filter(([, v]) => v === "assumed").map(([k]) => k);
  const sample = Object.entries(spec.provenance).filter(([, v]) => v === "sample").map(([k]) => k);
  if (assumed.length) add("spec_confirmed", "Printer specification confirmed", "fail", `Not confirmed from the provider or by you: ${assumed.join(", ")}. Confirm them in Integrations → Printer product.`);
  else if (sample.length) add("spec_confirmed", "Printer specification confirmed", "warn", `SAMPLE printer spec in use (${sample.join(", ")}). Fine for testing; select a live Printify product before production.`);
  else add("spec_confirmed", "Printer specification confirmed", "pass", "All values come from the provider catalog or your confirmation.");

  // 2. page count
  const interior = pages.filter((p) => p.kind !== "front_cover" && p.kind !== "back_cover").length;
  const countOk = interior >= spec.minPages && interior <= spec.maxPages && interior % spec.pageMultiple === 0;
  add("page_count", "Page count", countOk ? "pass" : "fail", `${interior} interior pages + 2 covers (printer allows ${spec.minPages}–${spec.maxPages}, multiple of ${spec.pageMultiple}).`);

  // 3/4. size, DPI metadata, resolution, file size
  const sizeIssues: string[] = [];
  const dpiIssues: string[] = [];
  const resFails: string[] = [];
  const resWarns: string[] = [];
  const fileIssues: string[] = [];
  const missing: string[] = [];
  for (const p of pages) {
    if (p.illustrationMissing) missing.push(String(p.pageNumber));
    const meta = await sharp(p.image).metadata();
    if (meta.width !== g.pageWPx || meta.height !== g.pageHPx) sizeIssues.push(`p${p.pageNumber}: ${meta.width}×${meta.height}`);
    if (meta.density && Math.round(meta.density) !== spec.dpi) dpiIssues.push(`p${p.pageNumber}: ${meta.density} dpi`);
    const effDpi = Math.min(p.sourceWidthPx / (g.trimWIn + 2 * g.bleedIn), p.sourceHeightPx / (g.trimHIn + 2 * g.bleedIn));
    if (effDpi + 0.5 < input.minEffectiveDpi) {
      const factor = g.pageWPx / p.sourceWidthPx;
      if (input.allowUpscaledArt && factor <= input.maxUpscaleFactor) resWarns.push(`p${p.pageNumber}: ${Math.round(effDpi)} dpi source, upscaled ×${factor.toFixed(1)}`);
      else resFails.push(`p${p.pageNumber}: ${Math.round(effDpi)} dpi source (×${factor.toFixed(1)} upscale)`);
    }
    if (p.image.length > spec.maxFileBytes) fileIssues.push(`p${p.pageNumber}: ${(p.image.length / 1e6).toFixed(1)} MB`);
  }
  add("page_size", "Page size (trim + bleed)", sizeIssues.length ? "fail" : "pass", sizeIssues.length ? sizeIssues.join("; ") : `All pages ${g.pageWPx}×${g.pageHPx} px (${g.trimWIn}×${g.trimHIn} in + ${g.bleedIn} in bleed @ ${spec.dpi} dpi).`);
  add("dpi_metadata", "DPI metadata", dpiIssues.length ? "warn" : "pass", dpiIssues.length ? dpiIssues.join("; ") : `${spec.dpi} dpi written to every page file.`);
  add(
    "resolution",
    "Image resolution",
    resFails.length ? "fail" : resWarns.length ? "warn" : "pass",
    resFails.length ? `Below ${input.minEffectiveDpi} dpi: ${resFails.join("; ")}` : resWarns.length ? `Upscaled art (allowed by your settings) — check visually: ${resWarns.join("; ")}` : `All art ≥ ${input.minEffectiveDpi} effective dpi.`,
  );
  add("images_present", "No missing or broken images", missing.length ? "fail" : "pass", missing.length ? `Missing illustration on pages ${missing.join(", ")}` : "Every page has its illustration.");
  add("file_size", "Page file size", fileIssues.length ? "fail" : "pass", fileIssues.length ? `Over ${(spec.maxFileBytes / 1e6).toFixed(0)} MB: ${fileIssues.join("; ")}` : `All page files ≤ ${(spec.maxFileBytes / 1e6).toFixed(0)} MB.`);

  // 5. text safety
  const overflow = pages.filter((p) => p.text.overflow).map((p) => p.pageNumber);
  const unsafe = pages.filter((p) => p.text.lines.length && !inside(p.text.bbox, g.safeRect)).map((p) => p.pageNumber);
  const panelOut = pages.filter((p) => p.text.panel && !inside(p.text.panel, g.trimRect)).map((p) => p.pageNumber);
  add("text_fit", "No clipped or overflowing text", overflow.length ? "fail" : "pass", overflow.length ? `Text does not fit at the minimum size on pages ${overflow.join(", ")} — shorten the text.` : "All text fits.");
  add("safe_area", "Text inside safe area", unsafe.length || panelOut.length ? "fail" : "pass", unsafe.length || panelOut.length ? `Outside safe/trim area on pages ${[...unsafe, ...panelOut].join(", ")}` : `All text ≥ ${spec.safeMarginIn} in inside the trim.`);

  // 6/7. PDF integrity + fonts
  try {
    const doc = await PDFDocument.load(input.pdf, { updateMetadata: false });
    const pdfPages = doc.getPages();
    const W = ((g.pageWPx / g.dpi) * 72).toFixed(1);
    const H = ((g.pageHPx / g.dpi) * 72).toFixed(1);
    const badBoxes = pdfPages
      .map((pg, i) => {
        const m = pg.getMediaBox();
        const t = pg.getTrimBox();
        const okMedia = m.width.toFixed(1) === W && m.height.toFixed(1) === H;
        const okTrim = Math.abs(t.width - g.trimWIn * 72) < 0.5 && Math.abs(t.height - g.trimHIn * 72) < 0.5;
        return okMedia && okTrim ? null : `p${i + 1}`;
      })
      .filter(Boolean);
    add("pdf_integrity", "PDF opens and page count matches", pdfPages.length === pages.length ? "pass" : "fail", `${pdfPages.length} PDF pages for ${pages.length} book pages.`);
    add("pdf_boxes", "PDF MediaBox / TrimBox", badBoxes.length ? "fail" : "pass", badBoxes.length ? `Wrong boxes on ${badBoxes.join(", ")}` : `MediaBox ${W}×${H} pt, TrimBox ${g.trimWIn * 72}×${g.trimHIn * 72} pt.`);
    let fontsTotal = 0;
    let fontsEmbedded = 0;
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFDict && obj.get(PDFName.of("Type")) === PDFName.of("FontDescriptor")) {
        fontsTotal++;
        if (obj.get(PDFName.of("FontFile2")) || obj.get(PDFName.of("FontFile3")) || obj.get(PDFName.of("FontFile"))) fontsEmbedded++;
      }
    }
    add("fonts", "Fonts embedded", fontsTotal > 0 && fontsTotal === fontsEmbedded ? "pass" : "fail", `${fontsEmbedded}/${fontsTotal} fonts embedded (subset).`);
  } catch (e) {
    add("pdf_integrity", "PDF opens and page count matches", "fail", `PDF could not be parsed: ${(e as Error).message}`);
  }
  add("pdf_size", "PDF file size", input.pdf.length <= input.maxPdfBytes ? "pass" : "fail", `${(input.pdf.length / 1e6).toFixed(1)} MB (max ${(input.maxPdfBytes / 1e6).toFixed(0)} MB).`);

  // 8. printer placeholder mapping (required for API order submission)
  if (spec.placeholders.length === 0) {
    add("placeholders", "Printer accepts these pages via API", "warn", "This product exposes no per-page placeholders, so the book can't be submitted page-by-page through the API. Use the manual print-file package or pick another product.");
  } else {
    const map = mapToPrintAreas(spec, pages);
    if (!map.ok) add("placeholders", "Printer accepts these pages via API", "fail", map.error);
    else {
      const off = map.areas.filter((a) => !a.wrap && Math.abs(a.widthPx / a.heightPx - g.pageWPx / g.pageHPx) > 0.01).map((a) => a.position);
      const wrap = map.areas.find((a) => a.wrap);
      const wrapOff = wrap && Math.abs(wrap.widthPx / 2 / wrap.heightPx - g.pageWPx / g.pageHPx) > 0.02;
      add(
        "placeholders",
        "Printer accepts these pages via API",
        off.length || wrapOff ? "fail" : "pass",
        off.length ? `Aspect ratio mismatch: ${off.join(", ")}` : wrapOff ? "Cover wrap proportions don't match two book pages." : `${map.areas.length} print areas (${wrap ? "1 cover wrap + " : ""}${interiorPageCount(spec)} interior pages) match the book.`,
      );
    }
  }

  const passed = !checks.some((c) => c.status === "fail");
  const productionReady = passed && !assumed.length && !sample.length && checks.find((c) => c.id === "placeholders")?.status === "pass";
  return { passed, productionReady, checks, checkedAt: new Date().toISOString(), spec };
}
