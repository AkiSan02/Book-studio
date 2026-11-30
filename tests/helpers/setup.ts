import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMemoryDb, setDb, type Db } from "@/lib/db/client";
import { LocalStorage, setStorage } from "@/lib/storage";
import { createWorkspace, seedSampleData } from "@/lib/workspace";
import { registerAllHandlers } from "@/lib/workflows";
import { schema } from "@/lib/db/client";
import { eq } from "drizzle-orm";

export interface TestEnv {
  db: Db;
  ws: string;
  userId: string;
  storageDir: string;
  close: () => Promise<void>;
}

export async function setupTestEnv(opts: { seed?: boolean; productionBudgetCents?: number } = {}): Promise<TestEnv> {
  const { db, close } = await createMemoryDb();
  setDb(db);
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-test-"));
  setStorage(new LocalStorage(storageDir));
  registerAllHandlers();
  const { user, workspace } = await createWorkspace(db, { name: "Test Studio", ownerEmail: `owner-${Math.random().toString(36).slice(2)}@example.test`, ownerPassword: "correct-horse-battery" });
  if (opts.seed !== false) await seedSampleData(db, workspace.id);
  return {
    db,
    ws: workspace.id,
    userId: user.id,
    storageDir,
    close: async () => {
      setDb(undefined);
      setStorage(undefined);
      await close();
      fs.rmSync(storageDir, { recursive: true, force: true });
    },
  };
}

export async function sampleTemplate(env: TestEnv) {
  const [t] = await env.db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.workspaceId, env.ws));
  return t!;
}
