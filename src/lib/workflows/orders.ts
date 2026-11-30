import "../server-guard";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { enqueue, type JobContext, type JobOutcome } from "../jobs/queue";
import { withSideEffect } from "../jobs/side-effects";
import { parsePersonalization, clarificationMessage, type AgeRange } from "../book/personalization";
import { isThemeId } from "../book/themes";
import { encOpt, decOpt, encryptString } from "../security/crypto";
import { audit, notify, timeline } from "../audit";
import { etsyFor, printifyFor } from "../providers/connections";
import type { EtsyReceipt } from "../providers/etsy";
import { generateBook, isOutcome } from "./book";
import { mapToPrintAreas, specForTemplate } from "./spec";
import { composeCoverWrap } from "../book/render";
import { saveAsset } from "../assets";
import { evaluateAction } from "../automation/gate";
import { requestApproval, markApprovalExecuted } from "../automation/approvals";
import { reserveBudget, settleReservation, checkBudget } from "../automation/budget";
import { BlockedError, BudgetExceededError, PermanentError } from "../errors";
import { getPreferences } from "../settings";
import { calculateMargin, fmt } from "../commerce/margin";
import { readAsset } from "../assets";
import type { OrderStatus } from "../db/schema";

export type Order = typeof schema.orders.$inferSelect;

export async function setOrderStatus(db: Db, order: Pick<Order, "id" | "workspaceId">, status: OrderStatus, message: string, level: "info" | "success" | "warning" | "error" = "info", data?: Record<string, unknown>) {
  await db.update(schema.orders).set({ status, updatedAt: new Date() }).where(eq(schema.orders.id, order.id));
  await timeline(db, { workspaceId: order.workspaceId, entityType: "order", entityId: order.id, status, message, level, data });
}

async function loadOrder(db: Db, ws: string, orderId: string) {
  const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.id, orderId), eq(schema.orders.workspaceId, ws)));
  if (!o) throw new PermanentError("Order not found");
  return o;
}

function personalizationText(t: EtsyReceipt["transactions"][number]) {
  const p = t.variations.filter((v) => v.question_id != null || /personali[sz]ation/i.test(v.formatted_name));
  const other = t.variations.filter((v) => !p.includes(v)).map((v) => ({ name: v.formatted_name, value: v.formatted_value }));
  return { text: p.map((v) => v.formatted_value).join("\n"), variations: other };
}

// ------------------------------------------------------------------ ingest
/** Stores an Etsy receipt exactly once and parses personalization. Safe for webhook retries and polling overlap. */
export async function ingestReceipt(db: Db, ws: string, receipt: EtsyReceipt, opts: { isTest: boolean; source: string }): Promise<{ orderId: string; created: boolean }> {
  const receiptId = String(receipt.receipt_id);
  const prefs = await getPreferences(db, ws);
  const ours = [];
  for (const t of receipt.transactions) {
    const [l] = await db.select().from(schema.listings).where(and(eq(schema.listings.workspaceId, ws), eq(schema.listings.etsyListingId, String(t.listing_id))));
    if (l) ours.push({ t, listing: l });
  }
  const first = ours[0];
  const address = { name: receipt.name, first_line: receipt.first_line, second_line: receipt.second_line, city: receipt.city, state: receipt.state, zip: receipt.zip, country_iso: receipt.country_iso, email: receipt.buyer_email };
  const inserted = await db
    .insert(schema.orders)
    .values({
      workspaceId: ws,
      etsyReceiptId: receiptId,
      etsyTransactionId: first ? String(first.t.transaction_id) : null,
      listingId: first?.listing.id,
      templateId: first?.listing.templateId,
      status: "received",
      buyerNameEnc: encOpt(receipt.name ?? null),
      shippingAddressEnc: encryptString(JSON.stringify(address)),
      shipBy: first?.t.expected_ship_date ? new Date(first.t.expected_ship_date * 1000) : null,
      grandTotalCents: receipt.grandtotal ? Math.round((receipt.grandtotal.amount / receipt.grandtotal.divisor) * 100) : null,
      currency: receipt.grandtotal?.currency_code ?? prefs.currency,
      isTest: opts.isTest,
    })
    .onConflictDoNothing({ target: [schema.orders.workspaceId, schema.orders.etsyReceiptId] })
    .returning();
  if (!inserted[0]) {
    const [existing] = await db.select().from(schema.orders).where(and(eq(schema.orders.workspaceId, ws), eq(schema.orders.etsyReceiptId, receiptId)));
    return { orderId: existing!.id, created: false };
  }
  const order = inserted[0];
  await timeline(db, { workspaceId: ws, entityType: "order", entityId: order.id, status: "received", message: `Etsy receipt ${receiptId} received via ${opts.source}` });
  await audit(db, { workspaceId: ws, actor: opts.source, action: "order.ingested", entityType: "order", entityId: order.id });

  if (!first) {
    await setOrderStatus(db, order, "failed", "No Book Studio listing matches this receipt — handle it manually.", "error");
    await notify(db, { workspaceId: ws, level: "warning", kind: "order_unmapped", title: "Order for an unknown listing", body: `Etsy receipt ${receiptId}`, href: `/workspace/orders/${order.id}`, dedupeKey: `unmapped:${order.id}` });
    return { orderId: order.id, created: true };
  }
  if (ours.length > 1 || first.t.quantity > 1) {
    await setOrderStatus(db, order, "failed", "Receipt contains more than one personalized book; multi-book receipts are handled manually in this version.", "error");
    await notify(db, { workspaceId: ws, level: "warning", kind: "order_multi", title: "Multi-book order needs manual handling", href: `/workspace/orders/${order.id}`, dedupeKey: `multi:${order.id}` });
    return { orderId: order.id, created: true };
  }

  const [template] = first.listing.templateId ? await db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, first.listing.templateId)) : [];
  if (!template || !isThemeId(template.theme)) {
    await setOrderStatus(db, order, "failed", "Listing has no book template.", "error");
    return { orderId: order.id, created: true };
  }
  await syncRevenue(db, ws, order.id, opts.isTest);
  await applyPersonalization(db, ws, order, template, personalizationText(first.t), { isTest: opts.isTest, buyerName: receipt.name ?? null });
  return { orderId: order.id, created: true };
}

/** Parses personalization; valid → prepare job, invalid → needs_clarification + drafted buyer message. */
export async function applyPersonalization(
  db: Db,
  ws: string,
  order: Order,
  template: typeof schema.bookTemplates.$inferSelect,
  input: { text: string; variations: { name: string; value: string }[] },
  opts: { isTest: boolean; buyerName: string | null; actor?: string },
) {
  const prefs = await getPreferences(db, ws);
  const theme = template.theme as Parameters<typeof parsePersonalization>[1]["templateTheme"];
  const parsed = parsePersonalization(input, { templateTheme: theme, defaultAge: "3-5" as AgeRange, maxChars: prefs.parsed.listing.personalizationMaxChars });
  const [p] = await db
    .insert(schema.personalizations)
    .values({
      workspaceId: ws,
      orderId: order.id,
      childFirstNameEnc: encOpt(parsed.childFirstName),
      pronunciationEnc: encOpt(parsed.pronunciation),
      pronouns: parsed.pronouns,
      ageRange: parsed.ageRange,
      theme: parsed.theme,
      preferencesEnc: encOpt(JSON.stringify({ favorites: parsed.favorites, appearance: parsed.appearance })),
      rawTextEnc: encOpt(parsed.sanitizedRaw),
      status: parsed.valid ? "valid" : "invalid",
      issues: [...parsed.issues, ...parsed.warnings],
      isSample: order.isSample,
    })
    .returning();
  await db.update(schema.orders).set({ personalizationId: p!.id, updatedAt: new Date() }).where(eq(schema.orders.id, order.id));
  if (opts.actor) await audit(db, { workspaceId: ws, actor: opts.actor, action: "order.personalization_updated", entityType: "order", entityId: order.id });

  if (!parsed.valid) {
    const shopName = prefs.appName;
    const msg = clarificationMessage(parsed, opts.buyerName?.split(" ")[0] ?? null, shopName, prefs.parsed.listing.personalizationMaxChars);
    const retention = await retentionDays(db, ws, "clarification_drafts");
    await db
      .insert(schema.messageDrafts)
      .values({ workspaceId: ws, orderId: order.id, kind: "clarification", subject: msg.subject, body: msg.body, deleteAfter: new Date(Date.now() + retention * 86400_000) })
      .onConflictDoUpdate({ target: [schema.messageDrafts.orderId, schema.messageDrafts.kind], set: { subject: msg.subject, body: msg.body, status: "draft", updatedAt: new Date() } });
    await setOrderStatus(db, order, "needs_clarification", `Personalization needs the buyer's confirmation: ${parsed.issues.map((i) => i.code).join(", ")}`, "warning");
    await notify(db, { workspaceId: ws, level: "warning", kind: "missing_info", title: "Order needs customer clarification", body: "A message draft is ready — send it from Etsy Messages (Etsy's API has no messaging endpoint).", href: `/workspace/orders/${order.id}`, dedupeKey: `clarify:${order.id}` });
    return { valid: false, personalizationId: p!.id };
  }
  await enqueue(db, { workspaceId: ws, workflowId: "order.prepare", idempotencyKey: `order:${order.id}:prepare:${p!.id}`, payload: { orderId: order.id }, concurrencyKey: `order:${order.id}`, entityType: "order", entityId: order.id, isTest: opts.isTest });
  await setOrderStatus(db, order, "preparing", "Personalization valid — preparing the book", "info");
  return { valid: true, personalizationId: p!.id };
}

export async function retentionDays(db: Db, ws: string, dataClass: (typeof schema.retentionPolicies.$inferSelect)["dataClass"]) {
  const [r] = await db.select().from(schema.retentionPolicies).where(and(eq(schema.retentionPolicies.workspaceId, ws), eq(schema.retentionPolicies.dataClass, dataClass)));
  return r?.retainDays ?? 30;
}

/** Workflow order.ingest: payload {receiptId} (webhook) or {} (poll). */
export async function handleIngest(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const { client, shopId } = await etsyFor(db, ws, ctx.isTest);
  const receiptId = ctx.job.payload.receiptId as string | undefined;
  if (receiptId) {
    const receipt = await ctx.step("fetch_receipt", () => client.getReceipt(shopId, receiptId));
    const r = await ctx.step("ingest", () => ingestReceipt(db, ws, receipt, { isTest: ctx.isTest, source: String(ctx.job.payload.source ?? "webhook:etsy") }));
    return { status: "succeeded", result: r };
  }
  // conservative poll: receipts created since the last successful sync minus 1 day of overlap
  const [conn] = await db.select().from(schema.integrationConnections).where(and(eq(schema.integrationConnections.workspaceId, ws), eq(schema.integrationConnections.provider, "etsy")));
  const since = Math.floor(((conn?.lastSyncAt?.getTime() ?? Date.now() - 7 * 86400_000) - 86400_000) / 1000);
  let offset = 0;
  let created = 0;
  for (let page = 0; page < 20; page++) {
    const res = await client.getReceipts(shopId, { minCreated: since, limit: 50, offset });
    for (const rc of res.results) {
      const r = await ingestReceipt(db, ws, rc, { isTest: ctx.isTest, source: "poll:etsy" });
      if (r.created) created++;
    }
    offset += res.results.length;
    if (res.results.length < 50 || offset >= res.count) break;
  }
  if (conn) await db.update(schema.integrationConnections).set({ lastSyncAt: new Date() }).where(eq(schema.integrationConnections.id, conn.id));
  return { status: "succeeded", result: { created } };
}

/** Records verified revenue and fees from Etsy's payment record (idempotent per receipt). */
export async function syncRevenue(db: Db, ws: string, orderId: string, isTest: boolean) {
  const order = await loadOrder(db, ws, orderId);
  const { client, shopId } = await etsyFor(db, ws, isTest);
  try {
    const pay = await client.getPaymentsByReceipt(shopId, order.etsyReceiptId);
    const p = pay.results[0];
    if (!p) return { synced: false };
    const cents = (m: { amount: number; divisor: number }) => Math.round((m.amount / m.divisor) * 100);
    const ref = `receipt:${order.etsyReceiptId}`;
    await db.insert(schema.costLedger).values({ workspaceId: ws, kind: "revenue", scope: "sales", amountCents: cents(p.amount_gross), status: "verified", source: isTest ? "etsy_sandbox" : "etsy_payment", externalRef: ref, orderId, isTest, notes: isTest ? "SANDBOX — not real money" : null }).onConflictDoNothing();
    await db.insert(schema.costLedger).values({ workspaceId: ws, kind: "platform_fee", scope: "sales", amountCents: -cents(p.amount_fees), status: "verified", source: isTest ? "etsy_sandbox" : "etsy_payment", externalRef: ref, orderId, isTest }).onConflictDoNothing();
    return { synced: true };
  } catch (err) {
    await timeline(db, { workspaceId: ws, entityType: "order", entityId: orderId, status: "revenue_pending", message: `Payment record not available yet: ${(err as Error).message}`, level: "warning" });
    return { synced: false };
  }
}

// ------------------------------------------------------------------ prepare
export async function handlePrepare(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const order = await loadOrder(db, ws, ctx.job.payload.orderId as string);
  if (["canceled", "refunded"].includes(order.status)) return { status: "succeeded", result: { skipped: order.status } };
  if (!order.personalizationId || !order.templateId) throw new BlockedError("Order has no valid personalization/template.");
  const [template] = await db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, order.templateId));
  if (!template) throw new PermanentError("Template missing");
  const bookId = await ctx.step("book", async () => {
    const [existing] = await db.select().from(schema.books).where(eq(schema.books.orderId, order.id));
    if (existing) {
      if (existing.personalizationId !== order.personalizationId) {
        await db.update(schema.books).set({ personalizationId: order.personalizationId }).where(eq(schema.books.id, existing.id));
      }
      return existing.id;
    }
    const [b] = await db.insert(schema.books).values({ workspaceId: ws, templateId: template.id, orderId: order.id, personalizationId: order.personalizationId, kind: "order", isSample: order.isSample }).onConflictDoNothing().returning();
    if (b) return b.id;
    const [again] = await db.select().from(schema.books).where(eq(schema.books.orderId, order.id));
    return again!.id;
  });

  let gen;
  try {
    gen = await generateBook(ctx, { bookId, approvalId: (ctx.job.payload.approvalId as string) ?? null, workflowId: "order.prepare", orderId: order.id });
  } catch (err) {
    if (err instanceof BlockedError && err.code === "qa_failed") await setOrderStatus(db, order, "qa_failed", err.message, "error");
    throw err;
  }
  if (isOutcome(gen)) return gen;
  if (!gen.preflight?.passed) {
    await setOrderStatus(db, order, "failed", "Preflight failed — see the book's preflight report.", "error");
    throw new BlockedError("Preflight failed; production is blocked.");
  }
  const productionOk = gen.preflight.productionReady || (ctx.isTest && gen.preflight.passed && gen.preflight.checks.find((c) => c.id === "placeholders")?.status === "pass");
  if (!productionOk) {
    await setOrderStatus(db, order, "failed", "Book renders correctly, but the selected printer product can't accept it through the API (see preflight). Use the manual print-file package.", "warning");
    throw new BlockedError("Printer product not production-ready for API submission (spec unconfirmed or no per-page placeholders).");
  }

  // margin with the best cost information available
  const prefs = await getPreferences(db, ws);
  const { product } = await specForTemplate(db, template);
  const sandbox = ctx.isTest || prefs.testMode;
  const productCents = product?.productCostCents ?? (sandbox ? 1250 : null);
  const shipCents = (product?.shipping?.firstItemCents as number | undefined) ?? (sandbox ? 499 : null);
  const margin = calculateMargin({
    priceCents: order.grandTotalCents ?? prefs.parsed.pricing.listPriceCents,
    buyerShippingCents: 0,
    productCost: { cents: productCents ?? 0, basis: product?.source === "live" ? "live_catalog" : sandbox ? "sandbox" : "estimate" },
    shippingCost: { cents: shipCents ?? 0, basis: product?.source === "live" ? "live_catalog" : sandbox ? "sandbox" : "estimate" },
    aiCost: { cents: gen.aiCostCents, basis: "estimate" },
    pricing: prefs.parsed.pricing,
  });
  const expected = (productCents ?? 0) + (shipCents ?? 0);
  const qaFull = gen.qa.fullyPassed && !gen.preflight.checks.some((c) => c.status === "warn" && c.id !== "spec_confirmed");
  const d = await evaluateAction(db, { workspaceId: ws, workflowId: "order.submit_production", action: "printify.create_order", qaPassed: qaFull });
  const { account } = await printifyFor(db, ws, ctx.isTest);
  const payload = { orderId: order.id, bookId, version: gen.version };
  if (d.decision === "execute") {
    await enqueue(db, { workspaceId: ws, workflowId: "order.submit_production", idempotencyKey: `order:${order.id}:submit:auto:v${gen.version}`, payload: { ...payload, autoDecision: d.reason }, concurrencyKey: `printify:${ws}`, entityType: "order", entityId: order.id, isTest: ctx.isTest });
    await setOrderStatus(db, order, "submitting", `Auto mode: ${d.reason}`);
    return { status: "succeeded", result: { bookId, auto: true } };
  }
  if (d.decision === "paused" || d.decision === "draft_only") {
    await setOrderStatus(db, order, "awaiting_production_approval", `Book ready; production not requested: ${d.reason}`, "warning");
    return { status: "blocked", reason: d.reason };
  }
  const appr = await requestApproval(db, {
    workspaceId: ws,
    workflowId: "order.submit_production",
    action: "printify.create_order",
    title: `Create print order for Etsy receipt ${order.etsyReceiptId}`,
    summary: `Personalized "${(await db.select().from(schema.books).where(eq(schema.books.id, bookId)))[0]?.title}" passed QA (${gen.qa.warnings.length} warnings) and preflight. Margin ${margin.marginPct}% (${fmt(margin.netCents)} net).`,
    whatHappensNext: "Page files are uploaded and a Printify order is created but NOT sent to production. You'll approve the actual charge separately.",
    affectedAccount: account,
    expectedCostCents: expected,
    costIsEstimate: true,
    preview: { bookId, version: gen.version, margin, pages: gen.preflight.checks.length },
    qa: { story: gen.qa, preflight: gen.preflight },
    entityType: "order",
    entityId: order.id,
    jobId: ctx.job.id,
    continuationWorkflowId: "order.submit_production",
    continuationPayload: payload,
    dedupeKey: `order:${order.id}:create:v${gen.version}`,
    isTest: ctx.isTest,
  });
  await setOrderStatus(db, order, "awaiting_production_approval", "Book ready — waiting for your production approval", "warning");
  return { status: "waiting_approval", approvalId: appr.id, result: { bookId } };
}

// ------------------------------------------------------------------ submit to Printify
export async function handleSubmitProduction(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const p = ctx.job.payload as { orderId: string; bookId: string; version: number; approvalId?: string };
  const order = await loadOrder(db, ws, p.orderId);
  if (order.printifyOrderId) return { status: "succeeded", result: { printifyOrderId: order.printifyOrderId, alreadySubmitted: true } };
  if (["canceled", "refunded"].includes(order.status)) throw new PermanentError(`Order is ${order.status}; not submitting.`);
  const d = await evaluateAction(db, { workspaceId: ws, workflowId: "order.submit_production", action: "printify.create_order", approvedApprovalId: p.approvalId ?? null, qaPassed: true });
  if (d.decision !== "execute") throw new BlockedError(`Not executed: ${d.reason}`);

  const [book] = await db.select().from(schema.books).where(eq(schema.books.id, p.bookId));
  const [template] = await db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.id, order.templateId!));
  if (!book || !template) throw new PermanentError("Book/template missing");
  const [version] = await db.select().from(schema.bookVersions).where(and(eq(schema.bookVersions.bookId, book.id), eq(schema.bookVersions.version, p.version)));
  const pre = version?.preflightReport as { passed?: boolean } | null;
  if (!version || !pre?.passed) throw new PermanentError("Preflight report missing or failed; refusing to submit.");
  const { spec, product } = await specForTemplate(db, template);
  const prefs = await getPreferences(db, ws);
  const { client, shopId } = await printifyFor(db, ws, ctx.isTest);
  const sandbox = client.mode === "sandbox";

  // address
  const addr = JSON.parse(decOpt(order.shippingAddressEnc) ?? "{}") as Record<string, string | null>;
  const [firstName, ...rest] = String(addr.name ?? "").split(" ");
  if (!addr.first_line || !addr.city || !addr.zip || !addr.country_iso || !firstName) {
    await setOrderStatus(db, order, "failed", "Recipient address incomplete — production blocked.", "error");
    throw new PermanentError("Recipient address incomplete.");
  }

  // budget reservation (hard cap) before spending
  const estimate = (product?.productCostCents ?? (sandbox ? 1250 : 0)) + (((product?.shipping?.firstItemCents as number) ?? (sandbox ? 499 : 0)) || 0);
  if (!sandbox && estimate === 0) throw new BlockedError("Unknown production cost: enter the product cost for this printer product (Integrations → Printer product) so the budget cap can be enforced.");
  await ctx.step("budget", () => reserveBudget(db, { workspaceId: ws, scope: "production", amountCents: estimate, reservationKey: `prod:${order.id}`, orderId: order.id, jobId: ctx.job.id, isTest: ctx.isTest, note: "Printify order (estimate)" }).then((r) => r.reservationId));

  // upload each print area (idempotent per file hash); a cover wrap is composed from back + front covers
  const pages = await db.select().from(schema.bookPages).where(eq(schema.bookPages.bookVersionId, version.id)).orderBy(schema.bookPages.pageNumber);
  const map = mapToPrintAreas(spec, pages);
  if (!map.ok) throw new PermanentError(map.error);
  const printAreas: Record<string, string> = {};
  for (const area of map.areas) {
    const uploaded = await ctx.step(`upload:${area.position}`, async () => {
      let assetId: string;
      if (area.wrap) {
        const [back, front] = await Promise.all(area.pageNumbers.map((n) => readAsset(db, ws, pages.find((pg) => pg.pageNumber === n)!.renderedAssetId!)));
        const wrapImg = await composeCoverWrap(back!.data, front!.data, area, spec.dpi);
        const a = await saveAsset(db, { workspaceId: ws, kind: "page_image", data: wrapImg, fileName: "cover-wrap.jpg", mime: "image/jpeg", license: { source: "rendered", license: "Rendered by Book Studio" }, bookId: book.id, bookVersion: version.version, orderId: order.id, idempotencyKey: `wrap:${book.id}:v${version.version}` });
        assetId = a.id;
      } else {
        assetId = pages.find((pg) => pg.pageNumber === area.pageNumbers[0])!.renderedAssetId!;
      }
      const { data, asset } = await readAsset(db, ws, assetId);
      const r = await withSideEffect(db, { workspaceId: ws, key: `printify:upload:${order.id}:${asset.sha256}`, provider: "printify", action: "upload_image", sandbox, jobId: ctx.job.id, reconcile: async () => null }, async () => {
        const res = await client.uploadImage({ file_name: asset.fileName, contents: data.toString("base64") });
        return { externalId: res.id, response: res };
      });
      return { id: r.externalId!, preview: (r.response as { preview_url?: string }).preview_url ?? null };
    });
    printAreas[area.position] = uploaded.preview ?? uploaded.id;
  }

  const externalId = `bookstudio-${order.id}`;
  const created = await ctx.step("create_order", async () => {
    const body = {
      external_id: externalId,
      label: `Etsy ${order.etsyReceiptId}`,
      line_items: [{ blueprint_id: product?.blueprintId ?? 990001, print_provider_id: product?.printProviderId ?? 99, variant_id: product?.variantId ?? 4242001, print_areas: printAreas, quantity: 1, external_id: `${externalId}-1` }],
      shipping_method: prefs.parsed.production.shippingMethod,
      send_shipping_notification: false,
      address_to: { first_name: firstName, last_name: rest.join(" ") || "-", country: addr.country_iso!, region: addr.state ?? "", address1: addr.first_line!, address2: addr.second_line ?? undefined, city: addr.city!, zip: addr.zip! },
    };
    // Printify rejects a second order with the same external_id (409 + existing id), so a retry after an
    // interrupted call can safely re-send and recover the existing order instead of duplicating it.
    const r = await withSideEffect(
      db,
      {
        workspaceId: ws,
        key: `printify:order:${order.id}`,
        provider: "printify",
        action: "create_order",
        sandbox,
        jobId: ctx.job.id,
        reconcile: async () => {
          const again = await client.createOrder(shopId, body);
          return { externalId: again.id, response: again };
        },
      },
      async () => {
        const res = await client.createOrder(shopId, body);
        return { externalId: res.id, response: res };
      },
    );
    await db.update(schema.orders).set({ printifyOrderId: r.externalId, printifyExternalId: externalId, updatedAt: new Date() }).where(eq(schema.orders.id, order.id));
    return { printifyOrderId: r.externalId!, duplicate: Boolean((r.response as { duplicate?: boolean }).duplicate) };
  });

  const po = await client.getOrder(shopId, created.printifyOrderId);
  const actual = po.line_items.reduce((a, li) => a + (li.cost ?? 0) + (li.shipping_cost ?? 0), 0);
  await settleReservation(db, ws, `prod:${order.id}`, { amountCents: actual || estimate, status: "pending", source: sandbox ? "printify_sandbox" : "printify_order_quote", externalRef: created.printifyOrderId });
  await db.update(schema.orders).set({ printifyStatus: po.status }).where(eq(schema.orders.id, order.id));
  if (p.approvalId) await markApprovalExecuted(db, p.approvalId, true);
  await setOrderStatus(db, order, "submitted", `Printify order ${created.printifyOrderId} created${created.duplicate ? " (recovered existing order — no duplicate)" : ""}; not yet in production`, "success");

  // next gate: send to production (the charge)
  const d2 = await evaluateAction(db, { workspaceId: ws, workflowId: "order.send_to_production", action: "printify.send_to_production", qaPassed: true });
  const payload = { orderId: order.id, printifyOrderId: created.printifyOrderId };
  if (d2.decision === "execute") {
    await enqueue(db, { workspaceId: ws, workflowId: "order.send_to_production", idempotencyKey: `order:${order.id}:send:auto`, payload, entityType: "order", entityId: order.id, isTest: ctx.isTest });
  } else {
    const { account } = await printifyFor(db, ws, ctx.isTest);
    await requestApproval(db, {
      workspaceId: ws,
      workflowId: "order.send_to_production",
      action: "printify.send_to_production",
      title: `Send Printify order to production (Etsy ${order.etsyReceiptId})`,
      summary: `Printify quoted ${fmt(actual)} (product + shipping). Sending to production charges your Printify account.`,
      whatHappensNext: "Printify starts printing and will ship directly to the buyer. Tracking is synced back to Etsy after your approval.",
      affectedAccount: account,
      expectedCostCents: actual,
      costIsEstimate: false,
      preview: { printifyOrderId: created.printifyOrderId, status: po.status },
      qa: {},
      entityType: "order",
      entityId: order.id,
      jobId: ctx.job.id,
      continuationWorkflowId: "order.send_to_production",
      continuationPayload: payload,
      dedupeKey: `order:${order.id}:send`,
      isTest: ctx.isTest,
    });
    await setOrderStatus(db, order, "awaiting_send_approval", "Waiting for approval to send to production", "warning");
  }
  return { status: "succeeded", result: { printifyOrderId: created.printifyOrderId, quotedCents: actual } };
}

// ------------------------------------------------------------------ send to production
export async function handleSendToProduction(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const p = ctx.job.payload as { orderId: string; printifyOrderId: string; approvalId?: string };
  const order = await loadOrder(db, ws, p.orderId);
  if (["in_production", "shipped", "delivered"].includes(order.status)) return { status: "succeeded", result: { already: order.status } };
  const d = await evaluateAction(db, { workspaceId: ws, workflowId: "order.send_to_production", action: "printify.send_to_production", approvedApprovalId: p.approvalId ?? null, qaPassed: true });
  if (d.decision !== "execute") throw new BlockedError(`Not executed: ${d.reason}`);
  const { client, shopId } = await printifyFor(db, ws, ctx.isTest);
  // re-check caps with the quoted amount (the reservation already counts it; ensure per-order cap holds)
  const [res] = await db.select().from(schema.costLedger).where(and(eq(schema.costLedger.workspaceId, ws), eq(schema.costLedger.reservationKey, `prod:${order.id}`)));
  if (!res) throw new PermanentError("No production budget reservation found.");
  const cap = await checkBudget(db, { workspaceId: ws, scope: "production", amountCents: 0, orderId: order.id, isTest: ctx.isTest });
  if (!cap.ok) throw new BudgetExceededError(cap.reasons.join(" "));
  await withSideEffect(
    db,
    {
      workspaceId: ws,
      key: `printify:send:${p.printifyOrderId}`,
      provider: "printify",
      action: "send_to_production",
      sandbox: client.mode === "sandbox",
      jobId: ctx.job.id,
      reconcile: async () => {
        const o = await client.getOrder(shopId, p.printifyOrderId);
        return ["sending-to-production", "in-production", "fulfilled", "partially-fulfilled"].includes(o.status) ? { externalId: o.id, response: { status: o.status } } : null;
      },
    },
    async () => ({ externalId: p.printifyOrderId, response: await client.sendToProduction(shopId, p.printifyOrderId) }),
  );
  await db.update(schema.costLedger).set({ status: "pending", notes: "Sent to production; awaiting Printify charge confirmation" }).where(eq(schema.costLedger.id, res.id));
  if (p.approvalId) await markApprovalExecuted(db, p.approvalId, true);
  await setOrderStatus(db, order, "in_production", "Sent to production at Printify", "success");
  return { status: "succeeded" };
}

// ------------------------------------------------------------------ tracking
/** Called by Printify webhooks / polling when shipments exist. Requests approval (or auto) to add tracking on Etsy. */
export async function recordShipment(db: Db, ws: string, orderId: string, shipment: { carrier: string; number: string; url?: string }, isTest: boolean) {
  const order = await loadOrder(db, ws, orderId);
  if (order.tracking.some((t) => t.number === shipment.number)) return;
  await db.update(schema.orders).set({ tracking: [...order.tracking, shipment], updatedAt: new Date() }).where(eq(schema.orders.id, order.id));
  await db.update(schema.costLedger).set({ status: "verified" }).where(and(eq(schema.costLedger.workspaceId, ws), eq(schema.costLedger.reservationKey, `prod:${order.id}`)));
  await timeline(db, { workspaceId: ws, entityType: "order", entityId: order.id, status: "shipment", message: `Printify shipped via ${shipment.carrier} (${shipment.number})`, level: "success" });
  const d = await evaluateAction(db, { workspaceId: ws, workflowId: "order.sync_tracking", action: "etsy.add_tracking", qaPassed: true });
  const payload = { orderId: order.id, carrier: shipment.carrier, number: shipment.number };
  if (d.decision === "execute") {
    await enqueue(db, { workspaceId: ws, workflowId: "order.sync_tracking", idempotencyKey: `tracking:${order.id}:${shipment.number}:auto`, payload, entityType: "order", entityId: order.id, isTest });
    return;
  }
  const { account } = await etsyFor(db, ws, isTest);
  await requestApproval(db, {
    workspaceId: ws,
    workflowId: "order.sync_tracking",
    action: "etsy.add_tracking",
    title: `Add tracking to Etsy receipt ${order.etsyReceiptId}`,
    summary: `${shipment.carrier.toUpperCase()} ${shipment.number}. Etsy emails the buyer a shipping notification.`,
    whatHappensNext: "The Etsy order is marked shipped with this tracking number.",
    affectedAccount: account,
    expectedCostCents: 0,
    costIsEstimate: false,
    preview: payload,
    qa: {},
    entityType: "order",
    entityId: order.id,
    continuationWorkflowId: "order.sync_tracking",
    continuationPayload: payload,
    dedupeKey: `tracking:${order.id}:${shipment.number}`,
    isTest,
  });
}

export async function handleSyncTracking(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const p = ctx.job.payload as { orderId?: string; carrier?: string; number?: string; approvalId?: string; poll?: boolean };
  if (!p.orderId) return { status: "succeeded" };
  const order = await loadOrder(db, ws, p.orderId);
  const d = await evaluateAction(db, { workspaceId: ws, workflowId: "order.sync_tracking", action: "etsy.add_tracking", approvedApprovalId: p.approvalId ?? null, qaPassed: true });
  if (d.decision !== "execute") throw new BlockedError(`Not executed: ${d.reason}`);
  const { client, shopId } = await etsyFor(db, ws, ctx.isTest);
  await withSideEffect(db, { workspaceId: ws, key: `etsy:tracking:${order.id}:${p.number}`, provider: "etsy", action: "createReceiptShipment", sandbox: client.mode === "sandbox", jobId: ctx.job.id }, async () => ({
    response: await client.createReceiptShipment(shopId, order.etsyReceiptId, { tracking_code: p.number!, carrier_name: p.carrier! }),
  }));
  await db.update(schema.orders).set({ etsyTrackingSyncedAt: new Date() }).where(eq(schema.orders.id, order.id));
  if (p.approvalId) await markApprovalExecuted(db, p.approvalId, true);
  await setOrderStatus(db, order, "shipped", "Tracking added to Etsy (buyer notified by Etsy)", "success");
  await scheduleOrderRetention(db, ws, order.id);
  return { status: "succeeded" };
}

/** After fulfillment: schedule deletion of child data, intermediates and order PII per retention policy. */
export async function scheduleOrderRetention(db: Db, ws: string, orderId: string) {
  const order = await loadOrder(db, ws, orderId);
  const now = Date.now();
  const childDays = await retentionDays(db, ws, "child_personalization");
  const interDays = await retentionDays(db, ws, "generated_intermediates");
  const piiDays = await retentionDays(db, ws, "order_pii");
  if (order.personalizationId) await db.update(schema.personalizations).set({ deleteAfter: new Date(now + childDays * 86400_000) }).where(eq(schema.personalizations.id, order.personalizationId));
  await db.update(schema.assets).set({ deleteAfter: new Date(now + interDays * 86400_000) }).where(and(eq(schema.assets.workspaceId, ws), eq(schema.assets.orderId, order.id)));
  await db.update(schema.orders).set({ piiDeleteAfter: new Date(now + piiDays * 86400_000) }).where(eq(schema.orders.id, order.id));
  await timeline(db, { workspaceId: ws, entityType: "order", entityId: order.id, status: "retention_scheduled", message: `Child data deleted in ${childDays} d, generated files in ${interDays} d, address in ${piiDays} d` });
}

/** Cancel/refund handling: cancels at Printify only if not yet in production; stops pipeline. */
export async function cancelOrder(db: Db, ws: string, orderId: string, actor: string, reason: "canceled" | "refunded") {
  const order = await loadOrder(db, ws, orderId);
  if (order.printifyOrderId && !["in_production", "shipped", "delivered"].includes(order.status)) {
    const { client, shopId } = await printifyFor(db, ws, order.isTest);
    await withSideEffect(db, { workspaceId: ws, key: `printify:cancel:${order.printifyOrderId}`, provider: "printify", action: "cancel_order", sandbox: client.mode === "sandbox" }, async () => ({ response: await client.cancelOrder(shopId, order.printifyOrderId!) }));
    await db.update(schema.costLedger).set({ status: "released" }).where(and(eq(schema.costLedger.workspaceId, ws), eq(schema.costLedger.reservationKey, `prod:${order.id}`)));
  } else if (["in_production", "shipped"].includes(order.status)) {
    await notify(db, { workspaceId: ws, level: "warning", kind: "cancel_in_production", title: "Order already in production", body: "Printify can't cancel printed orders via the API. Contact Printify support or request a refund/reprint there.", href: `/workspace/orders/${order.id}`, dedupeKey: `cancelprod:${order.id}` });
  }
  await db.update(schema.approvals).set({ status: "expired" }).where(and(eq(schema.approvals.workspaceId, ws), eq(schema.approvals.entityId, order.id), eq(schema.approvals.status, "pending")));
  await setOrderStatus(db, order, reason, `Order ${reason} by ${actor}`, "warning");
  await audit(db, { workspaceId: ws, actor, action: `order.${reason}`, entityType: "order", entityId: order.id });
  await scheduleOrderRetention(db, ws, order.id);
}
