import Link from "next/link";
import { and, desc, eq, ne } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { Card, EmptyState, PageHeader, SampleBadge, StatusBadge, fmtDate, money } from "@/components/ui";

export default async function ApprovalsPage() {
  const { db, ws, tz } = await pageCtx();
  const pending = await db.select().from(schema.approvals).where(and(eq(schema.approvals.workspaceId, ws), eq(schema.approvals.status, "pending"))).orderBy(desc(schema.approvals.requestedAt));
  const decided = await db.select().from(schema.approvals).where(and(eq(schema.approvals.workspaceId, ws), ne(schema.approvals.status, "pending"))).orderBy(desc(schema.approvals.requestedAt)).limit(30);
  const Row = ({ a }: { a: (typeof pending)[number] }) => (
    <tr>
      <td>
        <Link href={`/approvals/${a.id}`}>{a.title}</Link>
        <SampleBadge show={a.isTest} label="TEST" />
        <div className="muted text-xs">{a.summary}</div>
      </td>
      <td className="text-sm">{a.affectedAccount}</td>
      <td className="tabular-nums">
        {money(a.expectedCostCents)}
        {a.costIsEstimate ? <span className="muted text-xs"> est.</span> : null}
      </td>
      <td>
        <StatusBadge status={a.status} />
      </td>
      <td className="muted text-xs">{fmtDate(a.requestedAt, tz)}</td>
    </tr>
  );
  return (
    <>
      <PageHeader title="Approvals inbox" subtitle="Every consequential external action (publishing, ordering, spending, buyer notifications) waits here in Approval mode. Open an item to see the full preview, QA evidence and cost." />
      <Card title={`Waiting for you (${pending.length})`}>
        {pending.length === 0 ? (
          <EmptyState title="Nothing to approve" body="New requests appear here when a workflow reaches a consequential step." />
        ) : (
          <div className="overflow-x-auto">
            <table className="data">
              <thead>
                <tr><th>Action</th><th>Account affected</th><th>Expected cost</th><th>Status</th><th>Requested</th></tr>
              </thead>
              <tbody>{pending.map((a) => <Row key={a.id} a={a} />)}</tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title="Recently decided">
        {decided.length === 0 ? <p className="muted text-sm">No decisions yet.</p> : (
          <div className="overflow-x-auto">
            <table className="data">
              <thead>
                <tr><th>Action</th><th>Account affected</th><th>Expected cost</th><th>Status</th><th>Requested</th></tr>
              </thead>
              <tbody>{decided.map((a) => <Row key={a.id} a={a} />)}</tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
