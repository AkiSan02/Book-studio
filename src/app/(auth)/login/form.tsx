"use client";

import { useActionState } from "react";
import { loginAction } from "@/app/actions/core";

export function LoginForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState(loginAction, null);
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="next" value={next} />
      <label className="block text-sm font-semibold">
        Email
        <input className="input mt-1" type="email" name="email" autoComplete="username" required />
      </label>
      <label className="block text-sm font-semibold">
        Password
        <input className="input mt-1" type="password" name="password" autoComplete="current-password" required />
      </label>
      {state && !state.ok ? (
        <p role="alert" className="text-sm" style={{ color: "var(--bad)" }}>
          {state.error}
        </p>
      ) : null}
      <button className="btn btn-primary w-full justify-center" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
