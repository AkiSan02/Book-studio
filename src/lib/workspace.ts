import "./server-guard";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "./db/client";
import { hashPassword } from "./security/crypto";
import { ensureDefinitions } from "./automation/gate";
import { DEFAULT_BUDGETS, DEFAULT_RETENTION } from "./settings";
import { audit } from "./audit";
import { SAMPLE_SPEC, storyPagesForSpec } from "./workflows/spec";
import { SANDBOX_BLUEPRINT_ID, SANDBOX_PRODUCT_COST_CENTS, SANDBOX_PROVIDER_ID, SANDBOX_SHIPPING_CENTS, SANDBOX_VARIANT_ID } from "./providers/sandbox";
import { scoreOpportunity } from "./workflows/research";

export async function createWorkspace(db: Db, opts: { name: string; ownerEmail: string; ownerPassword: string; ownerName?: string }) {
  const email = opts.ownerEmail.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email");
  if (opts.ownerPassword.length < 12) throw new Error("Password must be at least 12 characters");
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [user] = await t.insert(schema.users).values({ email, name: opts.ownerName ?? "", passwordHash: hashPassword(opts.ownerPassword) }).returning();
    const [ws] = await t.insert(schema.workspaces).values({ name: opts.name }).returning();
    await t.insert(schema.memberships).values({ workspaceId: ws!.id, userId: user!.id, role: "owner" });
    await t.insert(schema.preferences).values({ workspaceId: ws!.id, appName: opts.name });
    await initWorkspaceDefaults(t, ws!.id);
    await audit(t, { workspaceId: ws!.id, actor: user!.id, action: "workspace.created" });
    return { user: user!, workspace: ws! };
  });
}

export async function initWorkspaceDefaults(db: Db, workspaceId: string) {
  for (const r of DEFAULT_RETENTION) await db.insert(schema.retentionPolicies).values({ workspaceId, ...r }).onConflictDoNothing();
  for (const b of DEFAULT_BUDGETS) await db.insert(schema.budgets).values({ workspaceId, ...b }).onConflictDoNothing();
  await ensureDefinitions(db, workspaceId);
  for (const provider of ["etsy", "printify", "anthropic", "openai", "gemini", "storage"] as const) {
    await db.insert(schema.integrationConnections).values({ workspaceId, provider, status: "not_connected", mode: "sandbox" }).onConflictDoNothing();
  }
}

/** Creates the sandbox printer product + SAMPLE data so the app is explorable without credentials. */
export async function ensureSandboxPrinterProduct(db: Db, workspaceId: string) {
  const [existing] = await db.select().from(schema.printerProducts).where(and(eq(schema.printerProducts.workspaceId, workspaceId), eq(schema.printerProducts.source, "sandbox")));
  if (existing) return existing;
  const [p] = await db
    .insert(schema.printerProducts)
    .values({
      workspaceId,
      provider: "printify",
      blueprintId: SANDBOX_BLUEPRINT_ID,
      printProviderId: SANDBOX_PROVIDER_ID,
      variantId: SANDBOX_VARIANT_ID,
      title: "SAMPLE Square Hardcover Storybook (sandbox printer)",
      printProviderTitle: "SAMPLE Print Provider",
      spec: SAMPLE_SPEC,
      productCostCents: SANDBOX_PRODUCT_COST_CENTS,
      shipping: { firstItemCents: SANDBOX_SHIPPING_CENTS, basis: "sandbox" },
      source: "sandbox",
      isSample: true,
    })
    .returning();
  return p!;
}

export async function seedSampleData(db: Db, workspaceId: string) {
  const printer = await ensureSandboxPrinterProduct(db, workspaceId);
  const [has] = await db.select().from(schema.bookTemplates).where(and(eq(schema.bookTemplates.workspaceId, workspaceId), eq(schema.bookTemplates.isSample, true)));
  if (has) return;
  const storyPages = storyPagesForSpec(SAMPLE_SPEC);
  await db.insert(schema.bookTemplates).values([
    { workspaceId, name: "SAMPLE — Kingdom in the Clouds", theme: "fairy_tale", pageCount: storyPages, printerProductId: printer.id, storyProvider: "template", illustrationProvider: "sample", isSample: true },
    { workspaceId, name: "SAMPLE — Goodnight, Sleep Tight", theme: "bedtime", pageCount: storyPages, printerProductId: printer.id, storyProvider: "template", illustrationProvider: "sample", isSample: true },
  ]);
  const now = new Date().toISOString();
  const s = (value: number | boolean | string, provenance: "public" | "estimate", source: string) => ({ value, provenance, source, retrievedAt: now });
  await db.insert(schema.researchItems).values([
    { workspaceId, kind: "listing", title: "SAMPLE: Personalized princess storybook (example row)", source: "sample", externalId: "sample-1", signals: { price: s(34.99, "public", "SAMPLE"), favorites: s(120, "public", "SAMPLE"), personalizable: s(true, "public", "SAMPLE"), estMonthlySales: s(40, "estimate", "SAMPLE third-party estimate") }, tags: ["q:personalized princess book"], isSample: true, notes: "SAMPLE DATA — not real Etsy data" },
    { workspaceId, kind: "listing", title: "SAMPLE: Baby's first Christmas name book (example row)", source: "sample", externalId: "sample-2", signals: { price: s(29.5, "public", "SAMPLE"), favorites: s(310, "public", "SAMPLE"), personalizable: s(true, "public", "SAMPLE") }, tags: ["q:first christmas book"], isSample: true, notes: "SAMPLE DATA — not real Etsy data" },
  ]);
  const sc = scoreOpportunity({ demand: 7, competition: 4, margin: 6, seasonality: 7, personalizationComplexity: 8, originalWork: 6 });
  await db.insert(schema.opportunities).values({ workspaceId, title: "SAMPLE: Cloud-kingdom kindness book", concept: "Fairy-tale adventure where kindness is the magic", differentiatedAngle: "Pronunciation-friendly dedication page; sibling edition later", criteria: sc.criteria, totalScore: sc.total, isSample: true });
}
