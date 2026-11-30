import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx, timelineFor } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { Card, KeyVal, Notice, PageHeader, SampleBadge, StatusBadge, Timeline, fmtDate, money } from "@/components/ui";
import { ConfirmAction } from "@/components/client";
import { decideApprovalAction } from "@/app/actions/core";

type Check = { id: string; label: string; status: string; detail: string };
type Finding = { code: string; message: string; page?: number };

export default async function ApprovalDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, ws, tz, u } = await pageCtx();
  const [a] = await db.select().from(schema.approvals).where(and(eq(schema.approvals.id, id), eq(schema.approvals.workspaceId, ws)));
  if (!a) notFound();
  const p = a.preview as Record<string, unknown>;
  const qa = a.qa as { story?: { errors: Finding[]; warnings: Finding[]; stats?: Record<string, number> }; preflight?: { checks: Check[]; passed: boolean } };
  const events = await timelineFor(a.entityType, a.entityId, ws, 20);
  const canDecide = hasRole(u, "admin") && a.status === "pending";
  const entityHref = a.entityType === "order" ? `/workspace/orders/${a.entityId}` : a.entityType === "listing" ? `/workspace/listings/${a.entityId}` : a.entityType === "book" ? `/workspace/books/${a.entityId}` : null;
  const imageIds = (p.imageAssetIds as string[] | undefined) ?? [];
  const margin = p.margin as { lines: { label: string; amountCents: number; basis: string }[]; netCents: number; marginPct: number; assumptionsUsed: string[] } | undefined;
  return (
    <>
      <PageHeader title={a.title} subtitle={<>{a.summary} <SampleBadge show={a.isTest} label="TEST — sandbox only" /></>} actions={entityHref ? <Link className="btn" href={entityHref}>Open record</Link> : null} />
      {a.status !== "pending" ? <Notice tone="info">This request is <StatusBadge status={a.status} /> {a.decidedAt ? `(${fmtDate(a.decidedAt, tz)})` : ""}{a.decisionNote ? ` — "${a.decisionNote}"` : ""}.</Notice> : null}
      <Card title="What will happen">
        <KeyVal
          items={[
            ["Action", a.action],
            ["Account affected", a.affectedAccount],
            ["Expected cost", <span key="c">{money(a.expectedCostCents)} {a.costIsEstimate ? <span className="muted">(estimate — the actual amount is settled from the provider&apos;s response)</span> : <span className="muted">(quoted by the provider)</span>}</span>],
            ["Next", a.whatHappensNext],
            ["Requested", fmtDate(a.requestedAt, tz)],
          ]}
        />
      </Card>
      {margin ? (
        <Card title="Margin (actual vs. assumptions labeled)">
          <table className="data">
            <tbody>
              {margin.lines.map((l) => (
                <tr key={l.label}><td>{l.label}</td><td className="text-right tabular-nums">{money(l.amountCents)}</td><td className="muted text-xs">{l.basis.replace("_", " ")}</td></tr>
              ))}
              <tr><td className="font-semibold">Net</td><td className="text-right font-semibold tabular-nums">{money(margin.netCents)}</td><td>{margin.marginPct}%</td></tr>
            </tbody>
          </table>
          {margin.assumptionsUsed.map((s) => <p key={s} className="muted mt-1 text-xs">{s}</p>)}
        </Card>
      ) : null}
      {typeof p.title === "string" || typeof p.description === "string" ? (
        <Card title="Listing preview">
          <h3 className="font-semibold">{String(p.title ?? "")}</h3>
          {typeof p.priceCents === "number" ? <p className="mb-2">{money(p.priceCents)}</p> : null}
          <pre className="wrap muted max-h-80 overflow-auto text-sm">{String(p.description ?? "")}</pre>
          {Array.isArray(p.tags) ? <p className="mt-2 text-sm">Tags: {(p.tags as string[]).join(", ")}</p> : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {imageIds.map((i) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={i} src={`/api/files/${i}?thumb=1`} alt="Listing image preview" className="h-32 w-32 rounded border object-cover" />
            ))}
          </div>
        </Card>
      ) : null}
      {qa.story || qa.preflight ? (
        <Card title="Quality evidence">
          {qa.story ? (
            <>
              <h3 className="font-semibold">Story QA</h3>
              <p className="text-sm">{qa.story.errors.length} errors · {qa.story.warnings.length} warnings</p>
              <ul className="mb-3 text-sm">
                {[...qa.story.errors, ...qa.story.warnings].map((f, i) => <li key={i}>• {f.page ? `p${f.page}: ` : ""}{f.message}</li>)}
              </ul>
            </>
          ) : null}
          {qa.preflight ? (
            <>
              <h3 className="font-semibold">Preflight</h3>
              <ul className="text-sm">
                {qa.preflight.checks.map((c) => <li key={c.id}><StatusBadge status={c.status} /> {c.label}: <span className="muted">{c.detail}</span></li>)}
              </ul>
            </>
          ) : null}
        </Card>
      ) : null}
      {canDecide ? (
        <Card title="Decide">
          {a.editableFields.length ? (
            <p className="muted mb-2 text-sm">You can edit {a.editableFields.join(", ")} in the approval dialog — edits are applied before the action runs.</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <ConfirmAction
              action={decideApprovalAction}
              fields={{ approvalId: a.id, decision: "approve" }}
              label="Approve…"
              title="Approve this action?"
              confirmLabel="Approve and run"
              body={
                <div className="space-y-2">
                  <p><strong>{a.title}</strong></p>
                  <p>Account: {a.affectedAccount}<br />Expected cost: {money(a.expectedCostCents)}</p>
                  {a.editableFields.includes("title") ? <input className="input" name="edit_title" placeholder="Edit title (optional)" defaultValue="" /> : null}
                  {a.editableFields.includes("priceCents") ? <input className="input" name="edit_priceCents" placeholder="Edit price, e.g. 39.99 (optional)" /> : null}
                  {a.editableFields.includes("tags") ? <input className="input" name="edit_tags" placeholder="Edit tags, comma-separated (optional)" /> : null}
                  {a.editableFields.includes("description") ? <textarea className="input" name="edit_description" rows={4} placeholder="Replace description (optional; keep disclosures)" /> : null}
                  <input className="input" name="note" placeholder="Note (optional)" />
                </div>
              }
            />
            <ConfirmAction action={decideApprovalAction} fields={{ approvalId: a.id, decision: "reject" }} label="Reject…" tone="danger" title="Reject this action?" confirmLabel="Reject" body={<div><p>Nothing will be sent. The related record stays blocked until you act on it.</p><input className="input mt-2" name="note" placeholder="Reason (optional)" /></div>} />
          </div>
        </Card>
      ) : a.status === "pending" ? <Notice tone="warn">Only owners and admins can decide approvals.</Notice> : null}
      <Card title="Record timeline">
        <Timeline events={events} tz={tz} />
      </Card>
    </>
  );
}
