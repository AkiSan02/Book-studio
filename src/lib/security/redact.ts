/** Removes secrets and personal data from anything that is logged, audited or shown in errors. */
const SECRET_KEYS = /(token|secret|password|authorization|api[-_]?key|cookie|code_verifier|refresh|access|signature|contents|child|name_enc|address|email|phone|pronunciation|raw_text)/i;
const BEARER = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/g;
const LONG_TOKEN = /\b[A-Za-z0-9_-]{32,}\b/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function redactString(s: string): string {
  return s.replace(BEARER, "$1[REDACTED]").replace(EMAIL, "[email]").replace(LONG_TOKEN, "[REDACTED]");
}

export function redact<T>(value: T, depth = 0): T {
  if (depth > 6) return "[…]" as unknown as T;
  if (typeof value === "string") return redactString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.test(k) ? "[REDACTED]" : redact(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

export function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return redactString(msg).slice(0, 2000);
}
