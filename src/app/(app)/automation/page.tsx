import Link from "next/link";
import { and, desc, eq, inArray } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { WORKFLOWS } from "@/lib/automation/workflows";
import { Badge, Card, Notice, PageHeader, SampleBadge, StatusBadge, fmtDate } from "@/components/ui";
import { ActionForm, ConfirmAction, SubmitButton } from "@/components/client";
import { dryRunAction, resolveSideEffectAction, runWorkflowNowAction, setWorkflowModeAction, setWorkflowPausedAction } from "@/app/actions/core";

export default async function AutomationCenter() {
  const { db, ws, tz, u } = await pageCtx();
  const defs = await db.select().from(schema.automationDefinitions).where(eq(schema.automationDefinitions.workspaceId, ws));
  const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.workspaceId, ws)).orderBy(desc(schema.jobs.createdAt)).limit(40);
  const unresolved = await db.select().from(schema.sideEffects).where(and(eq(schema.sideEffects.workspaceId, ws), eq(schema.sideEffects.status, "pending")));
  const dead = await db.select().from(schema.jobs).where(and(eq(schema.jobs.workspaceId, ws), inArray(schema.jobs.status, ["dead", "blocked"]))).orderBy(desc(schema.jobs.createdAt)).limit(20);
  const dryRunAt = defs.find((d) => d.dryRunPassedAt)?.dryRunPassedAt ?? null;
  const owner = hasRole(u, "owner");
  return (
    <>
      <PageHeader
        title="Automation Center"
        subtitle="Every workflow defaults to Approval mode. Auto mode needs a passing test run plus an explicit opt-in per action, and never bypasses budgets, QA, or human-only steps."
        actions={
          hasRole(u, "admin") ? (
            <ConfirmAction action={dryRunAction} label="Test run (sandbox)" tone="plain" title="Run an end-to-end test?" confirmLabel="Start test run" body="Creates TEST records and runs listing → order → print → tracking against sandbox providers only. Nothing is published, charged, sent or ordered. Test approvals are decided by you automatically." />
          ) : null
        }
      />
      <Notice tone={dryRunAt ? "ok" : "warn"}>{dryRunAt ? `Last successful test run: ${fmtDate(dryRunAt, tz)}.` : "No successful test run yet — Auto mode and going live are locked until one passes."}</Notice>
      {unresolved.length ? (
        <Card title="Needs reconciliation">
          <p className="muted mb-2 text-sm">An external call was interrupted and its outcome is unknown. Check the provider account, then record what happened. Nothing is retried until you do (prevents duplicates).</p>
          {unresolved.map((s) => (
            <ActionForm key={s.id} action={resolveSideEffectAction} className="mb-2 flex flex-wrap items-center gap-2 text-sm">
              <code>{s.provider} · {s.action}</code> <span className="muted">{s.key}</span>
              <input type="hidden" name="key" value={s.key} />
              <select name="outcome" className="input w-auto"><option value="not_applied">Did not happen</option><option value="applied">It happened</option></select>
              <input name="externalId" className="input w-40" placeholder="Provider id (if it happened)" />
              <SubmitButton className="btn">Record</SubmitButton>
            </ActionForm>
          ))}
        </Card>
      ) : null}
      <Card title="Workflows">
        <div className="space-y-4">
          {WORKFLOWS.map((wf) => {
            const d = defs.find((x) => x.workflowId === wf.id);
            return (
              <details key={wf.id} className="rounded-lg border border-[var(--line)] p-3">
                <summary className="flex cursor-pointer flex-wrap items-center gap-2">
                  <strong>{wf.name}</strong> <code className="muted text-xs">{wf.id}</code>
                  {wf.actions.length ? <Badge tone={d?.mode === "auto" ? "warn" : d?.mode === "draft" ? "neutral" : "info"}>{d?.mode ?? "approval"}</Badge> : <Badge tone="neutral" title="This workflow only reads data or changes local records; it has no consequential external action to gate.">read-only / local</Badge>}
                  {d?.paused ? <Badge tone="bad">paused</Badge> : null}
                  {d?.mode === "auto" && d.autoOptIn.length ? <span className="muted text-xs">auto: {d.autoOptIn.join(", ")}</span> : null}
                </summary>
                <p className="muted mt-2 text-sm">{wf.description}</p>
                <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
                  <div><dt className="font-semibold">Trigger</dt><dd>{wf.trigger}{d?.scheduleMinutes ? ` (every ${d.scheduleMinutes} min)` : ""}</dd></div>
                  <div><dt className="font-semibold">Permissions</dt><dd>{wf.permissions.join(", ")}</dd></div>
                  <div><dt className="font-semibold">Inputs → outputs</dt><dd>{wf.inputs.join(", ")} → {wf.outputs.join(", ")}</dd></div>
                  <div><dt className="font-semibold">Cost</dt><dd>{wf.cost}</dd></div>
                  <div><dt className="font-semibold">Rate limit</dt><dd>{wf.rateLimit}</dd></div>
                  <div><dt className="font-semibold">Retry / timeout</dt><dd>{wf.retry.maxAttempts} attempts, {wf.retry.backoff}; timeout {Math.round(wf.timeoutMs / 1000)} s</dd></div>
                  <div><dt className="font-semibold">Idempotency key</dt><dd><code>{wf.idempotencyKey}</code></dd></div>
                  <div><dt className="font-semibold">Approval gate</dt><dd>{wf.approvalGate}</dd></div>
                  <div className="sm:col-span-2"><dt className="font-semibold">Recovery</dt><dd>{wf.recovery}</dd></div>
                </dl>
                <div className="mt-3 flex flex-wrap items-end gap-3">
                  {hasRole(u, "operator") ? (
                    <ActionForm action={setWorkflowPausedAction}>
                      <input type="hidden" name="workflowId" value={wf.id} />
                      <input type="hidden" name="paused" value={d?.paused ? "false" : "true"} />
                      <SubmitButton className="btn">{d?.paused ? "Resume workflow" : "Pause workflow"}</SubmitButton>
                    </ActionForm>
                  ) : null}
                  {["order.ingest", "retention.sweep", "integrations.maintain"].includes(wf.id) && hasRole(u, "operator") ? (
                    <ActionForm action={runWorkflowNowAction}>
                      <input type="hidden" name="workflowId" value={wf.id} />
                      <SubmitButton className="btn">Run now</SubmitButton>
                    </ActionForm>
                  ) : null}
                  {owner && wf.actions.length ? (
                    <ConfirmAction
                      action={setWorkflowModeAction}
                      fields={{ workflowId: wf.id }}
                      label="Change mode…"
                      tone="plain"
                      title={`Mode for ${wf.name}`}
                      confirmLabel="Save mode"
                      body={
                        <div className="space-y-2">
                          <label className="block"><input type="radio" name="mode" value="draft" defaultChecked={d?.mode === "draft"} /> <strong>Draft</strong> — local files only; never publishes, orders, sends or spends.</label>
                          <label className="block"><input type="radio" name="mode" value="approval" defaultChecked={!d || d.mode === "approval"} /> <strong>Approval</strong> (default) — prepares and checks everything, then waits for you.</label>
                          <label className="block"><input type="radio" name="mode" value="auto" defaultChecked={d?.mode === "auto"} disabled={!d?.dryRunPassedAt} /> <strong>Auto</strong> — only opted-in actions, within budgets, when QA fully passes. {!d?.dryRunPassedAt ? "(Run a test run first.)" : ""}</label>
                          <fieldset className="rounded border border-[var(--line)] p-2">
                            <legend className="text-xs font-semibold">Auto opt-in per action</legend>
                            {wf.actions.map((a) => (
                              <label key={a.id} className="block text-sm">
                                <input type="checkbox" name="autoOptIn" value={a.id} disabled={!a.autoEligible || a.alwaysHuman} defaultChecked={d?.autoOptIn.includes(a.id)} /> {a.label}
                                {a.alwaysHuman ? <span className="muted"> — always needs a human</span> : null}
                              </label>
                            ))}
                          </fieldset>
                          <p className="text-xs">For Auto, type ENABLE AUTO below. Budgets (Settings) remain hard caps.</p>
                          <input className="input" name="confirmText" placeholder="ENABLE AUTO (only for auto)" autoComplete="off" />
                        </div>
                      }
                    />
                  ) : null}
                </div>
              </details>
            );
          })}
        </div>
      </Card>
      {dead.length ? (
        <Card title="Dead-letter & blocked">
          <ul className="space-y-1 text-sm">
            {dead.map((j) => (
              <li key={j.id}><StatusBadge status={j.status} /> <Link href={`/automation/runs/${j.id}`}>{j.workflowId}</Link> <span className="muted">{j.lastError?.slice(0, 160)}</span></li>
            ))}
          </ul>
        </Card>
      ) : null}
      <Card title="Run history">
        <div className="overflow-x-auto">
          <table className="data">
            <thead><tr><th>Workflow</th><th>Status</th><th>Attempts</th><th>Created</th><th>Error</th></tr></thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id}>
                  <td><Link href={`/automation/runs/${j.id}`}>{j.workflowId}</Link><SampleBadge show={j.isTest} label="TEST" /></td>
                  <td><StatusBadge status={j.status} /></td>
                  <td className="tabular-nums">{j.attempts}/{j.maxAttempts}</td>
                  <td className="muted text-xs">{fmtDate(j.createdAt, tz)}</td>
                  <td className="muted text-xs">{j.lastError?.slice(0, 120)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {jobs.length === 0 ? <p className="muted text-sm">No runs yet.</p> : null}
        </div>
      </Card>
    </>
  );
}
