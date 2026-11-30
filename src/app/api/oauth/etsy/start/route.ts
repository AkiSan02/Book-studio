import { NextResponse } from "next/server";
import { currentUser, hasRole } from "@/lib/auth";
import { getDb, schema } from "@/lib/db/client";
import { env, configuredProviders } from "@/lib/config/env";
import { encryptString, pkcePair, randomToken, sha256 } from "@/lib/security/crypto";
import { ETSY_AUTHORIZE_URL, ETSY_SCOPES } from "@/lib/providers/etsy";

export const dynamic = "force-dynamic";

/** Starts Etsy OAuth 2.0 Authorization Code + PKCE (S256) with a single-use state bound to this user. */
export async function GET() {
  const u = await currentUser();
  if (!u || !hasRole(u, "owner")) return NextResponse.json({ error: "owner sign-in required" }, { status: 403 });
  if (!configuredProviders().etsy) return NextResponse.json({ error: "Etsy app credentials missing" }, { status: 400 });
  const e = env();
  const db = await getDb();
  const state = randomToken(24);
  const { verifier, challenge } = pkcePair();
  await db.insert(schema.oauthStates).values({ stateHash: sha256(state), workspaceId: u.workspaceId, userId: u.userId, provider: "etsy", codeVerifierEnc: encryptString(verifier), redirectUri: e.ETSY_REDIRECT_URI!, expiresAt: new Date(Date.now() + 10 * 60_000) });
  const url = new URL(ETSY_AUTHORIZE_URL);
  url.search = new URLSearchParams({ response_type: "code", client_id: e.ETSY_KEYSTRING!, redirect_uri: e.ETSY_REDIRECT_URI!, scope: ETSY_SCOPES.join(" "), state, code_challenge: challenge, code_challenge_method: "S256" }).toString();
  return NextResponse.redirect(url.toString());
}
