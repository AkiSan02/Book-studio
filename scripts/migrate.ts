import { getDb, migrateDb, closeDb } from "../src/lib/db/client";

const db = await getDb();
await migrateDb(db);
console.info("Migrations applied.");
await closeDb();
