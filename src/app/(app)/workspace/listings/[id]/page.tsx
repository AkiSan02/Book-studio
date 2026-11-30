import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx, timelineFor } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { listingReadiness } from "@/lib/workflows/listings";
import { etsyFor } from "@/lib/providers/connections";
import { Card, Field, Notice, PageHeader, SampleBadge, StatusBadge, Timeline } from "@/components/ui";
import { ActionForm, ConfirmAction, SubmitButton } from "@/components/client";
import { publishListingAction, regenerateListingCopyAction, syncListingAction, updateListingAction } from "@/app/actions/content";
import { createTestOrderAction } from "@/app/actions/ops";

export default async function ListingDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, ws, tz, u } = await pageCtx();
  const [l] = await db.select().from(schema.listings).where(and(eq(schema.listings.id, id), eq(schema.listings.workspaceId, ws)));
  if (!l) notFound();
  const missing = listingReadiness(l);
  const events = await timelineFor("listing", l.id, ws);
  let pickers: { ship: { id: string; label: string }[]; ret: { id: string; label: string }[]; ready: { id: string; label: string }[]; partners: { id: string; label: string }[]; error?: string; mode: string } = { ship: [], ret: [], ready: [], partners: [], mode: "sandbox" };
  try {
    const { client, shopId } = await etsyFor(db, ws, false);
    const [s, r, rd, p] = await Promise.all([client.getShippingProfiles(shopId), client.getReturnPolicies(shopId), client.getReadinessStates(shopId), client.getProductionPartners(shopId)]);
    pickers = {
      mode: client.mode,
      ship: s.results.map((x) => ({ id: String(x.shipping_profile_id), label: x.title })),
      ret: r.results.map((x) => ({ id: String(x.return_policy_id), label: `returns: ${x.accepts_returns ? "yes" : "no"}, exchanges: ${x.accepts_exchanges ? "yes" : "no"}` })),
      ready: rd.results.map((x) => ({ id: String(x.readiness_state_id), label: x.readiness_state })),
      partners: p.results.map((x) => ({ id: String(x.production_partner_id), label: `${x.partner_name} (${x.location})` })),
    };
  } catch (err) {
    pickers.error = (err as Error).message;
  }
  const op = hasRole(u, "operator");
  return (
    <>
      <PageHeader title={l.title} subtitle={<><StatusBadge status={l.state} /> Etsy id: {l.etsyListingId ?? "not synced"} <SampleBadge show={l.isSample} /></>} />
      {missing.length ? <Notice tone="warn">Before syncing to Etsy, complete: {missing.join(", ")}.</Notice> : <Notice tone="ok">All required fields and disclosures are present.</Notice>}
      {pickers.error ? <Notice tone="bad">Couldn&apos;t load Etsy shop profiles: {pickers.error}</Notice> : pickers.mode === "sandbox" ? <Notice tone="info">Profile choices below come from the SANDBOX shop. Connect Etsy and go live to see your real profiles.</Notice> : null}
      {op ? (
        <Card title="Listing (local draft)" actions={<ActionForm action={regenerateListingCopyAction}><input type="hidden" name="listingId" value={l.id} /><SubmitButton className="btn text-xs">Regenerate copy from settings</SubmitButton></ActionForm>}>
          <ActionForm action={updateListingAction}>
            <input type="hidden" name="listingId" value={l.id} />
            <Field label={`Title (${l.title.length}/140)`} htmlFor="l-title"><input id="l-title" className="input" name="title" defaultValue={l.title} maxLength={140} /></Field>
            <Field label="Description" htmlFor="l-desc" hint="Must keep the AI disclosure and production-partner disclosure. Don't describe the book as handmade."><textarea id="l-desc" className="input font-mono text-xs" name="description" rows={16} defaultValue={l.description} /></Field>
            <div className="grid gap-x-4 sm:grid-cols-2">
              <Field label="Tags (max 13, ≤ 20 chars each)" htmlFor="l-tags"><input id="l-tags" className="input" name="tags" defaultValue={l.tags.join(", ")} /></Field>
              <Field label="Price (USD)" htmlFor="l-price"><input id="l-price" className="input" name="price" defaultValue={(l.priceCents / 100).toFixed(2)} inputMode="decimal" /></Field>
              <Field label="Etsy category (taxonomy id)" htmlFor="l-tax" hint="Find the id for children's books in Etsy's seller taxonomy."><input id="l-tax" className="input" name="taxonomyId" defaultValue={l.taxonomyId ?? ""} inputMode="numeric" /></Field>
              <Field label="Shipping profile" htmlFor="l-ship"><select id="l-ship" className="input" name="shippingProfileId" defaultValue={l.shippingProfileId ?? ""}><option value="">—</option>{pickers.ship.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></Field>
              <Field label="Return policy" htmlFor="l-ret"><select id="l-ret" className="input" name="returnPolicyId" defaultValue={l.returnPolicyId ?? ""}><option value="">—</option>{pickers.ret.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></Field>
              <Field label="Processing profile" htmlFor="l-ready"><select id="l-ready" className="input" name="readinessStateId" defaultValue={l.readinessStateId ?? ""}><option value="">—</option>{pickers.ready.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></Field>
              <Field label="Production partner(s)" htmlFor="l-pp" hint={pickers.partners.map((p) => `${p.id} = ${p.label}`).join(" · ") || "Add your print partner in Etsy Shop Manager first."}><input id="l-pp" className="input" name="productionPartnerIds" defaultValue={l.productionPartnerIds.join(",")} placeholder="comma-separated ids" /></Field>
            </div>
            <p className="muted mb-2 text-xs">Who made it: <code>{l.whoMade}</code> · when made: made_to_order · Personalization (required, {l.personalization.maxChars} chars): <span className="whitespace-pre-wrap">{l.personalization.instructions}</span></p>
            <SubmitButton>Save locally</SubmitButton>
          </ActionForm>
        </Card>
      ) : null}
      <Card title="Images">
        <div className="flex flex-wrap gap-2">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {l.imageAssetIds.map((a) => <img key={a} src={`/api/files/${a}?thumb=1`} alt="Listing preview image (digital preview, illustrative)" className="h-40 w-40 rounded border object-cover" />)}
          {l.imageAssetIds.length === 0 ? <p className="muted text-sm">No images. Generate a sample for the template to create a labeled digital preview.</p> : null}
        </div>
        <p className="muted mt-2 text-xs">Images are labeled digital previews — never presented as customer photos.</p>
      </Card>
      <Card title="Etsy">
        <div className="flex flex-wrap gap-2">
          {op ? <ActionForm action={syncListingAction}><input type="hidden" name="listingId" value={l.id} /><SubmitButton disabled={missing.length > 0}>Send draft to Etsy (via approval)</SubmitButton></ActionForm> : null}
          {hasRole(u, "admin") && l.etsyListingId && l.state !== "active" ? <ConfirmAction action={publishListingAction} fields={{ listingId: l.id }} label="Request publish…" title="Request public release?" confirmLabel="Send to approvals" body="Creates a publish request in the Approvals inbox. The first public release of a listing always requires a human decision." /> : null}
        </div>
      </Card>
      {op && l.etsyListingId ? (
        <Card title="Create a TEST order (sandbox)">
          <p className="muted mb-2 text-sm">Simulates a paid Etsy order for this listing in the sandbox — try valid and invalid personalization text. Nothing real is charged or printed.</p>
          <ActionForm action={createTestOrderAction} className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="listingId" value={l.id} />
            <input className="input flex-1" name="personalization" defaultValue="Name: Amelia | Say it like: ah-MEE-lee-ah | Pronouns: she | Age: 3-5 | Favorites: purple, bunnies" />
            <SubmitButton className="btn">Create test order</SubmitButton>
          </ActionForm>
        </Card>
      ) : null}
      <Card title="Timeline"><Timeline events={events} tz={tz} /></Card>
    </>
  );
}
