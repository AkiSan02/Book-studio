import crypto from "node:crypto";
import { describe, it, expect } from "vitest";
import { decryptBuffer, decryptString, encryptBuffer, encryptString, hashPassword, pkcePair, verifyPassword } from "@/lib/security/crypto";
import { signEtsyWebhook, signPrintifyWebhook, verifyEtsyWebhook, verifyPrintifyWebhook } from "@/lib/security/webhooks";
import { assertSafeFetchUrl, cleanText, isPrivateIp, isSafeRelativeRedirect, safeFileName, sniffImageMime } from "@/lib/security/validate";
import { redact, redactString } from "@/lib/security/redact";

describe("crypto", () => {
  it("round-trips and detects tampering", () => {
    const c = encryptString("Amelia");
    expect(c).not.toContain("Amelia");
    expect(decryptString(c)).toBe("Amelia");
    const parts = c.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptString(parts.join("."))).toThrow();
    const b = encryptBuffer(Buffer.from("photo bytes"));
    expect(decryptBuffer(b).toString()).toBe("photo bytes");
  });
  it("hashes passwords with scrypt", () => {
    const h = hashPassword("correct-horse-battery");
    expect(verifyPassword("correct-horse-battery", h)).toBe(true);
    expect(verifyPassword("wrong", h)).toBe(false);
  });
  it("builds an RFC 7636 S256 challenge", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(challenge).toBe(crypto.createHash("sha256").update(verifier).digest("base64url"));
  });
});

describe("webhook verification", () => {
  const secret = `whsec_${Buffer.from("super-secret-key-bytes").toString("base64")}`;
  const body = JSON.stringify({ event_type: "order.paid", shop_id: "1" });
  const now = Math.floor(Date.now() / 1000);
  it("accepts a valid Etsy signature (also among multiple entries)", () => {
    const sig = signEtsyWebhook(secret, "msg_1", String(now), body);
    expect(verifyEtsyWebhook({ secret, id: "msg_1", timestamp: String(now), signatureHeader: sig, rawBody: body }).ok).toBe(true);
    expect(verifyEtsyWebhook({ secret, id: "msg_1", timestamp: String(now), signatureHeader: `v1,AAAA ${sig}`, rawBody: body }).ok).toBe(true);
  });
  it("rejects tampered bodies, wrong ids and stale timestamps", () => {
    const sig = signEtsyWebhook(secret, "msg_1", String(now), body);
    expect(verifyEtsyWebhook({ secret, id: "msg_1", timestamp: String(now), signatureHeader: sig, rawBody: body + " " })).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyEtsyWebhook({ secret, id: "msg_2", timestamp: String(now), signatureHeader: sig, rawBody: body }).ok).toBe(false);
    const old = String(now - 600);
    expect(verifyEtsyWebhook({ secret, id: "msg_1", timestamp: old, signatureHeader: signEtsyWebhook(secret, "msg_1", old, body), rawBody: body })).toEqual({ ok: false, reason: "stale_timestamp" });
    expect(verifyEtsyWebhook({ secret, id: null, timestamp: String(now), signatureHeader: sig, rawBody: body }).ok).toBe(false);
  });
  it("verifies Printify X-Pfy-Signature", () => {
    expect(verifyPrintifyWebhook("s3cret", signPrintifyWebhook("s3cret", body), body)).toBe(true);
    expect(verifyPrintifyWebhook("s3cret", signPrintifyWebhook("other", body), body)).toBe(false);
    expect(verifyPrintifyWebhook("s3cret", null, body)).toBe(false);
  });
});

describe("input validation & SSRF", () => {
  it("sanitizes file names and text", () => {
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName("my <evil> file.png")).toBe("my-evil-file.png");
    expect(cleanText("a\u0000b‮c  ")).toBe("abc");
    expect(isSafeRelativeRedirect("/workspace")).toBe(true);
    expect(isSafeRelativeRedirect("//evil.com")).toBe(false);
    expect(isSafeRelativeRedirect("https://evil.com")).toBe(false);
  });
  it("detects image types from bytes, not names", () => {
    expect(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe("image/png");
    expect(sniffImageMime(Buffer.from("<svg onload=alert(1)>"))).toBeNull();
  });
  it("blocks private addresses and non-allowlisted URLs", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "169.254.169.254", "::1", "fd00::1"]) expect(isPrivateIp(ip)).toBe(true);
    expect(isPrivateIp("8.8.8.8")).toBe(false);
    await expect(assertSafeFetchUrl("http://api.printify.com/x")).rejects.toThrow(/https/);
    await expect(assertSafeFetchUrl("https://169.254.169.254/latest")).rejects.toThrow();
    await expect(assertSafeFetchUrl("https://evil.example.com/a.png")).rejects.toThrow(/not allowed/);
    await expect(assertSafeFetchUrl("https://user:pw@api.etsy.com/")).rejects.toThrow(/Credentials/);
  });
  it("redacts secrets and personal data", () => {
    const r = redact({ access_token: "abc", nested: { email: "a@b.co", note: "Bearer abcdefghijklmnop contact a@b.co" } });
    expect(JSON.stringify(r)).not.toMatch(/abc"|a@b\.co|abcdefghijklmnop/);
    expect(redactString("key tok_" + "a".repeat(40))).toContain("[REDACTED]");
  });
});
