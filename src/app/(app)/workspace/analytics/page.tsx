import { and, desc, eq, gte, sql } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { Card, Notice, PageHeader, money } from "@/components/ui";

export default async function Analytics() {
  const { db, ws } = await pageCtx();
  const since = new Date(Date.now() - 90 * 86400_000);
  const rows = await db
    .select({ kind: schema.costLedger.kind, status: schema.costLedger.status, isTest: schema.costLedger.isTest, total: sql<number>`SUM(${schema.costLedger.amountCents})::int`, n: sql<number>`COUNT(*)::int` })
    .from(schema.costLedger)
    .where(and(eq(schema.costLedger.workspaceId, ws), gte(schema.costLedger.occurredAt, since)))
    .groupBy(schema.costLedger.kind, schema.costLedger.status, schema.costLedger.isTest)
    .orderBy(desc(sql`SUM(${schema.costLedger.amountCents})`));
  const real = rows.filter((r) => !r.isTest);
  const sum = (f: (r: (typeof rows)[number]) => boolean) => real.filter(f).reduce((a, r) => a + r.total, 0);
  const verifiedNet = sum((r) => r.status === "verified");
  const estimated = sum((r) => ["estimated", "pending", "reserved"].includes(r.status));
  const orders = await db.select({ status: schema.orders.status, n: sql<number>`COUNT(*)::int` }).from(schema.orders).where(and(eq(schema.orders.workspaceId, ws), eq(schema.orders.isTest, false))).groupBy(schema.orders.status);
  return (
    <>
      <PageHeader title="Analytics" subtitle="Last 90 days. Verified = confirmed by Etsy/Printify records. Estimated/pending/reserved = not yet confirmed. Sandbox/test values are excluded from totals and listed separately." actions={<a className="btn" href="/api/export/ledger">Export ledger CSV</a>} />
      <Notice tone="info">No forecasts or income projections are shown. Figures reflect only what your accounts have recorded.</Notice>
      <div className="grid gap-5 md:grid-cols-2">
        <Card title="Money (real accounts)">
          <p className="text-sm">Verified net: <strong>{money(verifiedNet)}</strong></p>
          <p className="text-sm">Unverified (estimated / pending / reserved costs): <strong>{money(estimated)}</strong></p>
          <table className="data mt-3"><thead><tr><th>Kind</th><th>Status</th><th>Entries</th><th>Total</th></tr></thead>
            <tbody>{real.map((r) => <tr key={`${r.kind}${r.status}`}><td>{r.kind.replace("_", " ")}</td><td>{r.status}</td><td>{r.n}</td><td className="tabular-nums">{money(r.total)}</td></tr>)}</tbody>
          </table>
          {real.length === 0 ? <p className="muted text-sm">No real money recorded yet.</p> : null}
        </Card>
        <Card title="Orders by status (real)">
          <table className="data"><tbody>{orders.map((o) => <tr key={o.status}><td>{o.status.replaceAll("_", " ")}</td><td>{o.n}</td></tr>)}</tbody></table>
          {orders.length === 0 ? <p className="muted text-sm">No real orders yet.</p> : null}
        </Card>
        <Card title="Sandbox / test activity (not real money)">
          <table className="data"><tbody>{rows.filter((r) => r.isTest).map((r) => <tr key={`t${r.kind}${r.status}`}><td>{r.kind.replace("_", " ")}</td><td>{r.status}</td><td className="tabular-nums">{money(r.total)}</td></tr>)}</tbody></table>
        </Card>
      </div>
    </>
  );
}
