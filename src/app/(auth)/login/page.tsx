import Link from "next/link";
import { redirect } from "next/navigation";
import { getDb, schema } from "@/lib/db/client";
import { currentUser } from "@/lib/auth";
import { LoginForm } from "./form";

export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const db = await getDb();
  const users = await db.select({ id: schema.users.id }).from(schema.users).limit(1);
  if (users.length === 0) redirect("/setup");
  if (await currentUser()) redirect("/");
  const { next } = await searchParams;
  return (
    <main className="mx-auto mt-20 max-w-sm px-4">
      <div className="card p-6">
        <h1 className="mb-1 text-2xl font-bold">{process.env.APP_NAME ?? "Book Studio"}</h1>
        <p className="muted mb-5 text-sm">Sign in to manage your personalized storybook shop.</p>
        <LoginForm next={next ?? "/"} />
      </div>
      <p className="muted mt-4 text-center text-xs">
        Forgot your password? An owner can reset it with <code>npm run db:seed -- --reset-password</code>. <Link href="/login">Reload</Link>
      </p>
    </main>
  );
}
