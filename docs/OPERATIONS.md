# Operations

## Runtime model

- All job state lives in PostgreSQL tables `jobs`, `job_steps`, `side_effects`, `approvals`, `cost_ledger`. Deploys and worker restarts never lose work.
- Runners (pick one per deployment):
  - `npm run worker` — long-running loop; safe to run several copies.
  - `GET /api/cron/tick` with `Authorization: Bearer $CRON_SECRET` — one bounded pass (≈45 s) per call; schedule every minute.
  - In-process loop (`src/instrumentation.ts`) — automatic with embedded PGlite or `INPROCESS_WORKER=true`.
- Each pass: recover expired leases → enqueue due schedules → claim jobs (`FOR UPDATE SKIP LOCKED`, skipping paused workspaces/workflows and busy concurrency keys) → run.

## Workflows

The canonical definitions (trigger, inputs/outputs, permissions, actions, cost, rate limit, retry/timeout, idempotency key, approval gate, recovery) live in `src/lib/automation/workflows.ts` and are rendered in **Automation Center**.

| ID | Trigger / schedule | External side effects (gated) | Idempotency |
|---|---|---|---|
| `research.etsy_search` | manual | none (read-only) | `research:{keywords}:{hour}`; rows upserted by listing id |
| `book.generate` | manual | paid AI (story, art) | `book:{id}:v{n}`; assets unique per (book, page, scene, provider) |
| `listing.sync_draft` | manual | create/update Etsy draft, personalization, images | side-effect keys per listing/update/image hash |
| `listing.publish` | manual | listing → active (always human the first time) | `etsy:listing:{id}:publish:{updatedAt}` |
| `order.ingest` | webhook `order.paid`; poll every 30 min | none | unique (workspace, receipt id); webhook-id dedupe |
| `order.prepare` | after ingest / clarification | paid AI | `order:{id}:prepare:{personalizationId}` |
| `order.submit_production` | approval | Printify uploads + order create | `printify:order:{orderId}` + Printify `external_id` (409 on duplicates) |
| `order.send_to_production` | approval | Printify send_to_production (charge) | `printify:send:{printifyOrderId}` + status reconcile |
| `order.sync_tracking` | Printify shipment webhook | Etsy createReceiptShipment | `etsy:tracking:{orderId}:{number}` |
| `retention.sweep` | every 60 min | local deletion | `sched:retention.sweep:{bucket}` |
| `integrations.maintain` | every 30 min | token refresh | `sched:…:{bucket}` |

## Modes

- **Draft** — never calls an external write API, never spends.
- **Approval** (default) — prepares and checks everything, then creates an item in **Approvals**.
- **Auto** — only for actions you opt into individually, only after a passing **Test run**, only when QA/preflight fully pass, always within budgets. Never applies to the first public release of a listing.

## Retries, timeouts and dead letters

- Transient failures (network, 5xx, 429, timeouts) retry with exponential backoff (5 s → 1 h, jitter), honoring `retry-after`.
- Permanent failures (4xx validation, missing credentials, budget exceeded, refusals) go straight to **dead-letter** with a notification and an audit event.
- **Steps are memoized**: a retry resumes after the last completed step (e.g. already-generated pages are not regenerated or re-billed).
- **Unknown outcomes**: if a provider call was interrupted (timeout after sending), the side effect stays `pending`. Printify order creation is reconciled automatically via its `external_id` conflict. Others (e.g. Etsy listing creation, which has no idempotency key) are dead-lettered and shown under **Automation → Needs reconciliation**: check the provider, record "It happened"/"Did not happen", then **Retry**.
- Manual controls: **Retry** (resumes), **Cancel** (queued/blocked only), **Run now** (ingest, retention, maintenance).

## Pause / resume

- **Pause all automation** (header button) or per-workflow pause. Running jobs finish their current step; nothing new is claimed. Queued jobs stay queued. **Resume** continues where things stopped.

## Cost controls

- Budgets per scope (`ai`, `production`, `shipping`, `all`) and period (`daily`, `weekly`, `monthly`, `per_job`, `per_order`) are **hard caps** enforced server-side with an advisory lock.
- Every paid action reserves its estimate first (`cost_ledger.status = reserved`), then settles to the provider's actual or quoted amount. Released on cancel.
- Production budgets default to **$0 (blocked)** until you set them. In test mode, unconfigured caps don't block sandbox runs.
- A notification fires when any cap passes your warning threshold (default 80%).
- Ledger statuses: `verified` (provider-confirmed), `estimated`, `pending`, `reserved`, `released`, `hypothetical`. Overview/Analytics never mix sandbox money with real money. CSV export: **Analytics → Export ledger CSV**.

## Test run

**Automation → Test run** creates TEST records and runs listing sync → publish → invalid-personalization order (must block) → valid order → production approvals → sandbox shipment → tracking, all against sandbox adapters. It verifies exactly one printer order was created. A pass unlocks auto mode and going live.

## Troubleshooting

| Symptom | Where to look / what to do |
|---|---|
| Order stuck in `needs_clarification` | Order page → message draft → send it in Etsy Messages → paste the reply → **Re-check & continue** |
| Job `blocked` | Run page shows the reason (paused, draft mode, budget not set, manual art missing, QA failed). Fix, then **Retry** |
| `dead` job | Error + timeline on the run page; Automation → Needs reconciliation for unknown outcomes |
| Etsy `expired` | Integrations → Reconnect Etsy (refresh tokens last 90 days) |
| Printify 401 | Token expired (1 year) — create a new one and update `PRINTIFY_API_TOKEN` |
| Preflight fails "spec not confirmed" | Integrations → Printer products → confirm trim/bleed/safe/DPI from Printify's print guidelines |
| Preflight fails resolution | Use higher-resolution art or adjust Settings → Production quality rules deliberately |
| Webhook 401 | Wrong signing secret (`ETSY_WEBHOOK_SECRET` / `PRINTIFY_WEBHOOK_SECRET`) or server clock skew > 5 min |
| Health | `GET /api/health` |
