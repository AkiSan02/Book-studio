import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db/client";
import { env } from "@/lib/config/env";
import { timingSafeEqualStr } from "@/lib/security/crypto";
import { runWorkerOnce } from "@/lib/jobs/worker";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Durable job tick for serverless hosts (e.g. Vercel Cron every minute). State lives in Postgres. */
export async function GET(req: NextRequest) {
  const secret = env().CRON_SECRET;
  const auth = req.headers.get("authorization") ?? "";
  if (!secret || !timingSafeEqualStr(auth, `Bearer ${secret}`)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const r = await runWorkerOnce(await getDb(), { timeBudgetMs: 45_000 });
  return NextResponse.json(r);
}
