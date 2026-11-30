import path from "node:path";
import fs from "node:fs";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";
import { env } from "../config/env";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

type Holder = { db?: Db; ready?: Promise<Db>; close?: () => Promise<void>; kind?: "pglite" | "postgres" };
const g = globalThis as unknown as { __bookStudioDb?: Holder };
const holder: Holder = (g.__bookStudioDb ??= {});

export const MIGRATIONS_DIR = path.join(process.cwd(), "drizzle");

async function open(): Promise<Db> {
  const e = env();
  if (e.DATABASE_URL) {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const pool = new Pool({ connectionString: e.DATABASE_URL, max: 10 });
    holder.close = () => pool.end();
    holder.kind = "postgres";
    return drizzle(pool, { schema }) as unknown as Db;
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  fs.mkdirSync(e.PGLITE_DIR, { recursive: true });
  const client = new PGlite(e.PGLITE_DIR);
  holder.close = () => client.close();
  holder.kind = "pglite";
  const db = drizzle(client, { schema }) as unknown as Db;
  if (process.env.AUTO_MIGRATE !== "false") await migrateDb(db);
  return db;
}

/** Returns the process-wide database handle. */
export async function getDb(): Promise<Db> {
  if (holder.db) return holder.db;
  holder.ready ??= open().then((db) => (holder.db = db));
  return holder.ready;
}

export function dbKind() {
  return holder.kind ?? (env().DATABASE_URL ? "postgres" : "pglite");
}

/** Tests inject an isolated in-memory database. */
export function setDb(db: Db | undefined) {
  holder.db = db;
  holder.ready = db ? Promise.resolve(db) : undefined;
}

export async function closeDb() {
  await holder.close?.();
  holder.db = undefined;
  holder.ready = undefined;
}

export async function migrateDb(db: Db) {
  if ((holder.kind ?? "pglite") === "postgres" || env().DATABASE_URL) {
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await migrate(db as any, { migrationsFolder: MIGRATIONS_DIR });
  } else {
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await migrate(db as any, { migrationsFolder: MIGRATIONS_DIR });
  }
}

/** In-memory PGlite database with all migrations applied (tests and dry runs). */
export async function createMemoryDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return { db: db as unknown as Db, close: () => client.close() };
}

export { schema };
