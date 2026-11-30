# Security & privacy

## Data inventory

| Data | Why | Storage | Who can see | Retention (default, configurable) |
|---|---|---|---|---|
| Child's first name, pronunciation, pronouns, age range, optional favorites/appearance | Write the personalized book | AES-256-GCM encrypted columns (`personalizations.*_enc`) | owner/admin/operator (decrypted only on the order page and in the print pipeline) | 30 days after fulfillment |
| Raw personalization text | Audit of what the buyer asked | Encrypted; date-like strings removed before storage | same | same |
| Child photo (**optional, off by default**) | Private human reference only | Encrypted blob, metadata stripped, `sensitive=true` | owner/admin only; access is audited; `no-store` | 7 days from upload (max 30) |
| Generated pages, art, PDFs for an order | Printing and reprints | Object storage | team | 30 days after fulfillment |
| Buyer name + shipping address | Printer delivery | Encrypted | used by the print step only | 90 days after fulfillment |
| Etsy/Printify tokens | API access | Encrypted (`oauth_grants`), provider keys in env only | never displayed | until revoked/expired |
| Accounting ledger | Bookkeeping | Plain (amounts, provider ids, no child data) | team | kept |

We never request a full date of birth, a surname for the child, or a photo by default. A birth date typed by a buyer is stripped before storage.

**Child photos are never sent to AI providers, never used for training, never public, never in logs or analytics.**

## Retention & deletion

- `retention.sweep` (hourly) deletes due personalization fields, photos, generated files, order PII, message drafts and old logs; each run writes an audit event.
- Owners/admins can **Delete child data now** on any order (typed confirmation). Accounting rows remain.
- Retention periods: Settings → Data retention. Child photos are capped at 30 days.

## Secrets

- Provider credentials come only from environment variables / your host's secret manager; `.env.example` contains placeholders only. The app never asks for secrets in forms or chat.
- OAuth tokens and refresh tokens are encrypted with `APP_ENCRYPTION_KEY` (32 random bytes). Rotating the key requires re-connecting providers.
- `src/lib/security/redact.ts` scrubs tokens, emails and personal fields from logs, audit data, errors and job results.
- All provider modules are server-only (guarded); the browser never receives tokens.

## OAuth (least privilege)

- **Etsy**: Authorization Code + PKCE (S256), single-use `state` bound to user + workspace, 10-minute expiry, exact https redirect URI. Scopes: `listings_r listings_w shops_r transactions_r transactions_w` only. Refresh under a lock; invalid refresh → connection marked expired + notification.
- **Printify**: personal access token with only `shops.read catalog.read uploads.read uploads.write orders.read orders.write webhooks.read webhooks.write`.
- Revocation: local tokens deleted; you also remove the app in Etsy account settings / delete the Printify token (instructions in Integrations).

## Application security

- Sessions: opaque 256-bit tokens, stored hashed, `httpOnly` + `Secure` (production) + `SameSite=Lax` cookies, 12-hour sliding expiry; login throttling; scrypt password hashes.
- Roles: `owner` (integrations, modes, budgets, retention), `admin` (approvals, settings, publishing, deletion), `operator` (create/prepare), `viewer` (read-only).
- CSRF: server actions are POST-only with Next.js origin checks; OAuth uses `state` + PKCE; cron uses a bearer secret.
- Webhooks: Etsy HMAC-SHA256 (`webhook-id.timestamp.body`, ±300 s replay window); Printify `X-Pfy-Signature`; deliveries deduplicated by id; raw bodies not stored.
- Uploads: size limits, magic-byte type detection, re-encoding (strips EXIF/GPS), sanitized file names, storage keys validated against path traversal.
- SSRF: the server fetches only fixed provider API hosts; data-derived URLs pass `assertSafeFetchUrl` (https, allowlist, no IP literals, public DNS only). Outbound fetches don't follow redirects.
- Headers: CSP, `X-Frame-Options: DENY`, `nosniff`, strict referrer policy. CSV export guards against formula injection.
- Files are served only through an authenticated, workspace-scoped route.

## Platform & content compliance

- Listings always include AI-use and production-partner disclosures and refuse "handmade" wording; who-made value is configurable (verify Etsy's current rules).
- Mockups are labeled "digital preview (illustrative, not a photo)". No reviews, testimonials or customer photos are generated.
- No scraping, no unofficial endpoints, no CAPTCHA/rate-limit evasion; Etsy research uses the official public search endpoint only.
- Story QA blocks franchise characters, trademarks and named living authors/artists; style prompts never name an artist.
