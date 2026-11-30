import "../server-guard";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "../db/client";
import { configuredProviders } from "../config/env";
import { getEtsyAccessToken, LiveEtsyClient, type EtsyClient } from "./etsy";
import { LivePrintifyClient, type PrintifyClient } from "./printify";
import { SANDBOX_PRINTIFY_SHOP_ID, SANDBOX_SHOP_ID, SandboxEtsyClient, SandboxPrintifyClient } from "./sandbox";
import { PermanentError } from "../errors";

export async function getConnection(db: Db, workspaceId: string, provider: (typeof schema.integrationConnections.$inferSelect)["provider"]) {
  const [c] = await db.select().from(schema.integrationConnections).where(and(eq(schema.integrationConnections.workspaceId, workspaceId), eq(schema.integrationConnections.provider, provider)));
  return c ?? null;
}

async function isSandbox(db: Db, workspaceId: string, isTest: boolean, provider: "etsy" | "printify") {
  if (isTest) return true;
  const [prefs] = await db.select().from(schema.preferences).where(eq(schema.preferences.workspaceId, workspaceId));
  if (!prefs || prefs.testMode) return true;
  const conn = await getConnection(db, workspaceId, provider);
  return !conn || conn.mode !== "live";
}

/** Test mode, test jobs, or a non-live connection always get the sandbox adapter. */
export async function etsyFor(db: Db, workspaceId: string, isTest: boolean): Promise<{ client: EtsyClient; shopId: string; account: string }> {
  if (await isSandbox(db, workspaceId, isTest, "etsy")) return { client: new SandboxEtsyClient(db, workspaceId), shopId: SANDBOX_SHOP_ID, account: "Etsy SANDBOX shop (no real changes)" };
  const conn = await getConnection(db, workspaceId, "etsy");
  if (!configuredProviders().etsy) throw new PermanentError("Etsy app credentials missing in environment.");
  if (!conn?.externalShopId) throw new PermanentError("Etsy shop not selected. Finish Integrations → Etsy setup.");
  return { client: new LiveEtsyClient(() => getEtsyAccessToken(db, workspaceId)), shopId: conn.externalShopId, account: `Etsy shop ${conn.displayName ?? conn.externalShopId} (LIVE)` };
}

export async function printifyFor(db: Db, workspaceId: string, isTest: boolean): Promise<{ client: PrintifyClient; shopId: string; account: string }> {
  if (await isSandbox(db, workspaceId, isTest, "printify")) return { client: new SandboxPrintifyClient(db, workspaceId), shopId: SANDBOX_PRINTIFY_SHOP_ID, account: "Printify SANDBOX (no real orders or charges)" };
  const conn = await getConnection(db, workspaceId, "printify");
  if (!configuredProviders().printify) throw new PermanentError("PRINTIFY_API_TOKEN missing in environment.");
  if (!conn?.externalShopId) throw new PermanentError("Printify store not selected. Finish Integrations → Printify setup.");
  if (conn.config.salesChannel === "etsy") throw new PermanentError("The selected Printify store is connected to Etsy; Printify would import the same order a second time. Select an API store instead.");
  return { client: new LivePrintifyClient(), shopId: conn.externalShopId, account: `Printify store ${conn.displayName ?? conn.externalShopId} (LIVE — charges your Printify balance)` };
}
