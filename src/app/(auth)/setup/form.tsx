"use client";

import { useActionState } from "react";
import { setupAction } from "@/app/actions/core";

export function SetupForm({ needsToken }: { needsToken: boolean }) {
  const [state, action, pending] = useActionState(setupAction, null);
  return (
    <form action={action} className="space-y-3">
      {needsToken ? (
        <label className="block text-sm font-semibold">
          Setup token <span className="muted font-normal">(the SETUP_TOKEN value from your server environment)</span>
          <input className="input mt-1" name="token" type="password" required autoComplete="off" />
        </label>
      ) : null}
      <label className="block text-sm font-semibold">
        Shop / app name
        <input className="input mt-1" name="name" defaultValue="Book Studio" required maxLength={60} />
      </label>
      <label className="block text-sm font-semibold">
        Your name
        <input className="input mt-1" name="ownerName" maxLength={80} />
      </label>
      <label className="block text-sm font-semibold">
        Email
        <input className="input mt-1" type="email" name="email" required autoComplete="username" />
      </label>
      <label className="block text-sm font-semibold">
        Password (12+ characters)
        <input className="input mt-1" type="password" name="password" minLength={12} required autoComplete="new-password" />
      </label>
      <label className="block text-sm font-semibold">
        Repeat password
        <input className="input mt-1" type="password" name="password2" minLength={12} required autoComplete="new-password" />
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="sample" defaultChecked /> Add SAMPLE templates and research rows (clearly labeled) so you can explore safely
      </label>
      {state && !state.ok ? (
        <p role="alert" className="text-sm" style={{ color: "var(--bad)" }}>
          {state.error}
        </p>
      ) : null}
      <button className="btn btn-primary w-full justify-center" disabled={pending}>
        {pending ? "Creating…" : "Create owner account"}
      </button>
    </form>
  );
}
