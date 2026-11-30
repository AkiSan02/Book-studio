/** Runs the sandbox end-to-end test run from the CLI (same as Automation → Test run). */
import { eq } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/lib/db/client";
import { runDryRun } from "../src/lib/automation/dry-run";

const db = await getDb();
const [m] = await db.select().from(schema.memberships).where(eq(schema.memberships.role, "owner")).limit(1);
if (!m) throw new Error("No owner; run db:seed first");
const r = await runDryRun(db, m.workspaceId, { userId: m.userId, role: "owner" });
for (const s of r.steps) console.info(`${s.ok ? "PASS" : "FAIL"}  ${s.name} — ${s.detail}`);
await closeDb();
process.exit(r.ok ? 0 : 1);
