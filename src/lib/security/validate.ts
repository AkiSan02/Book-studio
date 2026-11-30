import net from "node:net";
import dns from "node:dns/promises";

/** Allowed outbound hosts for any server-side fetch of a URL that came from data (SSRF guard). */
const DEFAULT_FETCH_ALLOWLIST = [
  "api.etsy.com",
  "openapi.etsy.com",
  "api.printify.com",
  "images.printify.com",
  "images-api.printify.com",
  "i.etsystatic.com",
];

export function safeFileName(name: string, fallback = "file"): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .normalize("NFKD")
    .replace(/[^\w.\- ]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned || fallback;
}

const IMAGE_SIGNATURES: { mime: string; test: (b: Buffer) => boolean }[] = [
  { mime: "image/png", test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/webp", test: (b) => b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP" },
];

/** Detects image type from magic bytes; never trusts the client-supplied MIME type or extension. */
export function sniffImageMime(buf: Buffer): string | null {
  return IMAGE_SIGNATURES.find((s) => s.test(buf))?.mime ?? null;
}

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
    );
  }
  const v = ip.toLowerCase();
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80") || v.startsWith("::ffff:");
}

/** Validates a URL before the server fetches it: https only, allowlisted host, resolves to public IPs. */
export async function assertSafeFetchUrl(raw: string, allowlist: string[] = DEFAULT_FETCH_ALLOWLIST): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid URL");
  }
  if (url.protocol !== "https:") throw new Error("Only https URLs are allowed");
  if (url.username || url.password) throw new Error("Credentials in URL are not allowed");
  if (url.port && url.port !== "443") throw new Error("Non-standard ports are not allowed");
  const host = url.hostname.toLowerCase();
  if (!allowlist.some((h) => host === h || host.endsWith(`.${h}`))) throw new Error(`Host not allowed: ${host}`);
  if (net.isIP(host)) throw new Error("IP literals are not allowed");
  const addrs = await dns.lookup(host, { all: true }).catch(() => []);
  if (addrs.length === 0 || addrs.some((a) => isPrivateIp(a.address))) throw new Error("Host resolves to a private address");
  return url;
}

/** Plain-text sanitizer for user-provided strings that end up in prompts, listings or files. */
export function cleanText(input: unknown, max = 2000): string {
  if (typeof input !== "string") return "";
  return input
    .normalize("NFC")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g, "")
    .trim()
    .slice(0, max);
}

export function isSafeRelativeRedirect(path: string | null | undefined): path is string {
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") && !path.includes("\\");
}
