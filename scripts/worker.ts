/** Long-running durable worker (Docker/VM). Safe to run several instances: jobs are leased with SKIP LOCKED. */
import { getDb, closeDb } from "../src/lib/db/client";
import { runWorkerOnce } from "../src/lib/jobs/worker";

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    console.info(`[worker] ${sig}: finishing the current job, then exiting`);
    stopping = true;
  });
}
const db = await getDb();
console.info("[worker] started");
while (!stopping) {
  try {
    const r = await runWorkerOnce(db, { timeBudgetMs: 30_000 });
    if (r.ran === 0) await new Promise((res) => setTimeout(res, 3000));
  } catch (err) {
    console.error("[worker] pass failed:", (err as Error).message);
    await new Promise((res) => setTimeout(res, 5000));
  }
}
await closeDb();
