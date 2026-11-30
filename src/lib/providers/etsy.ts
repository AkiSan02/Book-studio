import "../server-guard";
import { and, eq, sql } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { env } from "../config/env";
import { decryptString, encryptString } from "../security/crypto";
import { PermanentError, ProviderHttpError } from "../errors";
import { limiter, requestJson } from "./http";
import { audit, notify } from "../audit";

export const ETSY_API = "https://api.etsy.com/v3";
export const ETSY_AUTHORIZE_URL = "https://www.etsy.com/oauth/connect";
export const ETSY_TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";
/** Least-privilege scopes for this app (see INTEGRATION_MATRIX.md). */
export const ETSY_SCOPES = ["listings_r", "listings_w", "shops_r", "transactions_r", "transactions_w"];

export interface EtsyListingSummary {
  listing_id: number;
  title: string;
  url?: string;
  price?: { amount: number; divisor: number; currency_code: string };
  num_favorers?: number;
  is_personalizable?: boolean;
  listing_type?: string;
  creation_timestamp?: number;
  original_creation_timestamp?: number;
  shop_id?: number;
  tags?: string[];
  description?: string;
  state?: string;
}

export interface EtsyReceipt {
  receipt_id: number;
  name?: string;
  first_line?: string;
  second_line?: string | null;
  city?: string;
  state?: string | null;
  zip?: string;
  country_iso?: string;
  buyer_email?: string;
  is_paid?: boolean;
  is_shipped?: boolean;
  status?: string;
  create_timestamp?: number;
  grandtotal?: { amount: number; divisor: number; currency_code: string };
  transactions: {
    transaction_id: number;
    listing_id: number;
    title?: string;
    quantity: number;
    expected_ship_date?: number;
    variations: { property_id?: number; formatted_name: string; formatted_value: string; question_id?: number | null }[];
  }[];
}

export interface EtsyClient {
  mode: "live" | "sandbox";
  getMe(): Promise<{ user_id: number; shop_id: number | null }>;
  getShop(shopId: string): Promise<{ shop_id: number; shop_name: string; currency_code?: string }>;
  searchActiveListings(p: { keywords: string; limit?: number; offset?: number; minPrice?: number; maxPrice?: number; sortOn?: string }): Promise<{ count: number; results: EtsyListingSummary[] }>;
  getShippingProfiles(shopId: string): Promise<{ results: { shipping_profile_id: number; title: string }[] }>;
  getReturnPolicies(shopId: string): Promise<{ results: { return_policy_id: number; accepts_returns: boolean; accepts_exchanges: boolean }[] }>;
  getReadinessStates(shopId: string): Promise<{ results: { readiness_state_id: number; readiness_state: string; min_processing_time?: number; max_processing_time?: number }[] }>;
  getProductionPartners(shopId: string): Promise<{ results: { production_partner_id: number; partner_name: string; location: string }[] }>;
  createDraftListing(shopId: string, body: Record<string, unknown>): Promise<{ listing_id: number; state: string }>;
  updateListing(shopId: string, listingId: string, body: Record<string, unknown>): Promise<{ listing_id: number; state: string }>;
  uploadListingImage(shopId: string, listingId: string, image: Buffer, fileName: string, rank: number, altText: string): Promise<{ listing_image_id: number }>;
  updatePersonalization(shopId: string, listingId: string, q: { question_text: string; instructions: string; required: boolean; max_allowed_characters: number }): Promise<unknown>;
  getReceipts(shopId: string, p: { minCreated?: number; limit?: number; offset?: number }): Promise<{ count: number; results: EtsyReceipt[] }>;
  getReceipt(shopId: string, receiptId: string): Promise<EtsyReceipt>;
  getPaymentsByReceipt(shopId: string, receiptId: string): Promise<{ results: { amount_fees: { amount: number; divisor: number }; amount_net: { amount: number; divisor: number }; amount_gross: { amount: number; divisor: number } }[] }>;
  createReceiptShipment(shopId: string, receiptId: string, b: { tracking_code: string; carrier_name: string; note_to_buyer?: string }): Promise<unknown>;
}

function form(body: Record<string, unknown>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) p.set(k, v.join(","));
    else p.set(k, String(v));
  }
  return p;
}

export class LiveEtsyClient implements EtsyClient {
  mode = "live" as const;
  constructor(private getToken: () => Promise<string | null>, private fetchImpl?: typeof fetch) {}

  private async call<T>(operation: string, method: string, path: string, opts: { body?: BodyInit; contentType?: string; auth?: boolean } = {}) {
    const e = env();
    if (!e.ETSY_KEYSTRING || !e.ETSY_SHARED_SECRET) throw new PermanentError("Etsy app credentials are not configured (ETSY_KEYSTRING / ETSY_SHARED_SECRET).");
    await limiter("etsy", 5, 5).take();
    const headers: Record<string, string> = { "x-api-key": `${e.ETSY_KEYSTRING}:${e.ETSY_SHARED_SECRET}`, accept: "application/json" };
    if (opts.contentType) headers["content-type"] = opts.contentType;
    if (opts.auth !== false) {
      const token = await this.getToken();
      if (!token) throw new PermanentError("Etsy is not connected. Connect it in Integrations.");
      headers.authorization = `Bearer ${token}`;
    }
    const r = await requestJson<T>({ provider: "etsy", operation, method, url: `${ETSY_API}${path}`, headers, body: opts.body, fetchImpl: this.fetchImpl, timeoutMs: 60_000 });
    return r.data;
  }

  getMe() {
    return this.call<{ user_id: number; shop_id: number | null }>("getMe", "GET", "/application/users/me");
  }
  getShop(shopId: string) {
    return this.call<{ shop_id: number; shop_name: string; currency_code?: string }>("getShop", "GET", `/application/shops/${encodeURIComponent(shopId)}`, { auth: false });
  }
  searchActiveListings(p: { keywords: string; limit?: number; offset?: number; minPrice?: number; maxPrice?: number; sortOn?: string }) {
    const q = new URLSearchParams({ keywords: p.keywords, limit: String(Math.min(100, p.limit ?? 25)), offset: String(p.offset ?? 0) });
    if (p.minPrice != null) q.set("min_price", String(p.minPrice));
    if (p.maxPrice != null) q.set("max_price", String(p.maxPrice));
    if (p.sortOn) q.set("sort_on", p.sortOn);
    return this.call<{ count: number; results: EtsyListingSummary[] }>("findAllListingsActive", "GET", `/application/listings/active?${q}`, { auth: false });
  }
  getShippingProfiles(shopId: string) {
    return this.call<{ results: { shipping_profile_id: number; title: string }[] }>("getShopShippingProfiles", "GET", `/application/shops/${shopId}/shipping-profiles`);
  }
  getReturnPolicies(shopId: string) {
    return this.call<{ results: { return_policy_id: number; accepts_returns: boolean; accepts_exchanges: boolean }[] }>("getShopReturnPolicies", "GET", `/application/shops/${shopId}/policies/return`);
  }
  getReadinessStates(shopId: string) {
    return this.call<{ results: { readiness_state_id: number; readiness_state: string }[] }>("getShopReadinessStateDefinitions", "GET", `/application/shops/${shopId}/readiness-state-definitions`);
  }
  getProductionPartners(shopId: string) {
    return this.call<{ results: { production_partner_id: number; partner_name: string; location: string }[] }>("getShopProductionPartners", "GET", `/application/shops/${shopId}/production-partners`);
  }
  createDraftListing(shopId: string, body: Record<string, unknown>) {
    return this.call<{ listing_id: number; state: string }>("createDraftListing", "POST", `/application/shops/${shopId}/listings`, { body: form(body), contentType: "application/x-www-form-urlencoded; charset=utf-8" });
  }
  updateListing(shopId: string, listingId: string, body: Record<string, unknown>) {
    return this.call<{ listing_id: number; state: string }>("updateListing", "PATCH", `/application/shops/${shopId}/listings/${listingId}`, { body: form(body), contentType: "application/x-www-form-urlencoded; charset=utf-8" });
  }
  uploadListingImage(shopId: string, listingId: string, image: Buffer, fileName: string, rank: number, altText: string) {
    const fd = new FormData();
    fd.set("image", new Blob([new Uint8Array(image)], { type: "image/jpeg" }), fileName);
    fd.set("rank", String(rank));
    fd.set("overwrite", "true");
    fd.set("alt_text", altText.slice(0, 500));
    return this.call<{ listing_image_id: number }>("uploadListingImage", "POST", `/application/shops/${shopId}/listings/${listingId}/images`, { body: fd });
  }
  updatePersonalization(shopId: string, listingId: string, q: { question_text: string; instructions: string; required: boolean; max_allowed_characters: number }) {
    const body = JSON.stringify({ personalization_questions: [{ question_type: "text_input", question_text: q.question_text.slice(0, 45), instructions: q.instructions, required: q.required, max_allowed_characters: q.max_allowed_characters }] });
    return this.call("updateListingPersonalization", "POST", `/application/shops/${shopId}/listings/${listingId}/personalization`, { body, contentType: "application/json" });
  }
  getReceipts(shopId: string, p: { minCreated?: number; limit?: number; offset?: number }) {
    const q = new URLSearchParams({ was_paid: "true", limit: String(p.limit ?? 50), offset: String(p.offset ?? 0), sort_on: "created", sort_order: "asc" });
    if (p.minCreated) q.set("min_created", String(p.minCreated));
    return this.call<{ count: number; results: EtsyReceipt[] }>("getShopReceipts", "GET", `/application/shops/${shopId}/receipts?${q}`);
  }
  getReceipt(shopId: string, receiptId: string) {
    return this.call<EtsyReceipt>("getShopReceipt", "GET", `/application/shops/${shopId}/receipts/${encodeURIComponent(receiptId)}`);
  }
  getPaymentsByReceipt(shopId: string, receiptId: string) {
    return this.call<{ results: { amount_fees: { amount: number; divisor: number }; amount_net: { amount: number; divisor: number }; amount_gross: { amount: number; divisor: number } }[] }>(
      "getShopPaymentByReceiptId",
      "GET",
      `/application/shops/${shopId}/receipts/${encodeURIComponent(receiptId)}/payments`,
    );
  }
  createReceiptShipment(shopId: string, receiptId: string, b: { tracking_code: string; carrier_name: string; note_to_buyer?: string }) {
    return this.call("createReceiptShipment", "POST", `/application/shops/${shopId}/receipts/${encodeURIComponent(receiptId)}/tracking`, { body: JSON.stringify({ ...b, send_bcc: false }), contentType: "application/json" });
  }
}

// ---------------------------------------------------------------- OAuth token handling
export async function exchangeEtsyCode(code: string, verifier: string, redirectUri: string, fetchImpl?: typeof fetch) {
  const e = env();
  const body = new URLSearchParams({ grant_type: "authorization_code", client_id: e.ETSY_KEYSTRING ?? "", redirect_uri: redirectUri, code, code_verifier: verifier });
  const r = await requestJson<{ access_token: string; refresh_token: string; expires_in: number; scope?: string; token_type: string }>({
    provider: "etsy",
    operation: "oauth_token",
    method: "POST",
    url: ETSY_TOKEN_URL,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    fetchImpl,
  });
  return r.data;
}

export async function storeEtsyGrant(db: Db, workspaceId: string, t: { access_token: string; refresh_token: string; expires_in: number; scope?: string }) {
  const userId = t.access_token.split(".")[0] ?? null;
  const scopes = t.scope ? t.scope.split(" ") : ETSY_SCOPES;
  const expiresAt = new Date(Date.now() + t.expires_in * 1000);
  const refreshExpiresAt = new Date(Date.now() + 90 * 86400_000);
  const [conn] = await db
    .insert(schema.integrationConnections)
    .values({ workspaceId, provider: "etsy", status: "connected", mode: "live", scopes, externalAccountId: userId, tokenExpiresAt: expiresAt, refreshExpiresAt })
    .onConflictDoUpdate({
      target: [schema.integrationConnections.workspaceId, schema.integrationConnections.provider],
      set: { status: "connected", mode: "live", scopes, externalAccountId: userId, tokenExpiresAt: expiresAt, refreshExpiresAt, lastError: null, updatedAt: new Date() },
    })
    .returning();
  await db.update(schema.oauthGrants).set({ revokedAt: new Date() }).where(and(eq(schema.oauthGrants.connectionId, conn!.id), sql`${schema.oauthGrants.revokedAt} IS NULL`));
  await db.insert(schema.oauthGrants).values({ connectionId: conn!.id, accessTokenEnc: encryptString(t.access_token), refreshTokenEnc: encryptString(t.refresh_token), scopes, expiresAt, refreshExpiresAt });
  return conn!;
}

/** Returns a valid access token, refreshing (under a lock) when it expires within 5 minutes. */
export async function getEtsyAccessToken(db: Db, workspaceId: string, fetchImpl?: typeof fetch): Promise<string | null> {
  const [conn] = await db.select().from(schema.integrationConnections).where(and(eq(schema.integrationConnections.workspaceId, workspaceId), eq(schema.integrationConnections.provider, "etsy")));
  if (!conn || conn.status === "revoked" || conn.status === "not_connected") return null;
  const out = await db.transaction(async (tx): Promise<{ token: string | null } | { expired: true }> => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"etsy-refresh:" + conn.id}))`);
    const [grant] = await tx
      .select()
      .from(schema.oauthGrants)
      .where(and(eq(schema.oauthGrants.connectionId, conn.id), sql`${schema.oauthGrants.revokedAt} IS NULL`))
      .orderBy(sql`${schema.oauthGrants.createdAt} DESC`)
      .limit(1);
    if (!grant) return { token: null };
    if (grant.expiresAt && grant.expiresAt.getTime() - Date.now() > 5 * 60_000) return { token: decryptString(grant.accessTokenEnc) };
    if (!grant.refreshTokenEnc) return { token: null };
    const e = env();
    try {
      const r = await requestJson<{ access_token: string; refresh_token: string; expires_in: number; scope?: string }>({
        provider: "etsy",
        operation: "oauth_refresh",
        method: "POST",
        url: ETSY_TOKEN_URL,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: e.ETSY_KEYSTRING ?? "", refresh_token: decryptString(grant.refreshTokenEnc) }),
        fetchImpl,
      });
      const expiresAt = new Date(Date.now() + r.data.expires_in * 1000);
      await tx.update(schema.oauthGrants).set({ revokedAt: new Date() }).where(eq(schema.oauthGrants.id, grant.id));
      await tx.insert(schema.oauthGrants).values({
        connectionId: conn.id,
        accessTokenEnc: encryptString(r.data.access_token),
        refreshTokenEnc: encryptString(r.data.refresh_token),
        scopes: grant.scopes,
        expiresAt,
        refreshExpiresAt: new Date(Date.now() + 90 * 86400_000),
      });
      await tx.update(schema.integrationConnections).set({ tokenExpiresAt: expiresAt, refreshExpiresAt: new Date(Date.now() + 90 * 86400_000), status: "connected", lastError: null, updatedAt: new Date() }).where(eq(schema.integrationConnections.id, conn.id));
      return { token: r.data.access_token };
    } catch (err) {
      if (err instanceof ProviderHttpError && (err.status === 400 || err.status === 401)) return { expired: true as const };
      throw err;
    }
  });
  if ("expired" in out) {
    // recorded outside the refresh transaction so it is not rolled back
    await db.update(schema.integrationConnections).set({ status: "expired", lastError: "Refresh token rejected — reconnect Etsy.", updatedAt: new Date() }).where(eq(schema.integrationConnections.id, conn.id));
    await notify(db, { workspaceId, level: "error", kind: "token_expired", title: "Etsy connection expired", body: "Reconnect Etsy in Integrations to resume listing and order sync.", href: "/integrations", dedupeKey: "etsy_token_expired" });
    throw new PermanentError("Etsy authorization expired or was revoked. Reconnect Etsy in Integrations.");
  }
  return out.token;
}

/** Local revocation: Etsy has no token revocation endpoint in Open API v3; also remove the app at etsy.com/your/account/apps. */
export async function revokeEtsy(db: Db, workspaceId: string, actor: string) {
  const [conn] = await db.select().from(schema.integrationConnections).where(and(eq(schema.integrationConnections.workspaceId, workspaceId), eq(schema.integrationConnections.provider, "etsy")));
  if (!conn) return;
  await db.update(schema.oauthGrants).set({ revokedAt: new Date() }).where(eq(schema.oauthGrants.connectionId, conn.id));
  await db.update(schema.integrationConnections).set({ status: "revoked", mode: "sandbox", tokenExpiresAt: null, refreshExpiresAt: null, updatedAt: new Date() }).where(eq(schema.integrationConnections.id, conn.id));
  await audit(db, { workspaceId, actor, action: "integration.revoked", entityType: "integration", entityId: "etsy" });
}
