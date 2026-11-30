import "../server-guard";
import { and, eq, isNull, lt, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import type { JobContext, JobOutcome } from "../jobs/queue";
import { deleteAssetContent } from "../assets";
import { audit, notify } from "../audit";
import { getEtsyAccessToken } from "../providers/etsy";
import { getPreferences } from "../settings";
import { retentionDays } from "./orders";

/** Wipes a personalization's child data (encrypted fields + photo) immediately. */
export async function deleteChildData(db: Db, ws: string, personalizationId: string, actor: string) {
  const [p] = await db.select().from(schema.personalizations).where(and(eq(schema.personalizations.id, personalizationId), eq(schema.personalizations.workspaceId, ws)));
  if (!p || p.status === "deleted") return false;
  if (p.photoAssetId) {
    const [a] = await db.select().from(schema.assets).where(eq(schema.assets.id, p.photoAssetId));
    if (a && !a.deletedAt) await deleteAssetContent(db, a);
  }
  await db
    .update(schema.personalizations)
    .set({ childFirstNameEnc: null, pronunciationEnc: null, preferencesEnc: null, rawTextEnc: null, photoAssetId: null, theme: null, status: "deleted", issues: [], deletedAt: new Date() })
    .where(eq(schema.personalizations.id, p.id));
  await audit(db, { workspaceId: ws, actor, action: "child_data.deleted", entityType: "personalization", entityId: p.id, data: { orderId: p.orderId } });
  return true;
}

/** Deletes everything generated for an order that contains the child's name (pages, art, PDFs, sheets). */
export async function deleteOrderGeneratedFiles(db: Db, ws: string, orderId: string, actor: string) {
  const rows = await db.select().from(schema.assets).where(and(eq(schema.assets.workspaceId, ws), eq(schema.assets.orderId, orderId), isNull(schema.assets.deletedAt)));
  for (const a of rows) await deleteAssetContent(db, a);
  const books = await db.select().from(schema.books).where(eq(schema.books.orderId, orderId));
  for (const b of books) {
    const versions = await db.select().from(schema.bookVersions).where(eq(schema.bookVersions.bookId, b.id));
    for (const v of versions) {
      await db.update(schema.bookVersions).set({ manuscript: { deleted: true }, characterBible: null }).where(eq(schema.bookVersions.id, v.id));
      await db.update(schema.bookPages).set({ text: "[deleted]", illustrationPrompt: "", sceneDescription: "" }).where(eq(schema.bookPages.bookVersionId, v.id));
    }
    await db.update(schema.books).set({ title: "[deleted]", status: "archived" }).where(eq(schema.books.id, b.id));
  }
  await audit(db, { workspaceId: ws, actor, action: "order_files.deleted", entityType: "order", entityId: orderId, data: { files: rows.length } });
  return rows.length;
}

export async function runRetentionSweep(db: Db, ws: string, now = new Date()) {
  const stats = { personalizations: 0, assets: 0, orders: 0, drafts: 0, logs: 0 };
  const dueP = await db.select().from(schema.personalizations).where(and(eq(schema.personalizations.workspaceId, ws), lt(schema.personalizations.deleteAfter, now), isNull(schema.personalizations.deletedAt)));
  for (const p of dueP) {
    if (await deleteChildData(db, ws, p.id, "system:retention")) stats.personalizations++;
    if (p.orderId) await deleteOrderGeneratedFiles(db, ws, p.orderId, "system:retention");
  }
  const dueA = await db.select().from(schema.assets).where(and(eq(schema.assets.workspaceId, ws), lt(schema.assets.deleteAfter, now), isNull(schema.assets.deletedAt)));
  for (const a of dueA) {
    await deleteAssetContent(db, a);
    stats.assets++;
  }
  // child photos: always bounded by the child_photo policy from upload time
  const photoDays = await retentionDays(db, ws, "child_photo");
  const photos = await db.select().from(schema.assets).where(and(eq(schema.assets.workspaceId, ws), eq(schema.assets.kind, "child_photo"), isNull(schema.assets.deletedAt), lt(schema.assets.createdAt, new Date(now.getTime() - photoDays * 86400_000))));
  for (const a of photos) {
    await deleteAssetContent(db, a);
    stats.assets++;
  }
  const dueO = await db.select().from(schema.orders).where(and(eq(schema.orders.workspaceId, ws), lt(schema.orders.piiDeleteAfter, now), isNull(schema.orders.piiDeletedAt)));
  for (const o of dueO) {
    await db.update(schema.orders).set({ buyerNameEnc: null, shippingAddressEnc: null, piiDeletedAt: now }).where(eq(schema.orders.id, o.id));
    stats.orders++;
  }
  const drafts = await db.delete(schema.messageDrafts).where(and(eq(schema.messageDrafts.workspaceId, ws), lt(schema.messageDrafts.deleteAfter, now))).returning({ id: schema.messageDrafts.id });
  stats.drafts = drafts.length;
  const logDays = await retentionDays(db, ws, "job_logs");
  const cutoff = new Date(now.getTime() - logDays * 86400_000);
  const logs = await db.delete(schema.timelineEvents).where(and(eq(schema.timelineEvents.workspaceId, ws), lt(schema.timelineEvents.at, cutoff))).returning({ id: schema.timelineEvents.id });
  stats.logs = logs.length;
  await db.execute(sql`DELETE FROM job_steps WHERE job_id IN (SELECT id FROM jobs WHERE workspace_id = ${ws} AND finished_at < ${cutoff})`);
  if (Object.values(stats).some((v) => v > 0)) await audit(db, { workspaceId: ws, actor: "system:retention", action: "retention.sweep", data: stats });
  return stats;
}

export async function handleRetention(ctx: JobContext): Promise<JobOutcome> {
  const stats = await runRetentionSweep(ctx.db, ctx.workspaceId);
  return { status: "succeeded", result: stats };
}

export async function handleMaintain(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const prefs = await getPreferences(db, ws);
  const conns = await db.select().from(schema.integrationConnections).where(eq(schema.integrationConnections.workspaceId, ws));
  const warnDays = prefs.parsed.notifications.tokenExpiryWarnDays;
  for (const c of conns) {
    if (c.provider === "etsy" && c.mode === "live" && c.status === "connected") {
      try {
        await getEtsyAccessToken(db, ws);
      } catch {
        /* status + notification handled inside */
      }
      if (c.refreshExpiresAt && c.refreshExpiresAt.getTime() - Date.now() < warnDays * 86400_000) {
        await notify(db, { workspaceId: ws, level: "warning", kind: "token_expiry", title: "Etsy authorization expires soon", body: `Reconnect Etsy before ${c.refreshExpiresAt.toISOString().slice(0, 10)}.`, href: "/integrations", dedupeKey: `etsy_refresh_expiry:${c.refreshExpiresAt.toISOString().slice(0, 10)}` });
      }
    }
    if (c.provider === "printify" && c.tokenExpiresAt && c.tokenExpiresAt.getTime() - Date.now() < warnDays * 86400_000) {
      await notify(db, { workspaceId: ws, level: "warning", kind: "token_expiry", title: "Printify token expires soon", body: "Personal access tokens last one year. Generate a new one in Printify → Connections and update PRINTIFY_API_TOKEN.", href: "/integrations", dedupeKey: `printify_expiry:${c.tokenExpiresAt.toISOString().slice(0, 10)}` });
    }
  }
  // order deadline warnings
  const soon = new Date(Date.now() + prefs.parsed.notifications.orderDeadlineWarnHours * 3600_000);
  const late = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.workspaceId, ws), lt(schema.orders.shipBy, soon), inArray(schema.orders.status, ["received", "needs_clarification", "preparing", "qa_failed", "awaiting_production_approval", "submitted", "awaiting_send_approval", "failed"])));
  for (const o of late) {
    await notify(db, { workspaceId: ws, level: "warning", kind: "order_deadline", title: `Order ${o.etsyReceiptId} ships by ${o.shipBy?.toISOString().slice(0, 10)}`, body: `Current status: ${o.status}`, href: `/workspace/orders/${o.id}`, dedupeKey: `deadline:${o.id}` });
  }
  return { status: "succeeded", result: { checked: conns.length, deadlines: late.length } };
}
