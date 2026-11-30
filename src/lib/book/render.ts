import sharp from "sharp";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { geometry, labelSvg, layoutText, loadFont, textPathsSvg, type PageGeometry, type TextBlock } from "./layout";
import type { PrinterSpec } from "../db/schema";
import type { PageKind } from "./manuscript";

export interface RenderPageInput {
  pageNumber: number;
  kind: PageKind;
  text: string;
  illustration: Buffer; // any image; will be cover-fitted to the full bleed size
}

export interface RenderedPage {
  pageNumber: number;
  kind: PageKind;
  image: Buffer;
  mime: "image/jpeg" | "image/png";
  background: Buffer; // full-bleed art without text (JPEG) — used for the PDF
  text: TextBlock;
}

const PANEL_FILL = "#FFFDF8";

/** Cover-fit the illustration to the full bleed size (aspect-preserving crop). */
export async function fitToPage(img: Buffer, g: PageGeometry): Promise<Buffer> {
  return sharp(img).resize(g.pageWPx, g.pageHPx, { fit: "cover", position: "centre", kernel: "lanczos3" }).removeAlpha().jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer();
}

export async function renderPage(input: RenderPageInput, spec: PrinterSpec, style: "text_panel" | "facing_text"): Promise<RenderedPage> {
  const g = geometry(spec);
  const block = layoutText(input.kind, input.text, g, style);
  const bg = await fitToPage(input.illustration, g);
  const plainPage = input.kind === "title" || input.kind === "dedication" || input.kind === "end" || input.kind === "keepsake" || (style === "facing_text" && input.kind === "story");
  const panel = block.panel
    ? `<rect x="${block.panel.x}" y="${block.panel.y}" width="${block.panel.w}" height="${block.panel.h}" rx="${g.dpi * 0.15}" fill="${PANEL_FILL}" fill-opacity="0.86"/>`
    : "";
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${g.pageWPx}" height="${g.pageHPx}">${plainPage ? `<rect width="${g.pageWPx}" height="${g.pageHPx}" fill="${PANEL_FILL}" fill-opacity="0.9"/>` : ""}${panel}${textPathsSvg(block)}</svg>`;
  let pipeline = sharp(bg).composite([{ input: Buffer.from(overlay), top: 0, left: 0 }]).withMetadata({ density: g.dpi });
  const png = spec.fileFormat === "png";
  pipeline = png ? pipeline.png({ compressionLevel: 9 }) : pipeline.jpeg({ quality: 92, chromaSubsampling: "4:4:4" });
  const image = await pipeline.toBuffer();
  // the PDF gets art + panel as raster and text as real embedded font (selectable, crisp)
  const bgWithPanel = await sharp(bg)
    .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${g.pageWPx}" height="${g.pageHPx}">${plainPage ? `<rect width="${g.pageWPx}" height="${g.pageHPx}" fill="${PANEL_FILL}" fill-opacity="0.9"/>` : ""}${panel}</svg>`) }])
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
    .toBuffer();
  return { pageNumber: input.pageNumber, kind: input.kind, image, mime: png ? "image/png" : "image/jpeg", background: bgWithPanel, text: block };
}

/** Assembles a print PDF: page size = trim + bleed, with TrimBox/BleedBox set and fonts embedded (subset). */
export async function buildPdf(pages: RenderedPage[], spec: PrinterSpec, meta: { title: string; author: string }): Promise<Buffer> {
  const g = geometry(spec);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(meta.title);
  pdf.setAuthor(meta.author);
  pdf.setCreator("Book Studio");
  pdf.setProducer("Book Studio renderer (pdf-lib)");
  pdf.setCreationDate(new Date(0)); // deterministic output
  pdf.setModificationDate(new Date(0));
  const fonts = {
    regular: await pdf.embedFont(loadFont("regular").bytes, { subset: true }),
    bold: await pdf.embedFont(loadFont("bold").bytes, { subset: true }),
  };
  const pt = (px: number) => (px / g.dpi) * 72;
  const W = pt(g.pageWPx);
  const H = pt(g.pageHPx);
  const bleedPt = g.bleedIn * 72;
  for (const p of pages) {
    const page = pdf.addPage([W, H]);
    page.setMediaBox(0, 0, W, H);
    page.setBleedBox(0, 0, W, H);
    page.setTrimBox(bleedPt, bleedPt, W - 2 * bleedPt, H - 2 * bleedPt);
    const img = await pdf.embedJpg(p.background);
    page.drawImage(img, { x: 0, y: 0, width: W, height: H });
    const font = fonts[p.text.font];
    for (const line of p.text.lines) {
      page.drawText(line.text, { x: pt(line.x), y: H - pt(line.baseline), size: pt(p.text.sizePx), font, color: rgb(0x2b / 255, 0x24 / 255, 0x40 / 255) });
    }
  }
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

/** Printer cover wrap: back cover on the left half, front cover on the right half (inner edges trimmed to fit). */
export async function composeCoverWrap(back: Buffer, front: Buffer, wrap: { widthPx: number; heightPx: number }, dpi: number): Promise<Buffer> {
  const leftW = Math.floor(wrap.widthPx / 2);
  const rightW = wrap.widthPx - leftW;
  const fit = async (img: Buffer, w: number, keep: "left" | "right") => {
    const scaled = await sharp(img).resize({ height: wrap.heightPx }).toBuffer();
    const m = await sharp(scaled).metadata();
    const sw = m.width!;
    if (sw >= w) return sharp(scaled).extract({ left: keep === "left" ? 0 : sw - w, top: 0, width: w, height: wrap.heightPx }).toBuffer();
    return sharp(scaled).resize(w, wrap.heightPx, { fit: "cover" }).toBuffer();
  };
  const [l, r] = await Promise.all([fit(back, leftW, "left"), fit(front, rightW, "right")]);
  return sharp({ create: { width: wrap.widthPx, height: wrap.heightPx, channels: 3, background: "#ffffff" } })
    .composite([{ input: l, left: 0, top: 0 }, { input: r, left: leftW, top: 0 }])
    .withMetadata({ density: dpi })
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
    .toBuffer();
}

/** Labeled digital preview for listing images. Not a photo; caption says so. */
export async function renderMockup(cover: Buffer, opts: { size?: number; caption?: string; background?: string } = {}): Promise<Buffer> {
  const size = opts.size ?? 2000;
  const bookPx = Math.round(size * 0.62);
  const coverImg = await sharp(cover).resize(bookPx, bookPx, { fit: "cover" }).toBuffer();
  const x = Math.round((size - bookPx) / 2);
  const y = Math.round(size * 0.14);
  const shadow = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
    <rect width="${size}" height="${size}" fill="${opts.background ?? "#F4EFE6"}"/>
    <rect x="${x + 24}" y="${y + 30}" width="${bookPx}" height="${bookPx}" rx="10" fill="#000" opacity="0.18"/>
    <rect x="${x - 14}" y="${y}" width="14" height="${bookPx}" fill="#d8cfc2"/>
    ${labelSvg(opts.caption ?? "Digital preview of your personalized book (illustrative, not a photo)", size / 2, size * 0.9, Math.round(size * 0.026), "#5b5466", "regular", "middle")}
  </svg>`;
  return sharp(Buffer.from(shadow)).composite([{ input: coverImg, left: x, top: y }]).jpeg({ quality: 90 }).toBuffer();
}
