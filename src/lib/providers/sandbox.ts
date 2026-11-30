import "../server-guard";
import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import type { EtsyClient, EtsyReceipt } from "./etsy";
import type { PrintifyClient, PrintifyOrder, PrintifyOrderInput } from "./printify";

/**
 * Sandbox adapters: behave like the documented provider APIs but store "provider-side" objects in
 * the sandbox_objects table. Nothing leaves this server; nothing is published, charged or sent.
 */
async function put(db: Db, ws: string, provider: string, kind: string, externalId: string, data: Record<string, unknown>, dedupeKey?: string) {
  const rows = await db
    .insert(schema.sandboxObjects)
    .values({ workspaceId: ws, provider, kind, externalId, data, dedupeKey })
    .onConflictDoNothing()
    .returning();
  return rows[0] ?? null;
}
async function get(db: Db, ws: string, provider: string, kind: string, externalId: string) {
  const [r] = await db
    .select()
    .from(schema.sandboxObjects)
    .where(and(eq(schema.sandboxObjects.workspaceId, ws), eq(schema.sandboxObjects.provider, provider), eq(schema.sandboxObjects.kind, kind), eq(schema.sandboxObjects.externalId, externalId)));
  return r ?? null;
}
async function update(db: Db, id: string, data: Record<string, unknown>) {
  await db.update(schema.sandboxObjects).set({ data, updatedAt: new Date() }).where(eq(schema.sandboxObjects.id, id));
}
const num = () => String(1_000_000_000 + crypto.randomInt(0, 899_999_999));

export const SANDBOX_SHOP_ID = "2000001";
export const SANDBOX_PRINTIFY_SHOP_ID = "9001";
export const SANDBOX_BLUEPRINT_ID = 990001;
export const SANDBOX_PROVIDER_ID = 99;
export const SANDBOX_VARIANT_ID = 4242001;
/** SAMPLE storybook used by the sandbox printer: 12 interior pages + 2 covers, 8.5 in square + 0.125 in bleed at 300 dpi. */
export const SANDBOX_PAGE_PX = 2625;
export const SANDBOX_INTERIOR_PAGES = 12;
export const SANDBOX_PRODUCT_COST_CENTS = 1250;
export const SANDBOX_SHIPPING_CENTS = 499;

export class SandboxEtsyClient implements EtsyClient {
  mode = "sandbox" as const;
  constructor(private db: Db, private ws: string) {}
  async getMe() {
    return { user_id: 1000001, shop_id: Number(SANDBOX_SHOP_ID) };
  }
  async getShop() {
    return { shop_id: Number(SANDBOX_SHOP_ID), shop_name: "SAMPLE Sandbox Shop", currency_code: "USD" };
  }
  async searchActiveListings(p: { keywords: string; limit?: number }) {
    const words = p.keywords.trim() || "personalized book";
    const n = Math.min(p.limit ?? 10, 10);
    const results = Array.from({ length: n }, (_, i) => {
      const h = crypto.createHash("sha256").update(`${words}:${i}`).digest();
      return {
        listing_id: 800000000 + h.readUInt32BE(0) % 99999999,
        title: `[SANDBOX] Example ${words} listing #${i + 1}`,
        url: undefined,
        price: { amount: 1999 + (h[4]! % 40) * 100, divisor: 100, currency_code: "USD" },
        num_favorers: h[5]! * 3,
        is_personalizable: h[6]! % 3 !== 0,
        listing_type: h[7]! % 4 === 0 ? "download" : "physical",
        original_creation_timestamp: Math.floor(Date.now() / 1000) - (h[8]! + 30) * 86400,
        description: "Sandbox listing generated locally for testing the research workspace. Not real Etsy data.",
        tags: ["sandbox"],
      };
    });
    return { count: results.length, results };
  }
  async getShippingProfiles() {
    return { results: [{ shipping_profile_id: 51001, title: "SAMPLE Standard (printer ships)" }] };
  }
  async getReturnPolicies() {
    return { results: [{ return_policy_id: 61001, accepts_returns: false, accepts_exchanges: false }] };
  }
  async getReadinessStates() {
    return { results: [{ readiness_state_id: 71001, readiness_state: "made_to_order", min_processing_time: 3, max_processing_time: 7 }] };
  }
  async getProductionPartners() {
    return { results: [{ production_partner_id: 81001, partner_name: "SAMPLE Print Partner", location: "Sandbox" }] };
  }
  async createDraftListing(_shopId: string, body: Record<string, unknown>) {
    const id = num();
    await put(this.db, this.ws, "etsy", "listing", id, { ...body, state: "draft", images: [], personalization: null });
    return { listing_id: Number(id), state: "draft" };
  }
  async updateListing(_shopId: string, listingId: string, body: Record<string, unknown>) {
    const row = await get(this.db, this.ws, "etsy", "listing", listingId);
    if (!row) throw new Error("Sandbox listing not found");
    await update(this.db, row.id, { ...row.data, ...body });
    return { listing_id: Number(listingId), state: String(body.state ?? row.data.state) };
  }
  async uploadListingImage(_s: string, listingId: string, image: Buffer, _f: string, rank: number) {
    const row = await get(this.db, this.ws, "etsy", "listing", listingId);
    if (!row) throw new Error("Sandbox listing not found");
    const id = Number(num());
    const images = [...((row.data.images as unknown[]) ?? []), { listing_image_id: id, rank, sha256: crypto.createHash("sha256").update(image).digest("hex") }];
    await update(this.db, row.id, { ...row.data, images });
    return { listing_image_id: id };
  }
  async updatePersonalization(_s: string, listingId: string, q: Record<string, unknown>) {
    const row = await get(this.db, this.ws, "etsy", "listing", listingId);
    if (!row) throw new Error("Sandbox listing not found");
    await update(this.db, row.id, { ...row.data, personalization: q });
    return { ok: true };
  }
  async getReceipts(_s: string, p: { minCreated?: number; limit?: number; offset?: number }) {
    const rows = await this.db
      .select()
      .from(schema.sandboxObjects)
      .where(and(eq(schema.sandboxObjects.workspaceId, this.ws), eq(schema.sandboxObjects.provider, "etsy"), eq(schema.sandboxObjects.kind, "receipt")))
      .orderBy(sql`${schema.sandboxObjects.createdAt} ASC`);
    const all = rows.map((r) => r.data as unknown as EtsyReceipt).filter((r) => !p.minCreated || (r.create_timestamp ?? 0) >= p.minCreated);
    const off = p.offset ?? 0;
    return { count: all.length, results: all.slice(off, off + (p.limit ?? 50)) };
  }
  async getReceipt(_s: string, receiptId: string) {
    const row = await get(this.db, this.ws, "etsy", "receipt", receiptId);
    if (!row) throw new Error("Sandbox receipt not found");
    return row.data as unknown as EtsyReceipt;
  }
  async getPaymentsByReceipt(_s: string, receiptId: string) {
    const r = await this.getReceipt(_s, receiptId);
    const gross = r.grandtotal?.amount ?? 0;
    const fees = Math.round(gross * 0.065) + Math.round(gross * 0.03) + 25 + 20;
    return { results: [{ amount_gross: { amount: gross, divisor: 100 }, amount_fees: { amount: fees, divisor: 100 }, amount_net: { amount: gross - fees, divisor: 100 } }] };
  }
  async createReceiptShipment(_s: string, receiptId: string, b: { tracking_code: string; carrier_name: string }) {
    const row = await get(this.db, this.ws, "etsy", "receipt", receiptId);
    if (!row) throw new Error("Sandbox receipt not found");
    const shipments = [...((row.data.shipments as unknown[]) ?? []), { ...b, at: new Date().toISOString() }];
    await update(this.db, row.id, { ...row.data, shipments, is_shipped: true });
    return { ok: true };
  }
}

/** Creates a SAMPLE paid receipt in the sandbox (Orders → "Create test order"). */
export async function createSandboxReceipt(db: Db, ws: string, opts: { listingId: string; personalization: string; buyerName?: string; priceCents: number }) {
  const receiptId = num();
  const receipt: EtsyReceipt = {
    receipt_id: Number(receiptId),
    name: opts.buyerName ?? "Sample Buyer",
    first_line: "1 Sample Street",
    second_line: null,
    city: "Sampletown",
    state: "CA",
    zip: "90001",
    country_iso: "US",
    is_paid: true,
    is_shipped: false,
    status: "paid",
    create_timestamp: Math.floor(Date.now() / 1000),
    grandtotal: { amount: opts.priceCents, divisor: 100, currency_code: "USD" },
    transactions: [
      {
        transaction_id: Number(num()),
        listing_id: Number(opts.listingId),
        title: "SAMPLE personalized storybook",
        quantity: 1,
        expected_ship_date: Math.floor(Date.now() / 1000) + 10 * 86400,
        variations: [{ formatted_name: "Personalization", formatted_value: opts.personalization, question_id: 1 }],
      },
    ],
  };
  await put(db, ws, "etsy", "receipt", receiptId, receipt as unknown as Record<string, unknown>);
  return receipt;
}

export class SandboxPrintifyClient implements PrintifyClient {
  mode = "sandbox" as const;
  constructor(private db: Db, private ws: string) {}
  async getShops() {
    return [{ id: Number(SANDBOX_PRINTIFY_SHOP_ID), title: "SAMPLE API store (sandbox)", sales_channel: "custom_integration" }];
  }
  async listBlueprints() {
    return [
      { id: SANDBOX_BLUEPRINT_ID, title: "SAMPLE Square Hardcover Storybook (sandbox — not a real Printify product)", brand: "Sandbox", description: "Mock multi-page book for testing" },
      { id: 990002, title: "SAMPLE Journal (sandbox)", brand: "Sandbox", description: "Mock journal with covers only" },
    ];
  }
  async getBlueprintProviders() {
    return [{ id: SANDBOX_PROVIDER_ID, title: "SAMPLE Print Provider (sandbox)" }];
  }
  async getVariants(bp: number) {
    const positions = bp === SANDBOX_BLUEPRINT_ID ? ["front_cover", ...Array.from({ length: SANDBOX_INTERIOR_PAGES }, (_, i) => `page_${i + 1}`), "back_cover"] : ["front_cover", "back_cover"];
    return {
      id: SANDBOX_PROVIDER_ID,
      title: "SAMPLE Print Provider (sandbox)",
      variants: [{ id: SANDBOX_VARIANT_ID, title: "Square / Hardcover", options: { size: "square" }, placeholders: positions.map((position) => ({ position, width: SANDBOX_PAGE_PX, height: SANDBOX_PAGE_PX })) }],
    };
  }
  async getShipping() {
    return { handling_time: { value: 5, unit: "day" }, profiles: [{ variant_ids: [SANDBOX_VARIANT_ID], first_item: { cost: SANDBOX_SHIPPING_CENTS, currency: "USD" }, additional_items: { cost: 250, currency: "USD" }, countries: ["US"] }] };
  }
  async uploadImage(input: { file_name: string; contents?: string; url?: string }) {
    const id = crypto.createHash("sha256").update(input.contents ?? input.url ?? input.file_name).digest("hex").slice(0, 24);
    await put(this.db, this.ws, "printify", "upload", id, { file_name: input.file_name, bytes: input.contents ? Buffer.from(input.contents, "base64").length : 0 });
    return { id, preview_url: undefined };
  }
  async createOrder(_shopId: string, body: PrintifyOrderInput) {
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
    const order: PrintifyOrder = {
      id,
      status: "on-hold",
      external_id: body.external_id,
      line_items: body.line_items.map(() => ({ cost: SANDBOX_PRODUCT_COST_CENTS, shipping_cost: SANDBOX_SHIPPING_CENTS, status: "on-hold" })),
      total_price: SANDBOX_PRODUCT_COST_CENTS * body.line_items.length,
      total_shipping: SANDBOX_SHIPPING_CENTS,
      total_tax: 0,
      shipments: [],
    };
    const created = await put(this.db, this.ws, "printify", "order", id, { ...order, request: { ...body, address_to: "[stored by sandbox]" } }, body.external_id);
    if (!created) {
      // documented Printify behavior: 409 for an existing external_id, response contains the existing order
      const [existing] = await this.db
        .select()
        .from(schema.sandboxObjects)
        .where(and(eq(schema.sandboxObjects.workspaceId, this.ws), eq(schema.sandboxObjects.provider, "printify"), eq(schema.sandboxObjects.kind, "order"), eq(schema.sandboxObjects.dedupeKey, body.external_id)));
      return { id: existing!.externalId, duplicate: true };
    }
    return { id, duplicate: false };
  }
  async getOrder(_s: string, orderId: string) {
    const row = await get(this.db, this.ws, "printify", "order", orderId);
    if (!row) throw new Error("Sandbox order not found");
    return row.data as unknown as PrintifyOrder;
  }
  async calculateShipping() {
    return { standard: SANDBOX_SHIPPING_CENTS, express: 1299 };
  }
  async sendToProduction(_s: string, orderId: string) {
    const row = await get(this.db, this.ws, "printify", "order", orderId);
    if (!row) throw new Error("Sandbox order not found");
    await update(this.db, row.id, { ...row.data, status: "in-production" });
    return { ok: true };
  }
  async cancelOrder(_s: string, orderId: string) {
    const row = await get(this.db, this.ws, "printify", "order", orderId);
    if (!row) throw new Error("Sandbox order not found");
    await update(this.db, row.id, { ...row.data, status: "canceled" });
    return { ok: true };
  }
  async createWebhook(_s: string, topic: string) {
    return { id: `sandbox-${topic}` };
  }
}

/** Test helper / UI action: mark a sandbox Printify order as shipped. */
export async function simulateSandboxShipment(db: Db, ws: string, printifyOrderId: string) {
  const row = await get(db, ws, "printify", "order", printifyOrderId);
  if (!row) throw new Error("Sandbox order not found");
  const shipments = [{ carrier: "usps", number: `SANDBOX${printifyOrderId.slice(0, 10).toUpperCase()}`, url: undefined, delivered_at: null }];
  await update(db, row.id, { ...row.data, status: "fulfilled", shipments });
  return shipments[0]!;
}
