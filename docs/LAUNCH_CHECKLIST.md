# Launch checklist (one-time)

Tick these in order. Items marked 🔐 are account-owner steps no software can do for you.

## Infrastructure
- [ ] PostgreSQL 15+ provisioned; `DATABASE_URL` set
- [ ] Private S3-compatible bucket; `STORAGE_DRIVER=s3`, `S3_*` set (bucket-scoped key)
- [ ] `APP_URL` = your https URL; `APP_ENCRYPTION_KEY` (32 random bytes, base64); `SETUP_TOKEN`; `CRON_SECRET`
- [ ] `npm run db:migrate`; start web + worker (or Vercel cron)
- [ ] Open `/setup`, enter `SETUP_TOKEN`, create the owner account

## Etsy
- [ ] 🔐 Create an app at etsy.com/developers/your-apps; wait for approval if required
- [ ] 🔐 Register callback `https://<your-domain>/api/oauth/etsy/callback`
- [ ] Set `ETSY_KEYSTRING`, `ETSY_SHARED_SECRET`, `ETSY_REDIRECT_URI`; restart
- [ ] 🔐 Integrations → **Connect Etsy** → approve scopes `listings_r listings_w shops_r transactions_r transactions_w`
- [ ] Integrations → **Detect my shop** → **Test connection**
- [ ] 🔐 Webhook Portal: endpoint `/api/webhooks/etsy` for `order.paid`, `order.canceled`, `order.delivered`; set `ETSY_WEBHOOK_SECRET`
- [ ] 🔐 Shop Manager: shipping profile, return policy, processing profile, **production partner**, shop policies, payments/tax verification
- [ ] 🔐 Re-read Etsy's current AI-content and production-partner rules; adjust Settings → Listing defaults

## Printify
- [ ] 🔐 Create account, add billing, create a store of type **API** (not Etsy-connected)
- [ ] 🔐 Generate a token with scopes `shops.read catalog.read uploads.read uploads.write orders.read orders.write webhooks.read webhooks.write`; set `PRINTIFY_API_TOKEN`; restart
- [ ] Integrations → **Test connection** → **Save store** (store id)
- [ ] Set `PRINTIFY_WEBHOOK_SECRET` → **Register webhooks**
- [ ] Find a book product in the catalog; **Fetch & add** it; **Confirm spec** (trim, bleed, safe margin, DPI, max file size, product cost) from Printify's print guidelines
- [ ] Order one physical proof copy yourself and check print quality before selling

## AI (optional)
- [ ] `ANTHROPIC_API_KEY` (story), `OPENAI_API_KEY` and/or `GEMINI_API_KEY` (art) with provider-side spend limits
- [ ] Confirm model names in env and their current pricing

## Shop setup in the app
- [ ] Settings: brand voice, time zone, price, fee assumptions, disclosures, **budgets** (set production daily/weekly/monthly/per-order — they start at $0 = blocked), retention
- [ ] Books: create template with the confirmed printer product → generate sample → proof every page → approve
- [ ] Listings: create, choose profiles + production partner, send draft (approve), review on Etsy, request publish (approve)
- [ ] Automation → **Test run** passes
- [ ] Integrations → **Go live** (type GO LIVE)
- [ ] Keep all workflows in **Approval** mode for initial launch. Consider bounded Auto only after several clean orders.
