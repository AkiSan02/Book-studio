import Link from "next/link";
import { desc, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { Card, EmptyState, PageHeader, SampleBadge, StatusBadge, fmtDate, money } from "@/components/ui";

export default async function ListingsPage() {
  const { db, ws, tz } = await pageCtx();
  const rows = await db.select().from(schema.listings).where(eq(schema.listings.workspaceId, ws)).orderBy(desc(schema.listings.updatedAt));
  return (
    <>
      <PageHeader title="Listings" subtitle="Listings are created as local drafts, synced to Etsy as drafts after approval, and published only after a separate human approval." />
      <Card>
        {rows.length === 0 ? <EmptyState title="No listings yet" body="Approve a book template, then choose “Create listing” in Books." action={<Link className="btn btn-primary" href="/workspace/books">Go to Books</Link>} /> : (
          <table className="data">
            <thead><tr><th>Title</th><th>Price</th><th>State</th><th>Etsy id</th><th>Updated</th></tr></thead>
            <tbody>{rows.map((l) => (
              <tr key={l.id}><td><Link href={`/workspace/listings/${l.id}`}>{l.title}</Link><SampleBadge show={l.isSample} /></td><td>{money(l.priceCents)}</td><td><StatusBadge status={l.state} /></td><td className="text-xs">{l.etsyListingId ?? "—"}</td><td className="muted text-xs">{fmtDate(l.updatedAt, tz)}</td></tr>
            ))}</tbody>
          </table>
        )}
      </Card>
    </>
  );
}
