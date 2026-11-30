import { describe, it, expect } from "vitest";
import { writeFromTemplate, fillTokens, type Manuscript } from "@/lib/book/manuscript";
import { runStoryQa, overlapRatio } from "@/lib/book/qa";
import { THEME_IDS, THEMES } from "@/lib/book/themes";

const base = (theme = "fairy_tale" as const, name = "Amelia", pronouns: "she" | "he" | "they" | "name_only" = "she") =>
  writeFromTemplate({ theme, childFirstName: name, pronouns, ageRange: "3-5", storyPageCount: 9, brandVoice: "", language: "en" });
const qaOpts = { childFirstName: "Amelia", pronouns: "she" as const, ageRange: "3-5" as const, expectedStoryPages: 9, allowedProperNouns: ["Cloud", "Queen"] };

describe("story generation (template writer)", () => {
  it("generates a complete page-by-page manuscript with the child as the hero for every theme and pronoun mode", () => {
    for (const theme of THEME_IDS) {
      for (const pronouns of ["she", "he", "they", "name_only"] as const) {
        const m = writeFromTemplate({ theme, childFirstName: "Amelia", pronouns, ageRange: "3-5", storyPageCount: Math.min(9, THEMES[theme].beats.length), brandVoice: "", language: "en" });
        expect(m.pages[0]!.kind).toBe("front_cover");
        expect(m.pages.at(-1)!.kind).toBe("back_cover");
        expect(m.title).toContain("Amelia");
        const r = runStoryQa(m, { ...qaOpts, pronouns, expectedStoryPages: Math.min(9, THEMES[theme].beats.length), allowedProperNouns: ["Cloud", "Queen", "Christmas", "Happy", "Birthday"] });
        expect(r.errors, `${theme}/${pronouns}: ${JSON.stringify(r.errors)}`).toEqual([]);
        expect(r.warnings.filter((w) => w.code === "spelling"), `${theme}/${pronouns}`).toEqual([]);
      }
    }
  });

  it("name-only mode never uses gendered pronouns for the child", () => {
    const m = base("bedtime" as never, "Kai", "name_only");
    const story = m.pages.filter((p) => p.kind === "story").map((p) => p.text).join(" ");
    expect(story).not.toMatch(/\b(he|she|him|her|his|hers)\b/i);
  });

  it("applies verb agreement for they/them", () => {
    expect(fillTokens("{They} help{s} and {is} happy", "Sam", "they")).toBe("They help and are happy");
    expect(fillTokens("{They} help{s} and {is} happy", "Sam", "she")).toBe("She helps and is happy");
  });
});

describe("story QA", () => {
  it("catches a misspelled child name", () => {
    const m = base();
    const bad: Manuscript = { ...m, pages: m.pages.map((p) => (p.pageNumber === 5 ? { ...p, text: p.text.replace("Amelia", "Amelai") } : p)) };
    const r = runStoryQa(bad, qaOpts);
    expect(r.errors.map((e) => e.code)).toContain("name_misspelled");
  });

  it("blocks unsafe content, franchise references and unfilled tokens", () => {
    const m = base();
    const bad: Manuscript = { ...m, pages: m.pages.map((p) => (p.pageNumber === 6 ? { ...p, text: "Amelia met Elsa and a scary monster with a knife. {name}" } : p)) };
    const codes = runStoryQa(bad, qaOpts).errors.map((e) => e.code);
    expect(codes).toContain("unsafe_content");
    expect(codes).toContain("blocked_reference");
    expect(codes).toContain("unfilled_token");
  });

  it("detects copying of stored competitor text", () => {
    const m = base();
    const competitor = m.pages.filter((p) => p.kind === "story").map((p) => p.text).join(" ");
    expect(overlapRatio(competitor, competitor)).toBe(1);
    expect(runStoryQa(m, { ...qaOpts, referenceTexts: [competitor] }).errors.map((e) => e.code)).toContain("possible_copying");
  });

  it("checks page sequence, page count and empty pages", () => {
    const m = base();
    const bad: Manuscript = { ...m, pages: m.pages.map((p) => (p.pageNumber === 4 ? { ...p, text: "" } : p)) };
    const codes = runStoryQa(bad, { ...qaOpts, expectedStoryPages: 10 }).errors.map((e) => e.code);
    expect(codes).toContain("empty_page");
    expect(codes).toContain("story_page_count");
  });

  it("flags spelling mistakes as warnings", () => {
    const m = base();
    const bad: Manuscript = { ...m, pages: m.pages.map((p) => (p.pageNumber === 7 ? { ...p, text: p.text + " The castel was beautful." } : p)) };
    const r = runStoryQa(bad, qaOpts);
    expect(r.warnings.filter((w) => w.code === "spelling").length).toBeGreaterThanOrEqual(2);
    expect(r.fullyPassed).toBe(false);
  });
});
