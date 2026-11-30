"use client";

import { useRef, useState, useTransition, type ReactNode } from "react";
import { useFormStatus } from "react-dom";

export type ActionResult = { ok: boolean; error?: string; message?: string } | void;
type Act = (fd: FormData) => Promise<ActionResult>;

export function SubmitButton({ children, className = "btn btn-primary", pendingText = "Working…", disabled }: { children: ReactNode; className?: string; pendingText?: string; disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending || disabled} aria-busy={pending}>
      {pending ? pendingText : children}
    </button>
  );
}

/**
 * Confirmation dialog for consequential actions. Renders a hidden form field set and only submits after the
 * user confirms (optionally typing a phrase).
 */
export function ConfirmAction({
  action,
  label,
  title,
  body,
  confirmLabel = "Confirm",
  tone = "primary",
  fields = {},
  requirePhrase,
  disabled,
}: {
  action: Act;
  label: string;
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  tone?: "primary" | "danger" | "plain";
  fields?: Record<string, string>;
  requirePhrase?: string;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [phrase, setPhrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const cls = tone === "danger" ? "btn btn-danger" : tone === "plain" ? "btn" : "btn btn-primary";
  return (
    <>
      <button type="button" className={cls} onClick={() => ref.current?.showModal()} disabled={disabled}>
        {label}
      </button>
      <dialog ref={ref} className="card m-auto max-w-lg p-5 backdrop:bg-black/40" aria-labelledby="confirm-title" style={{ color: "var(--ink)" }}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            setError(null);
            start(async () => {
              try {
                const r = await action(fd);
                if (r && !r.ok) setError(r.error ?? "Something went wrong.");
                else ref.current?.close();
              } catch {
                setError("Something went wrong. Check Automation → Runs for details.");
              }
            });
          }}
        >
          <h2 id="confirm-title" className="mb-2 text-lg font-bold">
            {title}
          </h2>
          <div className="mb-4 text-sm">{body}</div>
          {Object.entries(fields).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          {requirePhrase ? (
            <label className="mb-3 block text-sm">
              Type <strong>{requirePhrase}</strong> to confirm
              <input className="input mt-1" name="confirmText" value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" />
            </label>
          ) : null}
          {error ? (
            <p role="alert" className="mb-3 text-sm" style={{ color: "var(--bad)" }}>
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn" onClick={() => ref.current?.close()}>
              Cancel
            </button>
            <button type="submit" className={tone === "danger" ? "btn btn-danger" : "btn btn-primary"} disabled={pending || (requirePhrase ? phrase !== requirePhrase : false)}>
              {pending ? "Working…" : confirmLabel}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}

export function ActionForm({ action, children, className }: { action: Act; children: ReactNode; className?: string }) {
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | false>(false);
  return (
    <form
      className={className}
      action={async (fd) => {
        setError(null);
        setOk(false);
        try {
          const r = await action(fd);
          if (r && !r.ok) setError(r.error ?? "Something went wrong.");
          else setOk((r && r.message) || "Done.");
        } catch {
          setError("Something went wrong. Check Automation → Runs for details.");
        }
      }}
    >
      {children}
      {error ? (
        <p role="alert" className="mt-2 text-sm" style={{ color: "var(--bad)" }}>
          {error}
        </p>
      ) : null}
      {ok ? (
        <p role="status" className="mt-2 whitespace-pre-wrap text-sm" style={{ color: "var(--ok)" }}>
          {ok}
        </p>
      ) : null}
    </form>
  );
}
