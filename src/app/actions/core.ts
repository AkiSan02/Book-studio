"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db/client";
import { clientIp, login, logout, requireRole, setSessionCookie } from "@/lib/auth";
import { run, str, int, cents, type ActionResult } from "@/lib/action";
import { env } from "@/lib/config/env";
import { timingSafeEqualStr } from "@/lib/security/crypto";
import { createWorkspace, seedSampleData } from "@/lib/workspace";
import { setPaused, setWorkflowMode } from "@/lib/automation/gate";
import { decideApproval } from "@/lib/automation/approvals";
import { cancelJob, enqueue, retryJob } from "@/lib/jobs/queue";
import { runJobNow } from "@/lib/jobs/worker";
import { runDryRun } from "@/lib/automation/dry-run";
import { resolveSideEffect } from "@/lib/jobs/side-effects";
import { audit } from "@/lib/audit";
import { settingsSchema } from "@/lib/settings";
import { isSafeRelativeRedirect } from "@/lib/security/validate";
import type { ActionId } from "@/lib/automation/workflows";
import { WORKFLOWS } from "@/lib/automation/workflows";

// ---------------------------------------------------------------- auth
export async function loginAction(_prev: unknown, fd: FormData): Promise<ActionResult> {
  const db = await getDb();
  const r = await login(db, str(fd, "email", 200), str(fd, "password", 200), await clientIp());
  if (!r.ok) return { ok: false, error: r.error };
  await setSessionCookie(r.token);
  const next = str(fd, "next", 200);
  redirect(isSafeRelativeRedirect(next) ? next : "/");
}

export async function logoutAction() {
  await logout();
  redirect("/login");
}

export async function setupAction(_prev: unknown, fd: FormData): Promise<ActionResult> {
  const db = await getDb();
  const existing = await db.select({ id: schema.users.id }).from(schema.users).limit(1);
  if (existing.length) return { ok: false, error: "Setup is already complete. Sign in instead." };
  const e = env();
  if (e.NODE_ENV === "production") {
    if (!e.SETUP_TOKEN || !timingSafeEqualStr(str(fd, "token", 300), e.SETUP_TOKEN)) return { ok: false, error: "Invalid setup token." };
  }
  if (str(fd, "password") !== str(fd, "password2")) return { ok: false, error: "Passwords don't match." };
  try {
    const { workspace } = await createWorkspace(db, { name: str(fd, "name", 80) || "Book Studio", ownerEmail: str(fd, "email", 200), ownerPassword: str(fd, "password", 200), ownerName: str(fd, "ownerName", 80) });
    if (fd.get("sample") === "on") await seedSampleData(db, workspace.id);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  const r = await login(db, str(fd, "email", 200), str(fd, "password", 200), await clientIp());
  if (r.ok) await setSessionCookie(r.token);
  redirect("/integrations?welcome=1");
}

// ---------------------------------------------------------------- automation
export async function setPauseAllAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const paused = str(fd, "paused") === "true";
    await setPaused(u.db, { workspaceId: u.workspaceId, paused, actor: u.userId });
    revalidatePath("/", "layout");
    return paused ? "All automation paused. Jobs already running finish their current step; nothing new starts." : "Automation resumed.";
  });
}

export async function setWorkflowPausedAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const wf = str(fd, "workflowId", 80);
    if (!WORKFLOWS.some((w) => w.id === wf)) throw new Error("Unknown workflow");
    await setPaused(u.db, { workspaceId: u.workspaceId, workflowId: wf, paused: str(fd, "paused") === "true", actor: u.userId });
    revalidatePath("/automation");
  });
}

export async function setWorkflowModeAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("owner");
    const mode = str(fd, "mode") as "draft" | "approval" | "auto";
    if (!["draft", "approval", "auto"].includes(mode)) throw new Error("Invalid mode");
    const optIn = fd.getAll("autoOptIn").map(String) as ActionId[];
    await setWorkflowMode(u.db, { workspaceId: u.workspaceId, workflowId: str(fd, "workflowId", 80), mode, autoOptIn: optIn, actor: u.userId, confirmText: str(fd, "confirmText", 40) });
    revalidatePath("/automation");
    return `Mode set to ${mode}.`;
  });
}

export async function runWorkflowNowAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const wf = str(fd, "workflowId", 80);
    if (!["order.ingest", "retention.sweep", "integrations.maintain"].includes(wf)) throw new Error("This workflow can't be started manually from here.");
    const { job } = await enqueue(u.db, { workspaceId: u.workspaceId, workflowId: wf, idempotencyKey: `manual:${wf}:${Date.now()}`, payload: {}, createdBy: u.userId });
    await runJobNow(u.db, job.id);
    revalidatePath("/automation");
    return "Run started.";
  });
}

export async function retryJobAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const id = str(fd, "jobId", 60);
    const [job] = await u.db.select().from(schema.jobs).where(and(eq(schema.jobs.id, id), eq(schema.jobs.workspaceId, u.workspaceId)));
    if (!job) throw new Error("Job not found");
    await retryJob(u.db, id, u.userId);
    revalidatePath(`/automation/runs/${id}`);
    return "Queued for retry; completed steps will be reused.";
  });
}

export async function cancelJobAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const id = str(fd, "jobId", 60);
    const [job] = await u.db.select().from(schema.jobs).where(and(eq(schema.jobs.id, id), eq(schema.jobs.workspaceId, u.workspaceId)));
    if (!job) throw new Error("Job not found");
    await cancelJob(u.db, id, u.userId);
    revalidatePath(`/automation/runs/${id}`);
  });
}

export async function resolveSideEffectAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const outcome = str(fd, "outcome") === "applied" ? "applied" : "not_applied";
    await resolveSideEffect(u.db, u.workspaceId, str(fd, "key", 300), outcome, str(fd, "externalId", 100) || undefined);
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "side_effect.resolved", data: { key: str(fd, "key", 300), outcome } });
    revalidatePath("/automation");
    return "Recorded. Retry the job to continue.";
  });
}

export async function dryRunAction() {
  return run(async () => {
    const u = await requireRole("admin");
    const r = await runDryRun(u.db, u.workspaceId, { userId: u.userId, role: u.role });
    revalidatePath("/automation");
    if (!r.ok) throw new Error(`Test run failed: ${r.steps.filter((s) => !s.ok).map((s) => `${s.name} (${s.detail})`).join("; ")}`);
    return `Test run passed (${r.steps.length} checks). Auto mode can now be enabled per action.`;
  });
}

// ---------------------------------------------------------------- approvals
export async function decideApprovalAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const decision = str(fd, "decision") === "approve" ? "approve" : "reject";
    const edits: Record<string, unknown> = {};
    for (const k of ["title", "description", "tags", "priceCents"]) {
      const v = fd.get(`edit_${k}`);
      if (typeof v === "string" && v.trim() !== "") edits[k] = k === "priceCents" ? cents(fd, `edit_${k}`) : v.slice(0, 10000);
    }
    await decideApproval(u.db, { workspaceId: u.workspaceId, approvalId: str(fd, "approvalId", 60), userId: u.userId, role: u.role, decision, note: str(fd, "note", 1000) || undefined, edits });
    // execute right away when possible so the user sees the result
    const [appr] = await u.db.select().from(schema.approvals).where(eq(schema.approvals.id, str(fd, "approvalId", 60)));
    if (decision === "approve" && appr) {
      const [job] = await u.db.select().from(schema.jobs).where(and(eq(schema.jobs.workspaceId, u.workspaceId), eq(schema.jobs.idempotencyKey, `approval:${appr.id}`)));
      if (job) await runJobNow(u.db, job.id);
    }
    revalidatePath("/approvals");
    revalidatePath("/", "layout");
    return decision === "approve" ? "Approved — the action has been started." : "Rejected. Nothing was sent.";
  });
}

// ---------------------------------------------------------------- settings
export async function saveSettingsAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const [p] = await u.db.select().from(schema.preferences).where(eq(schema.preferences.workspaceId, u.workspaceId));
    const cur = settingsSchema.parse(p?.settings ?? {});
    const num = (k: string, d: number) => {
      const v = Number(str(fd, k));
      return str(fd, k) === "" || !Number.isFinite(v) ? d : v;
    };
    const next = settingsSchema.parse({
      ...cur,
      pricing: {
        ...cur.pricing,
        listPriceCents: cents(fd, "listPrice") ?? cur.pricing.listPriceCents,
        targetMarginPct: num("targetMarginPct", cur.pricing.targetMarginPct),
        minProfitCents: cents(fd, "minProfit") ?? cur.pricing.minProfitCents,
        etsyListingFeeCents: cents(fd, "etsyListingFee") ?? cur.pricing.etsyListingFeeCents,
        etsyTransactionFeePct: num("etsyTransactionFeePct", cur.pricing.etsyTransactionFeePct),
        etsyPaymentFeePct: num("etsyPaymentFeePct", cur.pricing.etsyPaymentFeePct),
        etsyPaymentFixedCents: cents(fd, "etsyPaymentFixed") ?? cur.pricing.etsyPaymentFixedCents,
        offsiteAdsFeePct: num("offsiteAdsFeePct", cur.pricing.offsiteAdsFeePct),
        discountPct: num("discountPct", cur.pricing.discountPct),
      },
      production: { ...cur.production, minEffectiveDpi: num("minEffectiveDpi", cur.production.minEffectiveDpi), allowUpscaledArt: fd.get("allowUpscaledArt") === "on", maxUpscaleFactor: num("maxUpscaleFactor", cur.production.maxUpscaleFactor) },
      listing: {
        ...cur.listing,
        whoMade: (["i_did", "someone_else", "collective"].includes(str(fd, "whoMade")) ? str(fd, "whoMade") : cur.listing.whoMade) as "i_did",
        aiDisclosure: str(fd, "aiDisclosure", 600) || cur.listing.aiDisclosure,
        productionPartnerDisclosure: str(fd, "productionPartnerDisclosure", 600) || cur.listing.productionPartnerDisclosure,
        returnsPolicySummary: str(fd, "returnsPolicySummary", 600) || cur.listing.returnsPolicySummary,
        productionDaysMin: num("productionDaysMin", cur.listing.productionDaysMin),
        productionDaysMax: num("productionDaysMax", cur.listing.productionDaysMax),
        personalizationMaxChars: num("personalizationMaxChars", cur.listing.personalizationMaxChars),
      },
      notifications: { ...cur.notifications, budgetWarnPct: num("budgetWarnPct", cur.notifications.budgetWarnPct) },
    });
    const tz = str(fd, "timezone", 64);
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
    } catch {
      throw new Error("Unknown time zone");
    }
    await u.db
      .update(schema.preferences)
      .set({
        appName: str(fd, "appName", 60) || "Book Studio",
        brandVoice: str(fd, "brandVoice", 600),
        targetAudience: str(fd, "targetAudience", 300),
        language: str(fd, "language", 20) || "en-US",
        timezone: tz || "UTC",
        settings: next as unknown as Record<string, unknown>,
        updatedAt: new Date(),
      })
      .where(eq(schema.preferences.workspaceId, u.workspaceId));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "settings.updated" });
    revalidatePath("/", "layout");
    return "Settings saved.";
  });
}

export async function saveBudgetAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("owner");
    const scope = str(fd, "scope") as "all" | "ai" | "production" | "shipping";
    const period = str(fd, "period") as "daily" | "weekly" | "monthly" | "per_job" | "per_order";
    if (!["all", "ai", "production", "shipping"].includes(scope) || !["daily", "weekly", "monthly", "per_job", "per_order"].includes(period)) throw new Error("Invalid budget");
    const limit = cents(fd, "limit");
    if (limit == null || limit < 0 || limit > 10_000_000) throw new Error("Enter a limit between $0 and $100,000");
    await u.db
      .insert(schema.budgets)
      .values({ workspaceId: u.workspaceId, scope, period, limitCents: limit })
      .onConflictDoUpdate({ target: [schema.budgets.workspaceId, schema.budgets.scope, schema.budgets.period], set: { limitCents: limit, updatedAt: new Date() } });
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "budget.updated", data: { scope, period, limit } });
    revalidatePath("/settings");
    return "Budget saved.";
  });
}

export async function saveRetentionAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("owner");
    const dc = str(fd, "dataClass") as (typeof schema.retentionPolicies.$inferSelect)["dataClass"];
    const days = int(fd, "days");
    if (days == null || days < 1 || days > 3650) throw new Error("Days must be 1–3650");
    if (dc === "child_photo" && days > 30) throw new Error("Child photos may be kept for at most 30 days.");
    await u.db.update(schema.retentionPolicies).set({ retainDays: days, updatedAt: new Date() }).where(and(eq(schema.retentionPolicies.workspaceId, u.workspaceId), eq(schema.retentionPolicies.dataClass, dc)));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "retention.updated", data: { dc, days } });
    revalidatePath("/settings");
    return "Retention saved.";
  });
}

export async function markNotificationsReadAction() {
  return run(async () => {
    const u = await requireRole("viewer");
    await u.db.update(schema.notifications).set({ readAt: new Date() }).where(eq(schema.notifications.workspaceId, u.workspaceId));
    revalidatePath("/", "layout");
  });
}
