import { cleanText } from "../security/validate";
import { isThemeId, themeAliases, type ThemeId } from "./themes";

export type Pronouns = "she" | "he" | "they" | "name_only";
export type AgeRange = "0-1" | "1-3" | "3-5" | "5-7" | "7-9";
export const AGE_RANGES: AgeRange[] = ["0-1", "1-3", "3-5", "5-7", "7-9"];

export interface PersonalizationIssue {
  field: string;
  code: string;
  message: string;
}

export interface ParsedPersonalization {
  childFirstName: string | null;
  pronunciation: string | null;
  pronouns: Pronouns;
  pronounsProvided: boolean;
  ageRange: AgeRange | null;
  ageDefaulted: boolean;
  theme: ThemeId | null;
  favorites: string | null;
  appearance: string | null;
  /** Raw text with any date-like strings removed (we never need a date of birth). */
  sanitizedRaw: string;
  issues: PersonalizationIssue[];
  warnings: PersonalizationIssue[];
  valid: boolean;
}

/** Shown to buyers in the Etsy personalization box (Etsy currently supports one text question). */
export function buyerInstructions(maxChars: number): string {
  return [
    "Please copy and fill in (first name only — no last name or birth date needed):",
    "Name: | Say it like: | Pronouns (she/he/they/name only): | Age (0-1, 1-3, 3-5, 5-7, 7-9): | Favorites (optional):",
    "Example: Name: Mia | Say it like: MEE-ah | Pronouns: she | Age: 1-3 | Favorites: purple, bunnies",
    `(${maxChars} characters max)`,
  ].join("\n");
}

const NAME_RE = /^[\p{L}][\p{L}\p{M}'’\- ]{0,30}$/u;
const DATE_RE = /\b(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}[/.-]\d{1,2}[/.-]\d{1,2}|(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(st|nd|rd|th)?,?\s+\d{4})\b/gi;

const KEYS: Record<string, keyof Fields> = {
  name: "name",
  "first name": "name",
  "child's name": "name",
  "childs name": "name",
  "child name": "name",
  "child's first name": "name",
  "say it like": "pronunciation",
  pronunciation: "pronunciation",
  "pronounced": "pronunciation",
  "how to say": "pronunciation",
  pronouns: "pronouns",
  pronoun: "pronouns",
  age: "age",
  "age range": "age",
  theme: "theme",
  favorites: "favorites",
  favourites: "favorites",
  favorite: "favorites",
  favourite: "favorites",
  likes: "favorites",
  appearance: "appearance",
  "looks like": "appearance",
  hair: "appearance",
};

type Fields = { name: string[]; pronunciation: string[]; pronouns: string[]; age: string[]; theme: string[]; favorites: string[]; appearance: string[] };

function normalizePronouns(v: string): Pronouns | null {
  const s = v.toLowerCase().replace(/\s+/g, " ").trim();
  if (/^(she|her|she\/her|girl)$/.test(s)) return "she";
  if (/^(he|him|he\/him|boy)$/.test(s)) return "he";
  if (/^(they|them|they\/them)$/.test(s)) return "they";
  if (/^(name only|name|none|no pronouns|n\/a)$/.test(s)) return "name_only";
  return null;
}

function normalizeAge(v: string): AgeRange | null {
  const s = v.toLowerCase().replace(/years?|yrs?|old|months?|mos?/g, "").replace(/\s+/g, "").replace("–", "-");
  if ((AGE_RANGES as string[]).includes(s)) return s as AgeRange;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 9) return null;
  if (/month/.test(v.toLowerCase())) return n <= 12 ? "0-1" : null;
  if (n < 1) return "0-1";
  if (n < 3) return "1-3";
  if (n < 5) return "3-5";
  if (n < 7) return "5-7";
  return "7-9";
}

/**
 * Parses buyer personalization. NEVER guesses: an unlabeled value is not treated as a name, conflicting values
 * are reported, and pronouns default to name-only wording (no gendered words) when not provided.
 */
export function parsePersonalization(
  input: { text: string; variations?: { name: string; value: string }[] },
  ctx: { templateTheme: ThemeId; defaultAge: AgeRange; maxChars: number },
): ParsedPersonalization {
  const issues: PersonalizationIssue[] = [];
  const warnings: PersonalizationIssue[] = [];
  let raw = cleanText(input.text ?? "", 4000);
  if (new RegExp(DATE_RE.source, "i").test(raw)) {
    warnings.push({ field: "raw", code: "date_removed", message: "A date was included and has been removed — we never need a birth date." });
    raw = raw.replace(DATE_RE, "[date removed]");
  }
  if (raw.length > ctx.maxChars + 50) warnings.push({ field: "raw", code: "too_long", message: "Personalization is longer than expected; only labeled fields were used." });

  const fields: Fields = { name: [], pronunciation: [], pronouns: [], age: [], theme: [], favorites: [], appearance: [] };
  const segments = raw.split(/\s*[|\n;]\s*/).filter(Boolean);
  let unlabeled = 0;
  for (const seg of segments) {
    const m = seg.match(/^([^:=]{2,24})\s*[:=]\s*(.*)$/);
    if (!m) {
      unlabeled++;
      continue;
    }
    const key = KEYS[m[1]!.trim().toLowerCase().replace(/\s+/g, " ")];
    const value = cleanText(m[2], 200);
    if (!key) {
      unlabeled++;
      continue;
    }
    if (value) fields[key].push(value);
  }
  for (const v of input.variations ?? []) {
    const key = KEYS[cleanText(v.name, 40).toLowerCase()];
    if (key && v.value) fields[key].push(cleanText(v.value, 200));
  }

  // ---- name (essential)
  const names = [...new Set(fields.name.map((n) => n.replace(/\s+/g, " ").trim()))];
  let childFirstName: string | null = null;
  if (names.length === 0) {
    issues.push({
      field: "name",
      code: unlabeled ? "name_unlabeled" : "name_missing",
      message: unlabeled
        ? "We couldn't tell which part is the child's first name. Please reply with 'Name: ...'."
        : "The child's first name is missing.",
    });
  } else if (names.length > 1) {
    issues.push({ field: "name", code: "name_conflict", message: `More than one name was given (${names.join(", ")}). Which one should we use?` });
  } else {
    const n = names[0]!;
    if (!NAME_RE.test(n) || n.split(" ").length > 3) {
      issues.push({ field: "name", code: "name_invalid", message: `"${n}" doesn't look like a first name (letters, spaces, hyphens or apostrophes only, up to 30 characters).` });
    } else {
      childFirstName = n;
    }
  }

  // ---- pronouns (optional; never inferred from the name)
  let pronouns: Pronouns = "name_only";
  const pSet = [...new Set(fields.pronouns.map(normalizePronouns))];
  if (fields.pronouns.length && pSet.includes(null)) {
    issues.push({ field: "pronouns", code: "pronouns_unrecognized", message: `Pronouns "${fields.pronouns.join(", ")}" weren't recognized. Please choose she, he, they or name only.` });
  } else if (pSet.length > 1) {
    issues.push({ field: "pronouns", code: "pronouns_conflict", message: "Different pronouns were given. Which should we use?" });
  } else if (pSet[0]) {
    pronouns = pSet[0];
  }

  // ---- age
  let ageRange: AgeRange | null = null;
  let ageDefaulted = false;
  const ages = [...new Set(fields.age.map(normalizeAge))];
  if (fields.age.length && ages.includes(null)) {
    issues.push({ field: "age", code: "age_invalid", message: `Age "${fields.age.join(", ")}" isn't one of 0-1, 1-3, 3-5, 5-7 or 7-9.` });
  } else if (ages.length > 1) {
    issues.push({ field: "age", code: "age_conflict", message: "More than one age was given." });
  } else if (ages[0]) {
    ageRange = ages[0];
  } else {
    ageRange = ctx.defaultAge;
    ageDefaulted = true;
    warnings.push({ field: "age", code: "age_defaulted", message: `No age given; using the book's default reading level (${ctx.defaultAge}).` });
  }

  // ---- theme: listing defines it; a different requested theme is a contradiction
  let theme: ThemeId | null = ctx.templateTheme;
  for (const t of fields.theme) {
    const id = isThemeId(t) ? t : themeAliases(t);
    if (!id) {
      issues.push({ field: "theme", code: "theme_unrecognized", message: `Theme "${t}" isn't available for this book.` });
      theme = null;
    } else if (id !== ctx.templateTheme) {
      issues.push({ field: "theme", code: "theme_conflict", message: `This listing is the "${ctx.templateTheme}" book, but "${t}" was requested.` });
      theme = null;
    }
  }

  const pronunciation = fields.pronunciation[0] ? cleanText(fields.pronunciation[0], 60) : null;
  const favorites = fields.favorites.length ? cleanText(fields.favorites.join(", "), 200) : null;
  const appearance = fields.appearance.length ? cleanText(fields.appearance.join(", "), 200) : null;

  return {
    childFirstName,
    pronunciation,
    pronouns,
    pronounsProvided: fields.pronouns.length > 0,
    ageRange,
    ageDefaulted,
    theme,
    favorites,
    appearance,
    sanitizedRaw: raw,
    issues,
    warnings,
    valid: issues.length === 0 && Boolean(childFirstName) && Boolean(theme) && Boolean(ageRange),
  };
}

export function clarificationMessage(p: ParsedPersonalization, buyerFirstName: string | null, shopName: string, maxChars: number): { subject: string; body: string } {
  const greet = buyerFirstName ? `Hi ${buyerFirstName},` : "Hi there,";
  const lines = p.issues.map((i) => `• ${i.message}`);
  return {
    subject: "Quick question about your personalized book",
    body: [
      greet,
      "",
      `Thank you so much for your order from ${shopName}! Before we create your book, we need to double-check a detail so everything is spelled and written exactly right:`,
      "",
      ...lines,
      "",
      "Could you reply with the details in this format?",
      buyerInstructions(maxChars),
      "",
      "We won't start printing until we hear back, so your book will be just right.",
      "",
      "Warmly,",
      shopName,
    ].join("\n"),
  };
}
