import { NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { currentUser } from "@/lib/auth";
import { getDb, schema } from "@/lib/db/client";

export const dynamic = "force-dynamic";

const esc = (v: unknown) => {
  const s = v == null ? "" : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // CSV formula-injection guard
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export async function GET() {
  const u = await currentUser();
  if (!u) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const db = await getDb();
  const rows = await db.select().from(schema.costLedger).where(eq(schema.costLedger.workspaceId, u.workspaceId)).orderBy(desc(schema.costLedger.occurredAt));
  const header = ["occurred_at_utc", "kind", "scope", "amount", "currency", "status", "source", "external_ref", "order_id", "is_test", "is_sample", "notes"];
  const lines = [header.join(",")].concat(rows.map((r) => [r.occurredAt.toISOString(), r.kind, r.scope, (r.amountCents / 100).toFixed(2), r.currency, r.status, r.source, r.externalRef, r.orderId, r.isTest, r.isSample, r.notes].map(esc).join(",")));
  return new NextResponse(lines.join("\n"), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="ledger-${new Date().toISOString().slice(0, 10)}.csv"` } });
}
