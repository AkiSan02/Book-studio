import { and, eq } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { audit, notify, timeline } from "../audit";
import { enqueue } from "../jobs/queue";
import type { ActionId } from "./workflows";

export type Approval = typeof schema.approvals.$inferSelect;

export interface ApprovalRequest {
  workspaceId: string;
  workflowId: string;
  action: ActionId;
  title: string;
  summary: string;
  whatHappensNext: string;
  affectedAccount: string;
  expectedCostCents: number;
  costIsEstimate: boolean;
  preview: Record<string, unknown>;
  qa: Record<string, unknown>;
  entityType: string;
  entityId: string;
  jobId?: string;
  continuationWorkflowId: string;
  continuationPayload: Record<string, unknown>;
  dedupeKey: string;
  editableFields?: string[];
  isTest?: boolean;
}

/** Idempotent: the same dedupeKey returns the existing approval. */
export async function requestApproval(db: Db, req: ApprovalRequest): Promise<Approval> {
  const [created] = await db
    .insert(schema.approvals)
    .values({ ...req, editableFields: req.editableFields ?? [], isTest: req.isTest ?? false })
    .onConflictDoNothing({ target: [schema.approvals.workspaceId, schema.approvals.dedupeKey] })
    .returning();
  if (created) {
    await notify(db, {
      workspaceId: req.workspaceId,
      level: "info",
      kind: "approval_requested",
      title: `Approval needed: ${req.title}`,
      body: req.summary,
      href: `/approvals/${created.id}`,
      dedupeKey: `approval:${created.id}`,
    });
    await timeline(db, { workspaceId: req.workspaceId, entityType: req.entityType, entityId: req.entityId, status: "approval_requested", message: req.title, level: "warning" });
    return created;
  }
  const [existing] = await db
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.workspaceId, req.workspaceId), eq(schema.approvals.dedupeKey, req.dedupeKey)));
  return existing!;
}

export const APPROVER_ROLES = ["owner", "admin"] as const;

export async function decideApproval(
  db: Db,
  opts: { workspaceId: string; approvalId: string; userId: string; role: string; decision: "approve" | "reject"; note?: string; edits?: Record<string, unknown> },
) {
  if (!APPROVER_ROLES.includes(opts.role as (typeof APPROVER_ROLES)[number])) throw new Error("Only owners and admins can decide approvals.");
  const [appr] = await db.select().from(schema.approvals).where(and(eq(schema.approvals.id, opts.approvalId), eq(schema.approvals.workspaceId, opts.workspaceId)));
  if (!appr) throw new Error("Approval not found");
  if (appr.status !== "pending") throw new Error(`Approval is already ${appr.status}`);
  const edits = opts.edits && Object.keys(opts.edits).length ? filterEdits(opts.edits, appr.editableFields) : null;
  const status = opts.decision === "approve" ? "approved" : "rejected";
  const updated = await db
    .update(schema.approvals)
    .set({ status, decidedAt: new Date(), decidedBy: opts.userId, decisionNote: opts.note ?? null, edits })
    .where(and(eq(schema.approvals.id, appr.id), eq(schema.approvals.status, "pending")))
    .returning();
  if (updated.length === 0) throw new Error("Approval was decided concurrently");
  await audit(db, { workspaceId: opts.workspaceId, actor: opts.userId, action: `approval.${status}`, entityType: appr.entityType, entityId: appr.entityId, data: { approvalId: appr.id, action: appr.action, note: opts.note, edited: Boolean(edits) } });
  await timeline(db, { workspaceId: opts.workspaceId, entityType: appr.entityType, entityId: appr.entityId, status: `approval_${status}`, message: `${appr.title} — ${status}`, level: status === "approved" ? "success" : "warning" });
  if (status === "approved") {
    await enqueue(db, {
      workspaceId: opts.workspaceId,
      workflowId: appr.continuationWorkflowId,
      idempotencyKey: `approval:${appr.id}`,
      payload: { ...appr.continuationPayload, approvalId: appr.id, edits },
      entityType: appr.entityType,
      entityId: appr.entityId,
      isTest: appr.isTest,
      createdBy: opts.userId,
    });
  }
  return updated[0]!;
}

function filterEdits(edits: Record<string, unknown>, allowed: string[]) {
  return Object.fromEntries(Object.entries(edits).filter(([k]) => allowed.includes(k)));
}

export async function markApprovalExecuted(db: Db, approvalId: string, ok: boolean) {
  await db
    .update(schema.approvals)
    .set({ status: ok ? "executed" : "failed" })
    .where(eq(schema.approvals.id, approvalId));
}
