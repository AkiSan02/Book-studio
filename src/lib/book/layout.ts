import fs from "node:fs";
import path from "node:path";
import fontkit from "@pdf-lib/fontkit";
import type { PrinterSpec } from "../db/schema";
import type { PageKind } from "./manuscript";

export const FONT_FILES = {
  regular: "assets/fonts/DejaVuSerif.ttf",
  bold: "assets/fonts/DejaVuSerif-Bold.ttf",
};

type FontKitFont = ReturnType<typeof fontkit.create>;
const fontCache = new Map<string, { font: FontKitFont; bytes: Buffer }>();

export function loadFont(which: keyof typeof FONT_FILES) {
  const cached = fontCache.get(which);
  if (cached) return cached;
  const bytes = fs.readFileSync(path.join(process.cwd(), FONT_FILES[which]));
  const font = fontkit.create(bytes);
  const v = { font, bytes };
  fontCache.set(which, v);
  return v;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PageGeometry {
  dpi: number;
  trimWIn: number;
  trimHIn: number;
  bleedIn: number;
  pageWPx: number;
  pageHPx: number;
  trimRect: Rect; // px, top-left origin
  safeRect: Rect; // px
}

export function geometry(spec: PrinterSpec): PageGeometry {
  const { dpi, trimWidthIn, trimHeightIn, bleedIn, safeMarginIn } = spec;
  const pageWPx = Math.round((trimWidthIn + 2 * bleedIn) * dpi);
  const pageHPx = Math.round((trimHeightIn + 2 * bleedIn) * dpi);
  const b = Math.round(bleedIn * dpi);
  const s = Math.round((bleedIn + safeMarginIn) * dpi);
  return {
    dpi,
    trimWIn: trimWidthIn,
    trimHIn: trimHeightIn,
    bleedIn,
    pageWPx,
    pageHPx,
    trimRect: { x: b, y: b, w: pageWPx - 2 * b, h: pageHPx - 2 * b },
    safeRect: { x: s, y: s, w: pageWPx - 2 * s, h: pageHPx - 2 * s },
  };
}

export interface TextLine {
  text: string;
  x: number; // px left of line
  baseline: number; // px from top
  width: number;
}

export interface TextBlock {
  font: keyof typeof FONT_FILES;
  sizePx: number;
  sizePt: number;
  lines: TextLine[];
  bbox: Rect;
  panel: Rect | null;
  overflow: boolean;
}

export function measure(font: FontKitFont, text: string, sizePx: number): number {
  const run = font.layout(text);
  return (run.advanceWidth * sizePx) / font.unitsPerEm;
}

function wrap(font: FontKitFont, text: string, sizePx: number, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    if (para.trim() === "") {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of para.split(/\s+/)) {
      const cand = line ? `${line} ${word}` : word;
      if (measure(font, cand, sizePx) <= maxW * 0.98 || !line) line = cand;
      else {
        out.push(line);
        line = word;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/** Text placement per page kind. Area is inside the safe rect so nothing is trimmed. */
export function layoutText(kind: PageKind, text: string, g: PageGeometry, style: "text_panel" | "facing_text"): TextBlock {
  if (!text.trim()) return { font: "regular", sizePx: 0, sizePt: 0, lines: [], bbox: { x: g.safeRect.x, y: g.safeRect.y, w: 0, h: 0 }, panel: null, overflow: false };
  const fontName: keyof typeof FONT_FILES = kind === "front_cover" || kind === "title" ? "bold" : "regular";
  const { font } = loadFont(fontName);
  const ptToPx = (pt: number) => (pt / 72) * g.dpi;
  const base = g.trimWIn * 2.6; // ~21pt on an 8" page
  const startPt = kind === "front_cover" ? base * 2 : kind === "title" ? base * 1.5 : kind === "end" ? base * 1.3 : kind === "story" && style === "facing_text" ? base * 1.25 : base;
  const minPt = Math.max(10, base * 0.65);
  const s = g.safeRect;
  const pad = ptToPx(base * 0.6);
  let area: Rect;
  if (kind === "front_cover") area = { x: s.x, y: s.y, w: s.w, h: s.h * 0.32 };
  else if (kind === "back_cover") area = { x: s.x + s.w * 0.1, y: s.y + s.h * 0.25, w: s.w * 0.8, h: s.h * 0.5 };
  else if (kind === "story" && style === "text_panel") area = { x: s.x, y: s.y + s.h * 0.68, w: s.w, h: s.h * 0.32 };
  else area = { x: s.x + s.w * 0.08, y: s.y + s.h * 0.2, w: s.w * 0.84, h: s.h * 0.6 };

  const inner = { x: area.x + pad, y: area.y + pad, w: area.w - 2 * pad, h: area.h - 2 * pad };
  let sizePt = startPt;
  let lines: string[] = [];
  let lineH = 0;
  let overflow = false;
  for (;;) {
    const sizePx = ptToPx(sizePt);
    lines = wrap(font, text, sizePx, inner.w);
    lineH = sizePx * 1.32;
    const tooWide = lines.some((l) => measure(font, l, sizePx) > inner.w);
    if (lines.length * lineH <= inner.h && !tooWide) break;
    if (sizePt - 1 < minPt) {
      overflow = true;
      break;
    }
    sizePt -= 1;
  }
  const sizePx = ptToPx(sizePt);
  const ascent = (font.ascent * sizePx) / font.unitsPerEm;
  const totalH = lines.length * lineH;
  const top = inner.y + Math.max(0, (inner.h - totalH) / 2);
  const placed: TextLine[] = lines.map((t, i) => {
    const w = measure(font, t, sizePx);
    return { text: t, width: w, x: inner.x + (inner.w - w) / 2, baseline: top + i * lineH + ascent };
  });
  const minX = Math.min(...placed.map((l) => l.x), inner.x + inner.w / 2);
  const maxX = Math.max(...placed.map((l) => l.x + l.width), inner.x + inner.w / 2);
  const bbox = { x: minX, y: top, w: maxX - minX, h: totalH };
  const needsPanel = (kind === "story" && style === "text_panel") || kind === "front_cover" || kind === "back_cover";
  const panel = needsPanel ? { x: area.x, y: Math.max(area.y, top - pad), w: area.w, h: Math.min(area.h, totalH + 2 * pad) } : null;
  return { font: fontName, sizePx, sizePt, lines: placed, bbox, panel, overflow };
}

function esc(s: string) {
  return s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!);
}

/** Converts text to SVG vector paths using the font's own outlines (no system fonts involved). */
export function textPathsSvg(block: TextBlock, fill = "#2B2440"): string {
  const { font } = loadFont(block.font);
  const scale = block.sizePx / font.unitsPerEm;
  const parts: string[] = [];
  for (const line of block.lines) {
    const run = font.layout(line.text);
    let pen = 0;
    const glyphs: string[] = [];
    run.glyphs.forEach((gl, i) => {
      const d = gl.path.toSVG();
      if (d) glyphs.push(`<path transform="translate(${pen.toFixed(1)} 0)" d="${d}"/>`);
      pen += run.positions[i]!.xAdvance;
    });
    parts.push(`<g transform="translate(${line.x.toFixed(2)} ${line.baseline.toFixed(2)}) scale(${scale} ${-scale})">${glyphs.join("")}</g>`);
  }
  return `<g fill="${fill}" aria-label="${esc(block.lines.map((l) => l.text).join(" "))}">${parts.join("")}</g>`;
}

/** Simple free-standing label (used for mockup captions / sample watermarks). */
export function labelSvg(text: string, x: number, baseline: number, sizePx: number, fill: string, which: keyof typeof FONT_FILES = "bold", anchor: "start" | "middle" = "start") {
  const { font } = loadFont(which);
  const w = measure(font, text, sizePx);
  const block: TextBlock = {
    font: which,
    sizePx,
    sizePt: 0,
    lines: [{ text, x: anchor === "middle" ? x - w / 2 : x, baseline, width: w }],
    bbox: { x, y: baseline - sizePx, w, h: sizePx },
    panel: null,
    overflow: false,
  };
  return textPathsSvg(block, fill);
}
