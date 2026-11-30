import "../server-guard";
import sharp from "sharp";
import type { CharacterBible } from "../book/bible";
import { labelSvg } from "../book/layout";
import { env } from "../config/env";
import { PermanentError, ProviderHttpError, RetryableError } from "../errors";

export interface IllustrationRequest {
  prompt: string;
  scene: string;
  bible: CharacterBible;
  widthPx: number;
  heightPx: number;
  pageNumber: number;
  kind: string;
  /** Character reference sheet (PNG) for providers that accept image references. */
  reference?: Buffer | null;
  signal?: AbortSignal;
}

export interface IllustrationResult {
  data: Buffer; // PNG
  mime: "image/png";
  sourceWidthPx: number;
  sourceHeightPx: number;
  license: { source: string; licensor?: string; license?: string; notes?: string };
  model: string;
  costCents: number;
  costIsEstimate: boolean;
}

export interface IllustrationProvider {
  id: "sample" | "openai" | "gemini";
  isPaid: boolean;
  estimateCostCents(pages: number): number;
  generate(req: IllustrationRequest): Promise<IllustrationResult>;
}

// ---------------------------------------------------------------- deterministic sample illustrator
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 10_000) / 10_000;
  };
}

export function childFigureSvg(b: CharacterBible, cx: number, groundY: number, h: number) {
  const headR = h * 0.17;
  const bodyW = h * 0.36;
  const bodyH = h * 0.42;
  const headCy = groundY - h * 0.12 - bodyH * 0.625 - headR * 0.75;
  return `
  <g>
    <ellipse cx="${cx}" cy="${groundY}" rx="${bodyW * 0.8}" ry="${h * 0.03}" fill="#000" opacity="0.12"/>
    <rect x="${cx - bodyW * 0.32}" y="${groundY - h * 0.14}" width="${bodyW * 0.22}" height="${h * 0.14}" rx="${h * 0.03}" fill="${b.sample.skin}"/>
    <rect x="${cx + bodyW * 0.1}" y="${groundY - h * 0.14}" width="${bodyW * 0.22}" height="${h * 0.14}" rx="${h * 0.03}" fill="${b.sample.skin}"/>
    <path d="M ${cx - bodyW / 2} ${groundY - h * 0.12} Q ${cx} ${groundY - h * 0.12 - bodyH * 1.25} ${cx + bodyW / 2} ${groundY - h * 0.12} Z" fill="${b.sample.outfit}"/>
    <circle cx="${cx}" cy="${groundY - h * 0.12 - bodyH * 0.45}" r="${h * 0.025}" fill="${b.sample.accent}"/>
    <circle cx="${cx}" cy="${headCy}" r="${headR}" fill="${b.sample.skin}"/>
    <path d="M ${cx - headR * 1.05} ${headCy} A ${headR * 1.05} ${headR * 1.1} 0 0 1 ${cx + headR * 1.05} ${headCy} Q ${cx} ${headCy - headR * 0.45} ${cx - headR * 1.05} ${headCy} Z" fill="${b.sample.hair}"/>
    <circle cx="${cx - headR * 0.35}" cy="${headCy + headR * 0.12}" r="${headR * 0.09}" fill="#2B2440"/>
    <circle cx="${cx + headR * 0.35}" cy="${headCy + headR * 0.12}" r="${headR * 0.09}" fill="#2B2440"/>
    <circle cx="${cx - headR * 0.55}" cy="${headCy + headR * 0.42}" r="${headR * 0.14}" fill="#FF9AA2" opacity="0.6"/>
    <circle cx="${cx + headR * 0.55}" cy="${headCy + headR * 0.42}" r="${headR * 0.14}" fill="#FF9AA2" opacity="0.6"/>
    <path d="M ${cx - headR * 0.3} ${headCy + headR * 0.45} Q ${cx} ${headCy + headR * 0.75} ${cx + headR * 0.3} ${headCy + headR * 0.45}" stroke="#2B2440" stroke-width="${headR * 0.08}" fill="none" stroke-linecap="round"/>
    <path d="M ${cx - headR * 0.55} ${headCy - headR * 1.0} L ${cx - headR * 0.3} ${headCy - headR * 1.45} L ${cx} ${headCy - headR * 1.05} L ${cx + headR * 0.3} ${headCy - headR * 1.45} L ${cx + headR * 0.55} ${headCy - headR * 1.0} Z" fill="${b.sample.accent}" opacity="${b.outfit.includes("circlet") || b.outfit.includes("crown") ? 1 : 0}"/>
  </g>`;
}

function motifs(scene: string, w: number, h: number, r: () => number, palette: string[]) {
  const s = scene.toLowerCase();
  const out: string[] = [];
  const star = (x: number, y: number, size: number, fill: string) =>
    `<path transform="translate(${x} ${y}) scale(${size})" d="M0,-1 L0.29,-0.4 L0.95,-0.31 L0.48,0.15 L0.59,0.81 L0,0.5 L-0.59,0.81 L-0.48,0.15 L-0.95,-0.31 L-0.29,-0.4 Z" fill="${fill}"/>`;
  if (/(star|night|moon|sky|dream)/.test(s)) for (let i = 0; i < 14; i++) out.push(star(r() * w, r() * h * 0.45, w * (0.008 + r() * 0.012), "#FFF4B8"));
  if (/(moon)/.test(s)) out.push(`<circle cx="${w * 0.78}" cy="${h * 0.2}" r="${w * 0.08}" fill="#FFF4C2"/><circle cx="${w * 0.75}" cy="${h * 0.18}" r="${w * 0.012}" fill="#E8D98C"/>`);
  if (/(rainbow|ribbon)/.test(s)) ["#FF8A8A", "#FFC46B", "#FFF07A", "#8BE28B", "#7FC8FF", "#B79CFF"].forEach((c, i) => out.push(`<path d="M ${w * 0.05} ${h * 0.75} Q ${w * 0.5} ${h * (0.05 + i * 0.03)} ${w * 0.95} ${h * 0.75}" stroke="${c}" stroke-width="${w * 0.018}" fill="none" opacity="0.85"/>`));
  if (/(castle|kingdom|tower)/.test(s)) out.push(`<g fill="#EDE6FF" stroke="#B9A3E3" stroke-width="${w * 0.004}"><rect x="${w * 0.6}" y="${h * 0.3}" width="${w * 0.25}" height="${h * 0.3}"/><rect x="${w * 0.57}" y="${h * 0.22}" width="${w * 0.07}" height="${h * 0.38}"/><rect x="${w * 0.81}" y="${h * 0.22}" width="${w * 0.07}" height="${h * 0.38}"/><path d="M ${w * 0.57} ${h * 0.22} L ${w * 0.605} ${h * 0.15} L ${w * 0.64} ${h * 0.22} Z M ${w * 0.81} ${h * 0.22} L ${w * 0.845} ${h * 0.15} L ${w * 0.88} ${h * 0.22} Z" fill="${palette[1]}"/></g>`);
  if (/(cloud)/.test(s)) for (let i = 0; i < 5; i++) { const x = r() * w, y = h * (0.1 + r() * 0.35), cr = w * (0.04 + r() * 0.03); out.push(`<g fill="#FFFFFF" opacity="0.9"><circle cx="${x}" cy="${y}" r="${cr}"/><circle cx="${x + cr}" cy="${y + cr * 0.2}" r="${cr * 0.8}"/><circle cx="${x - cr}" cy="${y + cr * 0.25}" r="${cr * 0.7}"/></g>`); }
  if (/(dragon)/.test(s)) out.push(`<g><ellipse cx="${w * 0.25}" cy="${h * 0.5}" rx="${w * 0.08}" ry="${h * 0.06}" fill="#9EE6C5"/><circle cx="${w * 0.31}" cy="${h * 0.44}" r="${w * 0.04}" fill="#9EE6C5"/><circle cx="${w * 0.32}" cy="${h * 0.435}" r="${w * 0.006}" fill="#2B2440"/><path d="M ${w * 0.22} ${h * 0.45} L ${w * 0.18} ${h * 0.38} L ${w * 0.26} ${h * 0.43} Z" fill="#7FD1AE"/></g>`);
  if (/(balloon|party|birthday|cake)/.test(s)) for (let i = 0; i < 6; i++) { const x = w * (0.1 + r() * 0.8), y = h * (0.12 + r() * 0.3); out.push(`<g><ellipse cx="${x}" cy="${y}" rx="${w * 0.035}" ry="${w * 0.045}" fill="${palette[i % palette.length]}"/><path d="M ${x} ${y + w * 0.045} q ${w * 0.01} ${h * 0.05} 0 ${h * 0.12}" stroke="#777" stroke-width="${w * 0.002}" fill="none"/></g>`); }
  if (/(tree|forest|christmas)/.test(s)) for (let i = 0; i < 4; i++) { const x = w * (0.08 + i * 0.27 + r() * 0.05); out.push(`<g><rect x="${x - w * 0.01}" y="${h * 0.55}" width="${w * 0.02}" height="${h * 0.08}" fill="#7A5236"/><path d="M ${x} ${h * 0.3} L ${x + w * 0.07} ${h * 0.57} L ${x - w * 0.07} ${h * 0.57} Z" fill="#3E7D4F"/></g>`); }
  if (/(snow|winter|chilly)/.test(s)) for (let i = 0; i < 40; i++) out.push(`<circle cx="${r() * w}" cy="${r() * h * 0.7}" r="${w * (0.003 + r() * 0.004)}" fill="#FFFFFF"/>`);
  if (/(flower|garden)/.test(s)) for (let i = 0; i < 10; i++) { const x = r() * w, y = h * (0.66 + r() * 0.06); out.push(`<g><circle cx="${x}" cy="${y}" r="${w * 0.012}" fill="${palette[i % palette.length]}"/><circle cx="${x}" cy="${y}" r="${w * 0.004}" fill="#FFE27A"/></g>`); }
  if (/(hedgehog|fox|bunny|animal|sheep|lamb|owl|robin|bird|duck|bear|snail)/.test(s)) for (let i = 0; i < 2; i++) { const x = w * (0.18 + i * 0.6), y = h * 0.6; out.push(`<g><ellipse cx="${x}" cy="${y}" rx="${w * 0.05}" ry="${w * 0.035}" fill="${i ? "#E07A5F" : "#C9A27E"}"/><circle cx="${x + w * 0.04}" cy="${y - w * 0.02}" r="${w * 0.022}" fill="${i ? "#E07A5F" : "#C9A27E"}"/><circle cx="${x + w * 0.048}" cy="${y - w * 0.024}" r="${w * 0.004}" fill="#2B2440"/></g>`); }
  return out.join("");
}

export class SampleIllustrator implements IllustrationProvider {
  id = "sample" as const;
  isPaid = false;
  estimateCostCents() {
    return 0;
  }
  async generate(req: IllustrationRequest): Promise<IllustrationResult> {
    const { widthPx: w, heightPx: h, bible } = req;
    const r = rng(bible.seed + req.pageNumber * 7919);
    const [c0, c1, c2, c3] = bible.palette;
    const night = /(night|moon|sleep|dark|dusk|star)/i.test(req.scene);
    const sky1 = night ? "#1E2A5A" : c2 ?? "#8FD3F4";
    const sky2 = night ? "#3B4C8C" : "#FFF6E8";
    const groundY = h * 0.68;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
      <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${sky1}"/><stop offset="1" stop-color="${sky2}"/></linearGradient></defs>
      <rect width="${w}" height="${h}" fill="url(#sky)"/>
      ${motifs(req.scene, w, h, r, bible.palette)}
      <path d="M 0 ${groundY} Q ${w * 0.3} ${groundY - h * 0.06} ${w * 0.6} ${groundY} T ${w} ${groundY - h * 0.02} L ${w} ${h} L 0 ${h} Z" fill="${night ? "#2F4B6E" : c3 ?? "#B5E3A1"}"/>
      <path d="M 0 ${groundY + h * 0.08} Q ${w * 0.5} ${groundY + h * 0.02} ${w} ${groundY + h * 0.1} L ${w} ${h} L 0 ${h} Z" fill="${night ? "#253C59" : c0 ?? "#9ACD8A"}" opacity="0.55"/>
      ${req.kind === "back_cover" || req.kind === "title" || req.kind === "dedication" || req.kind === "end" ? "" : childFigureSvg(bible, w * (0.42 + r() * 0.16), groundY + h * 0.04, h * 0.42)}
      ${labelSvg("SAMPLE ILLUSTRATION", w * 0.03, h * 0.975, Math.round(h * 0.014), "#FFFFFF", "bold")}
      <rect x="0" y="0" width="${w}" height="${h}" fill="${c1 ?? "#FFD86B"}" opacity="0.04"/>
    </svg>`;
    const data = await sharp(Buffer.from(svg)).png({ compressionLevel: 6 }).toBuffer();
    return { data, mime: "image/png", sourceWidthPx: w, sourceHeightPx: h, license: { source: "sample", license: "Generated by Book Studio's sample illustrator (owned by you)", notes: "Placeholder art for testing — replace before selling." }, model: "sample-illustrator-v1", costCents: 0, costIsEstimate: false };
  }
}

// ---------------------------------------------------------------- OpenAI Images
export class OpenAIIllustrator implements IllustrationProvider {
  id = "openai" as const;
  isPaid = true;
  constructor(private apiKey = env().OPENAI_API_KEY, private model = env().OPENAI_IMAGE_MODEL) {
    if (!apiKey) throw new PermanentError("OPENAI_API_KEY is not configured");
  }
  /** Conservative per-image estimate (high quality, 1024²). Settled as "estimated" — verify on your OpenAI usage page. */
  estimateCostCents(pages: number) {
    return pages * 25;
  }
  async generate(req: IllustrationRequest): Promise<IllustrationResult> {
    const { default: OpenAI, toFile } = await import("openai");
    const client = new OpenAI({ apiKey: this.apiKey, maxRetries: 0, timeout: 180_000 });
    const size = req.widthPx === req.heightPx ? "1024x1024" : req.widthPx > req.heightPx ? "1536x1024" : "1024x1536";
    try {
      const res = req.reference
        ? await client.images.edit(
            { model: this.model, image: [await toFile(req.reference, "character-sheet.png", { type: "image/png" })], prompt: `${req.prompt} Use the attached character sheet as the exact character reference.`, size, n: 1 },
            { signal: req.signal },
          )
        : await client.images.generate({ model: this.model, prompt: req.prompt, size, n: 1, quality: "high", output_format: "png" }, { signal: req.signal });
      const b64 = res.data?.[0]?.b64_json;
      if (!b64) throw new RetryableError("OpenAI returned no image");
      const data = Buffer.from(b64, "base64");
      const meta = await sharp(data).metadata();
      return { data: await sharp(data).png().toBuffer(), mime: "image/png", sourceWidthPx: meta.width ?? 1024, sourceHeightPx: meta.height ?? 1024, license: { source: "generated:openai", licensor: "OpenAI", license: "Output owned by you per OpenAI's terms (verify current terms)", notes: `model ${this.model}` }, model: this.model, costCents: 25, costIsEstimate: true };
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 400) throw new PermanentError(`OpenAI rejected the prompt: ${(err as Error).message}`);
      if (status === 401 || status === 403) throw new PermanentError("OpenAI API key rejected");
      if (typeof status === "number") throw new ProviderHttpError("openai", "images", status, (err as Error).message, undefined, status === 429 ? 30_000 : undefined);
      throw err;
    }
  }
}

// ---------------------------------------------------------------- Google Gemini image models
export class GeminiIllustrator implements IllustrationProvider {
  id = "gemini" as const;
  isPaid = true;
  constructor(private apiKey = env().GEMINI_API_KEY, private model = env().GEMINI_IMAGE_MODEL) {
    if (!apiKey) throw new PermanentError("GEMINI_API_KEY is not configured");
  }
  estimateCostCents(pages: number) {
    return pages * 8;
  }
  async generate(req: IllustrationRequest): Promise<IllustrationResult> {
    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey: this.apiKey });
    const parts: ({ text: string } | { inlineData: { mimeType: string; data: string } })[] = [{ text: req.prompt }];
    if (req.reference) parts.push({ inlineData: { mimeType: "image/png", data: req.reference.toString("base64") } });
    try {
      const res = await ai.models.generateContent({ model: this.model, contents: [{ role: "user", parts }], config: { responseModalities: ["IMAGE"], abortSignal: req.signal } });
      const img = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
      if (!img) throw new RetryableError("Gemini returned no image");
      const data = Buffer.from(img, "base64");
      const meta = await sharp(data).metadata();
      return { data: await sharp(data).png().toBuffer(), mime: "image/png", sourceWidthPx: meta.width ?? 1024, sourceHeightPx: meta.height ?? 1024, license: { source: "generated:gemini", licensor: "Google", license: "See Gemini API terms for output ownership (verify current terms)", notes: `model ${this.model}` }, model: this.model, costCents: 8, costIsEstimate: true };
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 400) throw new PermanentError(`Gemini rejected the prompt: ${(err as Error).message}`);
      if (status === 401 || status === 403) throw new PermanentError("Gemini API key rejected");
      if (typeof status === "number") throw new ProviderHttpError("gemini", "generateContent", status, (err as Error).message);
      throw err;
    }
  }
}

export function illustrationProvider(id: "sample" | "openai" | "gemini"): IllustrationProvider {
  if (id === "openai") return new OpenAIIllustrator();
  if (id === "gemini") return new GeminiIllustrator();
  return new SampleIllustrator();
}

/** Character reference sheet: three poses + palette swatches (used as an image reference by AI providers). */
export async function renderCharacterSheet(bible: CharacterBible, size = 1024): Promise<Buffer> {
  const sw = bible.palette.map((c, i) => `<rect x="${60 + i * 110}" y="${size - 140}" width="90" height="90" rx="12" fill="${c}" stroke="#ccc"/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" fill="#FFFDF8"/>
    ${childFigureSvg(bible, size * 0.2, size * 0.72, size * 0.5)}${childFigureSvg(bible, size * 0.5, size * 0.72, size * 0.5)}${childFigureSvg(bible, size * 0.8, size * 0.72, size * 0.5)}
    ${labelSvg(`Character sheet — ${bible.childName}`, size / 2, 70, 40, "#2B2440", "bold", "middle")}${sw}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
