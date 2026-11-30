/** Starts the in-process job loop for single-instance deployments (embedded PGlite or a single Node server). */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.INPROCESS_WORKER === "false") return;
  if (process.env.DATABASE_URL && process.env.INPROCESS_WORKER !== "true") return; // use `npm run worker` or cron with Postgres
  const { getDb } = await import("./lib/db/client");
  const { startWorkerLoop } = await import("./lib/jobs/worker");
  startWorkerLoop(getDb);
}
