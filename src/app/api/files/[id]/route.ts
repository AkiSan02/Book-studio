import { NextResponse, type NextRequest } from "next/server";
import sharp from "sharp";
import { currentUser, hasRole } from "@/lib/auth";
import { getDb } from "@/lib/db/client";
import { readAsset } from "@/lib/assets";
import { audit } from "@/lib/audit";

export const dynamic = "force-dynamic";

/** Authenticated, workspace-scoped file access. Sensitive files (child photos) are admin-only and never cached. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await currentUser();
  if (!u) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  const db = await getDb();
  try {
    const { asset, data } = await readAsset(db, u.workspaceId, id);
    if (asset.sensitive && !hasRole(u, "admin")) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    if (asset.sensitive) await audit(db, { workspaceId: u.workspaceId, actor: u.userId, action: "sensitive_file.viewed", entityType: "asset", entityId: asset.id });
    let body: Buffer = data;
    let mime = asset.mime;
    if (req.nextUrl.searchParams.get("thumb") && asset.mime.startsWith("image/")) {
      body = await sharp(data).resize(480, 480, { fit: "inside" }).jpeg({ quality: 80 }).toBuffer();
      mime = "image/jpeg";
    }
    const download = req.nextUrl.searchParams.get("download") === "1";
    return new NextResponse(new Uint8Array(body), {
      headers: {
        "content-type": mime,
        "cache-control": asset.sensitive ? "no-store" : "private, max-age=300",
        "x-content-type-options": "nosniff",
        "content-disposition": `${download ? "attachment" : "inline"}; filename="${asset.fileName.replace(/"/g, "")}"`,
      },
    });
  } catch {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
}
