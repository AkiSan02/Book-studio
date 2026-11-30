import Link from "next/link";
import { and, count, eq, isNull } from "drizzle-orm";
import { requireUser } from "@/lib/auth";
import { getDb, schema } from "@/lib/db/client";
import { ConfirmAction } from "@/components/client";
import { logoutAction, setPauseAllAction } from "@/app/actions/core";

export const dynamic = "force-dynamic";

const NAV = [
  { href: "/", label: "Overview" },
  { href: "/workspace/research", label: "Research" },
  { href: "/workspace/books", label: "Books" },
  { href: "/workspace/listings", label: "Listings" },
  { href: "/workspace/orders", label: "Orders" },
  { href: "/workspace/analytics", label: "Analytics" },
  { href: "/approvals", label: "Approvals" },
  { href: "/automation", label: "Automation" },
  { href: "/integrations", label: "Integrations" },
  { href: "/assets", label: "Assets" },
  { href: "/settings", label: "Settings" },
];

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const u = await requireUser();
  const db = await getDb();
  const [prefs] = await db.select().from(schema.preferences).where(eq(schema.preferences.workspaceId, u.workspaceId));
  const [{ n: pending } = { n: 0 }] = await db.select({ n: count() }).from(schema.approvals).where(and(eq(schema.approvals.workspaceId, u.workspaceId), eq(schema.approvals.status, "pending")));
  const [{ n: unread } = { n: 0 }] = await db.select({ n: count() }).from(schema.notifications).where(and(eq(schema.notifications.workspaceId, u.workspaceId), isNull(schema.notifications.readAt)));
  const paused = prefs?.globalPaused ?? false;
  return (
    <div className="min-h-screen md:flex">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 btn">
        Skip to content
      </a>
      <nav aria-label="Main" className="border-b border-[var(--line)] bg-[var(--surface)] md:min-h-screen md:w-56 md:shrink-0 md:border-b-0 md:border-r">
        <div className="p-4">
          <Link href="/" className="text-lg font-bold no-underline" style={{ color: "var(--ink)" }}>
            {prefs?.appName ?? "Book Studio"}
          </Link>
          <p className="muted text-xs">{u.email} · {u.role}</p>
        </div>
        <ul className="flex gap-1 overflow-x-auto px-2 pb-3 md:block md:space-y-0.5 md:overflow-visible">
          {NAV.map((n) => (
            <li key={n.href} className="shrink-0">
              <Link href={n.href} className="block rounded-md px-3 py-1.5 text-sm font-medium no-underline hover:bg-[var(--bg)]" style={{ color: "var(--ink)" }}>
                {n.label}
                {n.href === "/approvals" && pending > 0 ? <span className="ml-2 rounded-full bg-amber-500 px-1.5 text-xs text-white">{pending}</span> : null}
              </Link>
            </li>
          ))}
        </ul>
        <div className="hidden px-4 pb-4 md:block">
          <form action={logoutAction}>
            <button className="btn w-full justify-center text-xs">Sign out</button>
          </form>
        </div>
      </nav>
      <div className="min-w-0 flex-1">
        <header className="flex flex-wrap items-center gap-2 border-b border-[var(--line)] px-4 py-2 text-sm sm:px-6">
          {prefs?.testMode ? (
            <span className="rounded bg-indigo-600 px-2 py-0.5 text-xs font-bold text-white" title="All providers use the sandbox; nothing real is published, charged or sent.">
              TEST MODE — sandbox providers only
            </span>
          ) : (
            <span className="rounded bg-emerald-700 px-2 py-0.5 text-xs font-bold text-white">LIVE providers (approvals & budgets enforced)</span>
          )}
          {paused ? <span className="rounded bg-red-600 px-2 py-0.5 text-xs font-bold text-white">ALL AUTOMATION PAUSED</span> : null}
          <Link href="/#notifications" className="ml-auto text-sm">
            Notifications{unread ? ` (${unread})` : ""}
          </Link>
          <ConfirmAction
            action={setPauseAllAction}
            fields={{ paused: paused ? "false" : "true" }}
            label={paused ? "Resume automation" : "Pause all automation"}
            tone={paused ? "primary" : "danger"}
            title={paused ? "Resume automation?" : "Pause all automation?"}
            body={paused ? "Queued and scheduled jobs will start again. Approval gates and budgets still apply." : "No new jobs will start. Jobs already running finish their current step safely; nothing is lost and you can resume at any time."}
            confirmLabel={paused ? "Resume" : "Pause everything"}
          />
        </header>
        <main id="main" className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
          {children}
        </main>
      </div>
    </div>
  );
}
