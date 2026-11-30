# Acceptance criteria → automated evidence

| Criterion | Test(s) |
|---|---|
| Complete sample personalized story with placeholder name and page-by-page manuscript | `tests/unit/story-qa.test.ts` › generates a complete page-by-page manuscript… (all 5 themes × 4 pronoun modes); `npm run sample:book` |
| Generate or manually import illustrations with consistent character | Character bible + reference sheet in `src/lib/workflows/book.ts`; `tests/unit/print-and-commerce.test.ts` renders all pages from one bible; manual upload path in Books (E2E covers the page) |
| Render a complete sample square book and validate dimensions, resolution, bleed, safe areas, fonts, page count, spelling, PDF integrity against the selected printer spec | `print-and-commerce.test.ts` › renders a complete book… / fails preflight for low-resolution art and unconfirmed specs / detects text that cannot fit; spelling in `story-qa.test.ts` |
| Sample margin from actual or clearly mocked costs | `print-and-commerce.test.ts` › margin (labels `sample`/`actual`/`assumption`) |
| Mock Etsy listing and mock order without publishing or charging | `automation.test.ts` › test run (all side effects `sandbox=true`); E2E third scenario |
| Process a mock order once; retries don't duplicate files or Printify orders | `order-flow.test.ts` › processes one order once… (duplicate ingest, re-run submit job → still 1 printer order, same file count); `automation.test.ts` side-effect ledger tests; `providers.test.ts` 409 handling |
| Missing/invalid personalization blocks production and creates a clarification draft | `order-flow.test.ts` › blocks production and drafts a clarification; `personalization.test.ts` |
| Child data retention/deletion and photo-consent rules | `privacy-auth-webhooks.test.ts` › child data protection (encryption at rest, consent refusal, metadata stripping, photo expiry, post-fulfillment deletion, audit) |
| Auth, authorization, validation | `privacy-auth-webhooks.test.ts` › authentication; `automation.test.ts` › only owners/admins decide; `security.test.ts` |
| Provider failures, token expiry/revocation | `providers.test.ts` |
| Background-job retries, idempotency, budget enforcement, approvals, audit logs, pause/resume | `automation.test.ts` |
| Webhook verification & idempotency | `security.test.ts`, `privacy-auth-webhooks.test.ts` › webhooks |
| UI loads, auth redirects, protected files, end-to-end approvals | `tests/e2e/smoke.spec.ts` |
