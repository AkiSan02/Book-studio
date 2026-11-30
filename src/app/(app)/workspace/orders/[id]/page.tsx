import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx, timelineFor } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { decOpt } from "@/lib/security/crypto";
import { Card, KeyVal, Notice, PageHeader, SampleBadge, StatusBadge, Timeline, fmtDate, money } from "@/components/ui";
import { ActionForm, ConfirmAction, SubmitButton } from "@/components/client";
import { cancelOrderAction, deleteChildDataAction, markMessageSentAction, simulateShipmentAction, updatePersonalizationAction, uploadChildPhotoAction } from "@/app/actions/ops";

export default async function OrderDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, ws, tz, u } = await pageCtx();
  const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.id, id), eq(schema.orders.workspaceId, ws)));
  if (!o) notFound();
  const [p] = o.personalizationId ? await db.select().from(schema.personalizations).where(eq(schema.personalizations.id, o.personalizationId)) : [];
  const [book] = await db.select().from(schema.books).where(eq(schema.books.orderId, o.id));
  const drafts = await db.select().from(schema.messageDrafts).where(eq(schema.messageDrafts.orderId, o.id));
  const ledger = await db.select().from(schema.costLedger).where(eq(schema.costLedger.orderId, o.id));
  const events = await timelineFor("order", o.id, ws);
  const canSeePii = hasRole(u, "operator");
  const name = canSeePii ? decOpt(p?.childFirstNameEnc) : p?.childFirstNameEnc ? "•••• (operators only)" : null;
  const prefsRaw = canSeePii && p?.preferencesEnc ? (JSON.parse(decOpt(p.preferencesEnc)!) as { favorites?: string; appearance?: string }) : {};
  return (
    <>
      <PageHeader title={`Order — Etsy receipt ${o.etsyReceiptId}`} subtitle={<><StatusBadge status={o.status} /> <SampleBadge show={o.isTest || o.isSample} label="TEST — sandbox only" /></>} />
      {o.status === "needs_clarification" ? <Notice tone="warn">Production is blocked until the buyer confirms their details. Send the drafted message from <strong>Etsy Messages</strong> (Etsy&apos;s API has no messaging endpoint), then paste their reply below.</Notice> : null}
      <Card title="Summary">
        <KeyVal items={[["Total", money(o.grandTotalCents, o.currency)], ["Ship by", fmtDate(o.shipBy, tz)], ["Printify order", o.printifyOrderId ? `${o.printifyOrderId} (${o.printifyStatus ?? "—"})` : "—"], ["Tracking", o.tracking.map((t) => `${t.carrier} ${t.number}`).join(", ") || "—"], ["Book", book ? <Link key="b" href={`/workspace/books/${book.id}`}>{book.title || "open"} (v{book.currentVersion}, {book.status})</Link> : "—"], ["Buyer address", o.piiDeletedAt ? "deleted per retention policy" : canSeePii ? "stored encrypted (shown only to the print step)" : "hidden"], ["Personal data deletion", o.piiDeleteAfter ? `address ${fmtDate(o.piiDeleteAfter, tz)}` : "scheduled after fulfillment"]]} />
      </Card>
      <Card title="Personalization">
        {!p ? <p className="muted text-sm">None recorded.</p> : p.status === "deleted" ? <p className="text-sm">Child data deleted on {fmtDate(p.deletedAt, tz)}.</p> : (
          <>
            <KeyVal items={[["Status", <StatusBadge key="s" status={p.status} />], ["Child's first name", name ?? "—"], ["Pronunciation", canSeePii ? decOpt(p.pronunciationEnc) ?? "—" : "hidden"], ["Pronouns", p.pronouns === "name_only" ? "name only (no pronouns)" : p.pronouns ?? "—"], ["Age range", p.ageRange ?? "—"], ["Theme", p.theme ?? "—"], ["Favorites", prefsRaw.favorites ?? "—"], ["Photo", p.photoAssetId ? `stored encrypted (consent: ${p.photoConsentBy}, ${fmtDate(p.photoConsentAt, tz)})` : "none (not requested by default)"], ["Auto-delete", p.deleteAfter ? fmtDate(p.deleteAfter, tz) : "after fulfillment"]]} />
            {p.issues.length ? <ul className="mt-2 text-sm">{p.issues.map((i, n) => <li key={n}>• {i.message}</li>)}</ul> : null}
          </>
        )}
        {canSeePii && ["needs_clarification", "qa_failed", "received", "failed"].includes(o.status) ? (
          <ActionForm action={updatePersonalizationAction} className="mt-3">
            <input type="hidden" name="orderId" value={o.id} />
            <label className="text-sm font-semibold">Buyer&apos;s confirmed details (paste from their reply)<textarea className="input mt-1" name="text" rows={2} placeholder="Name: … | Pronouns: … | Age: …" /></label>
            <SubmitButton className="btn mt-2">Re-check & continue</SubmitButton>
          </ActionForm>
        ) : null}
      </Card>
      {drafts.map((d) => (
        <Card key={d.id} title={`Message draft — ${d.kind}`} actions={<StatusBadge status={d.status} />}>
          <p className="text-sm font-semibold">{d.subject}</p>
          <textarea className="input mt-2 font-mono text-xs" readOnly rows={12} defaultValue={d.body} aria-label="Message text to copy into Etsy Messages" />
          {d.status === "draft" ? <ActionForm action={markMessageSentAction}><input type="hidden" name="draftId" value={d.id} /><SubmitButton className="btn mt-2">I sent this in Etsy Messages</SubmitButton></ActionForm> : null}
        </Card>
      ))}
      {ledger.length ? (
        <Card title="Money for this order">
          <table className="data"><tbody>{ledger.map((l) => <tr key={l.id}><td>{l.kind.replace("_", " ")}</td><td className="tabular-nums">{money(l.amountCents, l.currency)}</td><td><StatusBadge status={l.status} /></td><td className="muted text-xs">{l.source}{l.isTest ? " · SANDBOX (not real)" : ""}</td></tr>)}</tbody></table>
        </Card>
      ) : null}
      <Card title="Actions">
        <div className="flex flex-wrap gap-2">
          {o.isTest && o.printifyOrderId && o.status === "in_production" ? <ActionForm action={simulateShipmentAction}><input type="hidden" name="orderId" value={o.id} /><SubmitButton className="btn">Simulate sandbox shipment</SubmitButton></ActionForm> : null}
          {hasRole(u, "admin") && !["canceled", "refunded", "shipped", "delivered"].includes(o.status) ? <ConfirmAction action={cancelOrderAction} fields={{ orderId: o.id, reason: "canceled" }} label="Mark canceled…" tone="danger" title="Cancel this order?" confirmLabel="Cancel order" body="Stops all automation for this order and cancels the Printify order if it has not entered production. Refund the buyer in Etsy yourself." /> : null}
          {hasRole(u, "admin") && p && p.status !== "deleted" ? <ConfirmAction action={deleteChildDataAction} fields={{ orderId: o.id, force: "yes" }} label="Delete child data now…" tone="danger" title="Delete this child's data?" confirmLabel="Delete permanently" requirePhrase="DELETE" body="Permanently deletes the child's name, details, any photo, and all generated pages/PDFs for this order. Accounting records remain. This can't be undone." /> : null}
        </div>
      </Card>
      {hasRole(u, "admin") && p && p.status !== "deleted" && !p.photoAssetId ? (
        <Card title="Optional: child photo (explicit adult consent only)">
          <p className="muted mb-2 text-sm">Not requested by default. Only store a photo when the buyer (an adult) explicitly asked for it and consented. Photos are encrypted, never public, never sent to AI providers or used for training, metadata is stripped, and they are deleted automatically per your retention policy.</p>
          <ActionForm action={uploadChildPhotoAction} className="grid gap-2 sm:grid-cols-2">
            <input type="hidden" name="orderId" value={o.id} />
            <input className="input" type="file" name="file" accept="image/png,image/jpeg,image/webp" required />
            <input className="input" name="consentBy" placeholder="Consent record, e.g. buyer via Etsy message 2026-11-29" required />
            <label className="text-sm"><input type="checkbox" name="adult" /> The person consenting is the buyer and an adult</label>
            <label className="text-sm"><input type="checkbox" name="consent" /> They explicitly consented to storing this photo for this order</label>
            <SubmitButton className="btn">Store photo securely</SubmitButton>
          </ActionForm>
        </Card>
      ) : null}
      <Card title="Status timeline"><Timeline events={events} tz={tz} /></Card>
    </>
  );
}
