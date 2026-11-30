import crypto from "node:crypto";
import { THEMES, type ThemeId } from "./themes";
import type { AgeRange } from "./personalization";
import { cleanText } from "../security/validate";

export interface CharacterBible {
  childName: string;
  ageLook: string;
  appearance: string;
  appearanceSource: "buyer_provided" | "neutral_default";
  outfit: string;
  palette: string[];
  setting: string;
  styleBlock: string;
  negative: string;
  seed: number;
  /** values used by the sample illustrator */
  sample: { hair: string; skin: string; outfit: string; accent: string };
}

const AGE_LOOK: Record<AgeRange, string> = {
  "0-1": "a baby around one year old, sitting or crawling, very round proportions",
  "1-3": "a toddler around two years old, short and round, big head-to-body ratio",
  "3-5": "a preschool child around four years old",
  "5-7": "a young child around six years old",
  "7-9": "a child around eight years old",
};

/** Neutral defaults (used only when the buyer gave no appearance notes; illustrations are stylized, not a likeness). */
const NEUTRAL = [
  { hair: "#5A3B2E", skin: "#E8B996" },
  { hair: "#2B1E1A", skin: "#C68E64" },
  { hair: "#8A5A3C", skin: "#F1C8A6" },
  { hair: "#1F1A17", skin: "#8D5A3B" },
];

export function seedFrom(s: string) {
  return crypto.createHash("sha256").update(s).digest().readUInt32BE(0);
}

export function buildCharacterBible(opts: { theme: ThemeId; childName: string; ageRange: AgeRange; appearance?: string | null; seedKey: string; styleNotes?: string }): CharacterBible {
  const t = THEMES[opts.theme];
  const seed = seedFrom(opts.seedKey);
  const neutral = NEUTRAL[seed % NEUTRAL.length]!;
  const appearance = opts.appearance ? cleanText(opts.appearance, 200) : "";
  return {
    childName: opts.childName,
    ageLook: AGE_LOOK[opts.ageRange],
    appearance: appearance || "a simple, friendly stylized face with rosy cheeks, soft short hair",
    appearanceSource: appearance ? "buyer_provided" : "neutral_default",
    outfit: t.outfit,
    palette: t.palette,
    setting: t.setting,
    styleBlock: [
      "Original children's picture-book illustration, soft gouache and watercolor texture, rounded friendly shapes, gentle warm lighting",
      `limited palette ${t.palette.join(", ")}`,
      "same character design on every page: identical face shape, hair, outfit, proportions and colors",
      "full-bleed composition, important details away from the edges",
      opts.styleNotes ? cleanText(opts.styleNotes, 300) : "",
    ]
      .filter(Boolean)
      .join("; "),
    negative: "no text, no letters, no logos, no watermarks, no photographs, no real people, no existing cartoon or franchise characters, nothing scary",
    seed,
    sample: { hair: neutral.hair, skin: neutral.skin, outfit: t.palette[0]!, accent: t.palette[1]! },
  };
}

export function illustrationPrompt(bible: CharacterBible, scene: string, opts: { reserveTextArea: boolean; isCover?: boolean }) {
  return [
    bible.styleBlock,
    `Main character (the same child on every page): ${bible.ageLook}; ${bible.appearance}; wearing ${bible.outfit}.`,
    `World: ${bible.setting}.`,
    `Scene: ${scene}.`,
    opts.isCover ? "Cover composition: the child centered and joyful, leave the top third calm and simple for the title." : "",
    opts.reserveTextArea ? "Leave the bottom third of the image calm and uncluttered (text will be placed there)." : "",
    `Avoid: ${bible.negative}.`,
  ]
    .filter(Boolean)
    .join(" ");
}
