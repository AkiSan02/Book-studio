import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { setupTestEnv, sampleTemplate, type TestEnv } from "../helpers/setup";
import { createLocalListing } from "@/lib/workflows/listings";
import { createSandboxReceipt } from "@/lib/providers/sandbox";
import { ingestReceipt } from "@/lib/workflows/orders";
import { drain } from "@/lib/jobs/worker";
import { decideApproval } from "@/lib/automation/approvals";
import { enqueue } from "@/lib/jobs/queue";

let env: TestEnv;
beforeAll(async () => {
  env = await setupTestEnv();
});
afterAll(async () => env.close());

async function approvePending() {
  const pend = await env.db.select().from(schema.approvals).where(and(eq(schema.approvals.workspaceId, env.ws), eq(schema.approvals.status, "pending")));
  for (const a of pend) await decideApproval(env.db, { workspaceId: env.ws, approvalId: a.id, userId: env.userId, role: "owner", decision: "approve" });
  return pend;
}

describe("mock order end-to-end (sandbox, approval mode)", () => {
  it("processes one order once, with approvals, without duplicating printer orders or files", async () => {
    const t = await sampleTemplate(env);
    await env.db.update(schema.bookTemplates).set({ status: "approved" }).where(eq(schema.bookTemplates.id, t.id));
    const listing = await createLocalListing(env.db, env.ws, t.id);
    await env.db.update(schema.listings).set({ etsyListingId: "555", state: "etsy_draft" }).where(eq(schema.listings.id, listing.id));

    const receipt = await createSandboxReceipt(env.db, env.ws, { listingId: "555", personalization: "Name: Amelia | Say it like: ah-MEE-lee-ah | Pronouns: she | Age: 3-5", priceCents: 3999 });
    const r1 = await ingestReceipt(env.db, env.ws, receipt, { isTest: true, source: "test" });
    const r2 = await ingestReceipt(env.db, env.ws, receipt, { isTest: true, source: "test-retry" });
    expect(r1.created).toBe(true);
    expect(r2.created).toBe(false);
    expect(r2.orderId).toBe(r1.orderId);

    await drain(env.db, { workspaceId: env.ws });
    let [order] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, r1.orderId));
    expect(order!.status).toBe("awaiting_production_approval");
    // nothing sent to printer before approval
    let printerOrders = await env.db.select().from(schema.sandboxObjects).where(and(eq(schema.sandboxObjects.workspaceId, env.ws), eq(schema.sandboxObjects.kind, "order")));
    expect(printerOrders).toHaveLength(0);

    const pend = await approvePending();
    expect(pend.map((p) => p.action)).toEqual(["printify.create_order"]);
    await drain(env.db, { workspaceId: env.ws });
    [order] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, r1.orderId));
    expect(order!.status).toBe("awaiting_send_approval");
    expect(order!.printifyOrderId).toBeTruthy();

    // retry the submit job (simulating a crash/redelivery): must not create a second printer order or files
    const filesBefore = await env.db.select().from(schema.assets).where(eq(schema.assets.orderId, r1.orderId));
    await enqueue(env.db, { workspaceId: env.ws, workflowId: "order.submit_production", idempotencyKey: "manual-retry-1", payload: { orderId: r1.orderId, bookId: (await env.db.select().from(schema.books).where(eq(schema.books.orderId, r1.orderId)))[0]!.id, version: 1, approvalId: pend[0]!.id }, isTest: true });
    await env.db.update(schema.orders).set({ printifyOrderId: null }).where(eq(schema.orders.id, r1.orderId)); // force the handler past its early-exit
    await drain(env.db, { workspaceId: env.ws });
    printerOrders = await env.db.select().from(schema.sandboxObjects).where(and(eq(schema.sandboxObjects.workspaceId, env.ws), eq(schema.sandboxObjects.kind, "order")));
    expect(printerOrders).toHaveLength(1);
    const filesAfter = await env.db.select().from(schema.assets).where(eq(schema.assets.orderId, r1.orderId));
    expect(filesAfter.length).toBe(filesBefore.length);

    await approvePending();
    await drain(env.db, { workspaceId: env.ws });
    [order] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, r1.orderId));
    expect(order!.status).toBe("in_production");
    const ledger = await env.db.select().from(schema.costLedger).where(eq(schema.costLedger.orderId, r1.orderId));
    expect(ledger.find((l) => l.kind === "product_cost")!.amountCents).toBe(-(1250 + 499));
    expect(ledger.find((l) => l.kind === "revenue")!.status).toBe("verified");
  });

  it("blocks production and drafts a clarification for missing/invalid personalization", async () => {
    const receipt = await createSandboxReceipt(env.db, env.ws, { listingId: "555", personalization: "Name: Mia | Name: Maya | Age: 3-5", priceCents: 3999 });
    const r = await ingestReceipt(env.db, env.ws, receipt, { isTest: true, source: "test" });
    await drain(env.db, { workspaceId: env.ws });
    const [order] = await env.db.select().from(schema.orders).where(eq(schema.orders.id, r.orderId));
    expect(order!.status).toBe("needs_clarification");
    const drafts = await env.db.select().from(schema.messageDrafts).where(eq(schema.messageDrafts.orderId, r.orderId));
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.body).toMatch(/More than one name/);
    const books = await env.db.select().from(schema.books).where(eq(schema.books.orderId, r.orderId));
    expect(books).toHaveLength(0);
  });
});
