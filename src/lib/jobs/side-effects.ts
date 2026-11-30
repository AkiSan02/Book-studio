import { and, eq } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { PermanentError, ProviderHttpError } from "../errors";
import { errorMessage, redact } from "../security/redact";

export interface SideEffectResult<T> {
  externalId?: string | null;
  response: T;
}

/**
 * Executes an external side effect at most once per key.
 * - succeeded before  -> returns the stored response, no provider call.
 * - failed before (provider definitely rejected) -> safe to try again.
 * - pending (previous attempt crashed or timed out; outcome unknown) -> `reconcile` decides; without it the job
 *   is dead-lettered for a human to check the provider account, so nothing can be duplicated.
 */
export async function withSideEffect<T>(
  db: Db,
  opts: {
    workspaceId: string;
    key: string;
    provider: string;
    action: string;
    sandbox: boolean;
    jobId?: string;
    reconcile?: () => Promise<SideEffectResult<T> | null>;
  },
  fn: () => Promise<SideEffectResult<T>>,
): Promise<{ response: T; externalId: string | null; reused: boolean }> {
  const where = and(eq(schema.sideEffects.workspaceId, opts.workspaceId), eq(schema.sideEffects.key, opts.key));
  const [existing] = await db.select().from(schema.sideEffects).where(where);

  if (existing?.status === "succeeded") {
    return { response: existing.response as T, externalId: existing.externalId, reused: true };
  }
  if (existing?.status === "pending") {
    const found = opts.reconcile ? await opts.reconcile() : null;
    if (found) {
      await db
        .update(schema.sideEffects)
        .set({ status: "succeeded", externalId: found.externalId ?? null, response: redact(found.response as unknown), updatedAt: new Date() })
        .where(where);
      return { response: found.response, externalId: found.externalId ?? null, reused: true };
    }
    if (!opts.reconcile) {
      throw new PermanentError(
        `Outcome of ${opts.provider} ${opts.action} is unknown (a previous attempt was interrupted). Check the ${opts.provider} account, then mark the side effect resolved in Automation → Runs.`,
        "needs_reconciliation",
      );
    }
    // reconcile confirmed nothing exists at the provider -> safe to perform again
  }

  if (!existing) {
    await db
      .insert(schema.sideEffects)
      .values({ workspaceId: opts.workspaceId, key: opts.key, provider: opts.provider, action: opts.action, status: "pending", sandbox: opts.sandbox, jobId: opts.jobId })
      .onConflictDoNothing();
  } else {
    await db.update(schema.sideEffects).set({ status: "pending", error: null, updatedAt: new Date(), jobId: opts.jobId }).where(where);
  }

  try {
    const r = await fn();
    await db
      .update(schema.sideEffects)
      .set({ status: "succeeded", externalId: r.externalId ?? null, response: redact(r.response as unknown), updatedAt: new Date() })
      .where(where);
    return { response: r.response, externalId: r.externalId ?? null, reused: false };
  } catch (err) {
    // Only mark as failed when the provider definitely did not apply the action; otherwise stay "pending".
    if (err instanceof ProviderHttpError && err.definitelyNotApplied) {
      await db.update(schema.sideEffects).set({ status: "failed", error: errorMessage(err), updatedAt: new Date() }).where(where);
    } else {
      await db.update(schema.sideEffects).set({ error: errorMessage(err), updatedAt: new Date() }).where(where);
    }
    throw err;
  }
}

/** Human resolution of an unknown-outcome side effect (after checking the provider account). */
export async function resolveSideEffect(db: Db, workspaceId: string, key: string, outcome: "applied" | "not_applied", externalId?: string) {
  await db
    .update(schema.sideEffects)
    .set({ status: outcome === "applied" ? "succeeded" : "failed", externalId: externalId ?? null, updatedAt: new Date(), error: `resolved manually: ${outcome}` })
    .where(and(eq(schema.sideEffects.workspaceId, workspaceId), eq(schema.sideEffects.key, key)));
}
