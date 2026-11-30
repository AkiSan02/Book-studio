import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { BudgetExceededError } from "../errors";
import { notify } from "../audit";
import { getPreferences } from "../settings";

type Scope = "ai" | "production" | "shipping";
const COMMITTED = ["verified", "estimated", "pending", "reserved"] as const;

export function periodStart(period: "daily" | "weekly" | "monthly", now = new Date()): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === "weekly") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday (UTC)
  if (period === "monthly") d.setUTCDate(1);
  return d;
}

async function spentSince(db: Db, workspaceId: string, scopes: string[], since: Date, isTest: boolean): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`COALESCE(SUM(-${schema.costLedger.amountCents}), 0)` })
    .from(schema.costLedger)
    .where(
      and(
        eq(schema.costLedger.workspaceId, workspaceId),
        inArray(schema.costLedger.scope, scopes as ("ai" | "production" | "shipping" | "sales" | "other")[]),
        inArray(schema.costLedger.status, [...COMMITTED]),
        lt(schema.costLedger.amountCents, 0),
        gte(schema.costLedger.occurredAt, since),
        eq(schema.costLedger.isTest, isTest),
      ),
    );
  return Number(row?.total ?? 0);
}

export interface BudgetCheck {
  ok: boolean;
  reasons: string[];
  usage: { scope: string; period: string; limitCents: number; spentCents: number; afterCents: number }[];
}

/**
 * Evaluates every applicable cap. A limit of 0 means "not configured" and BLOCKS live spending in that scope
 * (you must set a budget first). In test mode, unconfigured limits are treated as unlimited sandbox money.
 */
export async function checkBudget(
  db: Db,
  opts: { workspaceId: string; scope: Scope; amountCents: number; orderId?: string; isTest: boolean },
): Promise<BudgetCheck> {
  const rows = await db.select().from(schema.budgets).where(eq(schema.budgets.workspaceId, opts.workspaceId));
  const reasons: string[] = [];
  const usage: BudgetCheck["usage"] = [];
  const relevant = rows.filter((b) => b.scope === opts.scope || b.scope === "all");
  for (const b of relevant) {
    if (b.limitCents === 0 && opts.isTest) continue;
    let spent = 0;
    if (b.period === "per_job") {
      spent = 0;
    } else if (b.period === "per_order") {
      if (!opts.orderId) continue;
      const [r] = await db
        .select({ total: sql<string>`COALESCE(SUM(-${schema.costLedger.amountCents}), 0)` })
        .from(schema.costLedger)
        .where(
          and(
            eq(schema.costLedger.workspaceId, opts.workspaceId),
            eq(schema.costLedger.orderId, opts.orderId),
            inArray(schema.costLedger.status, [...COMMITTED]),
            lt(schema.costLedger.amountCents, 0),
            b.scope === "all" ? sql`true` : eq(schema.costLedger.scope, b.scope),
          ),
        );
      spent = Number(r?.total ?? 0);
    } else {
      spent = await spentSince(db, opts.workspaceId, b.scope === "all" ? ["ai", "production", "shipping", "other"] : [b.scope], periodStart(b.period), opts.isTest);
    }
    const after = spent + opts.amountCents;
    usage.push({ scope: b.scope, period: b.period, limitCents: b.limitCents, spentCents: spent, afterCents: after });
    if (b.limitCents === 0) reasons.push(`No ${b.scope} ${b.period} budget is configured (Settings → Budgets). Spending is blocked until you set one.`);
    else if (after > b.limitCents)
      reasons.push(`${b.scope} ${b.period} cap $${(b.limitCents / 100).toFixed(2)} would be exceeded ($${(after / 100).toFixed(2)}).`);
  }
  if (!opts.isTest && !relevant.some((b) => b.scope === opts.scope)) {
    reasons.push(`No ${opts.scope} budget exists. Create one in Settings → Budgets before spending.`);
  }
  return { ok: reasons.length === 0, reasons, usage };
}

/**
 * Atomically checks caps and reserves the estimated amount (idempotent per reservationKey).
 * Uses a per-workspace advisory lock so concurrent jobs cannot overspend.
 */
export async function reserveBudget(
  db: Db,
  opts: { workspaceId: string; scope: Scope; amountCents: number; reservationKey: string; orderId?: string; jobId?: string; isTest: boolean; note: string },
): Promise<{ reservationId: string; check: BudgetCheck; reused: boolean }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${opts.workspaceId}))`);
    const [existing] = await tx
      .select()
      .from(schema.costLedger)
      .where(and(eq(schema.costLedger.workspaceId, opts.workspaceId), eq(schema.costLedger.reservationKey, opts.reservationKey)));
    if (existing && existing.status !== "released") {
      return { reservationId: existing.id, check: { ok: true, reasons: [], usage: [] }, reused: true };
    }
    const check = await checkBudget(tx as unknown as Db, opts);
    if (!check.ok) throw new BudgetExceededError(check.reasons.join(" "));
    if (existing) {
      await tx
        .update(schema.costLedger)
        .set({ status: "reserved", amountCents: -Math.abs(opts.amountCents), occurredAt: new Date() })
        .where(eq(schema.costLedger.id, existing.id));
      return { reservationId: existing.id, check, reused: false };
    }
    const [row] = await tx
      .insert(schema.costLedger)
      .values({
        workspaceId: opts.workspaceId,
        kind: opts.scope === "ai" ? "ai_generation" : opts.scope === "shipping" ? "shipping_cost" : "product_cost",
        scope: opts.scope,
        amountCents: -Math.abs(opts.amountCents),
        status: "reserved",
        source: "budget_reservation",
        reservationKey: opts.reservationKey,
        orderId: opts.orderId,
        jobId: opts.jobId,
        isTest: opts.isTest,
        notes: opts.note,
      })
      .returning();
    return { reservationId: row!.id, check, reused: false };
  }).then(async (r) => {
    await warnIfNearCap(db, opts.workspaceId, r.check);
    return r;
  });
}

export async function settleReservation(
  db: Db,
  workspaceId: string,
  reservationKey: string,
  actual: { amountCents: number; status: "verified" | "estimated" | "pending"; source: string; externalRef?: string },
) {
  await db
    .update(schema.costLedger)
    .set({ amountCents: -Math.abs(actual.amountCents), status: actual.status, source: actual.source, externalRef: actual.externalRef ?? null })
    .where(and(eq(schema.costLedger.workspaceId, workspaceId), eq(schema.costLedger.reservationKey, reservationKey)));
}

export async function releaseReservation(db: Db, workspaceId: string, reservationKey: string) {
  await db
    .update(schema.costLedger)
    .set({ status: "released" })
    .where(and(eq(schema.costLedger.workspaceId, workspaceId), eq(schema.costLedger.reservationKey, reservationKey), eq(schema.costLedger.status, "reserved")));
}

async function warnIfNearCap(db: Db, workspaceId: string, check: BudgetCheck) {
  const prefs = await getPreferences(db, workspaceId);
  const pct = prefs.parsed.notifications.budgetWarnPct;
  for (const u of check.usage) {
    if (u.limitCents > 0 && u.afterCents >= (u.limitCents * pct) / 100) {
      await notify(db, {
        workspaceId,
        level: "warning",
        kind: "budget_threshold",
        title: `Budget ${u.scope}/${u.period} at ${Math.round((u.afterCents / u.limitCents) * 100)}%`,
        body: `$${(u.afterCents / 100).toFixed(2)} of $${(u.limitCents / 100).toFixed(2)} committed.`,
        href: "/settings#budgets",
        dedupeKey: `budget:${u.scope}:${u.period}:${new Date().toISOString().slice(0, 10)}`,
      });
    }
  }
}
