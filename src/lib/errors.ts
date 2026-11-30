/** Error taxonomy used by jobs and adapters. */
export class PermanentError extends Error {
  readonly permanent = true;
  constructor(message: string, readonly code = "permanent") {
    super(message);
    this.name = "PermanentError";
  }
}

export class RetryableError extends Error {
  readonly retryable = true;
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = "RetryableError";
  }
}

/** A provider answered with an HTTP status: the request definitely reached it. */
export class ProviderHttpError extends Error {
  constructor(
    readonly provider: string,
    readonly operation: string,
    readonly status: number,
    message: string,
    readonly body?: unknown,
    readonly retryAfterMs?: number,
  ) {
    super(`${provider} ${operation} failed (${status}): ${message}`);
    this.name = "ProviderHttpError";
  }
  get retryable() {
    return this.status === 429 || this.status >= 500 || this.status === 408;
  }
  /** True when the provider certainly did NOT perform the action (client errors & rate limits). */
  get definitelyNotApplied() {
    return this.status >= 400 && this.status < 500;
  }
}

export class BudgetExceededError extends PermanentError {
  constructor(message: string) {
    super(message, "budget_exceeded");
    this.name = "BudgetExceededError";
  }
}

export class BlockedError extends Error {
  constructor(message: string, readonly code = "blocked") {
    super(message);
    this.name = "BlockedError";
  }
}

export function isRetryable(err: unknown): boolean {
  if (err instanceof PermanentError) return false;
  if (err instanceof ProviderHttpError) return err.retryable;
  if (err instanceof RetryableError) return true;
  // network errors, timeouts, unknown => retry
  return true;
}
