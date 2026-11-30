import Link from "next/link";
import { desc, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { Card, EmptyState, PageHeader, SampleBadge, StatusBadge, fmtDate, money } from "@/components/ui";
import { ActionForm, SubmitButton } from "@/components/client";
import { pollOrdersNowAction } from "@/app/actions/ops";

export default async function OrdersPage() {
  const { db, ws, tz, u } = await pageCtx();
  const rows = await db.select().from(schema.orders).where(eq(schema.orders.workspaceId, ws)).orderBy(desc(schema.orders.createdAt)).limit(200);
  return (
    <>
      <PageHeader title="Orders" subtitle="Paid Etsy orders arrive by signed webhook or conservative polling. Each receipt is processed exactly once." actions={hasRole(u, "operator") ? <ActionForm action={pollOrdersNowAction}><SubmitButton className="btn">Check Etsy for new orders</SubmitButton></ActionForm> : null} />
      <Card>
        {rows.length === 0 ? <EmptyState title="No orders yet" body="Orders appear here after a buyer pays on Etsy. To try the flow safely, open a synced listing and create a TEST order." /> : (
          <div className="overflow-x-auto">
            <table className="data">
              <thead><tr><th>Etsy receipt</th><th>Status</th><th>Total</th><th>Ship by</th><th>Received</th></tr></thead>
              <tbody>{rows.map((o) => (
                <tr key={o.id}><td><Link href={`/workspace/orders/${o.id}`}>{o.etsyReceiptId}</Link><SampleBadge show={o.isTest || o.isSample} label="TEST" /></td><td><StatusBadge status={o.status} /></td><td>{money(o.grandTotalCents, o.currency)}</td><td className="text-xs">{fmtDate(o.shipBy, tz)}</td><td className="muted text-xs">{fmtDate(o.createdAt, tz)}</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
