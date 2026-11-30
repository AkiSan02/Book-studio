import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { Card, PageHeader, SampleBadge, fmtDate } from "@/components/ui";

export default async function AssetsPage({ searchParams }: { searchParams: Promise<{ kind?: string }> }) {
  const { kind } = await searchParams;
  const { db, ws, tz } = await pageCtx();
  const kinds = ["illustration", "character_sheet", "page_image", "print_pdf", "mockup", "listing_image", "upload", "export"] as const;
  const filter = kinds.find((k) => k === kind);
  const rows = await db
    .select()
    .from(schema.assets)
    .where(and(eq(schema.assets.workspaceId, ws), isNull(schema.assets.deletedAt), ne(schema.assets.kind, "child_photo"), filter ? eq(schema.assets.kind, filter) : undefined))
    .orderBy(desc(schema.assets.createdAt))
    .limit(200);
  return (
    <>
      <PageHeader title="Assets & documents" subtitle="Every generated or uploaded file with its version, source and license record. Child photos are never listed here." />
      <nav className="mb-4 flex flex-wrap gap-2 text-sm" aria-label="Filter by kind">
        <a href="/assets" className="btn">All</a>
        {kinds.map((k) => <a key={k} href={`/assets?kind=${k}`} className={`btn ${filter === k ? "btn-primary" : ""}`}>{k.replace("_", " ")}</a>)}
      </nav>
      <Card>
        <div className="overflow-x-auto">
          <table className="data">
            <thead><tr><th>File</th><th>Kind</th><th>Size</th><th>Version</th><th>Source & license</th><th>Created</th><th>Auto-delete</th></tr></thead>
            <tbody>{rows.map((a) => (
              <tr key={a.id}>
                <td><a href={`/api/files/${a.id}?download=1`}>{a.fileName}</a><SampleBadge show={a.isSample} /></td>
                <td>{a.kind.replace("_", " ")}</td>
                <td className="text-xs">{(a.bytes / 1e6).toFixed(2)} MB{a.widthPx ? ` · ${a.widthPx}×${a.heightPx}` : ""}{a.sourceWidthPx && a.sourceWidthPx !== a.widthPx ? ` (source ${a.sourceWidthPx}px)` : ""}</td>
                <td>v{a.version}{a.pageNumber ? ` · p${a.pageNumber}` : ""}</td>
                <td className="text-xs">{a.license.source}{a.license.licensor ? ` · ${a.license.licensor}` : ""}{a.license.license ? ` — ${a.license.license}` : ""}</td>
                <td className="muted text-xs">{fmtDate(a.createdAt, tz)}</td>
                <td className="muted text-xs">{a.deleteAfter ? fmtDate(a.deleteAfter, tz) : "—"}</td>
              </tr>
            ))}</tbody>
          </table>
          {rows.length === 0 ? <p className="muted text-sm">No files yet.</p> : null}
        </div>
      </Card>
    </>
  );
}
