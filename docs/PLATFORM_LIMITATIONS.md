# Platform limitations — what this app does NOT automate

Verified against official documentation on 2026-11-29 unless marked otherwise.

## Must stay manual (account-owner or legal steps)

1. **Etsy developer app registration and approval**, callback URL registration, and any commercial-access review.
2. **OAuth consent** for Etsy (click "Allow") and creating the Printify personal access token.
3. **Etsy Webhook Portal** subscriptions (configured in Etsy's portal, not via API).
4. **Etsy shop setup**: identity/tax/payment verification, shipping profiles, return policy, processing profiles, production partner entry, shop policies, GPSR/EU details.
5. **Printify** account, billing method, creating an **API**-type store, and its own order-approval setting.
6. **Template approval and proof review** — human editorial judgment on story, art and layout before anything is listed.
7. **First public release** of every listing.

## No official API (manual path provided)

| Need | Why | What the app does instead |
|---|---|---|
| Messaging buyers (clarifications, updates) | Etsy Open API v3 has no conversation/message endpoint | Drafts the message; you send it in Etsy Messages and mark it sent |
| Refunds / Etsy cancellations | Not exposed for this use in v3 | You refund in Etsy; the app stops automation and cancels the Printify order if it's not yet in production |
| Competitor sales, revenue, views, conversion | Not available from Etsy's API | CSV import of third-party estimates (only if their terms allow), always labeled **ESTIMATE** |
| Midjourney, Canva, ChatGPT/Gemini apps | No supported automation of these UIs | Manual art upload per page with license notes; manual manuscript editing; Gemini/OpenAI **APIs** are supported |
| Etsy AI / creativity attribute on a listing | No such field in the listing API (OAS checked) | Disclosure text is enforced in the description; set any Shop Manager attribute yourself |
| Printify support cases for printed orders | Printed orders can't be canceled via API | App notifies you; use Printify support (reprint/refund requests) |

## Constraints the app enforces

- **Etsy personalization**: the API currently supports a single `text_input` question → buyers type labeled fields into one box; the app parses it and never guesses missing/ambiguous values.
- **Printify book products**: availability of a multi-page children's book with per-page print areas depends on the live catalog for your account and was **not confirmed** from the public docs (examples show apparel, notebooks, journals). The app reads the actual product's print areas; API submission is enabled only when every page maps to a print area. Otherwise it produces a manual print-file package (PDF + page images).
- **Printify specs**: the API returns placeholder pixel sizes, not trim, bleed or DPI. You confirm those from the product's print guidelines; production is blocked until then.
- **Printify uploads**: base64 uploads should stay under 5 MB (page JPEGs are sized accordingly); larger files require a public URL (S3 pre-signed URL).
- **AI image resolution**: current API image models generate ~1–1.5 MP images. Printing at 300 dpi requires upscaling; preflight measures effective DPI and blocks unless you explicitly allow bounded upscaling (with a human review warning).
- **Multi-book receipts** (several personalized books in one Etsy receipt) are flagged for manual handling in this version.
- **Rate limits**: Etsy per-key QPS/QPD (honors `retry-after`), Printify 600/min global, 100/min catalog, 200 publishes/30 min; error responses must stay below 5%.
- **Embedded PGlite** is for local use only; production requires PostgreSQL.

## Unverified items (check before launch)

- Etsy seller-policy pages (`help.etsy.com`) could not be fetched automatically (bot protection). Re-read Etsy's current rules on AI-generated items, "who made it" with production partners, and Creativity Standards; adjust Settings → Listing defaults.
- Whether Printify order `print_areas` accepts the media-library `preview_url` of an uploaded image or requires your own hosted URL — confirm in your first live dry run (use S3 pre-signed URLs if needed).
- Current OpenAI/Gemini image model names and prices (configurable via env).
