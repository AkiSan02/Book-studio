import Link from "next/link";
import { and, count, desc, eq, gte, sql } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { Card, EmptyState, PageHeader, SampleBadge, Stat, StatusBadge, fmtDate, money, Notice } from "@/components/ui";
import { ActionForm, SubmitButton } from "@/components/client";
import { markNotificationsReadAction } from "@/app/actions/core";
import { WORKFLOWS } from "@/lib/automation/workflows";

export default async function Overview() {
  const { db, ws, tz, prefs } = await pageCtx();
  const since = new Date(Date.now() - 7 * 86400_000);
  const jobCounts = await db.select({ status: schema.jobs.status, n: count() }).from(schema.jobs).where(and(eq(schema.jobs.workspaceId, ws), gte(schema.jobs.createdAt, since))).groupBy(schema.jobs.status);
  const jc = (s: string) => jobCounts.find((j) => j.status === s)?.n ?? 0;
  const [{ n: pending } = { n: 0 }] = await db.select({ n: count() }).from(schema.approvals).where(and(eq(schema.approvals.workspaceId, ws), eq(schema.approvals.status, "pending")));
  const money30 = await db
    .select({ kind: schema.costLedger.kind, status: schema.costLedger.status, isTest: schema.costLedger.isTest, total: sql<number>`COALESCE(SUM(${schema.costLedger.amountCents}),0)::int` })
    .from(schema.costLedger)
    .where(and(eq(schema.costLedger.workspaceId, ws), gte(schema.costLedger.occurredAt, new Date(Date.now() - 30 * 86400_000))))
    .groupBy(schema.costLedger.kind, schema.costLedger.status, schema.costLedger.isTest);
  const real = money30.filter((m) => !m.isTest);
  const verifiedRevenue = real.filter((m) => m.kind === "revenue" && m.status === "verified").reduce((a, m) => a + m.total, 0);
  const costs = real.filter((m) => m.total < 0 && !["released", "hypothetical"].includes(m.status)).reduce((a, m) => a + m.total, 0);
  const testRevenue = money30.filter((m) => m.isTest && m.kind === "revenue").reduce((a, m) => a + m.total, 0);
  const books = await db.select().from(schema.books).where(eq(schema.books.workspaceId, ws)).orderBy(desc(schema.books.updatedAt)).limit(5);
  const conns = await db.select().from(schema.integrationConnections).where(eq(schema.integrationConnections.workspaceId, ws));
  const warnings = conns.filter((c) => ["error", "expired", "revoked"].includes(c.status) || c.lastTestOk === false);
  const notes = await db.select().from(schema.notifications).where(eq(schema.notifications.workspaceId, ws)).orderBy(desc(schema.notifications.createdAt)).limit(10);
  const activity = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.workspaceId, ws)).orderBy(desc(schema.auditEvents.at)).limit(12);
  const defs = await db.select().from(schema.automationDefinitions).where(eq(schema.automationDefinitions.workspaceId, ws));
  const scheduled = defs.filter((d) => d.scheduleMinutes && d.enabled && !d.paused);
  const anyConnected = conns.some((c) => c.provider !== "storage" && c.status === "connected");

  return (
    <>
      <PageHeader title="Overview" subtitle="Real operating status of your shop. Money figures only include verified provider data; sandbox/test values are shown separately." />
      {!anyConnected ? (
        <Notice tone="info">
          No live accounts connected yet — everything runs against sandboxes. Start with <Link href="/integrations">Integrations</Link>, then create a template in <Link href="/workspace/books">Books</Link>.
        </Notice>
      ) : null}
      {prefs.globalPaused ? <Notice tone="bad">All automation is paused. No new jobs will start until you resume.</Notice> : null}
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Pending approvals" value={pending} href="/approvals" hint="Consequential actions waiting for you" />
        <Stat label="Jobs (7 days)" value={`${jc("succeeded")} ok`} hint={`${jc("queued") + jc("running")} queued/running · ${jc("dead") + jc("failed")} failed · ${jc("blocked")} blocked`} href="/automation" />
        <Stat label="Verified revenue (30d)" value={money(verifiedRevenue)} hint={testRevenue ? `+ ${money(testRevenue)} SANDBOX test revenue (not real)` : "From Etsy payment records only"} href="/workspace/analytics" />
        <Stat label="Costs committed (30d)" value={money(-costs)} hint="Verified + estimated + reserved (see Analytics)" href="/workspace/analytics" />
      </div>
      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Recent books">
          {books.length === 0 ? (
            <EmptyState title="No books yet" body="Create a template and generate a sample book." action={<Link href="/workspace/books" className="btn btn-primary">Go to Books</Link>} />
          ) : (
            <ul className="space-y-2 text-sm">
              {books.map((b) => (
                <li key={b.id} className="flex items-center justify-between gap-2">
                  <Link href={`/workspace/books/${b.id}`}>{b.title || "Untitled"}</Link>
                  <span className="flex items-center gap-1">
                    <SampleBadge show={b.isSample} /> <StatusBadge status={b.status} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Integration warnings">
          {warnings.length === 0 ? (
            <p className="muted text-sm">No integration problems detected.</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {warnings.map((c) => (
                <li key={c.id}>
                  <strong>{c.provider}</strong>: <StatusBadge status={c.status} /> {c.lastError}
                </li>
              ))}
            </ul>
          )}
          <h3 className="mt-4 mb-1 text-sm font-semibold">Upcoming scheduled work</h3>
          <ul className="muted space-y-1 text-sm">
            {scheduled.map((d) => (
              <li key={d.workflowId}>
                {WORKFLOWS.find((w) => w.id === d.workflowId)?.name}: every {d.scheduleMinutes} min (next ≈ {fmtDate(new Date((d.lastScheduledAt?.getTime() ?? Date.now()) + d.scheduleMinutes! * 60_000), tz)})
              </li>
            ))}
            {scheduled.length === 0 ? <li>Nothing scheduled.</li> : null}
          </ul>
        </Card>
        <Card
          id="notifications"
          title="Notifications"
          actions={
            <ActionForm action={markNotificationsReadAction}>
              <SubmitButton className="btn text-xs">Mark all read</SubmitButton>
            </ActionForm>
          }
        >
          {notes.length === 0 ? (
            <p className="muted text-sm">You&apos;re all caught up.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {notes.map((n) => (
                <li key={n.id} className={n.readAt ? "muted" : ""}>
                  <StatusBadge status={n.level === "error" ? "error" : n.level === "warning" ? "warn" : "queued"} /> {n.href ? <Link href={n.href}>{n.title}</Link> : n.title}
                  {n.body ? <span className="muted"> — {n.body}</span> : null}
                  <span className="muted ml-1 text-xs">{fmtDate(n.createdAt, tz)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Activity">
          {activity.length === 0 ? (
            <p className="muted text-sm">No activity yet.</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {activity.map((a) => (
                <li key={a.id}>
                  <span className="muted tabular-nums">{fmtDate(a.at, tz)}</span> {a.action.replaceAll("_", " ")} {a.entityType ? <span className="muted">({a.entityType})</span> : null}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
