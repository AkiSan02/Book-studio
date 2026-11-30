# Book production guide (business-specific)

## Product concept
Original, warm picture books where the buyer's child is the hero. Built-in themes (all text original to this app): fairy-tale cloud kingdom, bedtime, first Christmas, birthday, forest-friends animal adventure. Add your own differentiated angle from Research (sibling edition, pronunciation-friendly dedication, bilingual edition you can proofread, grandparent message page…).

## Personalization we collect
First name (required), how to say it (optional), pronouns (she / he / they / name only — never inferred from the name), age range (sets reading level; defaults to the template's level if omitted), optional favorites/appearance notes. **Not** collected: last name, date of birth, photo (photo only with explicit adult consent, see Security & privacy).

Buyers type into Etsy's single personalization box:
`Name: Mia | Say it like: MEE-ah | Pronouns: she | Age: 1-3 | Favorites: purple, bunnies`
Unlabeled, conflicting or invalid entries block production and create a clarification draft.

## Story rules (enforced by QA)
- Child's name in the title and on at least half of the story pages, spelled exactly; near-misspellings are errors.
- Pronouns as chosen; "name only" uses no gendered words for the child.
- Max ~45 words per page (70 for ages 7–9); reading level checked against age.
- No frightening, violent, unsafe, romantic or discriminatory content; no franchises, trademarks, or living authors/artists; overlap with stored competitor text is blocked.
- Spelling checked with a Hunspell dictionary; warnings require human review (and block auto mode).

## Art rules
- One **character bible** per book: age look, appearance (buyer-provided or a neutral stylized default — never a likeness), outfit, palette, setting, fixed style block (no artist names), negative prompt.
- A character reference sheet is generated first and passed as an image reference to providers that accept one, so the protagonist stays consistent.
- Manual art: upload per page with source + license notes (stored with the file).
- Sample illustrator art is watermarked "SAMPLE ILLUSTRATION" — replace before selling.

## Layout & print
- Deterministic renderer: text is laid out with the font's own metrics (fontkit), drawn as real embedded text in the PDF and as vector outlines in page images — identical on every machine.
- Page = trim + bleed at the printer's DPI; text stays inside trim − safe margin; text auto-shrinks to a minimum size, then fails preflight instead of clipping.
- PDF: MediaBox/BleedBox = full bleed, TrimBox = trim; fonts embedded (subset); deterministic metadata.
- Preflight checks: spec provenance, page count/multiple, pixel size, DPI metadata, effective resolution (upscale factor), missing art, file sizes, text fit, safe area, PDF integrity, boxes, font embedding, and mapping of pages to the printer's print areas.
- The printer spec always comes from the selected live product plus your confirmation. The SAMPLE spec (8.5 in square, 0.125 in bleed, 300 dpi, 14 print areas) exists only for testing and blocks live production.

## Margin
Item price (+ buyer shipping) − Etsy fees (configured assumptions until actual fees arrive from Etsy's payment record) − printer product cost − printer shipping − AI cost. Each line is labeled `actual`, `live_catalog`, `assumption`, `estimate`, `sandbox` or `sample`.

## Listing images
Digital previews rendered from the approved sample, captioned "Digital preview … (illustrative, not a photo)". Never present a mockup as a customer photo; never fabricate reviews.
