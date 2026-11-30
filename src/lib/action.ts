import "./server-guard";
import { errorMessage } from "./security/redact";

export type ActionResult = { ok: boolean; error?: string; message?: string };

/** Wraps a server action so user-facing errors are returned (redacted) instead of thrown. */
export async function run(fn: () => Promise<string | void>): Promise<ActionResult> {
  try {
    const message = await fn();
    return { ok: true, message: message ?? undefined };
  } catch (err) {
    if ((err as { digest?: string }).digest?.startsWith("NEXT_REDIRECT")) throw err;
    return { ok: false, error: errorMessage(err) };
  }
}

export function str(fd: FormData, k: string, max = 5000): string {
  const v = fd.get(k);
  return typeof v === "string" ? v.slice(0, max) : "";
}
export function int(fd: FormData, k: string): number | null {
  const v = Number(str(fd, k));
  return Number.isFinite(v) && str(fd, k) !== "" ? Math.round(v) : null;
}
export function cents(fd: FormData, k: string): number | null {
  const v = Number(str(fd, k).replace(/[$,\s]/g, ""));
  return Number.isFinite(v) && str(fd, k) !== "" ? Math.round(v * 100) : null;
}
