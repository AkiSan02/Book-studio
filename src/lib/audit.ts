import { schema, type Db } from "./db/client";
import { redact } from "./security/redact";
import { sql } from "drizzle-orm";

export async function audit(
  db: Db,
  e: { workspaceId: string | null; actor: string; action: string; entityType?: string; entityId?: string; data?: Record<string, unknown>; ip?: string | null },
) {
  await db.insert(schema.auditEvents).values({
    workspaceId: e.workspaceId,
    actor: e.actor,
    action: e.action,
    entityType: e.entityType,
    entityId: e.entityId,
    data: redact(e.data ?? {}),
    ip: e.ip ?? null,
  });
}

export async function timeline(
  db: Db,
  e: { workspaceId: string; entityType: string; entityId: string; status: string; message: string; level?: "info" | "success" | "warning" | "error"; data?: Record<string, unknown> },
) {
  await db.insert(schema.timelineEvents).values({ ...e, data: redact(e.data ?? {}) });
}

export async function notify(
  db: Db,
  n: { workspaceId: string; level: "info" | "warning" | "error"; kind: string; title: string; body?: string; href?: string; dedupeKey?: string },
) {
  await db
    .insert(schema.notifications)
    .values({ ...n, body: n.body ?? "" })
    .onConflictDoUpdate({
      target: [schema.notifications.workspaceId, schema.notifications.dedupeKey],
      set: { readAt: null, body: n.body ?? "", title: n.title, createdAt: sql`now()` },
    });
}

export async function recordProviderError(
  db: Db,
  e: { workspaceId: string; provider: string; operation: string; statusCode?: number; code?: string; message: string; retryable: boolean; jobId?: string },
) {
  await db.insert(schema.providerErrors).values({ ...e, message: redact(e.message).slice(0, 2000) });
}
