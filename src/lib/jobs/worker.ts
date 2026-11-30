import "../server-guard";
import { and, eq, sql } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { claimJobs, enqueue, recoverExpiredLeases, runJob, type Job } from "./queue";
import { registerAllHandlers } from "../workflows";

/** Enqueues scheduled workflows whose interval has elapsed (idempotent per time bucket). */
export async function tickScheduler(db: Db, now = new Date()) {
  const defs = await db
    .select({ d: schema.automationDefinitions, paused: schema.preferences.globalPaused, testMode: schema.preferences.testMode })
    .from(schema.automationDefinitions)
    .innerJoin(schema.preferences, eq(schema.preferences.workspaceId, schema.automationDefinitions.workspaceId))
    .where(and(eq(schema.automationDefinitions.enabled, true), eq(schema.automationDefinitions.paused, false), sql`${schema.automationDefinitions.scheduleMinutes} IS NOT NULL`));
  let n = 0;
  for (const { d, paused } of defs) {
    if (paused || !d.scheduleMinutes) continue;
    if (d.lastScheduledAt && now.getTime() - d.lastScheduledAt.getTime() < d.scheduleMinutes * 60_000) continue;
    const bucket = Math.floor(now.getTime() / (d.scheduleMinutes * 60_000));
    const r = await enqueue(db, { workspaceId: d.workspaceId, workflowId: d.workflowId, idempotencyKey: `sched:${d.workflowId}:${bucket}`, payload: { scheduled: true }, concurrencyKey: `sched:${d.workspaceId}:${d.workflowId}` });
    await db
      .update(schema.automationDefinitions)
      .set({ lastScheduledAt: now })
      .where(and(eq(schema.automationDefinitions.workspaceId, d.workspaceId), eq(schema.automationDefinitions.workflowId, d.workflowId)));
    if (r.created) n++;
  }
  return n;
}

/** One worker pass: recover dead leases, schedule, claim and run jobs until the time budget is used. */
export async function runWorkerOnce(db: Db, opts: { maxJobs?: number; timeBudgetMs?: number } = {}) {
  registerAllHandlers();
  const started = Date.now();
  const recovered = await recoverExpiredLeases(db);
  const scheduled = await tickScheduler(db);
  let ran = 0;
  while (ran < (opts.maxJobs ?? 20) && Date.now() - started < (opts.timeBudgetMs ?? 50_000)) {
    const jobs = await claimJobs(db, 1);
    if (jobs.length === 0) break;
    await runJob(db, jobs[0]!);
    ran++;
  }
  return { recovered, scheduled, ran };
}

/** Runs a specific queued job immediately (used by test runs and "Run now"). Respects pause. */
export async function runJobNow(db: Db, jobId: string): Promise<Job | null> {
  registerAllHandlers();
  const res = await db.execute(sql`
    UPDATE jobs SET status = 'running', locked_by = 'inline', locked_until = now() + interval '20 minutes', attempts = attempts + 1, started_at = COALESCE(started_at, now())
    WHERE id = ${jobId} AND status = 'queued'
      AND NOT EXISTS (SELECT 1 FROM preferences p WHERE p.workspace_id = jobs.workspace_id AND p.global_paused)
      AND NOT EXISTS (SELECT 1 FROM automation_definitions d WHERE d.workspace_id = jobs.workspace_id AND d.workflow_id = jobs.workflow_id AND (d.paused OR NOT d.enabled))
    RETURNING id`);
  if ((res as unknown as { rows: unknown[] }).rows.length === 0) return null;
  const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  await runJob(db, job!);
  const [after] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  return after ?? null;
}

/** Drains queued jobs (optionally only test jobs) — used by dry runs and tests. */
export async function drain(db: Db, opts: { workspaceId: string; onlyTest?: boolean; maxJobs?: number }) {
  registerAllHandlers();
  let ran = 0;
  for (;;) {
    const [next] = await db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.workspaceId, opts.workspaceId), eq(schema.jobs.status, "queued"), sql`${schema.jobs.runAt} <= now()`, opts.onlyTest ? eq(schema.jobs.isTest, true) : sql`true`))
      .orderBy(schema.jobs.createdAt)
      .limit(1);
    if (!next || ran >= (opts.maxJobs ?? 100)) break;
    const r = await runJobNow(db, next.id);
    if (!r) break;
    ran++;
  }
  return ran;
}

let loopStarted = false;
/** In-process worker loop (used with embedded PGlite and single-instance Node deployments). */
export function startWorkerLoop(getDb: () => Promise<Db>, intervalMs = 5_000) {
  if (loopStarted) return;
  loopStarted = true;
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await runWorkerOnce(await getDb(), { timeBudgetMs: 30_000 });
    } catch (err) {
      console.error("[worker] pass failed:", (err as Error).message);
    } finally {
      busy = false;
    }
  }, intervalMs).unref();
}
