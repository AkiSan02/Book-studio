/**
 * Development seed. Creates an owner + workspace with clearly labeled SAMPLE data.
 *   SEED_OWNER_EMAIL=… SEED_OWNER_PASSWORD=… npm run db:seed
 *   npm run db:seed -- --reset-password   (resets the owner's password to SEED_OWNER_PASSWORD)
 */
import { eq } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/lib/db/client";
import { createWorkspace, seedSampleData } from "../src/lib/workspace";
import { hashPassword } from "../src/lib/security/crypto";

const email = process.env.SEED_OWNER_EMAIL;
const password = process.env.SEED_OWNER_PASSWORD;
const db = await getDb();
if (!email || !password) {
  console.error("Set SEED_OWNER_EMAIL and SEED_OWNER_PASSWORD (placeholders only; never commit real credentials).");
  process.exit(1);
}
const [existing] = await db.select().from(schema.users).where(eq(schema.users.email, email.toLowerCase()));
if (existing) {
  if (process.argv.includes("--reset-password")) {
    await db.update(schema.users).set({ passwordHash: hashPassword(password) }).where(eq(schema.users.id, existing.id));
    console.info("Password reset.");
  } else console.info("Owner already exists; nothing to do.");
} else {
  const { workspace } = await createWorkspace(db, { name: "Book Studio", ownerEmail: email, ownerPassword: password, ownerName: "Owner" });
  await seedSampleData(db, workspace.id);
  console.info(`Created workspace ${workspace.id} with SAMPLE data.`);
}
await closeDb();
