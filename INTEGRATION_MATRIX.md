# Integration Matrix

Docs checked on **2026-11-29** directly from the official sources listed. Anything not confirmed from those sources is marked **UNVERIFIED** and handled conservatively in code.

| Provider | Purpose | Public API? | Auth | Scopes / permissions requested | Account-owner-only steps (manual) | Test status |
|---|---|---|---|---|---|---|
| Etsy Open API v3 | Research search, draft listings, images, personalization, receipts, tracking, payments (fees) | Yes | OAuth 2.0 Authorization Code + PKCE (S256) + `x-api-key: keystring:shared_secret` | `listings_r listings_w shops_r transactions_r transactions_w` (no `listings_d`, `email_r`, `address_*`, `profile_*`) | Create Etsy app, get it approved for the access level you need, register callback URL, configure webhooks in the Webhook Portal, set shipping/return/processing profiles and production partner in Shop Manager, verify AI/creativity disclosure in Shop Manager | Sandbox adapter: ✅ all flows tested. Live: implemented, not exercised (no credentials) |
| Etsy Webhooks | `order.paid`, `order.canceled`, `order.shipped`, `order.delivered` | Yes (portal-configured, not via API) | Signing secret `whsec_…`; HMAC-SHA256 over `webhook-id.webhook-timestamp.body`, base64; headers `webhook-id`, `webhook-timestamp`, `webhook-signature` | n/a | Subscribe the endpoint `/api/webhooks/etsy` in the Etsy Webhook Portal and paste the signing secret into the environment | ✅ signature, replay window, idempotency tested |
| Printify API v1 | Catalog (blueprints, providers, variants, placeholders, shipping), uploads, orders, send-to-production, cancel, webhooks | Yes | Personal Access Token (Bearer, valid 1 year) + mandatory `User-Agent`. OAuth 2.0 for multi-merchant platforms (not needed here) | Token scopes to select: `shops.read catalog.read uploads.read uploads.write orders.read orders.write webhooks.read webhooks.write` (no `products.write` unless you use provider mockups; no `shops.manage`) | Create Printify account, add a store of type **API** (not the Etsy-connected store — avoids duplicate orders), add billing in Printify, choose manual order approval in Printify settings, generate token | Sandbox adapter: ✅. Live: implemented, not exercised |
| Anthropic API | Story manuscript, title, synopsis, dedication, back-cover copy (structured JSON) | Yes | `ANTHROPIC_API_KEY` (server env) | n/a | Create API key, set spend limit in Console | Mocked in tests; template writer used offline |
| OpenAI Images | Illustrations (primary or secondary) | Yes | `OPENAI_API_KEY` | n/a | Create key, set usage limit | Mocked in tests |
| Google Gemini API | Illustrations (secondary) | Yes | `GEMINI_API_KEY` | n/a | Create key in AI Studio | Mocked in tests |
| Midjourney | Illustrations | **No supported public API confirmed** | — | — | Generate manually, then **upload in Book → Illustrations** with license notes | Manual path ✅ |
| Canva | Layout | Not used for layout (in-app renderer). Canva has a Connect API but it is not required | — | — | Optional manual export/upload | Manual path ✅ |
| ChatGPT / Gemini apps (UI) | Story drafting | UI apps are not automated | — | — | Paste text into the manual manuscript editor if preferred | Manual path ✅ |
| Third-party Etsy research tools (browser extensions) | Sales/revenue estimates | No supported API assumed | — | — | Export CSV from the tool (if its terms permit) and import in Research → Import; values are stored as `estimate` | ✅ |
| Object storage (S3-compatible) | Files | Yes | Access key / secret in env | Bucket-scoped key (Get/Put/Delete on one bucket) | Create bucket with private ACL, enable encryption at rest | Local FS adapter tested; S3 adapter compiled, not exercised |

## Etsy Open API v3 — details (from developers.etsy.com and the OpenAPI spec `https://www.etsy.com/openapi/generated/oas/3.0.0.json`)

* Base URL `https://api.etsy.com/v3/` (equivalent `openapi.etsy.com`).
* `x-api-key` header **must be `keystring:shared_secret`** on every request.
* Authorize: `GET https://www.etsy.com/oauth/connect` with `response_type=code, client_id, redirect_uri (https, exact match), scope (space-separated), state, code_challenge, code_challenge_method=S256`. PKCE is mandatory.
* Token: `POST https://api.etsy.com/v3/public/oauth/token` (form-encoded) `grant_type=authorization_code|refresh_token`. Access token lifetime **3600 s**; refresh token **90 days**. Token is prefixed with the numeric user id (`12345678.xxxxx`).
* Rate limits: per API key QPS and sliding-24h QPD, exposed in `x-limit-per-second`, `x-remaining-this-second`, `x-limit-per-day`, `x-remaining-today`; 429 with `retry-after`. The client honors `retry-after` and backs off.
* Endpoints used:
  * `GET /v3/application/users/me` (shops_r) — connection test, shop id
  * `GET /v3/application/shops/{shop_id}` — shop info
  * `GET /v3/application/listings/active?keywords=&limit=&offset=&sort_on=&min_price=&max_price=&taxonomy_id=` — research (API key only). Returns public fields such as `price`, `num_favorers`, `is_personalizable`, `listing_type`, `creation_timestamp`, `url`. **No sales, revenue, views or conversion data** is available from this endpoint.
  * `POST /v3/application/shops/{shop_id}/listings` (listings_w) — createDraftListing. Required: `quantity, title, description, price, who_made, when_made, taxonomy_id`; also `type=physical`, `shipping_profile_id` (required for physical), `return_policy_id`, `readiness_state_id` (processing profile), `production_partner_ids`, `tags`, `materials`, `is_supply=false`.
  * `PATCH /v3/application/shops/{shop_id}/listings/{listing_id}` (listings_w) — updateListing; `state=active` **publishes** a draft (gated by approval).
  * `POST /v3/application/shops/{shop_id}/listings/{listing_id}/images` (multipart, listings_w) — `image`, `rank`, `overwrite`, `alt_text`.
  * `POST /v3/application/shops/{shop_id}/listings/{listing_id}/personalization` (listings_w) — personalization questions. **Currently only a single `text_input` question is supported**, so all personalization is collected through one structured text field (max characters configurable) and parsed by the app.
  * `GET /v3/application/shops/{shop_id}/shipping-profiles`, `/policies/return`, `/readiness-state-definitions`, `/production-partners` (shops_r) — setup wizard pickers.
  * `GET /v3/application/shops/{shop_id}/receipts?was_paid=true&min_created=&limit=&offset=` and `/receipts/{receipt_id}` (transactions_r). Personalization is in `transactions[].variations[]` (`formatted_name`, `formatted_value`, `question_id`).
  * `GET /v3/application/shops/{shop_id}/receipts/{receipt_id}/payments` (transactions_r) — **verified** fees and net amounts (`amount_fees`, `amount_net`).
  * `POST /v3/application/shops/{shop_id}/receipts/{receipt_id}/tracking` (transactions_w) — createReceiptShipment.
* **No messaging endpoint** exists in the v3 spec → buyer clarification messages are drafted in-app and must be sent manually in Etsy Messages.
* **No AI-disclosure field** exists in the listing API → disclosure is written into the description, and the Shop Manager creativity/AI attribute must be set by the seller manually (UNVERIFIED whether such a toggle exists for your shop type; check Shop Manager).
* Webhooks: events `order.paid`, `order.canceled`, `order.shipped`, `order.delivered`, `listing.*`, `inventory.*`. Payload contains `event_type`, `resource_url`, `shop_id`. Retries with backoff up to ~1.5 days. Verified per docs.

## Printify API — details (from developers.printify.com, single-page reference)

* Base URL `https://api.printify.com/v1/`. `Authorization: Bearer <token>` + **required `User-Agent`**. JSON UTF-8. No CORS (server-side only).
* PAT valid for **one year**; OAuth tokens 6 h with refresh (not used).
* Rate limits: **600 req/min** global; **catalog 100 req/min**; product publishing 200 / 30 min; error responses must stay **< 5%** of requests.
* Endpoints used:
  * `GET /v1/shops.json` — pick the API store; the app **refuses** an Etsy-connected store for API orders (`sales_channel`) because Printify's own Etsy integration would also import the same order.
  * `GET /v1/catalog/blueprints.json`, `/blueprints/{id}.json`, `/blueprints/{id}/print_providers.json`, `/blueprints/{id}/print_providers/{pp}/variants.json` (variants include `placeholders[{position, width, height, decoration_method}]`), `/shipping.json`.
  * `POST /v1/uploads/images.json` — `{file_name, url}` or `{file_name, contents(base64)}`; base64 recommended only ≤ 5 MB (the app uses JPEG pages under that limit, or a pre-signed URL when S3 is configured).
  * `POST /v1/shops/{shop_id}/orders.json` — order with on-the-fly product: `external_id, label, line_items[{blueprint_id, print_provider_id, variant_id, print_areas{position: url|[{src,x,y,scale,angle}]}, quantity, external_id}], shipping_method (1 standard), send_shipping_notification=false, address_to{…}`. **409 if `external_id` already exists** (response includes the existing order id) — used as a second idempotency layer.
  * `POST /v1/shops/{shop_id}/orders/shipping.json` — shipping cost.
  * `POST /v1/shops/{shop_id}/orders/{order_id}/send_to_production.json` — production (charges the merchant) — always gated.
  * `POST /v1/shops/{shop_id}/orders/{order_id}/cancel.json`.
  * `GET /v1/shops/{shop_id}/orders/{order_id}.json` — status / shipments / costs (`line_items[].cost`, `shipping_cost` in cents).
  * Webhooks `POST /v1/shops/{shop_id}/webhooks.json` topics `order:created`, `order:updated`, `order:sent-to-production`, `order:shipment:created`, `order:shipment:delivered`, `order:line-item:canceled`; signed with `X-Pfy-Signature: sha256=<hex HMAC-SHA256 of raw body>`.
* **VERIFIED against the owner's live account (2026-11-29):** the catalog has multi-page books with one print area per page:
  * Softcover Photo Book — blueprint **2733**, providers 99 (Printify Choice), 28 (District Photo), 94 (Harrier); 8×8 in Glossy (149010) / Matte (149011); print areas `cover` 4790×2400 px (back + front wrap) and `page_1…page_20` 2400×2400 px (provider 94: 2469 px). **Production cost $8.08** (read from a temporary unpublished product, then deleted). US shipping $5.49 first item / $1.99 additional. Handling 10 days.
  * Hardcover Photo Book — blueprint **2737**; 8×8 (149190/149191), 11×8.5, 12×12; `cover` wrap 5370×2850 (8×8) + `page_1…page_24` 2325×2325. Cost **$11.42** (8×8). Wrap includes board/spine geometry → needs Printify's template before use.
  * Board Book — blueprint **2727**, 6×6, `cover` 3863×1875 + `spread_1…spread_10` (two-page spreads). Not yet supported by the renderer.
  * The app supports the `cover` wrap (back cover left half, front right half) and an art/text spread layout that fills the 20 interior pages exactly (title, dedication, keepsake, 8 × [illustration + text], end).
  * Bleed/safe zone for these products is not published in the API; the app uses the conservative reading (0.125 in bleed inside the 2400 px page, text ≥ 0.5 in from every edge). Verify with one physical proof.
  * The store `My new store` (id 4126173) reports `sales_channel: disconnected` (not Etsy-connected), so Printify will not import Etsy orders a second time.
* The video's 8×8 in / 2400×2400 px / 300 DPI / USD 8.08 figures are **not used** anywhere as defaults; sample data uses an explicitly labeled “SAMPLE printer spec”.

## AI providers

| Provider | SDK (pinned) | Default model (env-overridable) | Notes |
|---|---|---|---|
| Anthropic | `@anthropic-ai/sdk@1.9` | `claude-opus-5-5` (`ANTHROPIC_MODEL`) | `client.beta.messages.parse` with Zod structured output, adaptive thinking, effort `medium`, server-side refusal fallback (`fallbacks: "default"`) enabled; `stop_reason === "refusal"` handled as a failed (non-retryable) step. |
| OpenAI | `openai@6` | `gpt-image-2` (`OPENAI_IMAGE_MODEL`) | Max native size 1536×1024/1024×1536/1024×1024 per SDK types → upscaled to print size; preflight records the upscale factor and blocks if source effective DPI is below your configured minimum. |
| Gemini | `@google/genai@1` | `gemini-2.5-flash-image` (`GEMINI_IMAGE_MODEL`) | Same upscale rules. |

OpenAI and Gemini parameters were verified against the pinned SDK type definitions (the docs sites render client-side); re-check model names before launch.
