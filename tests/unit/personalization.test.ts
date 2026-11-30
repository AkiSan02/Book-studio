import { describe, it, expect } from "vitest";
import { parsePersonalization, clarificationMessage } from "@/lib/book/personalization";

const ctx = { templateTheme: "fairy_tale" as const, defaultAge: "3-5" as const, maxChars: 256 };

describe("personalization parsing", () => {
  it("parses a complete labeled entry", () => {
    const p = parsePersonalization({ text: "Name: Amelia | Say it like: ah-MEE-lee-ah | Pronouns: she | Age: 1-3 | Favorites: purple, bunnies" }, ctx);
    expect(p.valid).toBe(true);
    expect(p.childFirstName).toBe("Amelia");
    expect(p.pronouns).toBe("she");
    expect(p.ageRange).toBe("1-3");
    expect(p.favorites).toBe("purple, bunnies");
  });

  it("never guesses an unlabeled name", () => {
    const p = parsePersonalization({ text: "Mia she 2" }, ctx);
    expect(p.valid).toBe(false);
    expect(p.childFirstName).toBeNull();
    expect(p.issues.map((i) => i.code)).toContain("name_unlabeled");
  });

  it("flags conflicting names instead of picking one", () => {
    const p = parsePersonalization({ text: "Name: Mia\nName: Maya" }, ctx);
    expect(p.valid).toBe(false);
    expect(p.issues[0]!.code).toBe("name_conflict");
  });

  it("uses name-only wording when pronouns are not given (no gender inferred from the name)", () => {
    const p = parsePersonalization({ text: "Name: Olivia" }, ctx);
    expect(p.valid).toBe(true);
    expect(p.pronouns).toBe("name_only");
    expect(p.pronounsProvided).toBe(false);
  });

  it("rejects unrecognized pronouns and invalid names", () => {
    expect(parsePersonalization({ text: "Name: Leo | Pronouns: xyz" }, ctx).issues.map((i) => i.code)).toContain("pronouns_unrecognized");
    expect(parsePersonalization({ text: "Name: L3o!!" }, ctx).issues.map((i) => i.code)).toContain("name_invalid");
  });

  it("removes birth dates and never stores them", () => {
    const p = parsePersonalization({ text: "Name: Ava | born 03/14/2024 | Age: 1-3" }, ctx);
    expect(p.sanitizedRaw).not.toContain("03/14/2024");
    expect(p.warnings.map((w) => w.code)).toContain("date_removed");
    expect(p.valid).toBe(true);
  });

  it("treats a requested theme different from the listing as a contradiction", () => {
    const p = parsePersonalization({ text: "Name: Ava | Theme: Christmas" }, ctx);
    expect(p.valid).toBe(false);
    expect(p.issues.map((i) => i.code)).toContain("theme_conflict");
  });

  it("reads Etsy variation fields", () => {
    const p = parsePersonalization({ text: "Name: Noah", variations: [{ name: "Pronouns", value: "he" }] }, ctx);
    expect(p.pronouns).toBe("he");
  });

  it("drafts a clarification message listing every issue", () => {
    const p = parsePersonalization({ text: "Name: Mia | Name: Maya | Pronouns: q" }, ctx);
    const m = clarificationMessage(p, "Sam", "Book Studio", 256);
    expect(m.body).toContain("Hi Sam,");
    expect(m.body).toContain("More than one name");
    expect(m.body).toContain("weren't recognized");
    expect(m.body).toContain("Name: | Say it like:");
  });
});
