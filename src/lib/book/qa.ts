import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type NSpell from "nspell";
import type { Manuscript } from "./manuscript";
import type { AgeRange, Pronouns } from "./personalization";

export interface QaFinding {
  code: string;
  message: string;
  page?: number;
}
export interface QaReport {
  passed: boolean; // no blocking errors
  fullyPassed: boolean; // no errors and no warnings (required for auto mode)
  errors: QaFinding[];
  warnings: QaFinding[];
  stats: { storyPages: number; words: number; readingGrade: number; targetGrade: number; nameMentions: number };
  checkedAt: string;
}

/** Children's-book vocabulary that general dictionaries may miss. */
const EXTRA_WORDS = [
  "shhh", "baa", "tinkly", "psst", "hooray", "bday", "moonstone", "circlet", "pajamas", "pyjamas", "snuggled", "goodnight", "trumpeting",
  "cozy", "colour", "favourite", "favorite", "ok", "okay", "yay", "whoosh", "zoom", "tickle", "jingled", "cinnamon", "mmm", "ahh", "oops",
];

/** Terms that are never appropriate in these books. */
const UNSAFE_TERMS = [
  "kill", "killed", "dead", "die", "dies", "death", "blood", "bloody", "gun", "guns", "knife", "knives", "weapon", "sword", "stab", "shoot",
  "hate", "stupid", "idiot", "ugly", "fat", "dumb", "shut up", "scary", "terrifying", "nightmare", "monster", "devil", "hell", "damn",
  "poison", "drown", "kidnap", "beer", "wine", "cigarette", "lost forever", "alone forever",
  "punish", "spank", "kiss me", "boyfriend", "girlfriend", "sexy", "diet",
];

/** Franchises, trademarked characters and living creators we must never imitate or reference. Extend in Settings. */
const BLOCKED_REFERENCES = [
  "disney", "pixar", "elsa", "anna and elsa", "frozen", "moana", "rapunzel", "ariel", "cinderella's", "snow white", "belle", "jasmine", "mulan",
  "peppa", "paw patrol", "bluey", "cocomelon", "barbie", "minnie", "mickey", "winnie the pooh", "pooh bear", "paddington", "peter rabbit",
  "harry potter", "hogwarts", "pokemon", "pikachu", "sesame street", "elmo", "dr. seuss", "seuss", "grinch", "gruffalo", "very hungry caterpillar",
  "julia donaldson", "axel scheffler", "mo willems", "eric carle", "oliver jeffers", "jon klassen", "sandra boynton", "studio ghibli", "ghibli",
  "in the style of", "marvel", "spider-man", "spiderman", "batman", "superman", "lego", "hello kitty", "sanrio", "my little pony", "thomas the tank",
];

let speller: NSpell | null = null;
function getSpeller(): NSpell {
  if (speller) return speller;
  const require = createRequire(import.meta.url);
  const NSpellCtor = require("nspell") as typeof import("nspell");
  const base = path.join(process.cwd(), "node_modules", "dictionary-en");
  const aff = fs.readFileSync(path.join(base, "index.aff"));
  const dic = fs.readFileSync(path.join(base, "index.dic"));
  speller = NSpellCtor({ aff, dic });
  for (const w of EXTRA_WORDS) speller.add(w);
  return speller;
}

export function syllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z]/g, "");
  if (w.length <= 3) return 1;
  const trimmed = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "").replace(/^y/, "");
  const m = trimmed.match(/[aeiouy]{1,2}/g);
  return Math.max(1, m ? m.length : 1);
}

export function readingGrade(text: string): number {
  const sentences = Math.max(1, (text.match(/[.!?]+(\s|$|")/g) ?? []).length);
  const words = text.match(/[A-Za-z']+/g) ?? [];
  if (words.length === 0) return 0;
  const syl = words.reduce((a, w) => a + syllables(w), 0);
  return Math.round((0.39 * (words.length / sentences) + 11.8 * (syl / words.length) - 15.59) * 10) / 10;
}

export function targetGrade(age: AgeRange): number {
  return age === "7-9" ? 5.5 : age === "5-7" ? 4.5 : 3.5;
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length]![b.length]!;
}

function ngrams(text: string, n = 5): Set<string> {
  const w = text.toLowerCase().match(/[a-z']+/g) ?? [];
  const s = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) s.add(w.slice(i, i + n).join(" "));
  return s;
}

/** Share of the manuscript's 5-grams that also appear in a reference text (0..1). */
export function overlapRatio(text: string, reference: string): number {
  const a = ngrams(text);
  if (a.size === 0) return 0;
  const b = ngrams(reference);
  let hit = 0;
  for (const g of a) if (b.has(g)) hit++;
  return hit / a.size;
}

const OTHER_PRONOUNS: Record<Pronouns, RegExp | null> = {
  she: /\b(he|him|his|himself)\b/i,
  he: /\b(she|her|hers|herself)\b/i,
  they: /\b(he|him|his|himself|she|her|hers|herself)\b/i,
  name_only: /\b(he|him|his|himself|she|her|hers|herself)\b/i,
};

export function runStoryQa(
  m: Manuscript,
  opts: {
    childFirstName: string;
    pronouns: Pronouns;
    ageRange: AgeRange;
    expectedStoryPages: number;
    maxWordsPerPage?: number;
    referenceTexts?: string[];
    allowedProperNouns?: string[];
    extraBlocked?: string[];
  },
): QaReport {
  const errors: QaFinding[] = [];
  const warnings: QaFinding[] = [];
  const name = opts.childFirstName;
  const maxWords = opts.maxWordsPerPage ?? (opts.ageRange === "7-9" ? 70 : 45);
  const story = m.pages.filter((p) => p.kind === "story");
  const allText = [m.title, m.dedication, m.backCoverCopy, ...m.pages.map((p) => p.text)].join("\n");

  // structure
  m.pages.forEach((p, i) => {
    if (p.pageNumber !== i + 1) errors.push({ code: "page_sequence", message: `Page ${i + 1} is numbered ${p.pageNumber}.`, page: i + 1 });
    if (p.text.trim() === "" && p.kind !== "front_cover" && p.kind !== "illustration") errors.push({ code: "empty_page", message: "Page has no text (unexpected empty page).", page: p.pageNumber });
    if (p.kind === "illustration" && p.text.trim() !== "") errors.push({ code: "text_on_art_page", message: "Full-page illustrations must not carry text.", page: p.pageNumber });
    if (/[{}]/.test(p.text)) errors.push({ code: "unfilled_token", message: "Page contains an unfilled placeholder.", page: p.pageNumber });
  });
  if (m.pages[0]?.kind !== "front_cover") errors.push({ code: "structure", message: "First page must be the front cover." });
  if (m.pages.at(-1)?.kind !== "back_cover") errors.push({ code: "structure", message: "Last page must be the back cover." });
  if (story.length !== opts.expectedStoryPages) errors.push({ code: "story_page_count", message: `Expected ${opts.expectedStoryPages} story pages, found ${story.length}.` });

  // name
  const nameRe = new RegExp(`(^|[^\\p{L}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}])`, "gu");
  const nameMentions = (allText.match(nameRe) ?? []).length;
  if (!nameRe.test(m.title)) errors.push({ code: "name_not_in_title", message: `The title doesn't contain "${name}".` });
  const storyWithName = story.filter((p) => new RegExp(nameRe.source, "u").test(p.text)).length;
  if (storyWithName < Math.ceil(story.length / 2)) errors.push({ code: "child_not_central", message: `"${name}" appears on only ${storyWithName} of ${story.length} story pages.` });
  const lowerName = name.toLowerCase();
  const words = allText.match(/[\p{L}'’]+/gu) ?? [];
  for (const w of new Set(words)) {
    const lw = w.toLowerCase().replace(/['’]s$/, "");
    if (lw !== lowerName && lw.length >= 3 && lw[0] === lowerName[0] && Math.abs(lw.length - lowerName.length) <= 1 && levenshtein(lw, lowerName) <= (lowerName.length > 5 ? 2 : 1) && /^\p{Lu}/u.test(w)) {
      errors.push({ code: "name_misspelled", message: `"${w}" looks like a misspelling of "${name}".` });
    }
  }

  // pronouns
  const other = OTHER_PRONOUNS[opts.pronouns];
  story.forEach((p) => {
    if (other && other.test(p.text)) warnings.push({ code: "pronoun_check", message: `Contains "${p.text.match(other)?.[0]}" — confirm it refers to another character, not ${name}.`, page: p.pageNumber });
  });

  // length & reading level
  story.forEach((p) => {
    const wc = (p.text.match(/[\p{L}'’-]+/gu) ?? []).length;
    if (wc > maxWords) errors.push({ code: "too_many_words", message: `${wc} words (max ${maxWords}).`, page: p.pageNumber });
  });
  const storyText = story.map((p) => p.text).join(" ");
  const grade = readingGrade(storyText.replace(nameRe, "$1Kid"));
  const tg = targetGrade(opts.ageRange);
  if (grade > tg + 1) warnings.push({ code: "reading_level", message: `Reading level ≈ grade ${grade} (target ≤ ${tg}).` });

  // safety & originality
  const lowerAll = allText.toLowerCase();
  for (const t of UNSAFE_TERMS) {
    if (new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(lowerAll)) errors.push({ code: "unsafe_content", message: `Contains "${t}", which isn't suitable for this age group.` });
  }
  for (const t of [...BLOCKED_REFERENCES, ...(opts.extraBlocked ?? [])]) {
    if (lowerAll.includes(t.toLowerCase())) errors.push({ code: "blocked_reference", message: `References "${t}" (franchise, trademark or living creator).` });
  }
  for (const ref of opts.referenceTexts ?? []) {
    const r = overlapRatio(allText, ref);
    if (r > 0.08) errors.push({ code: "possible_copying", message: `${Math.round(r * 100)}% of 5-word phrases match a stored competitor text.` });
  }

  // spelling
  const sp = getSpeller();
  const allowed = new Set([lowerName, ...(opts.allowedProperNouns ?? []).map((s) => s.toLowerCase())]);
  const misspelled = new Set<string>();
  for (const raw of words) {
    const w = raw.replace(/[’]/g, "'").replace(/'s$/i, "").replace(/^'+|'+$/g, "");
    if (!w || allowed.has(w.toLowerCase()) || /\d/.test(w)) continue;
    if (!sp.correct(w) && !sp.correct(w.toLowerCase())) misspelled.add(w);
  }
  for (const w of misspelled) warnings.push({ code: "spelling", message: `Possible misspelling: "${w}"${sp.suggest(w)[0] ? ` (did you mean "${sp.suggest(w)[0]}"?)` : ""}` });

  // repetition
  const seen = new Set<string>();
  for (const s of storyText.split(/(?<=[.!?])\s+/)) {
    const k = s.trim().toLowerCase();
    if (k.length > 25 && seen.has(k)) warnings.push({ code: "repetition", message: `Sentence repeated: "${s.trim()}"` });
    seen.add(k);
  }

  return {
    passed: errors.length === 0,
    fullyPassed: errors.length === 0 && warnings.length === 0,
    errors,
    warnings,
    stats: { storyPages: story.length, words: (storyText.match(/[\p{L}'’-]+/gu) ?? []).length, readingGrade: grade, targetGrade: tg, nameMentions },
    checkedAt: new Date().toISOString(),
  };
}
