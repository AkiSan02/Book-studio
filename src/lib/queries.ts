import "./server-guard";
import { and, desc, eq } from "drizzle-orm";
import { getDb, schema } from "./db/client";
import { requireUser } from "./auth";
import { parseSettings } from "./settings";

/** Common page context: signed-in user, db, preferences. */
export async function pageCtx(min: "viewer" | "operator" | "admin" | "owner" = "viewer") {
  const u = await requireUser(min);
  const db = await getDb();
  const [prefs] = await db.select().from(schema.preferences).where(eq(schema.preferences.workspaceId, u.workspaceId));
  return { u, db, prefs: prefs!, settings: parseSettings(prefs?.settings), tz: prefs?.timezone ?? "UTC", ws: u.workspaceId };
}

export async function timelineFor(entityType: string, entityId: string, ws: string, limit = 50) {
  const db = await getDb();
  return db
    .select()
    .from(schema.timelineEvents)
    .where(and(eq(schema.timelineEvents.workspaceId, ws), eq(schema.timelineEvents.entityType, entityType), eq(schema.timelineEvents.entityId, entityId)))
    .orderBy(desc(schema.timelineEvents.at))
    .limit(limit);
}
