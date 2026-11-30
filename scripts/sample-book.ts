/** Renders a complete SAMPLE book (placeholder name) to ./storage/sample-output without any database. */
import fs from "node:fs";
import path from "node:path";
import { writeFromTemplate } from "../src/lib/book/manuscript";
import { runStoryQa } from "../src/lib/book/qa";
import { buildCharacterBible, illustrationPrompt } from "../src/lib/book/bible";
import { geometry } from "../src/lib/book/layout";
import { buildPdf, renderMockup, renderPage } from "../src/lib/book/render";
import { runPreflight } from "../src/lib/book/preflight";
import { SampleIllustrator } from "../src/lib/providers/illustration";
import { SAMPLE_SPEC, storyPagesForSpec } from "../src/lib/workflows/spec";

const out = path.resolve("storage/sample-output");
fs.mkdirSync(out, { recursive: true });
const name = process.argv[2] ?? "Sample";
const theme = (process.argv[3] ?? "fairy_tale") as "fairy_tale";
const storyPages = storyPagesForSpec(SAMPLE_SPEC);
const m = writeFromTemplate({ theme, childFirstName: name, pronouns: "they", ageRange: "3-5", storyPageCount: storyPages, brandVoice: "", language: "en-US" });
const qa = runStoryQa(m, { childFirstName: name, pronouns: "they", ageRange: "3-5", expectedStoryPages: storyPages, allowedProperNouns: ["Cloud", "Queen"] });
const bible = buildCharacterBible({ theme, childName: name, ageRange: "3-5", seedKey: "sample" });
const g = geometry(SAMPLE_SPEC);
const ill = new SampleIllustrator();
const pages = [];
for (const p of m.pages) {
  const art = await ill.generate({ prompt: illustrationPrompt(bible, p.sceneDescription, { reserveTextArea: true }), scene: p.sceneDescription, bible, widthPx: g.pageWPx, heightPx: g.pageHPx, pageNumber: p.pageNumber, kind: p.kind });
  const r = await renderPage({ pageNumber: p.pageNumber, kind: p.kind, text: p.text, illustration: art.data }, SAMPLE_SPEC, "text_panel");
  fs.writeFileSync(path.join(out, `page-${String(p.pageNumber).padStart(2, "0")}.jpg`), r.image);
  pages.push({ ...r, sourceWidthPx: art.sourceWidthPx, sourceHeightPx: art.sourceHeightPx });
}
const pdf = await buildPdf(pages, SAMPLE_SPEC, { title: m.title, author: "Book Studio" });
fs.writeFileSync(path.join(out, "book.pdf"), pdf);
fs.writeFileSync(path.join(out, "mockup.jpg"), await renderMockup(pages[0]!.image));
fs.writeFileSync(path.join(out, "manuscript.json"), JSON.stringify(m, null, 2));
const pf = await runPreflight({ spec: SAMPLE_SPEC, pages, pdf, minEffectiveDpi: 300, allowUpscaledArt: false, maxUpscaleFactor: 2, maxPdfBytes: 300_000_000 });
fs.writeFileSync(path.join(out, "preflight.json"), JSON.stringify({ qa, preflight: pf }, null, 2));
console.info(`"${m.title}" — ${pages.length} pages → ${out}`);
console.info(`QA: ${qa.errors.length} errors, ${qa.warnings.length} warnings. Preflight: ${pf.checks.map((c) => `${c.id}=${c.status}`).join(" ")}`);
