import Link from "next/link";
import type { ReactNode } from "react";

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold">{title}</h1>
        {subtitle ? <p className="muted mt-1 max-w-3xl text-sm">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}

export function Card({ title, children, actions, id }: { title?: ReactNode; children: ReactNode; actions?: ReactNode; id?: string }) {
  return (
    <section id={id} className="card mb-5 p-4 sm:p-5">
      {title || actions ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          {title ? <h2 className="text-lg font-semibold">{title}</h2> : <span />}
          {actions}
        </div>
      ) : null}
      {children}
    </section>
  );
}

const TONES: Record<string, string> = {
  ok: "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200",
  warn: "bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200",
  bad: "bg-red-100 text-red-900 dark:bg-red-900/40 dark:text-red-200",
  info: "bg-indigo-100 text-indigo-900 dark:bg-indigo-900/40 dark:text-indigo-200",
  neutral: "bg-stone-200 text-stone-800 dark:bg-stone-700 dark:text-stone-100",
};

export function Badge({ tone = "neutral", children, title }: { tone?: keyof typeof TONES; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ${TONES[tone]}`}>
      {children}
    </span>
  );
}

const STATUS_TONE: Record<string, keyof typeof TONES> = {
  succeeded: "ok", executed: "ok", approved: "ok", connected: "ok", active: "ok", shipped: "ok", delivered: "ok", ready: "ok", pass: "ok", in_production: "ok", valid: "ok",
  queued: "info", running: "info", pending: "warn", waiting_approval: "warn", awaiting_production_approval: "warn", awaiting_send_approval: "warn", needs_clarification: "warn", blocked: "warn", warn: "warn", sandbox: "info", etsy_draft: "info", local_draft: "neutral", pending_publish: "warn", preparing: "info", submitted: "info", received: "info", submitting: "info", story_ready: "info", illustrated: "info", rendered: "info", draft: "neutral", expired: "bad",
  failed: "bad", dead: "bad", rejected: "bad", error: "bad", fail: "bad", qa_failed: "bad", preflight_failed: "bad", revoked: "bad", canceled: "neutral", refunded: "neutral", not_connected: "neutral", invalid: "bad", deleted: "neutral",
};
export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONE[status] ?? "neutral"}>{status.replaceAll("_", " ")}</Badge>;
}

export function SampleBadge({ show = true, label = "SAMPLE DATA" }: { show?: boolean; label?: string }) {
  if (!show) return null;
  return (
    <span className="ml-1 inline-flex rounded border border-dashed border-amber-600 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-amber-700 dark:text-amber-300" title="Generated sample/test data — not real customer, revenue or provider data">
      {label}
    </span>
  );
}

export function EmptyState({ title, body, action }: { title: string; body?: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-[var(--line)] p-6 text-center">
      <p className="font-semibold">{title}</p>
      {body ? <p className="muted mx-auto mt-1 max-w-xl text-sm">{body}</p> : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "bad" | "ok"; children: ReactNode }) {
  const border = tone === "bad" ? "border-red-400" : tone === "warn" ? "border-amber-400" : tone === "ok" ? "border-emerald-400" : "border-indigo-300";
  return (
    <div role={tone === "bad" ? "alert" : "status"} className={`mb-4 rounded-lg border-l-4 ${border} bg-[var(--surface)] p-3 text-sm`}>
      {children}
    </div>
  );
}

export function Timeline({ events, tz }: { events: { id: string; at: Date; status: string; message: string; level: string }[]; tz: string }) {
  if (!events.length) return <p className="muted text-sm">No activity yet.</p>;
  return (
    <ol className="space-y-2 border-l border-[var(--line)] pl-4">
      {events.map((e) => (
        <li key={e.id} className="relative text-sm">
          <span className={`absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full ${e.level === "error" ? "bg-red-500" : e.level === "warning" ? "bg-amber-500" : e.level === "success" ? "bg-emerald-500" : "bg-indigo-400"}`} aria-hidden />
          <span className="muted mr-2 tabular-nums">{fmtDate(e.at, tz)}</span>
          <StatusBadge status={e.status} /> <span className="ml-1">{e.message}</span>
        </li>
      ))}
    </ol>
  );
}

export function fmtDate(d: Date | null | undefined, tz: string) {
  if (!d) return "—";
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(d);
  } catch {
    return d.toISOString();
  }
}

export function money(cents: number | null | undefined, currency = "USD") {
  if (cents == null) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
}

export function Stat({ label, value, hint, href }: { label: string; value: ReactNode; hint?: ReactNode; href?: string }) {
  const inner = (
    <div className="card h-full p-4">
      <div className="muted text-xs font-semibold uppercase tracking-wide">{label}</div>
      <div className="mt-1 text-2xl font-bold tabular-nums">{value}</div>
      {hint ? <div className="muted mt-1 text-xs">{hint}</div> : null}
    </div>
  );
  return href ? (
    <Link href={href} className="block no-underline" style={{ color: "inherit" }}>
      {inner}
    </Link>
  ) : (
    inner
  );
}

export function Field({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="mb-3">
      <label htmlFor={htmlFor} className="mb-1 block text-sm font-semibold">
        {label}
      </label>
      {children}
      {hint ? <p className="muted mt-1 text-xs">{hint}</p> : null}
    </div>
  );
}

export function KeyVal({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
      {items.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="muted font-semibold">{k}</dt>
          <dd className="break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
