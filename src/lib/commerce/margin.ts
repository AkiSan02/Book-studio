import type { Settings } from "../settings";

export type Basis = "actual" | "live_catalog" | "sandbox" | "sample" | "assumption" | "estimate";

export interface MarginLine {
  label: string;
  amountCents: number; // positive = income, negative = cost
  basis: Basis;
  note?: string;
}

export interface MarginResult {
  lines: MarginLine[];
  revenueCents: number;
  costsCents: number;
  netCents: number;
  marginPct: number;
  meetsTarget: boolean;
  minPriceForTargetCents: number | null;
  assumptionsUsed: string[];
}

export interface MarginInput {
  priceCents: number;
  buyerShippingCents: number;
  productCost: { cents: number; basis: Basis };
  shippingCost: { cents: number; basis: Basis };
  aiCost?: { cents: number; basis: Basis };
  /** Actual Etsy fees from getShopPaymentByReceiptId, when known. */
  actualEtsyFeesCents?: number | null;
  pricing: Settings["pricing"];
}

export function etsyFeesAssumed(gross: number, p: Settings["pricing"]) {
  const transaction = Math.round((gross * p.etsyTransactionFeePct) / 100);
  const payment = Math.round((gross * p.etsyPaymentFeePct) / 100) + p.etsyPaymentFixedCents;
  const offsite = Math.round((gross * p.offsiteAdsFeePct) / 100);
  return { listing: p.etsyListingFeeCents, transaction, payment, offsite };
}

function core(i: MarginInput) {
  const p = i.pricing;
  const discount = Math.round((i.priceCents * p.discountPct) / 100);
  const revenue = i.priceCents - discount + i.buyerShippingCents;
  const f = etsyFeesAssumed(revenue, p);
  const fees = i.actualEtsyFeesCents ?? f.listing + f.transaction + f.payment + f.offsite;
  const costs = fees + i.productCost.cents + i.shippingCost.cents + (i.aiCost?.cents ?? 0);
  const net = revenue - costs;
  return { discount, revenue, fees: f, costs, net, marginPct: revenue > 0 ? Math.round((net / revenue) * 1000) / 10 : 0 };
}

export function calculateMargin(i: MarginInput): MarginResult {
  const p = i.pricing;
  const c = core(i);
  const lines: MarginLine[] = [{ label: "Item price", amountCents: i.priceCents, basis: "assumption", note: "Your list price" }];
  if (c.discount) lines.push({ label: `Discount (${p.discountPct}%)`, amountCents: -c.discount, basis: "assumption" });
  if (i.buyerShippingCents) lines.push({ label: "Shipping charged to buyer", amountCents: i.buyerShippingCents, basis: "assumption" });
  const assumptions: string[] = [];
  if (i.actualEtsyFeesCents != null) {
    lines.push({ label: "Etsy fees (from Etsy payment record)", amountCents: -i.actualEtsyFeesCents, basis: "actual" });
  } else {
    lines.push({ label: "Etsy listing fee", amountCents: -c.fees.listing, basis: "assumption", note: "Configured in Settings → Pricing" });
    lines.push({ label: `Etsy transaction fee (${p.etsyTransactionFeePct}%)`, amountCents: -c.fees.transaction, basis: "assumption" });
    lines.push({ label: `Payment processing (${p.etsyPaymentFeePct}% + ${(p.etsyPaymentFixedCents / 100).toFixed(2)})`, amountCents: -c.fees.payment, basis: "assumption" });
    if (c.fees.offsite) lines.push({ label: `Offsite ads (${p.offsiteAdsFeePct}%)`, amountCents: -c.fees.offsite, basis: "assumption" });
    assumptions.push("Etsy fee rates are your configured assumptions. Verify them in Shop Manager → Finances; actual fees replace them once an order's payment is synced.");
  }
  lines.push({ label: "Printed book (production)", amountCents: -i.productCost.cents, basis: i.productCost.basis });
  lines.push({ label: "Production shipping", amountCents: -i.shippingCost.cents, basis: i.shippingCost.basis });
  if (i.aiCost && i.aiCost.cents) lines.push({ label: "AI generation", amountCents: -i.aiCost.cents, basis: i.aiCost.basis });
  if ([i.productCost.basis, i.shippingCost.basis].includes("sample")) assumptions.push("SAMPLE costs are mock values, not real Printify prices.");
  if ([i.productCost.basis, i.shippingCost.basis].includes("sandbox")) assumptions.push("Sandbox costs come from the mock printer, not your Printify account.");

  let minPrice: number | null = null;
  for (let price = 100; price <= 100000; price += 50) {
    const r = core({ ...i, priceCents: price });
    if (r.marginPct >= p.targetMarginPct && r.net >= p.minProfitCents) {
      minPrice = price;
      break;
    }
  }
  return {
    lines,
    revenueCents: c.revenue,
    costsCents: c.costs,
    netCents: c.net,
    marginPct: c.marginPct,
    meetsTarget: c.marginPct >= p.targetMarginPct && c.net >= p.minProfitCents,
    minPriceForTargetCents: minPrice,
    assumptionsUsed: assumptions,
  };
}

export const fmt = (cents: number, currency = "USD") => new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
