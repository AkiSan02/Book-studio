import { eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { Card, Field, PageHeader, money } from "@/components/ui";
import { ActionForm, SubmitButton } from "@/components/client";
import { saveBudgetAction, saveRetentionAction, saveSettingsAction } from "@/app/actions/core";

const RET_LABEL: Record<string, string> = {
  child_personalization: "Child personalization (name, pronunciation, preferences) — after fulfillment",
  child_photo: "Child photos (max 30 days) — from upload",
  generated_intermediates: "Generated pages, art and PDFs for orders — after fulfillment",
  order_pii: "Buyer name and address — after fulfillment",
  job_logs: "Run logs and timelines",
  clarification_drafts: "Buyer message drafts",
};

export default async function SettingsPage() {
  const { db, ws, prefs, settings, u } = await pageCtx();
  const budgets = await db.select().from(schema.budgets).where(eq(schema.budgets.workspaceId, ws));
  const retention = await db.select().from(schema.retentionPolicies).where(eq(schema.retentionPolicies.workspaceId, ws));
  const admin = hasRole(u, "admin");
  const owner = hasRole(u, "owner");
  const p = settings.pricing;
  const l = settings.listing;
  return (
    <>
      <PageHeader title="Settings" subtitle="Brand, pricing assumptions, production rules, budgets, data retention and notifications. Times are stored in UTC and shown in your time zone." />
      <ActionForm action={saveSettingsAction}>
        <Card title="Brand & locale">
          <div className="grid gap-x-4 sm:grid-cols-2">
            <Field label="App / shop name"><input className="input" name="appName" defaultValue={prefs.appName} disabled={!admin} /></Field>
            <Field label="Time zone (IANA)" hint="e.g. America/New_York"><input className="input" name="timezone" defaultValue={prefs.timezone} disabled={!admin} /></Field>
            <Field label="Language"><input className="input" name="language" defaultValue={prefs.language} disabled={!admin} /></Field>
            <Field label="Target audience"><input className="input" name="targetAudience" defaultValue={prefs.targetAudience} disabled={!admin} /></Field>
            <div className="sm:col-span-2"><Field label="Brand voice"><textarea className="input" name="brandVoice" rows={2} defaultValue={prefs.brandVoice} disabled={!admin} /></Field></div>
          </div>
        </Card>
        <Card title="Pricing & fee assumptions">
          <p className="muted mb-3 text-sm">Fee percentages are assumptions you control; they are replaced by Etsy&apos;s actual fee records per order once available. Verify current rates in Etsy Shop Manager.</p>
          <div className="grid gap-x-4 sm:grid-cols-3">
            <Field label="List price (USD)"><input className="input" name="listPrice" defaultValue={(p.listPriceCents / 100).toFixed(2)} /></Field>
            <Field label="Target margin %"><input className="input" name="targetMarginPct" defaultValue={p.targetMarginPct} /></Field>
            <Field label="Minimum profit (USD)"><input className="input" name="minProfit" defaultValue={(p.minProfitCents / 100).toFixed(2)} /></Field>
            <Field label="Etsy listing fee (USD)"><input className="input" name="etsyListingFee" defaultValue={(p.etsyListingFeeCents / 100).toFixed(2)} /></Field>
            <Field label="Etsy transaction fee %"><input className="input" name="etsyTransactionFeePct" defaultValue={p.etsyTransactionFeePct} /></Field>
            <Field label="Payment processing %"><input className="input" name="etsyPaymentFeePct" defaultValue={p.etsyPaymentFeePct} /></Field>
            <Field label="Payment fixed fee (USD)"><input className="input" name="etsyPaymentFixed" defaultValue={(p.etsyPaymentFixedCents / 100).toFixed(2)} /></Field>
            <Field label="Offsite ads fee %"><input className="input" name="offsiteAdsFeePct" defaultValue={p.offsiteAdsFeePct} /></Field>
            <Field label="Typical discount %"><input className="input" name="discountPct" defaultValue={p.discountPct} /></Field>
          </div>
        </Card>
        <Card title="Production quality rules">
          <div className="grid gap-x-4 sm:grid-cols-3">
            <Field label="Minimum effective DPI"><input className="input" name="minEffectiveDpi" defaultValue={settings.production.minEffectiveDpi} /></Field>
            <Field label="Max upscale factor"><input className="input" name="maxUpscaleFactor" defaultValue={settings.production.maxUpscaleFactor} /></Field>
            <Field label="Upscaled AI art"><label className="text-sm"><input type="checkbox" name="allowUpscaledArt" defaultChecked={settings.production.allowUpscaledArt} /> Allow (with a preflight warning that requires human review)</label></Field>
          </div>
        </Card>
        <Card title="Listing defaults & disclosures">
          <div className="grid gap-x-4 sm:grid-cols-3">
            <Field label="Who made it (Etsy)" hint="Verify Etsy's current guidance for designs printed by a production partner."><select className="input" name="whoMade" defaultValue={l.whoMade}><option value="i_did">I did (designed by me)</option><option value="collective">A member of my shop</option><option value="someone_else">Another company or person</option></select></Field>
            <Field label="Production days (min)"><input className="input" name="productionDaysMin" defaultValue={l.productionDaysMin} /></Field>
            <Field label="Production days (max)"><input className="input" name="productionDaysMax" defaultValue={l.productionDaysMax} /></Field>
            <Field label="Personalization max characters"><input className="input" name="personalizationMaxChars" defaultValue={l.personalizationMaxChars} /></Field>
          </div>
          <Field label="AI disclosure (inserted in every listing)"><textarea className="input" name="aiDisclosure" rows={2} defaultValue={l.aiDisclosure} /></Field>
          <Field label="Production partner disclosure"><textarea className="input" name="productionPartnerDisclosure" rows={2} defaultValue={l.productionPartnerDisclosure} /></Field>
          <Field label="Returns & cancellations summary"><textarea className="input" name="returnsPolicySummary" rows={2} defaultValue={l.returnsPolicySummary} /></Field>
        </Card>
        <Card title="Notifications">
          <Field label="Warn when a budget reaches (%)"><input className="input w-32" name="budgetWarnPct" defaultValue={settings.notifications.budgetWarnPct} /></Field>
          <p className="muted text-xs">In-app notifications cover blocked jobs, missing information, token expiry, failed uploads/renders, order deadlines and budget thresholds.</p>
        </Card>
        {admin ? <SubmitButton>Save settings</SubmitButton> : <p className="muted text-sm">Admins can change settings.</p>}
      </ActionForm>

      <Card title="Budgets (hard server-side caps)" id="budgets">
        <p className="muted mb-3 text-sm">Every paid action reserves its estimated cost first and is refused if any matching cap would be exceeded. A limit of $0 blocks live spending in that scope. Periods use UTC calendar days/weeks/months.</p>
        <table className="data">
          <thead><tr><th>Scope</th><th>Period</th><th>Limit</th>{owner ? <th>Change</th> : null}</tr></thead>
          <tbody>{budgets.sort((a, b) => `${a.scope}${a.period}`.localeCompare(`${b.scope}${b.period}`)).map((b) => (
            <tr key={b.id}><td>{b.scope}</td><td>{b.period.replace("_", " ")}</td><td>{money(b.limitCents)}{b.limitCents === 0 ? " (blocked)" : ""}</td>
              {owner ? <td><ActionForm action={saveBudgetAction} className="flex gap-2"><input type="hidden" name="scope" value={b.scope} /><input type="hidden" name="period" value={b.period} /><input className="input w-28" name="limit" defaultValue={(b.limitCents / 100).toFixed(2)} aria-label={`${b.scope} ${b.period} limit`} /><SubmitButton className="btn">Save</SubmitButton></ActionForm></td> : null}
            </tr>
          ))}</tbody>
        </table>
      </Card>

      <Card title="Data retention">
        <table className="data">
          <thead><tr><th>Data</th><th>Keep (days)</th></tr></thead>
          <tbody>{retention.map((r) => (
            <tr key={r.id}><td>{RET_LABEL[r.dataClass] ?? r.dataClass}</td><td>{owner ? <ActionForm action={saveRetentionAction} className="flex gap-2"><input type="hidden" name="dataClass" value={r.dataClass} /><input className="input w-24" name="days" defaultValue={r.retainDays} aria-label={`Retention days for ${r.dataClass}`} /><SubmitButton className="btn">Save</SubmitButton></ActionForm> : r.retainDays}</td></tr>
          ))}</tbody>
        </table>
        <p className="muted mt-2 text-xs">The hourly retention sweep deletes due data and records each deletion in the audit log. Owners/admins can also delete a child&apos;s data immediately from the order page.</p>
      </Card>
    </>
  );
}
