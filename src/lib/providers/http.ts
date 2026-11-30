import { ProviderHttpError, RetryableError } from "../errors";

/** In-process token bucket per provider key (multi-worker deployments also rely on concurrency keys). */
class Bucket {
  private tokens: number;
  private last = Date.now();
  constructor(private ratePerSec: number, private burst: number) {
    this.tokens = burst;
  }
  async take() {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.ratePerSec);
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - this.tokens) / this.ratePerSec) * 1000)));
    }
  }
}
const buckets = new Map<string, Bucket>();
export function limiter(key: string, ratePerSec: number, burst = Math.max(1, Math.floor(ratePerSec))) {
  let b = buckets.get(key);
  if (!b) buckets.set(key, (b = new Bucket(ratePerSec, burst)));
  return b;
}

export interface RequestOpts {
  provider: string;
  operation: string;
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

function retryAfterMs(h: string | null): number | undefined {
  if (!h) return undefined;
  const n = Number(h);
  if (Number.isFinite(n)) return Math.min(3_600_000, n * 1000);
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : undefined;
}

export async function requestJson<T>(o: RequestOpts): Promise<{ status: number; data: T; headers: Headers }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? 30_000);
  const onAbort = () => controller.abort();
  o.signal?.addEventListener("abort", onAbort);
  let res: Response;
  try {
    res = await (o.fetchImpl ?? fetch)(o.url, { method: o.method ?? "GET", headers: o.headers, body: o.body, signal: controller.signal, redirect: "error" });
  } catch (err) {
    throw new RetryableError(`${o.provider} ${o.operation}: network error (${(err as Error).name})`);
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 500) };
  }
  if (!res.ok) {
    const msg =
      (data as { error_description?: string; error?: string; message?: string } | null)?.error_description ??
      (data as { error?: string } | null)?.error ??
      (data as { message?: string } | null)?.message ??
      res.statusText;
    throw new ProviderHttpError(o.provider, o.operation, res.status, String(msg).slice(0, 300), data, retryAfterMs(res.headers.get("retry-after")));
  }
  return { status: res.status, data: data as T, headers: res.headers };
}
