import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { setupTestEnv, sampleTemplate, type TestEnv } from "../helpers/setup";
import { createSandboxReceipt, SANDBOX_SHOP_ID } from "@/lib/providers/sandbox";
import { ingestReceipt, scheduleOrderRetention } from "@/lib/workflows/orders";
import { runRetentionSweep, deleteChildData } from "@/lib/workflows/maintenance";
import { storeChildPhoto, ConsentError } from "@/lib/privacy";
import { readAsset } from "@/lib/assets";
import { login, sessionFromToken } from "@/lib/auth";
import { handleEtsyWebhook, handlePrintifyWebhook } from "@/lib/webhooks";
import { signEtsyWebhook, signPrintifyWebhook } from "@/lib/security/webhooks";
import { createLocalListing } from "@/lib/workflows/listings";
import { drain } from "@/lib/jobs/worker";
import { decideApproval } from "@/lib/automation/approvals";
import { simulateSandboxShipment } from "@/lib/providers/sandbox";

let env: TestEnv;
beforeEach(async () => {
  env = await setupTestEnv();
});
afterEach(async () => env.close());

async function makeOrder(personalization = "Name: Amelia | Pronouns: she | Age: 3-5") {
  const t = await sampleTemplate(env);
  await env.db.update(schema.bookTemplates).set({ status: "approved" }).where(eq(schema.bookTemplates.id, t.id));
  const l = await createLocalListing(env.db, env.ws, t.id);
  await env.db.update(schema.listings).set({ etsyListingId: "777" }).where(eq(schema.listings.id, l.id));
  const receipt = await createSandboxReceipt(env.db, env.ws, { listingId: "777", personalization, priceCents: 3999 });
  const r = await ingestReceipt(env.db, env.ws, receipt, { isTest: true, source: "test" });
  return { orderId: r.orderId, receipt };
}
const jpeg = () => sharp({ create: { width: 64, height: 64, channels: 3, background: "#cc9966" } }).withMetadata({ exif: { IFD0: { Copyright: "GPS-secret" } } }).jpeg().toBuffer();

describe("child data protection", () => {
  it("stores the child's name encrypted at rest (never plaintext in the database)", async () => {
    const { orderId } = await makeOrder("Name: Zebulon | Pronouns: he");
    const [o] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    const [p] = await env.db.select().from(schema.personalizations).where(eq(schema.personalizations.id, o!.personalizationId!));
    expect(JSON.stringify(p)).not.toContain("Zebulon");
    expect(JSON.stringify(o)).not.toContain("Sample Street");
    const audits = await env.db.select().from(schema.auditEvents);
    expect(JSON.stringify(audits)).not.toContain("Zebulon");
  });

  it("refuses a child photo without explicit adult consent", async () => {
    const { orderId } = await makeOrder();
    const data = await jpeg();
    await expect(storeChildPhoto(env.db, env.ws, { orderId, data, consent: { adult: false, explicit: true, recordedBy: "x" }, actor: "t" })).rejects.toBeInstanceOf(ConsentError);
    await expect(storeChildPhoto(env.db, env.ws, { orderId, data, consent: { adult: true, explicit: false, recordedBy: "x" }, actor: "t" })).rejects.toBeInstanceOf(ConsentError);
    await expect(storeChildPhoto(env.db, env.ws, { orderId, data, consent: { adult: true, explicit: true, recordedBy: "" }, actor: "t" })).rejects.toBeInstanceOf(ConsentError);
    const photos = await env.db.select().from(schema.assets).where(eq(schema.assets.kind, "child_photo"));
    expect(photos).toHaveLength(0);
  });

  it("with consent: encrypts the photo, strips metadata, marks it sensitive and schedules deletion", async () => {
    const { orderId } = await makeOrder();
    const { asset, deleteInDays } = await storeChildPhoto(env.db, env.ws, { orderId, data: await jpeg(), consent: { adult: true, explicit: true, recordedBy: "buyer via Etsy message" }, actor: "t" });
    expect(asset.sensitive && asset.encrypted).toBe(true);
    expect(deleteInDays).toBe(7);
    const raw = fs.readFileSync(path.join(env.storageDir, asset.storageKey));
    expect(raw.subarray(0, 6).toString()).toBe("BSENC1");
    const { data } = await readAsset(env.db, env.ws, asset.id);
    expect((await sharp(data).metadata()).exif).toBeUndefined();
    // retention: photo removed after its period even if the order is still open
    await env.db.update(schema.assets).set({ createdAt: new Date(Date.now() - 8 * 86400_000), deleteAfter: new Date(Date.now() - 1000) }).where(eq(schema.assets.id, asset.id));
    await runRetentionSweep(env.db, env.ws);
    const [after] = await env.db.select().from(schema.assets).where(eq(schema.assets.id, asset.id));
    expect(after!.deletedAt).not.toBeNull();
    expect(fs.existsSync(path.join(env.storageDir, asset.storageKey))).toBe(false);
  });

  it("deletes child data and generated files after fulfillment per the retention policy", async () => {
    const { orderId } = await makeOrder();
    await drain(env.db, { workspaceId: env.ws }); // prepare book → waiting for production approval
    const files = await env.db.select().from(schema.assets).where(eq(schema.assets.orderId, orderId));
    expect(files.length).toBeGreaterThan(10);
    await scheduleOrderRetention(env.db, env.ws, orderId);
    const [o] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    const [p] = await env.db.select().from(schema.personalizations).where(eq(schema.personalizations.id, o!.personalizationId!));
    expect(p!.deleteAfter!.getTime()).toBeGreaterThan(Date.now() + 29 * 86400_000);
    // nothing deleted before the deadline
    await runRetentionSweep(env.db, env.ws);
    expect((await env.db.select().from(schema.personalizations).where(eq(schema.personalizations.id, p!.id)))[0]!.status).toBe("valid");
    // after the deadline
    const past = new Date(Date.now() - 1000);
    await env.db.update(schema.personalizations).set({ deleteAfter: past }).where(eq(schema.personalizations.id, p!.id));
    await env.db.update(schema.orders).set({ piiDeleteAfter: past }).where(eq(schema.orders.id, orderId));
    const stats = await runRetentionSweep(env.db, env.ws);
    expect(stats.personalizations).toBe(1);
    const [p2] = await env.db.select().from(schema.personalizations).where(eq(schema.personalizations.id, p!.id));
    expect(p2!.status).toBe("deleted");
    expect(p2!.childFirstNameEnc).toBeNull();
    const [o2] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    expect(o2!.shippingAddressEnc).toBeNull();
    const remaining = await env.db.select().from(schema.assets).where(and(eq(schema.assets.orderId, orderId)));
    expect(remaining.every((a) => a.deletedAt)).toBe(true);
    const pages = await env.db.select().from(schema.bookPages);
    expect(pages.filter((pg) => pg.text.includes("Amelia"))).toHaveLength(0);
    expect((await env.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, "child_data.deleted"))).length).toBe(1);
    // accounting rows survive
    expect((await env.db.select().from(schema.costLedger).where(eq(schema.costLedger.orderId, orderId))).length).toBeGreaterThan(0);
  }, 120_000);

  it("on-demand deletion is idempotent", async () => {
    const { orderId } = await makeOrder();
    const [o] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    expect(await deleteChildData(env.db, env.ws, o!.personalizationId!, "admin")).toBe(true);
    expect(await deleteChildData(env.db, env.ws, o!.personalizationId!, "admin")).toBe(false);
  });
});

describe("authentication", () => {
  it("logs in with the right password only, throttles, and expires sessions", async () => {
    const [u] = await env.db.select().from(schema.users);
    const bad = await login(env.db, u!.email, "nope-nope-nope", "1.2.3.4");
    expect(bad.ok).toBe(false);
    const ok = await login(env.db, u!.email, "correct-horse-battery", "1.2.3.5");
    expect(ok.ok).toBe(true);
    const s = await sessionFromToken(env.db, ok.ok ? ok.token : "");
    expect(s?.role).toBe("owner");
    expect(await sessionFromToken(env.db, "forged-token")).toBeNull();
    await env.db.update(schema.sessions).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await sessionFromToken(env.db, ok.ok ? ok.token : "")).toBeNull();
    for (let i = 0; i < 5; i++) await login(env.db, u!.email, "wrong-wrong-wrong", "9.9.9.9");
    const locked = await login(env.db, u!.email, "correct-horse-battery", "9.9.9.9");
    expect(locked.ok).toBe(false);
  });
});

describe("webhooks", () => {
  const etsySecret = `whsec_${Buffer.from("etsy-test-secret").toString("base64")}`;
  it("Etsy order.paid: verified, deduplicated by webhook-id, ingests the order once", async () => {
    const { receipt } = await (async () => {
      const t = await sampleTemplate(env);
      await env.db.update(schema.bookTemplates).set({ status: "approved" }).where(eq(schema.bookTemplates.id, t.id));
      const l = await createLocalListing(env.db, env.ws, t.id);
      await env.db.update(schema.listings).set({ etsyListingId: "888" }).where(eq(schema.listings.id, l.id));
      return { receipt: await createSandboxReceipt(env.db, env.ws, { listingId: "888", personalization: "Name: Ava | Age: 1-3", priceCents: 3999 }) };
    })();
    await env.db.update(schema.integrationConnections).set({ externalShopId: SANDBOX_SHOP_ID }).where(and(eq(schema.integrationConnections.workspaceId, env.ws), eq(schema.integrationConnections.provider, "etsy")));
    const body = JSON.stringify({ event_type: "order.paid", resource_url: `https://api.etsy.com/v3/application/shops/${SANDBOX_SHOP_ID}/receipts/${receipt.receipt_id}`, shop_id: SANDBOX_SHOP_ID });
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = new Headers({ "webhook-id": "msg_abc", "webhook-timestamp": ts, "webhook-signature": signEtsyWebhook(etsySecret, "msg_abc", ts, body) });
    expect((await handleEtsyWebhook(env.db, new Headers({ ...Object.fromEntries(headers), "webhook-signature": "v1,AAAA" }), body, etsySecret)).status).toBe(401);
    expect((await handleEtsyWebhook(env.db, headers, body, etsySecret)).status).toBe(200);
    const dup = await handleEtsyWebhook(env.db, headers, body, etsySecret);
    expect(dup.body.duplicate).toBe(true);
    await drain(env.db, { workspaceId: env.ws, maxJobs: 1 });
    const orders = await env.db.select().from(schema.orders).where(eq(schema.orders.etsyReceiptId, String(receipt.receipt_id)));
    expect(orders).toHaveLength(1);
  });

  it("Printify shipment webhook → tracking approval → Etsy tracking (sandbox)", async () => {
    const { orderId } = await makeOrder();
    await drain(env.db, { workspaceId: env.ws });
    for (let i = 0; i < 2; i++) {
      for (const a of await env.db.select().from(schema.approvals).where(eq(schema.approvals.status, "pending"))) await decideApproval(env.db, { workspaceId: env.ws, approvalId: a.id, userId: env.userId, role: "owner", decision: "approve" });
      await drain(env.db, { workspaceId: env.ws });
    }
    const [o] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    expect(o!.status).toBe("in_production");
    await simulateSandboxShipment(env.db, env.ws, o!.printifyOrderId!);
    const body = JSON.stringify({ id: "evt_1", type: "order:shipment:created", resource: { id: o!.printifyOrderId, type: "order" } });
    expect((await handlePrintifyWebhook(env.db, new Headers({ "x-pfy-signature": "sha256=bad" }), body, "pfy")).status).toBe(401);
    expect((await handlePrintifyWebhook(env.db, new Headers({ "x-pfy-signature": signPrintifyWebhook("pfy", body) }), body, "pfy")).status).toBe(200);
    const [appr] = await env.db.select().from(schema.approvals).where(and(eq(schema.approvals.status, "pending"), eq(schema.approvals.action, "etsy.add_tracking")));
    expect(appr).toBeTruthy();
    await decideApproval(env.db, { workspaceId: env.ws, approvalId: appr!.id, userId: env.userId, role: "owner", decision: "approve" });
    await drain(env.db, { workspaceId: env.ws });
    const [o2] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    expect(o2!.status).toBe("shipped");
    expect(o2!.piiDeleteAfter).not.toBeNull(); // retention scheduled after fulfillment
  }, 120_000);
});
