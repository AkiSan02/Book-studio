import "./server-guard";
import crypto from "node:crypto";
import sharp from "sharp";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "./db/client";
import { storage } from "./storage";
import { decryptBuffer, encryptBuffer, sha256 } from "./security/crypto";
import { safeFileName } from "./security/validate";
import type { LicenseInfo } from "./db/schema";

export type Asset = typeof schema.assets.$inferSelect;
type Kind = Asset["kind"];

export interface SaveAssetInput {
  workspaceId: string;
  kind: Kind;
  data: Buffer;
  fileName: string;
  mime: string;
  license: LicenseInfo;
  sensitive?: boolean;
  bookId?: string;
  bookVersion?: number;
  pageNumber?: number;
  orderId?: string;
  parentAssetId?: string;
  version?: number;
  /** Same key => same asset; retries never create duplicate files. */
  idempotencyKey?: string;
  deleteAfter?: Date | null;
  sourceWidthPx?: number;
  sourceHeightPx?: number;
  isSample?: boolean;
}

export async function saveAsset(db: Db, input: SaveAssetInput): Promise<Asset> {
  if (input.idempotencyKey) {
    const [existing] = await db
      .select()
      .from(schema.assets)
      .where(and(eq(schema.assets.workspaceId, input.workspaceId), eq(schema.assets.idempotencyKey, input.idempotencyKey)));
    if (existing && !existing.deletedAt) return existing;
  }
  let width: number | undefined;
  let height: number | undefined;
  if (input.mime.startsWith("image/")) {
    const meta = await sharp(input.data).metadata();
    width = meta.width;
    height = meta.height;
  }
  const encrypted = Boolean(input.sensitive);
  const blob = encrypted ? encryptBuffer(input.data) : input.data;
  const key = `${input.workspaceId}/${input.kind}/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}-${safeFileName(input.fileName)}`;
  await storage().put(key, blob, encrypted ? "application/octet-stream" : input.mime);
  const values = {
    workspaceId: input.workspaceId,
    kind: input.kind,
    storageKey: key,
    fileName: safeFileName(input.fileName),
    mime: input.mime,
    bytes: input.data.length,
    sha256: sha256(input.data),
    widthPx: width,
    heightPx: height,
    sourceWidthPx: input.sourceWidthPx ?? width,
    sourceHeightPx: input.sourceHeightPx ?? height,
    sensitive: Boolean(input.sensitive),
    encrypted,
    license: input.license,
    bookId: input.bookId,
    bookVersion: input.bookVersion,
    pageNumber: input.pageNumber,
    orderId: input.orderId,
    parentAssetId: input.parentAssetId,
    version: input.version ?? 1,
    idempotencyKey: input.idempotencyKey,
    deleteAfter: input.deleteAfter ?? null,
    isSample: input.isSample ?? false,
  };
  const [row] = await db
    .insert(schema.assets)
    .values(values)
    .onConflictDoNothing({ target: [schema.assets.workspaceId, schema.assets.idempotencyKey] })
    .returning();
  if (row) return row;
  // lost a race: another attempt saved the same key; remove our blob and return theirs
  await storage().delete(key);
  const [existing] = await db
    .select()
    .from(schema.assets)
    .where(and(eq(schema.assets.workspaceId, input.workspaceId), eq(schema.assets.idempotencyKey, input.idempotencyKey!)));
  return existing!;
}

export async function readAsset(db: Db, workspaceId: string, id: string): Promise<{ asset: Asset; data: Buffer }> {
  const [asset] = await db.select().from(schema.assets).where(and(eq(schema.assets.id, id), eq(schema.assets.workspaceId, workspaceId)));
  if (!asset || asset.deletedAt) throw new Error("Asset not found");
  const raw = await storage().get(asset.storageKey);
  return { asset, data: asset.encrypted ? decryptBuffer(raw) : raw };
}

/** Removes the stored bytes and marks the row deleted (metadata kept for audit, no content). */
export async function deleteAssetContent(db: Db, asset: Asset) {
  await storage().delete(asset.storageKey);
  await db.update(schema.assets).set({ deletedAt: new Date(), bytes: 0 }).where(eq(schema.assets.id, asset.id));
}
