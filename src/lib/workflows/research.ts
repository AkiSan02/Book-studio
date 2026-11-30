import "../server-guard";
import { schema, type Db } from "../db/client";
import type { JobContext, JobOutcome } from "../jobs/queue";
import { etsyFor } from "../providers/connections";
import type { Signal } from "../db/schema";
import { cleanText } from "../security/validate";
import { sql } from "drizzle-orm";

export const DEFAULT_WEIGHTS = { demand: 3, competition: 2, margin: 3, seasonality: 1, personalizationComplexity: 1, originalWork: 1 } as const;
export type CriteriaKey = keyof typeof DEFAULT_WEIGHTS;
export const CRITERIA_LABELS: Record<CriteriaKey, string> = {
  demand: "Evidence of demand (higher = stronger)",
  competition: "Competition (higher = LESS crowded)",
  margin: "Margin after product, shipping & fees",
  seasonality: "Seasonality (higher = sells year-round)",
  personalizationComplexity: "Personalization complexity (higher = simpler)",
  originalWork: "Original work required (higher = less work)",
};

/** Weighted 0–100 score. Each criterion is scored 0–10 by you (or suggested from evidence). */
export function scoreOpportunity(criteria: Partial<Record<CriteriaKey, number>>, weights: Record<CriteriaKey, number> = { ...DEFAULT_WEIGHTS }) {
  let total = 0;
  let wsum = 0;
  const out: Record<string, { score: number; weight: number }> = {};
  for (const k of Object.keys(weights) as CriteriaKey[]) {
    const s = Math.max(0, Math.min(10, Number(criteria[k] ?? 5)));
    const w = Math.max(0, weights[k]);
    out[k] = { score: s, weight: w };
    total += s * w;
    wsum += w;
  }
  return { criteria: out, total: wsum ? Math.round((total / wsum) * 100) / 10 : 0 };
}

const ANGLES = [
  "Sibling edition: two names, one shared adventure",
  "Pronunciation-friendly: dedication page includes how to say the child's name",
  "Bilingual edition (English + a second language you can proofread)",
  "Grandparent gift edition with a personal message page from the giver",
  "Calm bedtime variant with a breathing/wind-down rhythm",
  "Inclusive casting: buyer chooses the character's look from a small, respectful set (optional)",
  "Keepsake ending page for handwritten notes and the date of gifting",
];

/** Suggests differentiated angles that avoid copying anything (based on our own themes and gaps). */
export function suggestAngles(researchTitles: string[]): string[] {
  const text = researchTitles.join(" ").toLowerCase();
  return ANGLES.filter((a) => !text.includes(a.split(":")[0]!.toLowerCase().split(" ")[0]!)).slice(0, 4);
}

export async function handleResearchSearch(ctx: JobContext): Promise<JobOutcome> {
  const { db, workspaceId: ws } = ctx;
  const p = ctx.job.payload as { keywords: string; minPrice?: number; maxPrice?: number };
  const { client } = await etsyFor(db, ws, ctx.isTest);
  const res = await ctx.step("search", () => client.searchActiveListings({ keywords: cleanText(p.keywords, 100), limit: 25, minPrice: p.minPrice, maxPrice: p.maxPrice }));
  const now = new Date().toISOString();
  const source = client.mode === "sandbox" ? "etsy_sandbox" : "etsy_api:findAllListingsActive";
  let n = 0;
  for (const l of res.results) {
    const sig: Record<string, Signal> = {};
    if (l.price) sig.price = { value: Math.round((l.price.amount / l.price.divisor) * 100) / 100, provenance: "public", source, retrievedAt: now };
    if (l.num_favorers != null) sig.favorites = { value: l.num_favorers, provenance: "public", source, retrievedAt: now };
    if (l.is_personalizable != null) sig.personalizable = { value: l.is_personalizable, provenance: "public", source, retrievedAt: now };
    if (l.listing_type) sig.listingType = { value: l.listing_type, provenance: "public", source, retrievedAt: now };
    const created = l.original_creation_timestamp ?? l.creation_timestamp;
    if (created) sig.listingAgeDays = { value: Math.round((Date.now() / 1000 - created) / 86400), provenance: "public", source, retrievedAt: now };
    await db
      .insert(schema.researchItems)
      .values({
        workspaceId: ws,
        kind: "listing",
        title: cleanText(l.title, 300),
        url: l.url ?? null,
        externalId: String(l.listing_id),
        source: client.mode === "sandbox" ? "sample" : "etsy_api",
        signals: sig,
        referenceText: l.description ? cleanText(l.description, 5000) : null,
        tags: [...(l.tags ?? []).slice(0, 13), `q:${cleanText(p.keywords, 40)}`],
        isSample: client.mode === "sandbox",
      })
      .onConflictDoUpdate({ target: [schema.researchItems.workspaceId, schema.researchItems.source, schema.researchItems.externalId], set: { signals: sig, retrievedAt: new Date(), title: cleanText(l.title, 300) } });
    n++;
  }
  return { status: "succeeded", result: { stored: n, sandbox: client.mode === "sandbox" } };
}

/**
 * CSV import for data exported from third-party research tools (only if their terms allow export).
 * Columns: title,url,price,favorites,reviews,listing_age_days,personalized,type,est_monthly_sales,est_monthly_revenue,tool
 * est_* columns are stored as ESTIMATES and never shown as verified Etsy data.
 */
export async function importResearchCsv(db: Db, ws: string, csv: string) {
  const rows = parseCsv(csv);
  if (rows.length < 2) throw new Error("CSV needs a header row and at least one data row");
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const col = (r: string[], name: string) => {
    const i = header.indexOf(name);
    return i >= 0 ? (r[i] ?? "").trim() : "";
  };
  let n = 0;
  const now = new Date().toISOString();
  for (const r of rows.slice(1, 1001)) {
    const title = cleanText(col(r, "title"), 300);
    if (!title) continue;
    const tool = cleanText(col(r, "tool"), 60) || "third-party tool";
    const url = col(r, "url");
    const safeUrl = /^https:\/\/(www\.)?etsy\.com\//.test(url) ? url.slice(0, 500) : null;
    const sig: Record<string, Signal> = {};
    const num = (v: string) => (v === "" || isNaN(Number(v)) ? null : Number(v));
    const add = (k: string, v: string, prov: Signal["provenance"], src: string) => {
      const x = num(v);
      if (x != null) sig[k] = { value: x, provenance: prov, source: src, retrievedAt: now };
    };
    add("price", col(r, "price"), "public", `manual (copied from listing)`);
    add("favorites", col(r, "favorites"), "public", "manual (copied from listing)");
    add("reviews", col(r, "reviews"), "public", "manual (copied from shop)");
    add("listingAgeDays", col(r, "listing_age_days"), "public", "manual");
    add("estMonthlySales", col(r, "est_monthly_sales"), "estimate", `${tool} estimate`);
    add("estMonthlyRevenue", col(r, "est_monthly_revenue"), "estimate", `${tool} estimate`);
    const pers = col(r, "personalized").toLowerCase();
    if (pers) sig.personalizable = { value: ["yes", "true", "1", "y"].includes(pers), provenance: "public", source: "manual", retrievedAt: now };
    const type = col(r, "type");
    if (type) sig.listingType = { value: cleanText(type, 20), provenance: "public", source: "manual", retrievedAt: now };
    await db.insert(schema.researchItems).values({ workspaceId: ws, kind: "listing", title, url: safeUrl, source: "csv_import", signals: sig, notes: `Imported from ${tool}` });
    n++;
  }
  return n;
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cur);
      cur = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = "";
    } else cur += c;
  }
  if (cur !== "" || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/** Aggregate evidence for a keyword (only from public/measured signals; estimates reported separately). */
export async function keywordSummary(db: Db, ws: string, keyword: string) {
  const rows = await db.execute(sql`
    SELECT COUNT(*)::int AS n,
      AVG((signals->'price'->>'value')::numeric) AS avg_price,
      PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY (signals->'price'->>'value')::numeric) AS median_price,
      AVG((signals->'favorites'->>'value')::numeric) AS avg_favorites,
      AVG(CASE WHEN (signals->'personalizable'->>'value') = 'true' THEN 1 ELSE 0 END) AS share_personalizable
    FROM research_items WHERE workspace_id = ${ws} AND tags ? ${"q:" + keyword}`);
  return (rows as unknown as { rows: Record<string, unknown>[] }).rows[0];
}
