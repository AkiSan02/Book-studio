import crypto from "node:crypto";
import { env } from "../config/env";

const DEV_FALLBACK = crypto.createHash("sha256").update("book-studio-dev-only-key").digest();

function key(): Buffer {
  const raw = env().APP_ENCRYPTION_KEY;
  if (!raw) {
    if (env().NODE_ENV === "production") throw new Error("APP_ENCRYPTION_KEY missing");
    return DEV_FALLBACK;
  }
  const buf = Buffer.from(raw, "base64");
  if (buf.length === 32) return buf;
  // Host-generated secrets may use another encoding: derive a 32-byte key from a sufficiently long secret.
  if (raw.length < 32) throw new Error("APP_ENCRYPTION_KEY must be 32 random bytes (base64) or a random string of 32+ characters");
  return crypto.createHash("sha256").update(raw).digest();
}

/** AES-256-GCM. Output: v1.<iv>.<tag>.<ciphertext> (base64url). */
export function encryptString(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function decryptString(payload: string): string {
  const [v, iv, tag, ct] = payload.split(".");
  if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("Unrecognized ciphertext");
  const d = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}

export const encOpt = (v: string | null | undefined) => (v == null || v === "" ? null : encryptString(v));
export const decOpt = (v: string | null | undefined) => (v ? decryptString(v) : null);

const MAGIC = Buffer.from("BSENC1");
export function encryptBuffer(buf: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}
export function decryptBuffer(buf: Buffer): Buffer {
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Not an encrypted blob");
  const iv = buf.subarray(6, 18);
  const tag = buf.subarray(18, 34);
  const d = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(buf.subarray(34)), d.final()]);
}

export const sha256 = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");

export function timingSafeEqualStr(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// ---- passwords (scrypt)
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}
export function verifyPassword(password: string, stored: string): boolean {
  const [alg, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = crypto.scryptSync(password, Buffer.from(salt, "base64url"), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(actual, expected);
}

// ---- PKCE (RFC 7636)
export function pkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}
