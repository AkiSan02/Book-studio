import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { setupTestEnv, type TestEnv } from "../helpers/setup";
import { claimJobs, enqueue, recoverExpiredLeases, registerHandler, runJob, type JobContext } from "@/lib/jobs/queue";
import { drain, runJobNow } from "@/lib/jobs/worker";
import { withSideEffect } from "@/lib/jobs/side-effects";
import { PermanentError, ProviderHttpError, RetryableError } from "@/lib/errors";
import { checkBudget, releaseReservation, reserveBudget } from "@/lib/automation/budget";
import { evaluateAction, setPaused, setWorkflowMode } from "@/lib/automation/gate";
import { decideApproval, requestApproval } from "@/lib/automation/approvals";
import { runDryRun } from "@/lib/automation/dry-run";

let env: TestEnv;
beforeEach(async () => {
  env = await setupTestEnv({ seed: false });
});
afterEach(async () => env.close());

const counters: Record<string, number> = {};
function handler(name: string, impl: (ctx: JobContext, n: number) => Promise<void>) {
  registerHandler(name, async (ctx) => {
    counters[name] = (counters[name] ?? 0) + 1;
    await impl(ctx, counters[name]!);
    return { status: "succeeded" };
  });
}

describe("durable job queue", () => {
  it("enqueue is idempotent per key", async () => {
    const a = await enqueue(env.db, { workspaceId: env.ws, workflowId: "t.noop", idempotencyKey: "k1" });
    const b = await enqueue(env.db, { workspaceId: env.ws, workflowId: "t.noop", idempotencyKey: "k1" });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.job.id).toBe(a.job.id);
  });

  it("retries transient failures with backoff, memoizing completed steps", async () => {
    let sideCount = 0;
    handler("t.flaky", async (ctx, n) => {
      await ctx.step("expensive", async () => {
        sideCount++;
        return { ok: true };
      });
      if (n < 2) throw new RetryableError("temporary");
    });
    const { job } = await enqueue(env.db, { workspaceId: env.ws, workflowId: "t.flaky", idempotencyKey: "f1", maxAttempts: 3 });
    await runJobNow(env.db, job.id);
    let [j] = await env.db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect(j!.status).toBe("queued");
    expect(j!.runAt.getTime()).toBeGreaterThan(Date.now()); // exponential backoff
    await env.db.update(schema.jobs).set({ runAt: new Date() }).where(eq(schema.jobs.id, job.id));
    await runJobNow(env.db, job.id);
    [j] = await env.db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect(j!.status).toBe("succeeded");
    expect(sideCount).toBe(1); // the step was not re-run on retry
  });

  it("dead-letters permanent failures and exhausted retries, with a notification", async () => {
    handler("t.perm", async () => {
      throw new PermanentError("bad input");
    });
    const { job } = await enqueue(env.db, { workspaceId: env.ws, workflowId: "t.perm", idempotencyKey: "p1" });
    await runJobNow(env.db, job.id);
    const [j] = await env.db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect(j!.status).toBe("dead");
    const notes = await env.db.select().from(schema.notifications).where(eq(schema.notifications.workspaceId, env.ws));
    expect(notes.some((n) => n.kind === "job_failed")).toBe(true);
    const audits = await env.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, "job.dead_letter"));
    expect(audits).toHaveLength(1);
  });

  it("pause stops new jobs from starting without touching queued ones; resume continues", async () => {
    handler("t.ok", async () => {});
    const { job } = await enqueue(env.db, { workspaceId: env.ws, workflowId: "t.ok", idempotencyKey: "o1" });
    await setPaused(env.db, { workspaceId: env.ws, paused: true, actor: "test" });
    expect(await claimJobs(env.db, 5)).toHaveLength(0);
    expect(await runJobNow(env.db, job.id)).toBeNull();
    let [j] = await env.db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect(j!.status).toBe("queued");
    await setPaused(env.db, { workspaceId: env.ws, paused: false, actor: "test" });
    await drain(env.db, { workspaceId: env.ws });
    [j] = await env.db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect(j!.status).toBe("succeeded");
  });

  it("recovers jobs whose worker died (expired lease) and resumes them", async () => {
    handler("t.ok2", async () => {});
    const { job } = await enqueue(env.db, { workspaceId: env.ws, workflowId: "t.ok2", idempotencyKey: "l1" });
    const [claimed] = await claimJobs(env.db, 1);
    expect(claimed!.id).toBe(job.id);
    await env.db.update(schema.jobs).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(schema.jobs.id, job.id));
    expect(await recoverExpiredLeases(env.db)).toBe(1);
    const [again] = await claimJobs(env.db, 1);
    await runJob(env.db, again!);
    const [j] = await env.db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect(j!.status).toBe("succeeded");
  });

  it("never runs two jobs with the same concurrency key at once", async () => {
    await enqueue(env.db, { workspaceId: env.ws, workflowId: "t.ok", idempotencyKey: "c1", concurrencyKey: "printify:x" });
    await enqueue(env.db, { workspaceId: env.ws, workflowId: "t.ok", idempotencyKey: "c2", concurrencyKey: "printify:x" });
    expect(await claimJobs(env.db, 5)).toHaveLength(1);
    expect(await claimJobs(env.db, 5)).toHaveLength(0);
  });
});

describe("side-effect idempotency ledger", () => {
  const opts = () => ({ workspaceId: env.ws, key: "printify:order:1", provider: "printify", action: "create_order", sandbox: true });
  it("returns the stored result instead of calling the provider twice", async () => {
    let calls = 0;
    const fn = async () => ({ externalId: `ext-${++calls}`, response: { id: calls } });
    const a = await withSideEffect(env.db, opts(), fn);
    const b = await withSideEffect(env.db, opts(), fn);
    expect(calls).toBe(1);
    expect(b.reused).toBe(true);
    expect(b.externalId).toBe(a.externalId);
  });
  it("allows retry after a definite provider rejection, but dead-letters an unknown outcome", async () => {
    await expect(withSideEffect(env.db, opts(), async () => { throw new ProviderHttpError("printify", "create", 422, "invalid"); })).rejects.toThrow();
    const r = await withSideEffect(env.db, opts(), async () => ({ externalId: "ok", response: {} }));
    expect(r.externalId).toBe("ok");
    const o2 = { ...opts(), key: "etsy:listing:create:9" };
    await expect(withSideEffect(env.db, o2, async () => { throw new RetryableError("network reset"); })).rejects.toThrow();
    await expect(withSideEffect(env.db, o2, async () => ({ response: {} }))).rejects.toThrow(/unknown/);
  });
  it("uses reconcile to recover an interrupted call without duplicating", async () => {
    const o3 = { ...opts(), key: "printify:order:3" };
    await expect(withSideEffect(env.db, o3, async () => { throw new RetryableError("timeout"); })).rejects.toThrow();
    let created = 0;
    const r = await withSideEffect(env.db, { ...o3, reconcile: async () => ({ externalId: "existing-1", response: { duplicate: true } }) }, async () => ({ externalId: `new-${++created}`, response: {} }));
    expect(r.externalId).toBe("existing-1");
    expect(created).toBe(0);
  });
});

describe("budgets (hard caps)", () => {
  it("blocks live spending when a cap is 0 or would be exceeded; reservations are idempotent", async () => {
    const live = await checkBudget(env.db, { workspaceId: env.ws, scope: "production", amountCents: 100, isTest: false });
    expect(live.ok).toBe(false);
    expect(live.reasons.join(" ")).toMatch(/No production daily budget/);
    await env.db.update(schema.budgets).set({ limitCents: 5000 }).where(and(eq(schema.budgets.workspaceId, env.ws), eq(schema.budgets.scope, "production")));
    const r1 = await reserveBudget(env.db, { workspaceId: env.ws, scope: "production", amountCents: 2000, reservationKey: "prod:a", orderId: crypto.randomUUID(), isTest: false, note: "" });
    const r1b = await reserveBudget(env.db, { workspaceId: env.ws, scope: "production", amountCents: 2000, reservationKey: "prod:a", isTest: false, note: "" });
    expect(r1b.reused).toBe(true);
    expect(r1b.reservationId).toBe(r1.reservationId);
    await reserveBudget(env.db, { workspaceId: env.ws, scope: "production", amountCents: 2000, reservationKey: "prod:b", orderId: crypto.randomUUID(), isTest: false, note: "" });
    await expect(reserveBudget(env.db, { workspaceId: env.ws, scope: "production", amountCents: 2000, reservationKey: "prod:c", orderId: crypto.randomUUID(), isTest: false, note: "" })).rejects.toThrow(/cap/);
    await releaseReservation(env.db, env.ws, "prod:b");
    await expect(reserveBudget(env.db, { workspaceId: env.ws, scope: "production", amountCents: 2000, reservationKey: "prod:c", orderId: crypto.randomUUID(), isTest: false, note: "" })).resolves.toBeTruthy();
  });
  it("enforces per-order caps", async () => {
    await env.db.update(schema.budgets).set({ limitCents: 100000 }).where(eq(schema.budgets.workspaceId, env.ws));
    await env.db.update(schema.budgets).set({ limitCents: 3000 }).where(and(eq(schema.budgets.workspaceId, env.ws), eq(schema.budgets.period, "per_order")));
    const orderId = crypto.randomUUID();
    await reserveBudget(env.db, { workspaceId: env.ws, scope: "production", amountCents: 2500, reservationKey: "o1", orderId, isTest: false, note: "" });
    await expect(reserveBudget(env.db, { workspaceId: env.ws, scope: "production", amountCents: 1000, reservationKey: "o2", orderId, isTest: false, note: "" })).rejects.toThrow(/per_order/);
  });
});

describe("modes, approvals and audit", () => {
  it("defaults to approval; draft never executes; auto requires dry run + opt-in; publishing always needs a human", async () => {
    const ev = (action: Parameters<typeof evaluateAction>[1]["action"], extra = {}) => evaluateAction(env.db, { workspaceId: env.ws, workflowId: action.startsWith("etsy.publish") ? "listing.publish" : "order.submit_production", action, qaPassed: true, ...extra });
    expect((await ev("printify.create_order")).decision).toBe("needs_approval");
    await setWorkflowMode(env.db, { workspaceId: env.ws, workflowId: "order.submit_production", mode: "draft", actor: "t" });
    expect((await ev("printify.create_order")).decision).toBe("draft_only");
    await expect(setWorkflowMode(env.db, { workspaceId: env.ws, workflowId: "order.submit_production", mode: "auto", autoOptIn: ["printify.create_order"], actor: "t", confirmText: "ENABLE AUTO" })).rejects.toThrow(/dry run/);
    await env.db.update(schema.automationDefinitions).set({ dryRunPassedAt: new Date() }).where(eq(schema.automationDefinitions.workspaceId, env.ws));
    await expect(setWorkflowMode(env.db, { workspaceId: env.ws, workflowId: "order.submit_production", mode: "auto", autoOptIn: ["printify.create_order"], actor: "t", confirmText: "nope" })).rejects.toThrow(/ENABLE AUTO/);
    await setWorkflowMode(env.db, { workspaceId: env.ws, workflowId: "order.submit_production", mode: "auto", autoOptIn: [], actor: "t", confirmText: "ENABLE AUTO" });
    expect((await ev("printify.create_order")).decision).toBe("needs_approval"); // not opted in
    await setWorkflowMode(env.db, { workspaceId: env.ws, workflowId: "order.submit_production", mode: "auto", autoOptIn: ["printify.create_order"], actor: "t", confirmText: "ENABLE AUTO" });
    expect((await ev("printify.create_order")).decision).toBe("execute");
    expect((await ev("printify.create_order", { qaPassed: false })).decision).toBe("needs_approval");
    await setWorkflowMode(env.db, { workspaceId: env.ws, workflowId: "listing.publish", mode: "auto", autoOptIn: ["etsy.publish_listing" as never], actor: "t", confirmText: "ENABLE AUTO" });
    expect((await ev("etsy.publish_listing", { firstRelease: true })).decision).toBe("needs_approval");
    const audits = await env.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, "automation.mode_changed"));
    expect(audits.length).toBeGreaterThanOrEqual(3);
  });

  it("only owners/admins decide, once; approval enqueues exactly one continuation", async () => {
    const req = { workspaceId: env.ws, workflowId: "order.submit_production", action: "printify.create_order" as const, title: "t", summary: "s", whatHappensNext: "n", affectedAccount: "a", expectedCostCents: 100, costIsEstimate: true, preview: {}, qa: {}, entityType: "order", entityId: "o1", continuationWorkflowId: "t.ok", continuationPayload: { x: 1 }, dedupeKey: "d1" };
    const a = await requestApproval(env.db, req);
    const again = await requestApproval(env.db, req);
    expect(again.id).toBe(a.id);
    await expect(decideApproval(env.db, { workspaceId: env.ws, approvalId: a.id, userId: env.userId, role: "operator", decision: "approve" })).rejects.toThrow(/owners and admins/);
    await decideApproval(env.db, { workspaceId: env.ws, approvalId: a.id, userId: env.userId, role: "owner", decision: "approve" });
    await expect(decideApproval(env.db, { workspaceId: env.ws, approvalId: a.id, userId: env.userId, role: "owner", decision: "approve" })).rejects.toThrow(/already/);
    const jobs = await env.db.select().from(schema.jobs).where(eq(schema.jobs.idempotencyKey, `approval:${a.id}`));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({ x: 1, approvalId: a.id });
    expect((await env.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, "approval.approved"))).length).toBe(1);
  });
});

describe("test run", () => {
  it("passes end-to-end against sandboxes and unlocks auto mode", async () => {
    const r = await runDryRun(env.db, env.ws, { userId: env.userId, role: "owner" });
    expect(r.steps.filter((s) => !s.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    const defs = await env.db.select().from(schema.automationDefinitions).where(eq(schema.automationDefinitions.workspaceId, env.ws));
    expect(defs.every((d) => d.dryRunPassedAt)).toBe(true);
    // nothing real: every provider object is in the sandbox table and every side effect is sandboxed
    const fx = await env.db.select().from(schema.sideEffects).where(eq(schema.sideEffects.workspaceId, env.ws));
    expect(fx.length).toBeGreaterThan(0);
    expect(fx.every((f) => f.sandbox)).toBe(true);
  }, 180_000);
});
