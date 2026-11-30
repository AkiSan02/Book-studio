# Book Studio — Implementation Plan

_Last updated: 2026-11-29 (UTC). Status legend: ✅ done · 🟡 partial / mock-only · ⛔ blocked on an external approval or credential._

## 0. Repository inspection (done first)

| Item | Finding |
|---|---|
| Existing code | None. `/home/user` was an empty, non-git directory. No framework, database, auth, routes, design system, env vars, tests or automation existed. |
| Reuse | Nothing to reuse or preserve. The app lives in its own folder `book-studio/` so nothing else is affected. |
| Tooling available | Node 22, npm 10, PostgreSQL client, Docker, Chromium + Playwright pre-installed. |
| Network | Package registries reachable. Etsy/Printify/OpenAI/Gemini docs hosts were added to the environment allowlist for doc verification. `help.etsy.com` is bot-protected and could not be read automatically (see `docs/PLATFORM_LIMITATIONS.md`). |

## 1. Architecture decisions

| Concern | Decision | Why |
|---|---|---|
| Language | TypeScript (strict) everywhere | Requested; one language for UI, jobs, adapters, tests. |
| Web app | Next.js 15 (App Router, server components, server actions) | Production-ready, deploys to Vercel or any Node host. Secrets never reach the client because all provider calls are server-only modules (`import "server-only"` guard). |
| Database | PostgreSQL via Drizzle ORM + SQL migrations in `drizzle/` | Normalized relational model, unique constraints, indexes, foreign keys. |
| Zero-config local DB | PGlite (embedded Postgres, WASM) when `DATABASE_URL` is unset | The app and the full test suite run with no external services. Same SQL and same migrations as production Postgres. |
| Durable jobs | Postgres-backed queue (`jobs`, `job_steps`, `side_effects`) with `FOR UPDATE SKIP LOCKED` leasing, lease expiry, exponential backoff, dead-letter state, concurrency keys, memoized steps | Jobs survive deploys/worker restarts because all state is in Postgres. Two runners: a long-running worker (`npm run worker`) for Docker/VM hosts, and `/api/cron/tick` (bounded batch per invocation, protected by `CRON_SECRET`) for Vercel Cron. No long-running serverless process is assumed. |
| Idempotency | Every external side effect goes through `withSideEffect(key)` (unique key ledger). Printify orders also use Printify's own `external_id` (HTTP 409 on duplicates). Etsy receipts are unique per workspace. Job enqueue is unique on `(workspace_id, idempotency_key)`. | Retries can never duplicate listings, uploads, orders or files. |
| Object storage | `StorageAdapter` with local filesystem (dev) and S3-compatible (prod) implementations; sensitive files (child photos, personalization exports) are AES-256-GCM encrypted before storage | Works on any S3-compatible store (AWS S3, Cloudflare R2, Supabase, MinIO). |
| Secrets | OAuth tokens/API keys encrypted with AES-256-GCM using `APP_ENCRYPTION_KEY`; provider keys only from env; redaction in logs/audit | Least exposure. |
| Auth | Email + password (scrypt), opaque session tokens (hashed in DB), httpOnly/secure/SameSite=Lax cookies, 12-hour sliding expiry, roles owner/admin/operator/viewer | Self-contained; no third-party IdP required. |
| Story generation | Provider adapter: Anthropic Claude (structured output with Zod schema) or the built-in **template writer** (deterministic, offline, no cost) | Real AI where configured; always-working local mode. |
| Illustrations | Provider adapters: OpenAI Images, Google Gemini image models, deterministic **sample illustrator** (SVG → PNG), and **manual upload** (for Midjourney/Canva or human artists — no API automation of those websites) | Honest about which tools have APIs. |
| Layout & print | In-app deterministic renderer: fontkit text layout → pdf-lib (PDF with embedded, subset fonts, TrimBox/BleedBox) and sharp (per-page JPEG/PNG with text converted to vector paths, so output is identical on every machine) | Repeatable, no desktop design app needed. |
| Spelling | `nspell` + `dictionary-en` (Hunspell) plus a custom children's-book word list | Real dictionary check, not a stub. |
| Tests | Vitest (unit + integration on PGlite with mocked providers), Playwright E2E against `next start` with sample data | No live accounts or paid calls. |

### Data flow (order fulfillment)

```
Etsy order.paid webhook (signed) ─┐
Conservative receipt polling ─────┴─> ingest receipt (idempotent on receipt_id)
  -> parse single personalization text field -> validate
       ├─ invalid/missing -> status NEEDS_CLARIFICATION + drafted buyer message (manual send in Etsy Messages)
       └─ valid -> story job (template or Claude) -> QA (spelling, name, pronouns, reading level, safety, originality)
            -> character bible -> illustrations (provider / sample / manual import, consistent bible + seed/reference)
            -> render PDF + page images (versioned assets) -> preflight vs. live printer spec
            -> margin check (live costs) -> budget reservation
            -> APPROVAL (default) ──approve──> Printify upload images + create order (external_id = stable key)
            -> [approval] send_to_production -> Printify webhooks (shipment) -> Etsy createReceiptShipment (tracking)
            -> retention timer deletes child data & intermediates
```

## 2. Modules & workflows

Each workflow has a stable ID, trigger, I/O, permissions, mode, cost estimate, rate limit, retry/timeout, idempotency key, approval gate, audit and recovery plan. The canonical definitions live in code: `src/lib/automation/workflows.ts` (rendered in the Automation Center) and are summarized in `docs/OPERATIONS.md`.

| Workflow ID | Trigger | Consequential external action? | Default mode |
|---|---|---|---|
| `research.etsy_search` | Manual / schedule | No (read-only official API) | Approval (no gate needed; read-only) |
| `book.generate_sample` | Manual | Paid AI calls if a live provider is chosen | Approval for paid generation |
| `listing.sync_draft` | Manual / template approved | Creates/updates an Etsy **draft** listing | Approval |
| `listing.publish` | Manual | Makes a listing public | Approval (always on first release) |
| `order.ingest` | Etsy webhook / poll schedule | No | Auto-safe (read-only) |
| `order.prepare` | After ingest | Paid AI calls | Approval for paid generation |
| `order.submit_production` | After approval | Spends money at Printify | Approval |
| `order.send_to_production` | After approval | Spends money / starts production | Approval |
| `order.sync_tracking` | Printify webhook / poll | Updates Etsy receipt tracking (buyer notified) | Approval |
| `retention.sweep` | Hourly schedule | Deletes local data only | Auto (local only) |
| `integrations.refresh_tokens` | Schedule | Token refresh only | Auto (local only) |

## 3. Progress

### Phase 1 — Foundations
- ✅ Project scaffold, strict TS, ESLint, Tailwind, Vitest, Playwright, CI workflow
- ✅ Environment validation (`src/lib/config/env.ts`) and `.env.example`
- ✅ Database schema (34 tables), migrations, PGlite/Postgres client, seed (SAMPLE DATA)
- ✅ Auth, sessions, RBAC, first-run owner setup protected by `SETUP_TOKEN` in production
- ✅ Crypto (AES-256-GCM), redaction, input/URL/filename validation, SSRF guard
- ✅ Audit log, status timelines, notifications, provider error log

### Phase 2 — Automation core
- ✅ Durable job queue (leasing, retries with backoff + jitter, dead-letter, timeouts, concurrency keys, memoized steps, pause/resume)
- ✅ Side-effect ledger for idempotent external calls
- ✅ Modes (draft / approval / auto) with dry-run requirement + per-action opt-in for auto
- ✅ Budgets (daily/weekly/monthly/per-job/per-order) with server-side reservations and hard caps
- ✅ Approvals inbox (approve / reject / edit-and-approve), expected cost, QA evidence
- ✅ Global pause-all and per-workflow pause; test mode that forces sandbox adapters

### Phase 3 — Book engine
- ✅ Personalization parser/validator (first name, pronunciation, pronouns, age range, theme, optional preferences; never DOB; photo only with consent)
- ✅ Story generation: Claude adapter (structured output) + deterministic template writer (5 original themes)
- ✅ Story QA: spelling (Hunspell), name/pronoun use, page sequence, reading level, safety terms, franchise/living-artist blocklist, n-gram overlap vs. stored competitor text
- ✅ Character bible + per-page prompts with fixed style block
- ✅ Illustration adapters: OpenAI, Gemini, sample illustrator, manual upload
- ✅ Layout engine + PDF and page-image renderer with bleed/trim/safe area
- ✅ Preflight (page count, size, resolution/effective DPI, bleed/safe zones, fonts embedded, file size, PDF re-parse, spec provenance)
- ✅ Mockups (local digital preview, labeled) + provider mockups when Printify returns them
- ✅ Margin calculator (live catalog costs + configured Etsy fee assumptions, labeled separately)

### Phase 4 — Integrations
- ✅ Etsy OAuth 2.0 + PKCE + state, token refresh, revoke (local), connection test
- ✅ Etsy listings: draft create/update, image upload, personalization question, publish (gated)
- ✅ Etsy receipts: webhook (signature + timestamp verification, replay protection) and polling fallback
- ✅ Etsy tracking (createReceiptShipment) — gated
- ✅ Etsy research via official `findAllListingsActive` + manual/CSV import for third-party estimates
- ✅ Printify: PAT auth, shops, catalog search for book blueprints, variants/placeholders, shipping, uploads, order create (external_id), shipping calc, send_to_production, cancel, webhook verification (`X-Pfy-Signature`)
- ✅ Sandbox (mock) adapters for Etsy and Printify that persist provider-side objects so idempotency is testable
- 🟡 Live Etsy/Printify calls are implemented against the docs but **not exercised against real accounts** (no credentials in this environment)
- ⛔ Whether Printify's live catalog offers a multi-page children's book with per-page interior placeholders must be confirmed with your account (the public API reference only shows apparel/journal examples). The app checks this at runtime and falls back to manual print-file handoff if not.

### Phase 5 — UI
- ✅ Overview, Workspace (Research, Books, Listings, Orders, Analytics), Automation Center, Integrations (+ setup wizard), Approvals Inbox, Assets & Documents, Settings
- ✅ Empty/loading/error/blocked/success states, confirmation dialogs, keyboard focus styles, SAMPLE DATA badges, timelines

### Phase 6 — Quality
- ✅ Unit, integration and E2E tests; acceptance tests mapped in `docs/ACCEPTANCE.md`
- ✅ Lint, typecheck, migration check, production build in CI (`.github/workflows/ci.yml`, incl. a real PostgreSQL migration job)

### Verification results (2026-11-29)
| Check | Result |
|---|---|
| `npm test` (unit + integration, in-memory Postgres, mocked providers) | 66/66 passed |
| `npm run test:e2e` (Playwright, production build, test mode) | 3/3 passed |
| `npm run lint`, `npm run typecheck`, `npm run db:check` | clean |
| `npm run build` | succeeds |
| Migrations + seed + sandbox test run on real PostgreSQL 16 | all 7 test-run checks passed |
| `npm run sample:book` | 14-page book, QA 0 errors/0 warnings, preflight all pass except the expected "SAMPLE spec" warning |

### Bugs found and fixed during verification
- Etsy token-revocation status was written inside a transaction that rolled back on the thrown error → now recorded after the transaction (covered by `providers.test.ts`).
- Revenue sync only ran on the job path, not direct ingest → moved into ingest (idempotent).
- `provider_errors` table was never written → job runner now records provider HTTP failures; shown on Integrations.

## 4. Remaining work / known gaps
1. Run the launch checklist (`docs/LAUNCH_CHECKLIST.md`) with your real Etsy app, Printify token and AI keys; then do one dry run per workflow.
2. Confirm the selected Printify book product's bleed/safe-zone numbers in the Integrations → Printer product screen (the API returns placeholder pixel sizes but not bleed; the app blocks production until you confirm).
3. Etsy policy specifics (AI disclosure wording, “who made” value with a production partner) must be re-checked against Etsy's current help pages before the first public listing; defaults are configurable.
4. Optional: replace the local mockup preview with Printify product mockups once a product exists in a Printify shop.
