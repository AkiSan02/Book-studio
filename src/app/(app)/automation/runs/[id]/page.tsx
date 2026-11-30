import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx, timelineFor } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { Card, KeyVal, PageHeader, SampleBadge, StatusBadge, Timeline, fmtDate } from "@/components/ui";
import { ActionForm, SubmitButton } from "@/components/client";
import { cancelJobAction, retryJobAction } from "@/app/actions/core";
import { redact } from "@/lib/security/redact";

export default async function RunDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, ws, tz, u } = await pageCtx();
  const [job] = await db.select().from(schema.jobs).where(and(eq(schema.jobs.id, id), eq(schema.jobs.workspaceId, ws)));
  if (!job) notFound();
  const steps = await db.select().from(schema.jobSteps).where(eq(schema.jobSteps.jobId, job.id)).orderBy(schema.jobSteps.startedAt);
  const fx = await db.select().from(schema.sideEffects).where(eq(schema.sideEffects.jobId, job.id));
  const events = await timelineFor("job", job.id, ws);
  return (
    <>
      <PageHeader title={`Run: ${job.workflowId}`} subtitle={<><StatusBadge status={job.status} /> <SampleBadge show={job.isTest} label="TEST" /></>} />
      <Card title="Details">
        <KeyVal items={[["Idempotency key", <code key="k">{job.idempotencyKey}</code>], ["Attempts", `${job.attempts}/${job.maxAttempts}`], ["Created", fmtDate(job.createdAt, tz)], ["Next run", fmtDate(job.runAt, tz)], ["Finished", fmtDate(job.finishedAt, tz)], ["Last error", job.lastError ?? "—"], ["Result", <pre key="r" className="wrap text-xs">{JSON.stringify(redact(job.result ?? {}), null, 2).slice(0, 2000)}</pre>]]} />
        {hasRole(u, "operator") ? (
          <div className="mt-3 flex gap-2">
            {["dead", "blocked", "failed", "canceled"].includes(job.status) ? (
              <ActionForm action={retryJobAction}><input type="hidden" name="jobId" value={job.id} /><SubmitButton>Retry (resume from last step)</SubmitButton></ActionForm>
            ) : null}
            {["queued", "blocked", "waiting_approval"].includes(job.status) ? (
              <ActionForm action={cancelJobAction}><input type="hidden" name="jobId" value={job.id} /><SubmitButton className="btn btn-danger">Cancel</SubmitButton></ActionForm>
            ) : null}
          </div>
        ) : null}
      </Card>
      <Card title="Steps (memoized — completed steps are reused on retry)">
        <table className="data">
          <thead><tr><th>Step</th><th>Status</th><th>Attempt</th><th>Finished</th><th>Error</th></tr></thead>
          <tbody>{steps.map((s) => <tr key={s.id}><td><code>{s.name}</code></td><td><StatusBadge status={s.status} /></td><td>{s.attempt}</td><td className="muted text-xs">{fmtDate(s.finishedAt, tz)}</td><td className="muted text-xs">{s.error}</td></tr>)}</tbody>
        </table>
      </Card>
      {fx.length ? (
        <Card title="External side effects">
          <ul className="text-sm">{fx.map((f) => <li key={f.id}><StatusBadge status={f.status} /> {f.provider} · {f.action} {f.sandbox ? <SampleBadge label="SANDBOX" /> : null} <span className="muted">{f.externalId}</span></li>)}</ul>
        </Card>
      ) : null}
      <Card title="Timeline"><Timeline events={events} tz={tz} /></Card>
    </>
  );
}
