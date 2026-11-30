import "./server-guard";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { and, eq, gt, sql } from "drizzle-orm";
import { getDb, schema, type Db } from "./db/client";
import { randomToken, sha256, verifyPassword } from "./security/crypto";
import { env } from "./config/env";
import { audit } from "./audit";

export const SESSION_COOKIE = "bs_session";
const SESSION_HOURS = 12;
export type Role = "owner" | "admin" | "operator" | "viewer";
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2, owner: 3 };

export interface SessionUser {
  userId: string;
  email: string;
  name: string;
  workspaceId: string;
  role: Role;
}

function secureCookies() {
  const v = env().COOKIE_SECURE;
  if (v === "false") return false;
  return env().NODE_ENV === "production" || v === "true";
}

// simple in-memory login throttle (per email+ip); production deployments should add an edge rate limit too
const attempts = new Map<string, { n: number; until: number }>();

export async function login(db: Db, email: string, password: string, ip: string | null): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const key = `${email.toLowerCase()}|${ip ?? ""}`;
  const a = attempts.get(key);
  if (a && a.until > Date.now() && a.n >= 5) return { ok: false, error: "Too many attempts. Try again in a few minutes." };
  const [user] = await db.select().from(schema.users).where(eq(schema.users.email, email.trim().toLowerCase()));
  if (!user || !verifyPassword(password, user.passwordHash)) {
    attempts.set(key, { n: (a?.n ?? 0) + 1, until: Date.now() + 10 * 60_000 });
    await audit(db, { workspaceId: null, actor: "anonymous", action: "auth.login_failed", ip });
    return { ok: false, error: "Email or password is incorrect." };
  }
  attempts.delete(key);
  const [m] = await db.select().from(schema.memberships).where(eq(schema.memberships.userId, user.id)).limit(1);
  if (!m) return { ok: false, error: "No workspace access." };
  const token = randomToken(32);
  await db.insert(schema.sessions).values({ id: sha256(token), userId: user.id, workspaceId: m.workspaceId, expiresAt: new Date(Date.now() + SESSION_HOURS * 3600_000) });
  await db.update(schema.users).set({ lastLoginAt: new Date() }).where(eq(schema.users.id, user.id));
  await audit(db, { workspaceId: m.workspaceId, actor: user.id, action: "auth.login", ip });
  return { ok: true, token };
}

export async function setSessionCookie(token: string) {
  (await cookies()).set(SESSION_COOKIE, token, { httpOnly: true, secure: secureCookies(), sameSite: "lax", path: "/", maxAge: SESSION_HOURS * 3600 });
}

export async function logout() {
  const c = await cookies();
  const token = c.get(SESSION_COOKIE)?.value;
  if (token) {
    const db = await getDb();
    await db.delete(schema.sessions).where(eq(schema.sessions.id, sha256(token)));
  }
  c.delete(SESSION_COOKIE);
}

export async function sessionFromToken(db: Db, token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const rows = await db
    .select({ s: schema.sessions, u: schema.users, m: schema.memberships })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .innerJoin(schema.memberships, and(eq(schema.memberships.userId, schema.sessions.userId), eq(schema.memberships.workspaceId, schema.sessions.workspaceId)))
    .where(and(eq(schema.sessions.id, sha256(token)), gt(schema.sessions.expiresAt, sql`now()`)));
  const r = rows[0];
  if (!r) return null;
  // sliding expiration
  if (Date.now() - r.s.lastSeenAt.getTime() > 5 * 60_000) {
    await db.update(schema.sessions).set({ lastSeenAt: new Date(), expiresAt: new Date(Date.now() + SESSION_HOURS * 3600_000) }).where(eq(schema.sessions.id, r.s.id));
  }
  return { userId: r.u.id, email: r.u.email, name: r.u.name, workspaceId: r.s.workspaceId, role: r.m.role };
}

export async function currentUser(): Promise<SessionUser | null> {
  const db = await getDb();
  return sessionFromToken(db, (await cookies()).get(SESSION_COOKIE)?.value);
}

/** For pages: redirects to /login when not signed in. */
export async function requireUser(min: Role = "viewer"): Promise<SessionUser> {
  const u = await currentUser();
  if (!u) redirect("/login");
  if (RANK[u.role] < RANK[min]) throw new Error("You don't have permission for this page.");
  return u;
}

/** For server actions: throws instead of redirecting. */
export async function requireRole(min: Role): Promise<SessionUser & { db: Db }> {
  const u = await currentUser();
  if (!u) throw new Error("Not signed in");
  if (RANK[u.role] < RANK[min]) throw new Error(`Requires ${min} role`);
  return { ...u, db: await getDb() };
}

export function hasRole(u: { role: Role }, min: Role) {
  return RANK[u.role] >= RANK[min];
}

export async function clientIp() {
  const h = await headers();
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? h.get("x-real-ip") ?? null;
}
