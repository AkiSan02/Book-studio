import Link from "next/link";
import { notFound } from "next/navigation";
import { and, desc, eq, isNull } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx, timelineFor } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import type { Manuscript } from "@/lib/book/manuscript";
import type { QaReport } from "@/lib/book/qa";
import type { PreflightReport } from "@/lib/book/preflight";
import { calculateMargin } from "@/lib/commerce/margin";
import { specForTemplate } from "@/lib/workflows/spec";
import { Card, KeyVal, Notice, PageHeader, SampleBadge, StatusBadge, Timeline, money } from "@/components/ui";
import { ActionForm, SubmitButton } from "@/components/client";
import { editManuscriptAction, uploadIllustrationAction } from "@/app/actions/content";

export default async function BookDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, ws, tz, u, settings } = await pageCtx();
  const [book] = await db.select().from(schema.books).where(and(eq(schema.books.id, id), eq(schema.books.workspaceId, ws)));
  if (!book) notFound();
  const [template] = book.templateId ? await db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, book.templateId)) : [];
  const [v] = await db.select().from(schema.bookVersions).where(eq(schema.bookVersions.bookId, book.id)).orderBy(desc(schema.bookVersions.version)).limit(1);
  const pages = v ? await db.select().from(schema.bookPages).where(eq(schema.bookPages.bookVersionId, v.id)).orderBy(schema.bookPages.pageNumber) : [];
  const m = v?.manuscript as Manuscript | { deleted: true } | undefined;
  const deleted = Boolean(m && "deleted" in m);
  const qa = v?.qaReport as QaReport | null | undefined;
  const pf = v?.preflightReport as PreflightReport | null | undefined;
  const uploads = await db.select().from(schema.assets).where(and(eq(schema.assets.bookId, book.id), eq(schema.assets.kind, "illustration"), isNull(schema.assets.deletedAt)));
  const events = await timelineFor("book", book.id, ws);
  const { spec, product } = template ? await specForTemplate(db, template) : { spec: null, product: null };
  const margin = product
    ? calculateMargin({ priceCents: settings.pricing.listPriceCents, buyerShippingCents: settings.pricing.buyerShippingChargeCents, productCost: { cents: product.productCostCents ?? 0, basis: product.source === "live" ? "live_catalog" : product.source === "sandbox" ? "sample" : "estimate" }, shippingCost: { cents: ((product.shipping as { firstItemCents?: number }).firstItemCents ?? 0), basis: product.source === "live" ? "live_catalog" : "sample" }, pricing: settings.pricing })
    : null;
  const op = hasRole(u, "operator");
  return (
    <>
      <PageHeader title={book.title || "Untitled book"} subtitle={<><StatusBadge status={book.status} /> {book.kind} · v{book.currentVersion} <SampleBadge show={book.isSample} /> {template ? <>· template <Link href="/workspace/books">{template.name}</Link></> : null}</>} actions={v?.printPdfAssetId && !deleted ? <a className="btn btn-primary" href={`/api/files/${v.printPdfAssetId}?download=1`}>Download print PDF</a> : null} />
      {deleted ? <Notice tone="info">Personal content for this book was deleted under the retention policy.</Notice> : null}
      {book.kind === "sample" ? <Notice tone="info">Samples use the placeholder name “Sample”. Order books use the buyer&apos;s details and are visible only to your team.</Notice> : null}
      {pf ? (
        <Card title={<>Preflight {pf.passed ? <StatusBadge status="pass" /> : <StatusBadge status="fail" />} {pf.productionReady ? <StatusBadge status="ready" /> : null}</>}>
          <ul className="space-y-1 text-sm">{pf.checks.map((c) => <li key={c.id}><StatusBadge status={c.status} /> <strong>{c.label}</strong> <span className="muted">— {c.detail}</span></li>)}</ul>
        </Card>
      ) : null}
      {qa ? (
        <Card title={<>Story QA {qa.passed ? <StatusBadge status="pass" /> : <StatusBadge status="fail" />}</>}>
          <p className="muted mb-2 text-sm">Reading level ≈ grade {qa.stats.readingGrade} (target ≤ {qa.stats.targetGrade}) · {qa.stats.words} words · name used {qa.stats.nameMentions}×</p>
          {[...qa.errors.map((e) => ({ ...e, t: "fail" })), ...qa.warnings.map((w) => ({ ...w, t: "warn" }))].map((f, i) => <p key={i} className="text-sm"><StatusBadge status={f.t} /> {f.page ? `Page ${f.page}: ` : ""}{f.message}</p>)}
          {qa.errors.length + qa.warnings.length === 0 ? <p className="text-sm">No issues found.</p> : null}
        </Card>
      ) : null}
      {pages.length && !deleted ? (
        <Card title="Proof preview">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {pages.map((p) => (
              <figure key={p.id} className="text-xs">
                {p.renderedAssetId ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <a href={`/api/files/${p.renderedAssetId}`} target="_blank" rel="noreferrer"><img src={`/api/files/${p.renderedAssetId}?thumb=1`} alt={`Page ${p.pageNumber}: ${p.text.slice(0, 80)}`} className="aspect-square w-full rounded border object-cover" loading="lazy" /></a>
                ) : <div className="muted flex aspect-square items-center justify-center rounded border border-dashed">Not rendered</div>}
                <figcaption className="muted mt-1">p{p.pageNumber} · {p.kind.replace("_", " ")}</figcaption>
              </figure>
            ))}
          </div>
        </Card>
      ) : null}
      {m && !deleted && op ? (
        <Card title="Edit manuscript (creates a new version)">
          <ActionForm action={editManuscriptAction}>
            <input type="hidden" name="bookId" value={book.id} />
            <label className="mb-2 block text-sm font-semibold">Title<input className="input mt-1" name="title" defaultValue={(m as Manuscript).title} maxLength={80} /></label>
            {(m as Manuscript).pages.filter((p) => p.kind !== "front_cover").map((p) => (
              <label key={p.pageNumber} className="mb-2 block text-sm">
                <span className="font-semibold">Page {p.pageNumber} ({p.kind.replace("_", " ")})</span>
                <textarea className="input mt-1" name={`page_${p.pageNumber}`} defaultValue={p.text} rows={2} />
              </label>
            ))}
            <SubmitButton pendingText="Re-rendering…">Save new version & re-run QA/preflight</SubmitButton>
          </ActionForm>
        </Card>
      ) : null}
      {template?.illustrationProvider === "manual" && op && pages.length ? (
        <Card title="Illustrations (manual import)">
          <p className="muted mb-2 text-sm">Upload one image per page from any tool you have rights to use (Midjourney, Canva, a commissioned artist…). Record the source and license — it is stored with the file. Recommended size: {spec ? `${Math.round((spec.trimWidthIn + 2 * spec.bleedIn) * spec.dpi)}×${Math.round((spec.trimHeightIn + 2 * spec.bleedIn) * spec.dpi)} px` : "full bleed at 300 dpi"}.</p>
          <ActionForm action={uploadIllustrationAction} className="grid gap-2 sm:grid-cols-2">
            <input type="hidden" name="bookId" value={book.id} />
            <label className="text-sm">Page<select className="input" name="pageNumber">{pages.map((p) => <option key={p.pageNumber} value={p.pageNumber}>{p.pageNumber} — {p.kind}{uploads.some((x) => x.pageNumber === p.pageNumber) ? " ✓" : ""}</option>)}</select></label>
            <label className="text-sm">Image (PNG/JPEG/WebP, ≤ 25 MB)<input className="input" type="file" name="file" accept="image/png,image/jpeg,image/webp" required /></label>
            <label className="text-sm">Source / licensor<input className="input" name="licensor" placeholder="e.g. Midjourney (my paid plan)" required /></label>
            <label className="text-sm">License / rights<input className="input" name="license" placeholder="e.g. commercial use per plan terms" required /></label>
            <SubmitButton>Upload</SubmitButton>
          </ActionForm>
          <p className="muted mt-2 text-xs">When every page has art, use “Save new version” above (or re-run the job) to render and preflight.</p>
        </Card>
      ) : null}
      {m && !deleted ? (
        <Card title="Story details">
          <KeyVal items={[["Premise", (m as Manuscript).premise], ["Synopsis", (m as Manuscript).synopsis], ["Dedication", (m as Manuscript).dedication], ["Back cover", (m as Manuscript).backCoverCopy], ["Written by", v?.storyProvider ?? "—"]]} />
        </Card>
      ) : null}
      {margin ? (
        <Card title={`Margin at list price ${money(settings.pricing.listPriceCents)}`}>
          <table className="data"><tbody>
            {margin.lines.map((l) => <tr key={l.label}><td>{l.label}</td><td className="text-right tabular-nums">{money(l.amountCents)}</td><td className="muted text-xs">{l.basis.replace("_", " ")}</td></tr>)}
            <tr><td className="font-semibold">Estimated net</td><td className="text-right font-semibold">{money(margin.netCents)}</td><td>{margin.marginPct}% {margin.meetsTarget ? "✓ meets target" : `✗ below target — min price ${money(margin.minPriceForTargetCents)}`}</td></tr>
          </tbody></table>
          {margin.assumptionsUsed.map((a) => <p key={a} className="muted mt-1 text-xs">{a}</p>)}
        </Card>
      ) : null}
      <Card title="Timeline"><Timeline events={events} tz={tz} /></Card>
    </>
  );
}
