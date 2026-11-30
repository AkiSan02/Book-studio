import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db/client";
import { handlePrintifyWebhook } from "@/lib/webhooks";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const raw = await req.text();
  if (raw.length > 1_000_000) return NextResponse.json({ error: "too large" }, { status: 413 });
  const r = await handlePrintifyWebhook(await getDb(), req.headers, raw);
  return NextResponse.json(r.body, { status: r.status });
}
