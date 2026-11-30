import crypto from "node:crypto";

/**
 * Etsy webhooks (developers.etsy.com/documentation/essentials/webhooks):
 * signed_content = `${webhook-id}.${webhook-timestamp}.${rawBody}`; key = base64decode(secret without "whsec_");
 * expected = base64(HMAC_SHA256(key, signed_content)); header may contain several space-separated entries
 * (optionally prefixed with a version like "v1,"). Reject timestamps older/newer than 300 s.
 */
export function verifyEtsyWebhook(opts: {
  secret: string;
  id: string | null;
  timestamp: string | null;
  signatureHeader: string | null;
  rawBody: string;
  nowSec?: number;
  toleranceSec?: number;
}): { ok: true } | { ok: false; reason: string } {
  const { secret, id, timestamp, signatureHeader, rawBody } = opts;
  if (!id || !timestamp || !signatureHeader) return { ok: false, reason: "missing_headers" };
  const ts = Number(timestamp);
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > (opts.toleranceSec ?? 300)) return { ok: false, reason: "stale_timestamp" };
  const keyPart = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const key = Buffer.from(keyPart, "base64");
  const expected = crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64");
  const candidates = signatureHeader
    .split(" ")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.includes(",") ? s.split(",").slice(1).join(",") : s));
  const match = candidates.some((c) => c.length === expected.length && crypto.timingSafeEqual(Buffer.from(c), Buffer.from(expected)));
  return match ? { ok: true } : { ok: false, reason: "bad_signature" };
}

export function signEtsyWebhook(secret: string, id: string, timestamp: string, rawBody: string) {
  const keyPart = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const sig = crypto.createHmac("sha256", Buffer.from(keyPart, "base64")).update(`${id}.${timestamp}.${rawBody}`).digest("base64");
  return `v1,${sig}`;
}

/** Printify: header X-Pfy-Signature: sha256={hex HMAC-SHA256(secret, rawBody)} */
export function verifyPrintifyWebhook(secret: string, header: string | null, rawBody: string): boolean {
  if (!header) return false;
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return header.length === expected.length && crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}

export function signPrintifyWebhook(secret: string, rawBody: string) {
  return `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}
