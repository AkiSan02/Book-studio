import { redirect } from "next/navigation";
import { getDb, schema } from "@/lib/db/client";
import { env } from "@/lib/config/env";
import { SetupForm } from "./form";

export const dynamic = "force-dynamic";

export default async function SetupPage() {
  const db = await getDb();
  const users = await db.select({ id: schema.users.id }).from(schema.users).limit(1);
  if (users.length) redirect("/login");
  return (
    <main className="mx-auto mt-12 max-w-md px-4 pb-12">
      <div className="card p-6">
        <h1 className="mb-1 text-2xl font-bold">Welcome — one-time setup</h1>
        <p className="muted mb-5 text-sm">
          Create the owner account. Everything starts in <strong>test mode</strong>: providers are sandboxed, nothing is published, charged or sent until you connect accounts and explicitly go live.
        </p>
        <SetupForm needsToken={env().NODE_ENV === "production"} />
      </div>
    </main>
  );
}
