import "./server-guard";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "./db/client";
import { env } from "./config/env";
import { verifyEtsyWebhook, verifyPrintifyWebhook } from "./security/webhooks";
import { enqueue } from "./jobs/queue";
import { cancelOrder, recordShipment, setOrderStatus } from "./workflows/orders";
import { printifyFor } from "./providers/connections";
import { audit } from "./audit";
import { SANDBOX_SHOP_ID } from "./providers/sandbox";

type Result = { status: number; body: Record<string, unknown> };

async function recordDelivery(db: Db, d: { workspaceId: string | null; provider: string; deliveryId: string; eventType: string; status: "accepted" | "rejected" | "duplicate" | "processed" | "failed"; reason?: string }) {
  const rows = await db.insert(schema.webhookDeliveries).values(d).onConflictDoNothing({ target: [schema.webhookDeliveries.provider, schema.webhookDeliveries.deliveryId] }).returning();
  return rows.length > 0;
}

export async function handleEtsyWebhook(db: Db, headers: Headers, rawBody: string, secret = env().ETSY_WEBHOOK_SECRET): Promise<Result> {
  if (!secret) return { status: 503, body: { error: "webhook not configured" } };
  const id = headers.get("webhook-id");
  const v = verifyEtsyWebhook({ secret, id, timestamp: headers.get("webhook-timestamp"), signatureHeader: headers.get("webhook-signature"), rawBody });
  if (!v.ok) {
    await audit(db, { workspaceId: null, actor: "webhook:etsy", action: "webhook.rejected", data: { reason: v.reason } });
    return { status: 401, body: { error: v.reason } };
  }
  let payload: { event_type?: string; resource_url?: string; shop_id?: string | number };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "invalid json" } };
  }
  const shopId = String(payload.shop_id ?? "");
  const [conn] = await db.select().from(schema.integrationConnections).where(and(eq(schema.integrationConnections.provider, "etsy"), eq(schema.integrationConnections.externalShopId, shopId)));
  const sandbox = shopId === SANDBOX_SHOP_ID;
  const workspaceId = conn?.workspaceId ?? null;
  const fresh = await recordDelivery(db, { workspaceId, provider: "etsy", deliveryId: id!, eventType: String(payload.event_type), status: workspaceId ? "accepted" : "rejected", reason: workspaceId ? undefined : "unknown shop" });
  if (!fresh) return { status: 200, body: { ok: true, duplicate: true } };
  if (!workspaceId) return { status: 200, body: { ok: true, ignored: "unknown shop" } };
  const receiptId = payload.resource_url?.match(/\/receipts\/(\d+)/)?.[1];
  if (!receiptId) return { status: 200, body: { ok: true, ignored: "no receipt" } };
  if (payload.event_type === "order.paid") {
    await enqueue(db, { workspaceId, workflowId: "order.ingest", idempotencyKey: `order:ingest:${receiptId}`, payload: { receiptId, source: "webhook:etsy" }, entityType: "receipt", entityId: receiptId, isTest: sandbox });
  } else if (payload.event_type === "order.canceled") {
    const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.workspaceId, workspaceId), eq(schema.orders.etsyReceiptId, receiptId)));
    if (o) await cancelOrder(db, workspaceId, o.id, "webhook:etsy", "canceled");
  } else if (payload.event_type === "order.delivered") {
    const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.workspaceId, workspaceId), eq(schema.orders.etsyReceiptId, receiptId)));
    if (o) await setOrderStatus(db, o, "delivered", "Etsy reports the order as delivered", "success");
  }
  await db.update(schema.webhookDeliveries).set({ status: "processed" }).where(and(eq(schema.webhookDeliveries.provider, "etsy"), eq(schema.webhookDeliveries.deliveryId, id!)));
  return { status: 200, body: { ok: true } };
}

export async function handlePrintifyWebhook(db: Db, headers: Headers, rawBody: string, secret = env().PRINTIFY_WEBHOOK_SECRET): Promise<Result> {
  if (!secret) return { status: 503, body: { error: "webhook not configured" } };
  if (!verifyPrintifyWebhook(secret, headers.get("x-pfy-signature"), rawBody)) {
    await audit(db, { workspaceId: null, actor: "webhook:printify", action: "webhook.rejected", data: { reason: "bad_signature" } });
    return { status: 401, body: { error: "bad signature" } };
  }
  let ev: { id?: string; type?: string; resource?: { id?: string; type?: string; data?: Record<string, unknown> } };
  try {
    ev = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "invalid json" } };
  }
  const orderId = ev.resource?.id;
  const [order] = orderId ? await db.select().from(schema.orders).where(eq(schema.orders.printifyOrderId, orderId)) : [];
  const fresh = await recordDelivery(db, { workspaceId: order?.workspaceId ?? null, provider: "printify", deliveryId: ev.id ?? `${ev.type}:${orderId}:${rawBody.length}`, eventType: String(ev.type), status: order ? "accepted" : "rejected", reason: order ? undefined : "unknown order" });
  if (!fresh) return { status: 200, body: { ok: true, duplicate: true } };
  if (!order) return { status: 200, body: { ok: true, ignored: "unknown order" } };
  const { client, shopId } = await printifyFor(db, order.workspaceId, order.isTest);
  const po = await client.getOrder(shopId, order.printifyOrderId!);
  await db.update(schema.orders).set({ printifyStatus: po.status, updatedAt: new Date() }).where(eq(schema.orders.id, order.id));
  if (ev.type === "order:shipment:created" || (po.shipments?.length ?? 0) > 0) {
    for (const s of po.shipments ?? []) await recordShipment(db, order.workspaceId, order.id, { carrier: s.carrier, number: s.number, url: s.url }, order.isTest);
  }
  if (po.status === "canceled" && order.status !== "canceled") await setOrderStatus(db, order, "canceled", "Printify reports the order as canceled", "warning");
  if (po.status === "has-issues" || po.status === "unfulfillable" || po.status === "payment-not-received") {
    await setOrderStatus(db, order, "failed", `Printify status: ${po.status} — check the order in Printify`, "error");
  }
  await db.update(schema.webhookDeliveries).set({ status: "processed" }).where(and(eq(schema.webhookDeliveries.provider, "printify"), eq(schema.webhookDeliveries.deliveryId, ev.id ?? "")));
  return { status: 200, body: { ok: true } };
}
