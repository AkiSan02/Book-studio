import "./server-guard";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { schema, type Db } from "./db/client";
import { saveAsset } from "./assets";
import { audit } from "./audit";
import { retentionDays } from "./workflows/orders";
import { cleanText, sniffImageMime, MAX_UPLOAD_BYTES } from "./security/validate";

export class ConsentError extends Error {}

/**
 * Stores an optional child photo. Rules: explicit consent from an adult buyer is mandatory and recorded;
 * EXIF/GPS metadata is stripped; the file is encrypted at rest, flagged sensitive (admin-only, never public,
 * never sent to AI providers) and deleted automatically after the child_photo retention period.
 */
export async function storeChildPhoto(db: Db, ws: string, opts: { orderId: string; data: Buffer; consent: { adult: boolean; explicit: boolean; recordedBy: string }; actor: string }) {
  if (!opts.consent.adult || !opts.consent.explicit) throw new ConsentError("Explicit consent from the buyer (an adult) is required to store a child's photo.");
  const consentBy = cleanText(opts.consent.recordedBy, 120);
  if (!consentBy) throw new ConsentError("Record who gave consent and how.");
  if (opts.data.length === 0 || opts.data.length > MAX_UPLOAD_BYTES) throw new Error("Image must be between 1 byte and 25 MB");
  if (!sniffImageMime(opts.data)) throw new Error("Only PNG, JPEG or WebP");
  const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.id, opts.orderId), eq(schema.orders.workspaceId, ws)));
  if (!o?.personalizationId) throw new Error("Order has no personalization record");
  const clean = await sharp(opts.data).rotate().jpeg({ quality: 90 }).toBuffer(); // re-encode strips metadata
  const days = await retentionDays(db, ws, "child_photo");
  const a = await saveAsset(db, { workspaceId: ws, kind: "child_photo", data: clean, fileName: "child-photo.jpg", mime: "image/jpeg", sensitive: true, license: { source: "buyer_upload", notes: "Private reference only. Never public, never used for AI prompts or training." }, orderId: o.id, deleteAfter: new Date(Date.now() + days * 86400_000) });
  await db.update(schema.personalizations).set({ photoAssetId: a.id, photoConsentAt: new Date(), photoConsentBy: consentBy }).where(eq(schema.personalizations.id, o.personalizationId));
  await audit(db, { workspaceId: ws, actor: opts.actor, action: "child_photo.stored", entityType: "order", entityId: o.id, data: { deleteInDays: days } });
  return { asset: a, deleteInDays: days };
}
