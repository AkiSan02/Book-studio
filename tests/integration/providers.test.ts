import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { setupTestEnv, type TestEnv } from "../helpers/setup";
import { LiveEtsyClient, getEtsyAccessToken, storeEtsyGrant, revokeEtsy } from "@/lib/providers/etsy";
import { LivePrintifyClient } from "@/lib/providers/printify";
import { ProviderHttpError } from "@/lib/errors";
import { decryptString } from "@/lib/security/crypto";

let env: TestEnv;
beforeEach(async () => {
  env = await setupTestEnv({ seed: false });
  process.env.ETSY_KEYSTRING = "testkeystring";
  process.env.ETSY_SHARED_SECRET = "testsecret";
  process.env.ETSY_REDIRECT_URI = "https://app.example.test/api/oauth/etsy/callback";
});
afterEach(async () => {
  delete process.env.ETSY_KEYSTRING;
  delete process.env.ETSY_SHARED_SECRET;
  delete process.env.ETSY_REDIRECT_URI;
  await env.close();
});

type Call = { url: string; init: RequestInit };
function mockFetch(responder: (c: Call) => Response) {
  const calls: Call[] = [];
  const f = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(url), init: init ?? {} };
    calls.push(c);
    return responder(c);
  }) as unknown as typeof fetch;
  return { f, calls };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("Etsy client (mocked HTTP)", () => {
  it("sends keystring:secret API key, bearer token and form-encoded draft listing", async () => {
    const { f, calls } = mockFetch(() => json(201, { listing_id: 42, state: "draft" }));
    const c = new LiveEtsyClient(async () => "12345.tok", f);
    const r = await c.createDraftListing("99", { title: "T", tags: ["a", "b"], quantity: 1 });
    expect(r.listing_id).toBe(42);
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h["x-api-key"]).toBe("testkeystring:testsecret");
    expect(h.authorization).toBe("Bearer 12345.tok");
    expect(calls[0]!.url).toBe("https://api.etsy.com/v3/application/shops/99/listings");
    expect(String(calls[0]!.init.body)).toBe("title=T&tags=a%2Cb&quantity=1");
  });

  it("maps 429 to a retryable error honoring retry-after", async () => {
    const { f } = mockFetch(() => json(429, { error: "rate limited" }, { "retry-after": "7" }));
    const c = new LiveEtsyClient(async () => "1.t", f);
    const err = await c.getReceipt("1", "2").catch((e) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect(err.retryable).toBe(true);
    expect(err.retryAfterMs).toBe(7000);
  });

  it("refreshes an expired token once, stores the rotated refresh token encrypted", async () => {
    await storeEtsyGrant(env.db, env.ws, { access_token: "555.old", refresh_token: "555.refresh1", expires_in: 1, scope: "listings_r shops_r" });
    const { f, calls } = mockFetch(() => json(200, { access_token: "555.new", refresh_token: "555.refresh2", expires_in: 3600, token_type: "Bearer" }));
    const t = await getEtsyAccessToken(env.db, env.ws, f);
    expect(t).toBe("555.new");
    expect(String(calls[0]!.init.body)).toContain("grant_type=refresh_token");
    const t2 = await getEtsyAccessToken(env.db, env.ws, f);
    expect(t2).toBe("555.new");
    expect(calls).toHaveLength(1); // not refreshed again while valid
    const grants = await env.db.select().from(schema.oauthGrants);
    const active = grants.filter((g) => !g.revokedAt);
    expect(active).toHaveLength(1);
    expect(active[0]!.refreshTokenEnc).not.toContain("refresh2");
    expect(decryptString(active[0]!.refreshTokenEnc!)).toBe("555.refresh2");
  });

  it("marks the connection expired and notifies when the refresh token is revoked", async () => {
    await storeEtsyGrant(env.db, env.ws, { access_token: "555.old", refresh_token: "555.bad", expires_in: 1 });
    const { f } = mockFetch(() => json(400, { error: "invalid_grant" }));
    await expect(getEtsyAccessToken(env.db, env.ws, f)).rejects.toThrow(/Reconnect Etsy/);
    const [c] = await env.db.select().from(schema.integrationConnections).where(and(eq(schema.integrationConnections.workspaceId, env.ws), eq(schema.integrationConnections.provider, "etsy")));
    expect(c!.status).toBe("expired");
    const notes = await env.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "token_expired"));
    expect(notes).toHaveLength(1);
  });

  it("revocation removes tokens locally", async () => {
    await storeEtsyGrant(env.db, env.ws, { access_token: "555.a", refresh_token: "555.r", expires_in: 3600 });
    await revokeEtsy(env.db, env.ws, "owner");
    expect(await getEtsyAccessToken(env.db, env.ws)).toBeNull();
  });
});

describe("Printify client (mocked HTTP)", () => {
  it("requires User-Agent + bearer, and treats 409 external_id conflicts as the existing order", async () => {
    let n = 0;
    const { f, calls } = mockFetch(() => (++n === 1 ? json(200, { id: "ord_1" }) : json(409, { status: "error", code: 8503, errors: { reason: "Order already exists for the given external_id." }, order: { id: "ord_1", external_id: "bs-1" } })));
    const c = new LivePrintifyClient("pfy-token", f);
    const body = { external_id: "bs-1", label: "x", line_items: [], shipping_method: 1, send_shipping_notification: false, address_to: { first_name: "A", last_name: "B", country: "US", region: "", address1: "1", city: "c", zip: "1" } };
    expect(await c.createOrder("5", body)).toEqual({ id: "ord_1", duplicate: false });
    expect(await c.createOrder("5", body)).toEqual({ id: "ord_1", duplicate: true });
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toBe("Bearer pfy-token");
    expect(h["user-agent"]).toMatch(/BookStudio/);
    expect(calls[0]!.url).toBe("https://api.printify.com/v1/shops/5/orders.json");
  });

  it("surfaces validation errors as non-retryable", async () => {
    const { f } = mockFetch(() => json(400, { status: "error", message: "Validation failed." }));
    const c = new LivePrintifyClient("t", f);
    const err = await c.getShops().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect(err.retryable).toBe(false);
    expect(err.definitelyNotApplied).toBe(true);
  });
});
