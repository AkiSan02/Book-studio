import { and, eq } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { actionById, WORKFLOWS, type ActionId } from "./workflows";
import { audit } from "../audit";

export type Mode = "draft" | "approval" | "auto";
export type GateDecision =
  | { decision: "execute"; reason: string }
  | { decision: "needs_approval"; reason: string }
  | { decision: "draft_only"; reason: string }
  | { decision: "paused"; reason: string };

export async function getDefinition(db: Db, workspaceId: string, workflowId: string) {
  const [def] = await db
    .select()
    .from(schema.automationDefinitions)
    .where(and(eq(schema.automationDefinitions.workspaceId, workspaceId), eq(schema.automationDefinitions.workflowId, workflowId)));
  return def;
}

/**
 * Single decision point for every consequential external action.
 * Order: pause → draft mode → explicit approval → auto requirements (opt-in, dry run, QA, not always-human).
 */
export async function evaluateAction(
  db: Db,
  opts: { workspaceId: string; workflowId: string; action: ActionId; approvedApprovalId?: string | null; qaPassed?: boolean; firstRelease?: boolean },
): Promise<GateDecision> {
  const [prefs] = await db.select().from(schema.preferences).where(eq(schema.preferences.workspaceId, opts.workspaceId));
  const def = await getDefinition(db, opts.workspaceId, opts.workflowId);
  if (prefs?.globalPaused) return { decision: "paused", reason: "All automation is paused." };
  if (def && (def.paused || !def.enabled)) return { decision: "paused", reason: `${opts.workflowId} is paused or disabled.` };
  const mode: Mode = def?.mode ?? "approval";
  if (mode === "draft") return { decision: "draft_only", reason: "Draft mode: generate locally only; no external action." };

  if (opts.approvedApprovalId) {
    const [appr] = await db.select().from(schema.approvals).where(eq(schema.approvals.id, opts.approvedApprovalId));
    if (appr && appr.workspaceId === opts.workspaceId && ["approved", "executed", "failed"].includes(appr.status) && appr.action === opts.action) {
      return { decision: "execute", reason: `Approved (${appr.id}).` };
    }
    return { decision: "needs_approval", reason: "Referenced approval is not in approved state." };
  }

  const action = actionById(opts.action);
  if (mode === "approval") return { decision: "needs_approval", reason: "Approval mode." };
  // auto mode
  if (!action) return { decision: "needs_approval", reason: "Unknown action." };
  if (action.alwaysHuman || !action.autoEligible) return { decision: "needs_approval", reason: `${action.label} always needs a human.` };
  if (opts.firstRelease) return { decision: "needs_approval", reason: "First release always needs a human." };
  if (!def?.dryRunPassedAt) return { decision: "needs_approval", reason: "Auto mode requires a successful dry run first." };
  if (!def.autoOptIn.includes(opts.action)) return { decision: "needs_approval", reason: `Auto not opted in for "${action.label}".` };
  if (opts.qaPassed === false) return { decision: "needs_approval", reason: "QA/preflight did not fully pass." };
  return { decision: "execute", reason: "Auto mode (opted in, dry run passed, QA passed). Budget caps still enforced." };
}

/** Changing to auto requires a dry run and explicit per-action opt-in. */
export async function setWorkflowMode(
  db: Db,
  opts: { workspaceId: string; workflowId: string; mode: Mode; autoOptIn?: ActionId[]; actor: string; confirmText?: string },
) {
  const wf = WORKFLOWS.find((w) => w.id === opts.workflowId);
  if (!wf) throw new Error("Unknown workflow");
  const def = await getDefinition(db, opts.workspaceId, opts.workflowId);
  let optIn: string[] = def?.autoOptIn ?? [];
  if (opts.mode === "auto") {
    if (!def?.dryRunPassedAt) throw new Error("Run a successful dry run (Automation → Test run) before enabling Auto mode.");
    if (opts.confirmText !== "ENABLE AUTO") throw new Error('Type "ENABLE AUTO" to confirm.');
    const allowed = wf.actions.filter((a) => a.autoEligible && !a.alwaysHuman).map((a) => a.id);
    optIn = (opts.autoOptIn ?? []).filter((a) => allowed.includes(a));
  } else {
    optIn = [];
  }
  await db
    .update(schema.automationDefinitions)
    .set({ mode: opts.mode, autoOptIn: optIn, updatedAt: new Date() })
    .where(and(eq(schema.automationDefinitions.workspaceId, opts.workspaceId), eq(schema.automationDefinitions.workflowId, opts.workflowId)));
  await audit(db, { workspaceId: opts.workspaceId, actor: opts.actor, action: "automation.mode_changed", entityType: "workflow", entityId: opts.workflowId, data: { mode: opts.mode, autoOptIn: optIn } });
}

export async function setPaused(db: Db, opts: { workspaceId: string; workflowId?: string; paused: boolean; actor: string }) {
  if (opts.workflowId) {
    await db
      .update(schema.automationDefinitions)
      .set({ paused: opts.paused, updatedAt: new Date() })
      .where(and(eq(schema.automationDefinitions.workspaceId, opts.workspaceId), eq(schema.automationDefinitions.workflowId, opts.workflowId)));
  } else {
    await db.update(schema.preferences).set({ globalPaused: opts.paused, updatedAt: new Date() }).where(eq(schema.preferences.workspaceId, opts.workspaceId));
  }
  await audit(db, {
    workspaceId: opts.workspaceId,
    actor: opts.actor,
    action: opts.paused ? "automation.paused" : "automation.resumed",
    entityType: opts.workflowId ? "workflow" : "workspace",
    entityId: opts.workflowId ?? opts.workspaceId,
  });
}

export async function ensureDefinitions(db: Db, workspaceId: string) {
  for (const wf of WORKFLOWS) {
    await db
      .insert(schema.automationDefinitions)
      .values({
        workspaceId,
        workflowId: wf.id,
        mode: "approval",
        scheduleMinutes: wf.defaultScheduleMinutes ?? null,
        maxAttempts: wf.retry.maxAttempts,
        timeoutMs: wf.timeoutMs,
      })
      .onConflictDoNothing();
  }
}
