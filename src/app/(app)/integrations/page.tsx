import { desc, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { configuredProviders, env } from "@/lib/config/env";
import { ETSY_SCOPES } from "@/lib/providers/etsy";
import { PRINTIFY_SCOPES } from "@/lib/providers/printify";
import { Badge, Card, KeyVal, Notice, PageHeader, SampleBadge, StatusBadge, fmtDate, money } from "@/components/ui";
import { ActionForm, ConfirmAction, SubmitButton } from "@/components/client";
import { addPrinterProductAction, confirmSpecAction, connectPrintifyAction, registerPrintifyWebhooksAction, revokeIntegrationAction, searchCatalogAction, selectEtsyShopAction, setTestModeAction, testConnectionAction } from "@/app/actions/ops";

export default async function Integrations({ searchParams }: { searchParams: Promise<{ welcome?: string; etsy?: string; error?: string }> }) {
  const sp = await searchParams;
  const { db, ws, tz, u, prefs } = await pageCtx();
  const conns = await db.select().from(schema.integrationConnections).where(eq(schema.integrationConnections.workspaceId, ws));
  const c = (p: string) => conns.find((x) => x.provider === p);
  const cp = configuredProviders();
  const products = await db.select().from(schema.printerProducts).where(eq(schema.printerProducts.workspaceId, ws));
  const perrors = await db.select().from(schema.providerErrors).where(eq(schema.providerErrors.workspaceId, ws)).orderBy(desc(schema.providerErrors.at)).limit(10);
  const owner = hasRole(u, "owner");
  const appUrl = env().APP_URL.replace(/\/$/, "");
  const etsy = c("etsy");
  const printify = c("printify");
  const step = (n: number, title: string, done: boolean) => (
    <h3 className="mt-4 mb-1 font-semibold">
      {done ? "✅" : `${n}.`} {title}
    </h3>
  );
  return (
    <>
      <PageHeader title="Integrations & setup" subtitle="Connect only what this shop needs. Credentials live in the server environment or encrypted in the database — never in the browser, logs, or chat." />
      {sp.welcome ? <Notice tone="ok">Account created. Work through the steps below; you can explore everything in test mode first.</Notice> : null}
      {sp.etsy === "connected" ? <Notice tone="ok">Etsy authorized. Now confirm which shop to use (step 3).</Notice> : null}
      {sp.error ? <Notice tone="bad">Authorization failed: {sp.error}</Notice> : null}

      <Card title="Mode" actions={<Badge tone={prefs.testMode ? "info" : "ok"}>{prefs.testMode ? "Test mode" : "Live"}</Badge>}>
        <p className="mb-3 text-sm">In test mode every Etsy and Printify call goes to a local sandbox. Going live requires a passing test run (Automation Center). Approvals and budgets apply in both modes.</p>
        {owner ? (
          prefs.testMode ? (
            <ConfirmAction action={setTestModeAction} fields={{ testMode: "false" }} label="Go live…" requirePhrase="GO LIVE" title="Use live providers?" confirmLabel="Go live" body="Connected Etsy/Printify accounts will be used for real. Every consequential action still requires approval unless you have explicitly enabled bounded auto mode." />
          ) : (
            <ConfirmAction action={setTestModeAction} fields={{ testMode: "true" }} label="Return to test mode" tone="plain" title="Switch back to sandbox providers?" confirmLabel="Switch" body="New jobs will use sandboxes. Already-created provider orders are not affected." />
          )
        ) : null}
      </Card>

      <Card title="Etsy (Open API v3)" actions={<StatusBadge status={etsy?.status ?? "not_connected"} />}>
        <KeyVal items={[["Mode", etsy?.mode ?? "sandbox"], ["Shop", etsy?.displayName ?? etsy?.externalShopId ?? "—"], ["Scopes requested", ETSY_SCOPES.join(" ")], ["Scopes granted", etsy?.scopes.join(" ") || "—"], ["Access token expires", fmtDate(etsy?.tokenExpiresAt, tz)], ["Refresh token expires", fmtDate(etsy?.refreshExpiresAt, tz)], ["Last sync", fmtDate(etsy?.lastSyncAt, tz)], ["Last test", etsy?.lastTestAt ? `${fmtDate(etsy.lastTestAt, tz)} — ${etsy.lastTestOk ? "OK" : etsy.lastError}` : "never"]]} />
        {step(1, "Create an Etsy app (one time, manual)", cp.etsy)}
        <ol className="ml-5 list-decimal text-sm">
          <li>Go to <a href="https://www.etsy.com/developers/your-apps" target="_blank" rel="noreferrer">etsy.com/developers/your-apps</a> and create an app. Etsy reviews apps; personal-use access may be limited until approved.</li>
          <li>Register the callback URL exactly: <code>{appUrl}/api/oauth/etsy/callback</code> (https required).</li>
          <li>Copy the <strong>keystring</strong> and <strong>shared secret</strong> into your host&apos;s secret settings as <code>ETSY_KEYSTRING</code>, <code>ETSY_SHARED_SECRET</code>, and set <code>ETSY_REDIRECT_URI</code> to the callback URL. Restart the app.</li>
        </ol>
        <p className="muted mt-1 text-xs">Environment status: {cp.etsy ? "credentials present ✓" : "credentials missing"} · webhook secret {cp.etsyWebhook ? "present ✓" : "missing"}</p>
        {step(2, "Authorize your shop (OAuth with PKCE)", etsy?.status === "connected")}
        {owner && cp.etsy ? <a className="btn btn-primary" href="/api/oauth/etsy/start">{etsy?.status === "connected" ? "Reconnect Etsy" : "Connect Etsy"}</a> : <p className="muted text-sm">Available after step 1 (owner only).</p>}
        {step(3, "Confirm shop", Boolean(etsy?.externalShopId))}
        {owner && etsy?.status === "connected" ? <ActionForm action={selectEtsyShopAction}><SubmitButton>Detect my shop</SubmitButton></ActionForm> : null}
        {step(4, "Webhooks (optional, recommended)", cp.etsyWebhook)}
        <p className="text-sm">In the Etsy developer portal → Webhook portal, add endpoint <code>{appUrl}/api/webhooks/etsy</code> for <code>order.paid</code>, <code>order.canceled</code>, <code>order.delivered</code>. Put the signing secret (whsec_…) in <code>ETSY_WEBHOOK_SECRET</code>. Without webhooks, orders are polled every {"~"}30 minutes.</p>
        {step(5, "In Etsy Shop Manager (manual)", false)}
        <ul className="ml-5 list-disc text-sm">
          <li>Create a shipping profile, return policy and processing profile (used by listings).</li>
          <li>Add your print partner under Settings → Production partners and disclose it.</li>
          <li>Check Etsy&apos;s current rules on AI-assisted items and creativity attributes for your listings.</li>
        </ul>
        <div className="mt-4 flex flex-wrap gap-2">
          <ActionForm action={testConnectionAction}><input type="hidden" name="provider" value="etsy" /><SubmitButton className="btn">Test connection</SubmitButton></ActionForm>
          {owner && etsy?.status === "connected" ? <ConfirmAction action={revokeIntegrationAction} fields={{ provider: "etsy" }} label="Disconnect" tone="danger" title="Disconnect Etsy?" confirmLabel="Disconnect" body="Tokens are deleted here. To fully revoke, also remove the app in your Etsy account settings → Apps." /> : null}
        </div>
        <p className="muted mt-3 text-xs">Manual fallback: you can always create listings in Etsy yourself and copy text/images from Listings; orders can be entered via test/sandbox flows only — real orders require the API.</p>
      </Card>

      <Card title="Printify" actions={<StatusBadge status={printify?.status ?? "not_connected"} />}>
        <KeyVal items={[["Mode", printify?.mode ?? "sandbox"], ["Store", printify?.displayName ?? "—"], ["Token scopes to select", PRINTIFY_SCOPES.join(" ")], ["Token expires (1 year)", fmtDate(printify?.tokenExpiresAt, tz)], ["Last test", printify?.lastTestAt ? `${fmtDate(printify.lastTestAt, tz)} — ${printify.lastTestOk ? "OK" : printify.lastError}` : "never"]]} />
        {step(1, "Create a personal access token", cp.printify)}
        <ol className="ml-5 list-decimal text-sm">
          <li>In Printify: My Profile → Connections → generate a token with exactly the scopes above.</li>
          <li>Put it in your host&apos;s secrets as <code>PRINTIFY_API_TOKEN</code> (never paste it here), then restart.</li>
          <li>Add a store of type <strong>API</strong> (My Stores → Add new store → API). Do <em>not</em> use an Etsy-connected store: Printify would import the same Etsy order a second time.</li>
          <li>Add billing in Printify yourself and set orders to require manual approval in Printify too (defense in depth).</li>
        </ol>
        {step(2, "Select the API store", Boolean(printify?.externalShopId))}
        {owner && cp.printify ? (
          <ActionForm action={connectPrintifyAction} className="flex flex-wrap items-end gap-2">
            <label className="text-sm">Store id<input className="input" name="shopId" required inputMode="numeric" /></label>
            <label className="text-sm">Token created on<input className="input" name="tokenCreated" type="date" /></label>
            {PRINTIFY_SCOPES.map((s) => <input key={s} type="hidden" name="scopes" value={s} />)}
            <SubmitButton>Save store</SubmitButton>
          </ActionForm>
        ) : <p className="muted text-sm">Available after step 1 (owner only). Use “Test connection” to list your store ids.</p>}
        {step(3, "Webhooks", cp.printifyWebhook)}
        <p className="text-sm">Set <code>PRINTIFY_WEBHOOK_SECRET</code>, then register order webhooks to <code>{appUrl}/api/webhooks/printify</code>.</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <ActionForm action={testConnectionAction}><input type="hidden" name="provider" value="printify" /><SubmitButton className="btn">Test connection</SubmitButton></ActionForm>
          {owner ? <ActionForm action={registerPrintifyWebhooksAction}><SubmitButton className="btn">Register webhooks</SubmitButton></ActionForm> : null}
          {owner && printify?.status === "connected" ? <ConfirmAction action={revokeIntegrationAction} fields={{ provider: "printify" }} label="Disconnect" tone="danger" title="Disconnect Printify?" confirmLabel="Disconnect" body="The store selection is cleared. Delete the token in Printify too." /> : null}
        </div>
      </Card>

      <Card title="Printer products (book formats)" id="printer">
        <p className="muted mb-3 text-sm">The app never assumes a book size, page count, bleed or price. It reads the selected product&apos;s print areas and shipping from the live catalog; Printify&apos;s API does not return trim/bleed/DPI, so you confirm those from the product&apos;s print guidelines. Production stays blocked until you do.</p>
        <ActionForm action={searchCatalogAction} className="mb-3 flex flex-wrap items-end gap-2">
          <label className="text-sm">Search catalog<input className="input" name="q" placeholder="book, journal, hardcover…" /></label>
          <SubmitButton className="btn">Search</SubmitButton>
        </ActionForm>
        {hasRole(u, "admin") ? (
          <ActionForm action={addPrinterProductAction} className="mb-4 flex flex-wrap items-end gap-2">
            <label className="text-sm">Blueprint id<input className="input w-28" name="blueprintId" inputMode="numeric" required /></label>
            <label className="text-sm">Print provider id<input className="input w-28" name="printProviderId" inputMode="numeric" required /></label>
            <label className="text-sm">Variant id<input className="input w-28" name="variantId" inputMode="numeric" required /></label>
            <label className="text-sm">Product cost (from Printify product page)<input className="input w-32" name="productCost" placeholder="e.g. 12.50" /></label>
            <SubmitButton className="btn">Fetch & add</SubmitButton>
          </ActionForm>
        ) : null}
        <div className="space-y-3">
          {products.map((p) => {
            const assumed = Object.entries(p.spec.provenance).filter(([, v]) => v === "assumed").map(([k]) => k);
            return (
              <div key={p.id} className="rounded-lg border border-[var(--line)] p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2"><strong>{p.title}</strong> <Badge tone={p.source === "live" ? "ok" : "info"}>{p.source}</Badge> <SampleBadge show={p.isSample} /></div>
                <p className="muted">Trim {p.spec.trimWidthIn}×{p.spec.trimHeightIn} in · bleed {p.spec.bleedIn} in · safe {p.spec.safeMarginIn} in · {p.spec.dpi} dpi · {p.spec.placeholders.length} print areas · product {money(p.productCostCents)} · ship {money((p.shipping as { firstItemCents?: number }).firstItemCents ?? null)} · fetched {fmtDate(p.fetchedAt, tz)}</p>
                {assumed.length ? <p style={{ color: "var(--warn)" }}>Unconfirmed: {assumed.join(", ")}</p> : null}
                {p.source === "live" && hasRole(u, "admin") ? (
                  <ActionForm action={confirmSpecAction} className="mt-2 flex flex-wrap items-end gap-2">
                    <input type="hidden" name="productId" value={p.id} />
                    {(["trimWidthIn", "trimHeightIn", "bleedIn", "safeMarginIn", "dpi"] as const).map((k) => <label key={k} className="text-xs">{k}<input className="input w-24" name={k} defaultValue={String(p.spec[k])} /></label>)}
                    <label className="text-xs">max file MB<input className="input w-20" name="maxFileMb" defaultValue={String(p.spec.maxFileBytes / 1e6)} /></label>
                    <label className="text-xs">product cost<input className="input w-24" name="productCost" defaultValue={p.productCostCents != null ? (p.productCostCents / 100).toFixed(2) : ""} /></label>
                    <SubmitButton className="btn">Confirm spec</SubmitButton>
                  </ActionForm>
                ) : null}
              </div>
            );
          })}
        </div>
      </Card>

      <Card title="AI providers (optional)">
        <ul className="space-y-2 text-sm">
          <li><strong>Anthropic Claude</strong> (story writing): {cp.anthropic ? <Badge tone="ok">key present</Badge> : <Badge>not configured</Badge>} — set <code>ANTHROPIC_API_KEY</code>; create it at console.anthropic.com and set a spend limit there.</li>
          <li><strong>OpenAI Images</strong> (illustrations): {cp.openai ? <Badge tone="ok">key present</Badge> : <Badge>not configured</Badge>} — set <code>OPENAI_API_KEY</code>.</li>
          <li><strong>Google Gemini</strong> (illustrations): {cp.gemini ? <Badge tone="ok">key present</Badge> : <Badge>not configured</Badge>} — set <code>GEMINI_API_KEY</code>.</li>
          <li><strong>Midjourney / Canva / ChatGPT apps</strong>: no supported automation here. Create art or text manually, then upload art per page (Books → book → Illustrations, with license notes) or paste text in the manuscript editor.</li>
        </ul>
        <p className="muted mt-2 text-xs">Without keys, the built-in template writer and SAMPLE illustrator work offline at no cost.</p>
      </Card>
      <Card title="Recent provider errors">
        {perrors.length === 0 ? <p className="muted text-sm">No provider errors recorded.</p> : (
          <ul className="space-y-1 text-sm">{perrors.map((e) => <li key={e.id}><span className="muted">{fmtDate(e.at, tz)}</span> <strong>{e.provider}</strong> {e.operation} {e.statusCode ? `(${e.statusCode})` : ""} — {e.message} {e.retryable ? <Badge tone="warn">retrying</Badge> : <Badge tone="bad">needs attention</Badge>}</li>)}</ul>
        )}
      </Card>
      <Card title="File storage">
        <p className="text-sm">Driver: <code>{env().STORAGE_DRIVER}</code> {cp.s3 ? <Badge tone="ok">S3 configured</Badge> : env().STORAGE_DRIVER === "local" ? <Badge tone="warn">local disk (development)</Badge> : <Badge tone="bad">S3 bucket missing</Badge>}. Use a private S3-compatible bucket in production.</p>
      </Card>
    </>
  );
}
