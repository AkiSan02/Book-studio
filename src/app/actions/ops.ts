"use server";

import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { requireRole } from "@/lib/auth";
import { run, str, int, cents } from "@/lib/action";
import { audit } from "@/lib/audit";
import { applyPersonalization, cancelOrder, ingestReceipt, recordShipment } from "@/lib/workflows/orders";
import { createSandboxReceipt, simulateSandboxShipment } from "@/lib/providers/sandbox";
import { deleteChildData, deleteOrderGeneratedFiles } from "@/lib/workflows/maintenance";
import { drain, runJobNow } from "@/lib/jobs/worker";
import { storeChildPhoto } from "@/lib/privacy";
import { etsyFor, getConnection, printifyFor } from "@/lib/providers/connections";
import { LiveEtsyClient, getEtsyAccessToken, revokeEtsy } from "@/lib/providers/etsy";
import { LivePrintifyClient, looksLikeBook } from "@/lib/providers/printify";
import { configuredProviders, env } from "@/lib/config/env";
import { specFromCatalog, shippingFirstItemCents } from "@/lib/workflows/spec";
import type { PrinterSpec } from "@/lib/db/schema";
import { enqueue } from "@/lib/jobs/queue";

// ---------------------------------------------------------------- orders
export async function createTestOrderAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const [l] = await u.db.select().from(schema.listings).where(and(eq(schema.listings.id, str(fd, "listingId", 60)), eq(schema.listings.workspaceId, u.workspaceId)));
    if (!l?.etsyListingId) throw new Error("Sync the listing (sandbox is fine) before creating a test order.");
    const receipt = await createSandboxReceipt(u.db, u.workspaceId, { listingId: l.etsyListingId, personalization: str(fd, "personalization", 1000), priceCents: l.priceCents, buyerName: "Sample Buyer" });
    const r = await ingestReceipt(u.db, u.workspaceId, receipt, { isTest: true, source: `test-order:${u.userId}` });
    await u.db.update(schema.orders).set({ isSample: true, isTest: true }).where(eq(schema.orders.id, r.orderId));
    await drain(u.db, { workspaceId: u.workspaceId, onlyTest: true, maxJobs: 5 });
    revalidatePath("/workspace/orders");
    return `TEST order created (sandbox receipt ${receipt.receipt_id}). Nothing real was charged or ordered.`;
  });
}

export async function updatePersonalizationAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const [o] = await u.db.select().from(schema.orders).where(and(eq(schema.orders.id, str(fd, "orderId", 60)), eq(schema.orders.workspaceId, u.workspaceId)));
    if (!o?.templateId) throw new Error("Order not found");
    if (!["needs_clarification", "qa_failed", "received", "failed"].includes(o.status)) throw new Error(`Can't change personalization while the order is ${o.status}.`);
    const [t] = await u.db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, o.templateId));
    const r = await applyPersonalization(u.db, u.workspaceId, o, t!, { text: str(fd, "text", 1000), variations: [] }, { isTest: o.isTest, buyerName: null, actor: u.userId });
    if (r.valid) await drain(u.db, { workspaceId: u.workspaceId, onlyTest: o.isTest, maxJobs: 3 });
    revalidatePath(`/workspace/orders/${o.id}`);
    return r.valid ? "Personalization confirmed — book preparation started." : "Still incomplete — see the issues and the updated message draft.";
  });
}

export async function markMessageSentAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const id = str(fd, "draftId", 60);
    await u.db.update(schema.messageDrafts).set({ status: "marked_sent", updatedAt: new Date() }).where(and(eq(schema.messageDrafts.id, id), eq(schema.messageDrafts.workspaceId, u.workspaceId)));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "message.marked_sent", entityType: "message_draft", entityId: id });
    revalidatePath("/workspace/orders");
    return "Marked as sent (you sent it in Etsy Messages).";
  });
}

export async function cancelOrderAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const reason = str(fd, "reason") === "refunded" ? "refunded" : "canceled";
    await cancelOrder(u.db, u.workspaceId, str(fd, "orderId", 60), u.userId, reason);
    revalidatePath(`/workspace/orders/${str(fd, "orderId", 60)}`);
    return `Order marked ${reason}. Refunds themselves are issued in Etsy (no API automation).`;
  });
}

export async function deleteChildDataAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const [o] = await u.db.select().from(schema.orders).where(and(eq(schema.orders.id, str(fd, "orderId", 60)), eq(schema.orders.workspaceId, u.workspaceId)));
    if (!o) throw new Error("Order not found");
    if (["submitting", "in_production"].includes(o.status) && str(fd, "force") !== "yes") throw new Error("The order is being produced; files may still be needed. Confirm again with force to delete anyway.");
    if (o.personalizationId) await deleteChildData(u.db, u.workspaceId, o.personalizationId, u.userId);
    const n = await deleteOrderGeneratedFiles(u.db, u.workspaceId, o.id, u.userId);
    revalidatePath(`/workspace/orders/${o.id}`);
    return `Child data deleted and ${n} generated files removed.`;
  });
}

/** Optional child photo: only with explicit adult consent; encrypted; never public; never sent to AI providers. */
export async function uploadChildPhotoAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const file = fd.get("file");
    if (!(file instanceof File)) throw new Error("Choose an image");
    const r = await storeChildPhoto(u.db, u.workspaceId, {
      orderId: str(fd, "orderId", 60),
      data: Buffer.from(await file.arrayBuffer()),
      consent: { adult: fd.get("adult") === "on", explicit: fd.get("consent") === "on", recordedBy: str(fd, "consentBy", 120) },
      actor: u.userId,
    });
    revalidatePath(`/workspace/orders/${str(fd, "orderId", 60)}`);
    return `Photo stored encrypted; it will be deleted automatically in ${r.deleteInDays} days.`;
  });
}

export async function simulateShipmentAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const [o] = await u.db.select().from(schema.orders).where(and(eq(schema.orders.id, str(fd, "orderId", 60)), eq(schema.orders.workspaceId, u.workspaceId)));
    if (!o?.isTest || !o.printifyOrderId) throw new Error("Only TEST orders that reached the sandbox printer can be shipped by simulation.");
    const s = await simulateSandboxShipment(u.db, u.workspaceId, o.printifyOrderId);
    await recordShipment(u.db, u.workspaceId, o.id, s, true);
    revalidatePath(`/workspace/orders/${o.id}`);
    return "Sandbox shipment recorded. Approve the tracking sync in Approvals.";
  });
}

// ---------------------------------------------------------------- integrations
export async function setTestModeAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("owner");
    const on = str(fd, "testMode") === "true";
    if (!on && str(fd, "confirmText") !== "GO LIVE") throw new Error('Type "GO LIVE" to switch to live providers.');
    if (!on) {
      const [def] = await u.db.select().from(schema.automationDefinitions).where(eq(schema.automationDefinitions.workspaceId, u.workspaceId)).limit(1);
      if (!def?.dryRunPassedAt) throw new Error("Run a successful Test run (Automation Center) before going live.");
    }
    await u.db.update(schema.preferences).set({ testMode: on, updatedAt: new Date() }).where(eq(schema.preferences.workspaceId, u.workspaceId));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: on ? "test_mode.enabled" : "test_mode.disabled" });
    revalidatePath("/", "layout");
    return on ? "Test mode ON: all providers use the sandbox." : "Live mode: connected providers are used. Approvals and budgets still apply.";
  });
}

export async function testConnectionAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const provider = str(fd, "provider") as "etsy" | "printify";
    let detail = "";
    let ok = false;
    try {
      if (provider === "etsy") {
        const { client, shopId } = await etsyFor(u.db, u.workspaceId, false);
        const me = await client.getMe();
        const shop = await client.getShop(String(me.shop_id ?? shopId));
        detail = `${client.mode === "sandbox" ? "SANDBOX" : "LIVE"}: user ${me.user_id}, shop "${shop.shop_name}"`;
      } else {
        const { client } = await printifyFor(u.db, u.workspaceId, false);
        const shops = await client.getShops();
        detail = `${client.mode === "sandbox" ? "SANDBOX" : "LIVE"}: ${shops.length} store(s): ${shops.map((s) => `${s.title} [${s.sales_channel}]`).join(", ")}`;
      }
      ok = true;
    } catch (err) {
      detail = (err as Error).message;
    }
    await u.db.update(schema.integrationConnections).set({ lastTestAt: new Date(), lastTestOk: ok, lastError: ok ? null : detail.slice(0, 500) }).where(and(eq(schema.integrationConnections.workspaceId, u.workspaceId), eq(schema.integrationConnections.provider, provider)));
    revalidatePath("/integrations");
    if (!ok) throw new Error(detail);
    return detail;
  });
}

/** After OAuth: identify the seller's shop. */
export async function selectEtsyShopAction() {
  return run(async () => {
    const u = await requireRole("owner");
    if (!configuredProviders().etsy) throw new Error("Etsy app credentials are not configured.");
    const client = new LiveEtsyClient(() => getEtsyAccessToken(u.db, u.workspaceId));
    const me = await client.getMe();
    if (!me.shop_id) throw new Error("This Etsy account has no shop.");
    const shop = await client.getShop(String(me.shop_id));
    await u.db.update(schema.integrationConnections).set({ externalShopId: String(me.shop_id), displayName: shop.shop_name, lastSyncAt: new Date(), updatedAt: new Date() }).where(and(eq(schema.integrationConnections.workspaceId, u.workspaceId), eq(schema.integrationConnections.provider, "etsy")));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "etsy.shop_selected", data: { shopId: me.shop_id } });
    revalidatePath("/integrations");
    return `Connected to shop "${shop.shop_name}".`;
  });
}

export async function revokeIntegrationAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("owner");
    const provider = str(fd, "provider");
    if (provider === "etsy") await revokeEtsy(u.db, u.workspaceId, u.userId);
    else if (provider === "printify") {
      await u.db.update(schema.integrationConnections).set({ status: "revoked", mode: "sandbox", externalShopId: null, updatedAt: new Date() }).where(and(eq(schema.integrationConnections.workspaceId, u.workspaceId), eq(schema.integrationConnections.provider, "printify")));
      await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "integration.revoked", entityType: "integration", entityId: "printify" });
    }
    revalidatePath("/integrations");
    return provider === "etsy" ? "Disconnected locally. Also remove the app at etsy.com → Account settings → Apps." : "Disconnected. Also delete the token in Printify → My Profile → Connections.";
  });
}

export async function connectPrintifyAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("owner");
    if (!configuredProviders().printify) throw new Error("Set PRINTIFY_API_TOKEN in the server environment first (never paste tokens into the app).");
    const client = new LivePrintifyClient();
    const shops = await client.getShops();
    const shopId = str(fd, "shopId", 30);
    const shop = shops.find((s) => String(s.id) === shopId);
    if (!shop) throw new Error("Store not found in your Printify account");
    if (shop.sales_channel === "etsy") throw new Error("This store is connected to Etsy — Printify would import the same orders again. Create a store of type API in Printify and select that.");
    const tokenExpires = str(fd, "tokenCreated", 20) ? new Date(new Date(str(fd, "tokenCreated", 20)).getTime() + 365 * 86400_000) : null;
    await u.db
      .update(schema.integrationConnections)
      .set({ status: "connected", mode: "live", externalShopId: shopId, displayName: shop.title, scopes: fd.getAll("scopes").map(String).slice(0, 20), config: { salesChannel: shop.sales_channel }, tokenExpiresAt: tokenExpires, lastSyncAt: new Date(), lastError: null, updatedAt: new Date() })
      .where(and(eq(schema.integrationConnections.workspaceId, u.workspaceId), eq(schema.integrationConnections.provider, "printify")));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "printify.connected", data: { shopId } });
    revalidatePath("/integrations");
    return `Printify store "${shop.title}" selected.`;
  });
}

export async function registerPrintifyWebhooksAction() {
  return run(async () => {
    const u = await requireRole("owner");
    const secret = env().PRINTIFY_WEBHOOK_SECRET;
    if (!secret) throw new Error("Set PRINTIFY_WEBHOOK_SECRET in the environment first.");
    const { client, shopId } = await printifyFor(u.db, u.workspaceId, false);
    const url = `${env().APP_URL.replace(/\/$/, "")}/api/webhooks/printify`;
    if (!url.startsWith("https://") && client.mode === "live") throw new Error("APP_URL must be https for webhooks.");
    const topics = ["order:updated", "order:sent-to-production", "order:shipment:created", "order:shipment:delivered"];
    for (const t of topics) await client.createWebhook(shopId, t, url, secret);
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "printify.webhooks_registered", data: { topics } });
    return `Registered ${topics.length} webhooks → ${url}${client.mode === "sandbox" ? " (sandbox)" : ""}`;
  });
}

export async function searchCatalogAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("operator");
    const { client } = await printifyFor(u.db, u.workspaceId, false);
    const all = await client.listBlueprints();
    const q = str(fd, "q", 60).toLowerCase();
    const hits = all.filter((b) => (q ? `${b.title} ${b.description ?? ""}`.toLowerCase().includes(q) : looksLikeBook(b))).slice(0, 25);
    return hits.length ? hits.map((b) => `#${b.id} ${b.title}`).join("\n") : "No matching products in the catalog.";
  });
}

/** Fetches a product's live variants/placeholders/shipping and stores it as a printer product (spec needs your confirmation). */
export async function addPrinterProductAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const bp = int(fd, "blueprintId");
    const pp = int(fd, "printProviderId");
    const vid = int(fd, "variantId");
    if (!bp || !pp || !vid) throw new Error("Enter blueprint, print provider and variant ids");
    const { client } = await printifyFor(u.db, u.workspaceId, false);
    const v = await client.getVariants(bp, pp);
    const variant = v.variants.find((x) => x.id === vid);
    if (!variant) throw new Error(`Variant ${vid} not offered by provider ${pp}. Available: ${v.variants.slice(0, 10).map((x) => `${x.id} ${x.title}`).join("; ")}`);
    const shipping = await client.getShipping(bp, pp);
    const blueprints = await client.listBlueprints();
    const sandbox = client.mode === "sandbox";
    const spec = specFromCatalog(variant, { sandbox });
    const ship = shippingFirstItemCents(shipping, vid);
    await u.db.insert(schema.printerProducts).values({
      workspaceId: u.workspaceId,
      blueprintId: bp,
      printProviderId: pp,
      variantId: vid,
      title: `${blueprints.find((b) => b.id === bp)?.title ?? `Blueprint ${bp}`} — ${variant.title}`,
      printProviderTitle: v.title,
      spec,
      productCostCents: cents(fd, "productCost"),
      shipping: { firstItemCents: ship, handlingTime: shipping.handling_time ?? null, basis: sandbox ? "sandbox" : "live_catalog" },
      source: sandbox ? "sandbox" : "live",
      isSample: sandbox,
    });
    revalidatePath("/integrations");
    return `Stored ${spec.placeholders.length} print areas. ${sandbox ? "" : "Confirm trim, bleed, safe margin and DPI from the product's print guidelines before production."}`;
  });
}

export async function confirmSpecAction(fd: FormData) {
  return run(async () => {
    const u = await requireRole("admin");
    const [p] = await u.db.select().from(schema.printerProducts).where(and(eq(schema.printerProducts.id, str(fd, "productId", 60)), eq(schema.printerProducts.workspaceId, u.workspaceId)));
    if (!p) throw new Error("Product not found");
    if (p.source === "sandbox" || p.source === "sample") throw new Error("Sandbox products can't be confirmed as real specs.");
    const num = (k: string) => {
      const v = Number(str(fd, k));
      if (!Number.isFinite(v) || v <= 0) throw new Error(`Invalid ${k}`);
      return v;
    };
    const spec: PrinterSpec = {
      ...p.spec,
      trimWidthIn: num("trimWidthIn"),
      trimHeightIn: num("trimHeightIn"),
      bleedIn: Number(str(fd, "bleedIn")) || 0,
      safeMarginIn: num("safeMarginIn"),
      dpi: num("dpi"),
      maxFileBytes: Math.round(num("maxFileMb") * 1_000_000),
      provenance: { ...p.spec.provenance, trimWidthIn: "user_confirmed", trimHeightIn: "user_confirmed", bleedIn: "user_confirmed", safeMarginIn: "user_confirmed", dpi: "user_confirmed" },
    };
    const expectedW = Math.round((spec.trimWidthIn + 2 * spec.bleedIn) * spec.dpi);
    const ph = spec.placeholders.find((x) => x.position !== spec.coverWrap?.position && !/cover/.test(x.position)) ?? spec.placeholders[0];
    if (ph && Math.abs(ph.widthPx - expectedW) > 2) throw new Error(`Printify's print area is ${ph.widthPx}px wide but trim + bleed at ${spec.dpi} dpi gives ${expectedW}px. Re-check the numbers.`);
    await u.db.update(schema.printerProducts).set({ spec, productCostCents: cents(fd, "productCost") ?? p.productCostCents }).where(eq(schema.printerProducts.id, p.id));
    await audit(u.db, { workspaceId: u.workspaceId, actor: u.userId, action: "printer_spec.confirmed", entityType: "printer_product", entityId: p.id, data: spec as unknown as Record<string, unknown> });
    revalidatePath("/integrations");
    return "Specification confirmed.";
  });
}

export async function pollOrdersNowAction() {
  return run(async () => {
    const u = await requireRole("operator");
    const { job } = await enqueue(u.db, { workspaceId: u.workspaceId, workflowId: "order.ingest", idempotencyKey: `poll:manual:${Date.now()}`, payload: {}, concurrencyKey: `etsy:${u.workspaceId}`, createdBy: u.userId });
    const done = await runJobNow(u.db, job.id);
    revalidatePath("/workspace/orders");
    return `Poll ${done?.status}: ${JSON.stringify(done?.result ?? {})}`;
  });
}

export async function getConnectionStatus(provider: "etsy" | "printify") {
  const u = await requireRole("viewer");
  return getConnection(u.db, u.workspaceId, provider);
}
