import { NextResponse, type NextRequest } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { currentUser } from "@/lib/auth";
import { getDb, schema } from "@/lib/db/client";
import { env } from "@/lib/config/env";
import { decryptString, sha256 } from "@/lib/security/crypto";
import { exchangeEtsyCode, storeEtsyGrant } from "@/lib/providers/etsy";
import { audit } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const base = env().APP_URL.replace(/\/$/, "");
  const fail = (msg: string) => NextResponse.redirect(`${base}/integrations?error=${encodeURIComponent(msg)}`);
  const u = await currentUser();
  if (!u) return NextResponse.redirect(`${base}/login`);
  const sp = req.nextUrl.searchParams;
  if (sp.get("error")) return fail(sp.get("error_description") ?? sp.get("error")!);
  const state = sp.get("state");
  const code = sp.get("code");
  if (!state || !code) return fail("missing code/state");
  const db = await getDb();
  // single use: mark used atomically
  const rows = await db
    .update(schema.oauthStates)
    .set({ usedAt: new Date() })
    .where(and(eq(schema.oauthStates.stateHash, sha256(state)), isNull(schema.oauthStates.usedAt)))
    .returning();
  const st = rows[0];
  if (!st || st.expiresAt < new Date() || st.userId !== u.userId || st.workspaceId !== u.workspaceId || st.provider !== "etsy") {
    await audit(db, { workspaceId: u.workspaceId, actor: u.userId, action: "oauth.state_rejected" });
    return fail("invalid or expired state — please try again");
  }
  try {
    const tokens = await exchangeEtsyCode(code, decryptString(st.codeVerifierEnc), st.redirectUri);
    await storeEtsyGrant(db, u.workspaceId, tokens);
    await audit(db, { workspaceId: u.workspaceId, actor: u.userId, action: "integration.connected", entityType: "integration", entityId: "etsy", data: { scopes: tokens.scope } });
  } catch (err) {
    return fail((err as Error).message.slice(0, 200));
  }
  return NextResponse.redirect(`${base}/integrations?etsy=connected`);
}
