import "../server-guard";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { enqueue } from "../jobs/queue";
import { drain } from "../jobs/worker";
import { decideApproval } from "./approvals";
import { createSandboxReceipt, simulateSandboxShipment, SANDBOX_SHOP_ID } from "../providers/sandbox";
import { ingestReceipt, recordShipment } from "../workflows/orders";
import { createLocalListing } from "../workflows/listings";
import { ensureSandboxPrinterProduct } from "../workspace";
import { storyPagesForSpec, SAMPLE_SPEC } from "../workflows/spec";
import { audit } from "../audit";
import { WORKFLOWS } from "./workflows";

export interface DryRunStep {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * End-to-end TEST RUN with sample records against sandbox adapters only. It never publishes, charges,
 * sends or orders anything real: every job is flagged is_test, which forces sandbox providers.
 * Test approvals are decided by the person who started the run.
 */
export async function runDryRun(db: Db, ws: string, actor: { userId: string; role: string }) {
  const steps: DryRunStep[] = [];
  const step = (name: string, ok: boolean, detail: string) => steps.push({ name, ok, detail });
  const tag = new Date().toISOString();
  const approveAllTest = async () => {
    const pend = await db.select().from(schema.approvals).where(and(eq(schema.approvals.workspaceId, ws), eq(schema.approvals.status, "pending"), eq(schema.approvals.isTest, true)));
    for (const a of pend) await decideApproval(db, { workspaceId: ws, approvalId: a.id, userId: actor.userId, role: actor.role, decision: "approve", note: "Test run (sandbox only)" });
    return pend.length;
  };
  try {
    const printer = await ensureSandboxPrinterProduct(db, ws);
    const [template] = await db
      .insert(schema.bookTemplates)
      .values({ workspaceId: ws, name: `TEST RUN ${tag}`, theme: "fairy_tale", pageCount: storyPagesForSpec(SAMPLE_SPEC), printerProductId: printer.id, storyProvider: "template", illustrationProvider: "sample", status: "approved", approvedAt: new Date(), isSample: true })
      .returning();
    step("Create test template", true, template!.name);

    // listing: draft sync + publish (sandbox)
    const listing = await createLocalListing(db, ws, template!.id);
    await db.update(schema.listings).set({ taxonomyId: 1, shippingProfileId: "51001", returnPolicyId: "61001", readinessStateId: "71001", productionPartnerIds: ["81001"], isSample: true }).where(eq(schema.listings.id, listing.id));
    const [sheet] = await db.select().from(schema.assets).where(and(eq(schema.assets.workspaceId, ws), eq(schema.assets.kind, "mockup"))).limit(1);
    if (sheet) await db.update(schema.listings).set({ imageAssetIds: [sheet.id] }).where(eq(schema.listings.id, listing.id));
    else {
      const { renderMockup } = await import("../book/render");
      const { saveAsset } = await import("../assets");
      const sharp = (await import("sharp")).default;
      const img = await sharp({ create: { width: 1200, height: 1200, channels: 3, background: "#B9A3E3" } }).jpeg().toBuffer();
      const a = await saveAsset(db, { workspaceId: ws, kind: "mockup", data: await renderMockup(img, { caption: "TEST RUN preview" }), fileName: "test-mockup.jpg", mime: "image/jpeg", license: { source: "rendered" }, isSample: true });
      await db.update(schema.listings).set({ imageAssetIds: [a.id] }).where(eq(schema.listings.id, listing.id));
    }
    await enqueue(db, { workspaceId: ws, workflowId: "listing.sync_draft", idempotencyKey: `dryrun:${tag}:sync`, payload: { listingId: listing.id }, isTest: true, entityType: "listing", entityId: listing.id });
    await drain(db, { workspaceId: ws, onlyTest: true });
    const a1 = await approveAllTest();
    await drain(db, { workspaceId: ws, onlyTest: true });
    const [l2] = await db.select().from(schema.listings).where(eq(schema.listings.id, listing.id));
    step("Etsy draft listing (sandbox) with approval gate", Boolean(l2?.etsyListingId) && a1 > 0, `approvals: ${a1}, etsy id: ${l2?.etsyListingId ?? "none"}`);
    await enqueue(db, { workspaceId: ws, workflowId: "listing.publish", idempotencyKey: `dryrun:${tag}:publish`, payload: { listingId: listing.id }, isTest: true, entityType: "listing", entityId: listing.id });
    await drain(db, { workspaceId: ws, onlyTest: true });
    await approveAllTest();
    await drain(db, { workspaceId: ws, onlyTest: true });
    const [l3] = await db.select().from(schema.listings).where(eq(schema.listings.id, listing.id));
    step("Publish listing (sandbox) requires human approval", l3?.state === "active", `state: ${l3?.state}`);

    // invalid personalization -> clarification
    const bad = await createSandboxReceipt(db, ws, { listingId: l3!.etsyListingId!, personalization: "Mia she 2", priceCents: 3999 });
    const badRes = await ingestReceipt(db, ws, bad, { isTest: true, source: "dry-run" });
    const [badOrder] = await db.select().from(schema.orders).where(eq(schema.orders.id, badRes.orderId));
    await db.update(schema.orders).set({ isTest: true, isSample: true }).where(eq(schema.orders.id, badRes.orderId));
    step("Unlabeled personalization blocks production + drafts a clarification", badOrder?.status === "needs_clarification", `status: ${badOrder?.status}`);

    // valid order end-to-end
    const good = await createSandboxReceipt(db, ws, { listingId: l3!.etsyListingId!, personalization: "Name: Testchild | Pronouns: they | Age: 3-5", priceCents: 3999 });
    const goodRes = await ingestReceipt(db, ws, good, { isTest: true, source: "dry-run" });
    await db.update(schema.orders).set({ isSample: true }).where(eq(schema.orders.id, goodRes.orderId));
    await drain(db, { workspaceId: ws, onlyTest: true });
    for (let i = 0; i < 4; i++) {
      const n = await approveAllTest();
      await drain(db, { workspaceId: ws, onlyTest: true });
      if (!n) break;
    }
    let [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, goodRes.orderId));
    step("Order prepared, approved and submitted to sandbox printer", Boolean(o?.printifyOrderId) && o?.status === "in_production", `status: ${o?.status}, printify: ${o?.printifyOrderId ?? "none"}`);
    if (o?.printifyOrderId) {
      const ship = await simulateSandboxShipment(db, ws, o.printifyOrderId);
      await recordShipment(db, ws, o.id, ship, true);
      await approveAllTest();
      await drain(db, { workspaceId: ws, onlyTest: true });
      [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, goodRes.orderId));
      step("Tracking synced to sandbox Etsy after approval", o?.status === "shipped", `status: ${o?.status}`);
    }
    const dupes = await db.select().from(schema.sandboxObjects).where(and(eq(schema.sandboxObjects.workspaceId, ws), eq(schema.sandboxObjects.kind, "order"), eq(schema.sandboxObjects.dedupeKey, `bookstudio-${goodRes.orderId}`)));
    step("Exactly one printer order created", dupes.length === 1, `${dupes.length} sandbox order(s)`);
  } catch (err) {
    step("Unexpected error", false, (err as Error).message);
  }
  const ok = steps.every((s) => s.ok);
  if (ok) {
    for (const wf of WORKFLOWS) {
      await db.update(schema.automationDefinitions).set({ dryRunPassedAt: new Date() }).where(and(eq(schema.automationDefinitions.workspaceId, ws), eq(schema.automationDefinitions.workflowId, wf.id)));
    }
  }
  await audit(db, { workspaceId: ws, actor: actor.userId, action: ok ? "dry_run.passed" : "dry_run.failed", data: { steps } });
  void SANDBOX_SHOP_ID;
  return { ok, steps };
}
