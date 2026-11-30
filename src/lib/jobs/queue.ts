import os from "node:os";
import { and, eq, sql } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { audit, notify, recordProviderError, timeline } from "../audit";
import { errorMessage } from "../security/redact";
import { BlockedError, isRetryable, PermanentError, ProviderHttpError, RetryableError } from "../errors";

export type Job = typeof schema.jobs.$inferSelect;

export type JobOutcome =
  | { status: "succeeded"; result?: Record<string, unknown> }
  | { status: "waiting_approval"; approvalId: string; result?: Record<string, unknown> }
  | { status: "blocked"; reason: string; result?: Record<string, unknown> };

export interface JobContext {
  db: Db;
  job: Job;
  workspaceId: string;
  isTest: boolean;
  signal: AbortSignal;
  /** Memoized step: completed steps are never re-run on retry/resume. Output must be JSON-serializable. */
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  log(message: string, level?: "info" | "success" | "warning" | "error", data?: Record<string, unknown>): Promise<void>;
}

export type JobHandler = (ctx: JobContext) => Promise<JobOutcome>;

const handlers = new Map<string, JobHandler>();
export function registerHandler(workflowId: string, handler: JobHandler) {
  handlers.set(workflowId, handler);
}
export function hasHandler(workflowId: string) {
  return handlers.has(workflowId);
}

export interface EnqueueInput {
  workspaceId: string;
  workflowId: string;
  idempotencyKey: string;
  payload?: Record<string, unknown>;
  runAt?: Date;
  priority?: number;
  concurrencyKey?: string;
  maxAttempts?: number;
  entityType?: string;
  entityId?: string;
  isTest?: boolean;
  createdBy?: string;
}

/** Idempotent enqueue: the same (workspace, idempotencyKey) always maps to the same job. */
export async function enqueue(db: Db, input: EnqueueInput): Promise<{ job: Job; created: boolean }> {
  const [def] = await db
    .select()
    .from(schema.automationDefinitions)
    .where(and(eq(schema.automationDefinitions.workspaceId, input.workspaceId), eq(schema.automationDefinitions.workflowId, input.workflowId)));
  const inserted = await db
    .insert(schema.jobs)
    .values({
      workspaceId: input.workspaceId,
      workflowId: input.workflowId,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload ?? {},
      runAt: input.runAt ?? new Date(),
      priority: input.priority ?? 0,
      concurrencyKey: input.concurrencyKey,
      maxAttempts: input.maxAttempts ?? def?.maxAttempts ?? 5,
      entityType: input.entityType,
      entityId: input.entityId,
      isTest: input.isTest ?? false,
      createdBy: input.createdBy ?? "system",
    })
    .onConflictDoNothing({ target: [schema.jobs.workspaceId, schema.jobs.idempotencyKey] })
    .returning();
  if (inserted[0]) return { job: inserted[0], created: true };
  const [existing] = await db
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.workspaceId, input.workspaceId), eq(schema.jobs.idempotencyKey, input.idempotencyKey)));
  if (!existing) throw new Error("enqueue conflict without existing row");
  return { job: existing, created: false };
}

export function backoffMs(attempt: number, baseMs = 5_000, capMs = 3_600_000): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.floor(Math.random() * Math.min(1000, exp * 0.2));
  return exp + jitter;
}

const WORKER_ID = `${os.hostname()}:${process.pid}`;

/** Re-queue jobs whose worker died (lease expired). */
export async function recoverExpiredLeases(db: Db): Promise<number> {
  const res = await db.execute(sql`
    UPDATE jobs SET
      status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
      locked_by = NULL, locked_until = NULL,
      last_error = COALESCE(last_error, '') || ' [lease expired: worker stopped mid-run; resuming from last completed step]',
      run_at = now()
    WHERE status = 'running' AND locked_until < now()
    RETURNING id`);
  return (res as unknown as { rows: unknown[] }).rows.length;
}

/** Claims ready jobs, skipping paused workspaces/workflows and busy concurrency keys. */
export async function claimJobs(db: Db, limit: number, workerId = WORKER_ID): Promise<Job[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(424242)`);
    const res = await tx.execute(sql`
      UPDATE jobs SET status = 'running', locked_by = ${workerId},
        locked_until = now() + make_interval(secs => GREATEST(60, COALESCE((
          SELECT d.timeout_ms FROM automation_definitions d WHERE d.workspace_id = jobs.workspace_id AND d.workflow_id = jobs.workflow_id), 300000) / 1000 + 60)),
        attempts = attempts + 1, started_at = COALESCE(started_at, now())
      WHERE id IN (
        SELECT j.id FROM jobs j
        JOIN preferences p ON p.workspace_id = j.workspace_id
        LEFT JOIN automation_definitions d ON d.workspace_id = j.workspace_id AND d.workflow_id = j.workflow_id
        WHERE j.status = 'queued' AND j.run_at <= now()
          AND p.global_paused = false
          AND COALESCE(d.paused, false) = false AND COALESCE(d.enabled, true) = true
          AND (j.concurrency_key IS NULL OR NOT EXISTS (
            SELECT 1 FROM jobs r WHERE r.status = 'running' AND r.concurrency_key = j.concurrency_key AND r.locked_until > now()))
        ORDER BY j.priority DESC, j.run_at ASC
        LIMIT ${limit}
        FOR UPDATE OF j SKIP LOCKED)
      RETURNING id`);
    const ids = (res as unknown as { rows: { id: string }[] }).rows.map((r) => r.id);
    if (ids.length === 0) return [];
    const rows = await tx.select().from(schema.jobs).where(sql`${schema.jobs.id} IN ${ids}`);
    // de-duplicate concurrency keys inside the same batch
    const seen = new Set<string>();
    const keep: Job[] = [];
    for (const r of rows) {
      if (r.concurrencyKey && seen.has(r.concurrencyKey)) {
        await tx
          .update(schema.jobs)
          .set({ status: "queued", lockedBy: null, lockedUntil: null, attempts: sql`${schema.jobs.attempts} - 1` })
          .where(eq(schema.jobs.id, r.id));
        continue;
      }
      if (r.concurrencyKey) seen.add(r.concurrencyKey);
      keep.push(r);
    }
    return keep;
  });
}

async function transition(db: Db, job: Job, patch: Partial<typeof schema.jobs.$inferInsert>, message: string, level: "info" | "success" | "warning" | "error") {
  await db
    .update(schema.jobs)
    .set({ ...patch, lockedBy: null, lockedUntil: null })
    .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.lockedBy, job.lockedBy ?? "")));
  await timeline(db, { workspaceId: job.workspaceId, entityType: "job", entityId: job.id, status: String(patch.status), message, level });
  if (job.entityType && job.entityId) {
    await timeline(db, { workspaceId: job.workspaceId, entityType: job.entityType, entityId: job.entityId, status: `job:${patch.status}`, message: `${job.workflowId}: ${message}`, level });
  }
}

export async function runJob(db: Db, job: Job): Promise<JobOutcome | { status: "retry" | "dead"; error: string }> {
  const handler = handlers.get(job.workflowId);
  const [def] = await db
    .select()
    .from(schema.automationDefinitions)
    .where(and(eq(schema.automationDefinitions.workspaceId, job.workspaceId), eq(schema.automationDefinitions.workflowId, job.workflowId)));
  const timeoutMs = def?.timeoutMs ?? 300_000;
  const controller = new AbortController();

  const ctx: JobContext = {
    db,
    job,
    workspaceId: job.workspaceId,
    isTest: job.isTest,
    signal: controller.signal,
    async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
      const [existing] = await db.select().from(schema.jobSteps).where(and(eq(schema.jobSteps.jobId, job.id), eq(schema.jobSteps.name, name)));
      if (existing?.status === "succeeded") return existing.output as T;
      await db
        .insert(schema.jobSteps)
        .values({ jobId: job.id, name, status: "running", attempt: job.attempts })
        .onConflictDoUpdate({
          target: [schema.jobSteps.jobId, schema.jobSteps.name],
          set: { status: "running", attempt: job.attempts, startedAt: new Date(), error: null, finishedAt: null },
        });
      try {
        if (controller.signal.aborted) throw new RetryableError("Job timed out");
        const output = await fn();
        await db
          .update(schema.jobSteps)
          .set({ status: "succeeded", output: (output ?? null) as unknown, finishedAt: new Date() })
          .where(and(eq(schema.jobSteps.jobId, job.id), eq(schema.jobSteps.name, name)));
        return output;
      } catch (err) {
        await db
          .update(schema.jobSteps)
          .set({ status: "failed", error: errorMessage(err), finishedAt: new Date() })
          .where(and(eq(schema.jobSteps.jobId, job.id), eq(schema.jobSteps.name, name)));
        throw err;
      }
    },
    async log(message, level = "info", data) {
      await timeline(db, { workspaceId: job.workspaceId, entityType: "job", entityId: job.id, status: "log", message, level, data });
    },
  };

  if (!handler) {
    await transition(db, job, { status: "dead", lastError: `No handler for ${job.workflowId}`, finishedAt: new Date() }, "No handler registered", "error");
    return { status: "dead", error: "no handler" };
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      handler(ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new RetryableError(`Timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }),
    ]);
    if (outcome.status === "succeeded") {
      await transition(db, job, { status: "succeeded", result: outcome.result ?? {}, finishedAt: new Date(), lastError: null }, "Completed", "success");
    } else if (outcome.status === "waiting_approval") {
      await transition(db, job, { status: "waiting_approval", result: { approvalId: outcome.approvalId, ...outcome.result }, finishedAt: new Date() }, "Waiting for approval", "warning");
    } else {
      await transition(db, job, { status: "blocked", lastError: outcome.reason, result: outcome.result ?? {}, finishedAt: new Date() }, `Blocked: ${outcome.reason}`, "warning");
      await notify(db, { workspaceId: job.workspaceId, level: "warning", kind: "job_blocked", title: `Blocked: ${job.workflowId}`, body: outcome.reason, href: `/automation/runs/${job.id}`, dedupeKey: `job_blocked:${job.id}` });
    }
    return outcome;
  } catch (err) {
    const msg = errorMessage(err);
    if (err instanceof ProviderHttpError) {
      await recordProviderError(db, { workspaceId: job.workspaceId, provider: err.provider, operation: err.operation, statusCode: err.status, message: msg, retryable: err.retryable, jobId: job.id }).catch(() => undefined);
    }
    if (err instanceof BlockedError) {
      await transition(db, job, { status: "blocked", lastError: msg, finishedAt: new Date() }, `Blocked: ${msg}`, "warning");
      await notify(db, { workspaceId: job.workspaceId, level: "warning", kind: "job_blocked", title: `Blocked: ${job.workflowId}`, body: msg, href: `/automation/runs/${job.id}`, dedupeKey: `job_blocked:${job.id}` });
      return { status: "blocked", reason: msg };
    }
    const retry = isRetryable(err) && job.attempts < job.maxAttempts;
    if (retry) {
      const hinted = err instanceof RetryableError || err instanceof ProviderHttpError ? err.retryAfterMs : undefined;
      const delay = Math.max(hinted ?? 0, backoffMs(job.attempts));
      await transition(db, job, { status: "queued", lastError: msg, runAt: new Date(Date.now() + delay) }, `Attempt ${job.attempts} failed, retrying in ${Math.round(delay / 1000)} s: ${msg}`, "warning");
      return { status: "retry", error: msg };
    }
    await transition(db, job, { status: "dead", lastError: msg, finishedAt: new Date() }, `Moved to dead-letter: ${msg}`, "error");
    await notify(db, { workspaceId: job.workspaceId, level: "error", kind: "job_failed", title: `Failed: ${job.workflowId}`, body: msg, href: `/automation/runs/${job.id}`, dedupeKey: `job_failed:${job.id}` });
    await audit(db, { workspaceId: job.workspaceId, actor: "system", action: "job.dead_letter", entityType: "job", entityId: job.id, data: { workflowId: job.workflowId, error: msg, permanent: err instanceof PermanentError } });
    return { status: "dead", error: msg };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Manually retry a dead/failed/blocked job: resumes from the last completed step. */
export async function retryJob(db: Db, jobId: string, actor: string) {
  const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  if (!job) throw new Error("Job not found");
  if (!["dead", "failed", "blocked", "canceled"].includes(job.status)) throw new Error(`Cannot retry a ${job.status} job`);
  await db
    .update(schema.jobs)
    .set({ status: "queued", runAt: new Date(), maxAttempts: Math.max(job.maxAttempts, job.attempts + 3), finishedAt: null })
    .where(eq(schema.jobs.id, jobId));
  await timeline(db, { workspaceId: job.workspaceId, entityType: "job", entityId: job.id, status: "queued", message: `Manually retried by ${actor}` });
  await audit(db, { workspaceId: job.workspaceId, actor, action: "job.retry", entityType: "job", entityId: job.id });
}

export async function cancelJob(db: Db, jobId: string, actor: string) {
  const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  if (!job) throw new Error("Job not found");
  if (job.status === "running") throw new Error("A running job cannot be canceled mid-step; pause the workflow instead and it will stop before the next job.");
  if (["succeeded", "canceled"].includes(job.status)) return;
  await db.update(schema.jobs).set({ status: "canceled", finishedAt: new Date() }).where(eq(schema.jobs.id, jobId));
  await timeline(db, { workspaceId: job.workspaceId, entityType: "job", entityId: job.id, status: "canceled", message: `Canceled by ${actor}` });
  await audit(db, { workspaceId: job.workspaceId, actor, action: "job.cancel", entityType: "job", entityId: job.id });
}
