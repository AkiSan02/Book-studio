# Book Studio

A single-purpose app for one business: **AI-assisted, personalized children's storybooks sold on Etsy and printed on demand by Printify.**

After a guided one-time setup it researches the niche through Etsy's official API, writes and checks original personalized stories, illustrates them with a consistent character, lays out print-ready square books, creates Etsy draft listings with honest disclosures, receives orders, prepares each personalized book, and submits it to the printer. Every consequential step (publishing, ordering, spending, buyer notifications) waits for your approval by default.

> **Honest scope.** Some steps can't or shouldn't be automated: Etsy app approval, OAuth consent, shop policies, buyer messages (Etsy's API has no messaging endpoint), refunds, Printify billing, and your editorial review of templates. See [`docs/PLATFORM_LIMITATIONS.md`](docs/PLATFORM_LIMITATIONS.md).

## What's in the box

| Area | What it does |
|---|---|
| **Overview** | Real status: jobs, pending approvals, verified revenue (sandbox values shown separately), integration warnings, schedule, notifications, activity |
| **Research** | Etsy `findAllListingsActive` search with per-signal provenance (`public` / `measured` / `ESTIMATE`), CSV import for third-party exports (always labeled estimates), opportunity scoring, differentiated-angle suggestions, copying checks |
| **Books** | Templates (theme, printer product, page count, providers) → sample proof with placeholder name → story QA + preflight → template approval. Manuscript editor (new versions), manual illustration import with license notes, print PDF download, margin view |
| **Listings** | Accurate listing copy (what you receive, personalization limits, timelines, returns, AI + production-partner disclosures), Etsy profiles, draft sync and publish through approvals |
| **Orders** | Signed webhooks + conservative polling, exactly-once ingest, personalization parsing (never guesses), clarification drafts, per-order timeline, Printify submission, tracking sync, cancel, child-data deletion, optional consented photo |
| **Approvals** | Preview, affected account, expected cost, margin, QA/preflight evidence, edit-and-approve, reject |
| **Automation Center** | Workflow catalog (trigger, permissions, cost, rate limit, retries, idempotency, approval gate, recovery), modes (draft / approval / auto with per-action opt-in), pause per workflow + pause-all, run history, dead-letter, reconciliation, sandbox **Test run** |
| **Integrations** | Setup wizard per provider: where to create credentials, exact scopes, connect/reconnect/revoke, connection test, token expiry, webhooks, printer product catalog + spec confirmation |
| **Assets** | Every file with version, source and license record |
| **Settings** | Brand voice, locale/time zone, pricing & fee assumptions, quality rules, disclosures, budgets (hard caps), retention, notifications |

## Quick start (local, no accounts needed)

Requirements: Node 20.11+ (22 recommended). No database server needed locally — the app embeds PGlite (real Postgres compiled to WASM) when `DATABASE_URL` is empty.

```bash
npm install
```

```bash
cp .env.example .env.local
```

```bash
npm run dev
```

Open http://localhost:3000 — the first visit goes to `/setup` to create the owner account (tick "Add SAMPLE templates"). Everything starts in **test mode**: Etsy and Printify calls go to local sandboxes.

Try the full loop in the browser: **Books → Generate sample → Proof → Approve → Create listing → fill the Etsy fields → Send draft to Etsy → Approvals → Approve → Create test order → Approvals**. Or click **Automation → Test run (sandbox)**.

Render a complete sample book to disk without a database:

```bash
npm run sample:book -- Sample fairy_tale
```

Output: `storage/sample-output/` (14 page JPEGs, `book.pdf`, `mockup.jpg`, `manuscript.json`, `preflight.json`).

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` / `npm run build` / `npm start` | Next.js dev server / production build / production server |
| `npm run worker` | Long-running durable job worker (Postgres deployments) |
| `npm run db:migrate` | Apply SQL migrations in `drizzle/` |
| `npm run db:seed` | Create an owner + SAMPLE data from `SEED_OWNER_EMAIL` / `SEED_OWNER_PASSWORD` (add `-- --reset-password` to reset) |
| `npm run db:generate` / `npm run db:check` | Generate / validate migrations from `src/lib/db/schema.ts` |
| `npm test` | Unit + integration tests (in-memory Postgres, mocked providers) |
| `npm run test:e2e` | Playwright end-to-end against a production build in test mode |
| `npm run lint` / `npm run typecheck` | ESLint / TypeScript |
| `npm run ci` | Everything CI runs |

## Production deployment

You need: PostgreSQL 15+, an S3-compatible private bucket, HTTPS, and the secrets in `.env.example` set in your host's secret manager.

**Option A — Docker / VM / Render / Fly (recommended):** run two processes from the same image:

```bash
npm run db:migrate && npm start
```

```bash
npm run worker
```

Set `INPROCESS_WORKER=false` on the web process. Workers can be scaled horizontally (jobs are leased with `SKIP LOCKED`).

**Option B — Vercel:** deploy the Next.js app, use a managed Postgres (Neon, Supabase, RDS) and S3/R2. `vercel.json` schedules `/api/cron/tick` every minute; set `CRON_SECRET` and Vercel sends it as a bearer token. All job state is in Postgres, so nothing depends on a long-running serverless process. For heavier volume, run `npm run worker` on a small container instead of cron.

After deploying: open `/setup?` with `SETUP_TOKEN` to create the owner, then follow **Integrations** and [`docs/LAUNCH_CHECKLIST.md`](docs/LAUNCH_CHECKLIST.md).

## User guide (short)

1. **Integrations** — connect Etsy (OAuth), select your Printify **API** store, add the printer product you'll use and confirm its trim/bleed/DPI from Printify's print guidelines.
2. **Settings** — set brand voice, time zone, price, fee assumptions, disclosures, **budgets** (production budgets start at $0 = blocked) and retention.
3. **Books** — create a template, generate a sample, read every page of the proof, fix text in the editor, then approve.
4. **Listings** — create the listing, choose Etsy profiles and production partner, send the draft (approval), review it on Etsy, request publish (approval).
5. **Automation → Test run**, then turn off test mode (Integrations → Go live).
6. Daily: check **Approvals** and **Orders**. Send clarification drafts from Etsy Messages. Approve production and tracking.

## Documentation

- [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md) — architecture, decisions, progress
- [`INTEGRATION_MATRIX.md`](INTEGRATION_MATRIX.md) — providers, endpoints, scopes, limits, docs checked
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — workflows, schedules, retries, pause/resume, cost controls, troubleshooting
- [`docs/SECURITY_AND_PRIVACY.md`](docs/SECURITY_AND_PRIVACY.md) — data handling, scopes, retention, deletion
- [`docs/PLATFORM_LIMITATIONS.md`](docs/PLATFORM_LIMITATIONS.md) — what can't be automated safely or via official APIs
- [`docs/LAUNCH_CHECKLIST.md`](docs/LAUNCH_CHECKLIST.md) — one-time credentials and approvals
- [`docs/BOOK_PRODUCTION_GUIDE.md`](docs/BOOK_PRODUCTION_GUIDE.md) — story, art, layout and print rules for this business
- [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md) — acceptance criteria → tests
