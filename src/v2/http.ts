export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
export const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
export const DEFAULT_SERVICE_TIMEOUT_MS = 120_000;

export class RequestTimeoutError extends Error {
  readonly operation: string;
  readonly elapsedMs: number;
  /** Actual per-call budget after clamping to the operation deadline. */
  readonly deadlineMs: number;

  constructor(operation: string, elapsedMs: number, deadlineMs: number) {
    super(`${operation} timed out after ${Math.round(elapsedMs)}ms (deadline ${Math.round(deadlineMs)}ms)`);
    this.name = "RequestTimeoutError";
    this.operation = operation;
    this.elapsedMs = elapsedMs;
    this.deadlineMs = deadlineMs;
  }
}

export class RequestAbortedError extends Error {
  readonly operation: string;

  constructor(operation: string) {
    super(`${operation} aborted`);
    this.name = "AbortError";
    this.operation = operation;
  }
}

function positiveTimeout(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_HTTP_TIMEOUT_MS;
}

export function remainingMs(deadlineAt: number): number {
  return Math.max(0, deadlineAt - Date.now());
}

/**
 * Runs one runner-owned call under both the parent abort signal and an absolute
 * operation deadline. The race is intentional: a client that ignores its
 * AbortSignal must not keep the runner alive forever.
 */
export async function withRequestDeadline<T>(
  parentSignal: AbortSignal | undefined,
  deadlineAt: number,
  perCallMs: number,
  operation: string,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parentSignal?.aborted) throw new RequestAbortedError(operation);

  const remaining = remainingMs(deadlineAt);
  if (remaining <= 0) throw new RequestTimeoutError(operation, 0, 0);

  const budgetMs = Math.min(positiveTimeout(perCallMs), remaining);
  const started = Date.now();
  const controller = new AbortController();

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onAbort);
    };
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = (): void => {
      const error = new RequestAbortedError(operation);
      controller.abort();
      finish(() => reject(error));
    };

    parentSignal?.addEventListener("abort", onAbort, { once: true });
    if (parentSignal?.aborted) {
      onAbort();
      return;
    }

    timer = setTimeout(() => {
      const error = new RequestTimeoutError(operation, Date.now() - started, budgetMs);
      controller.abort();
      finish(() => reject(error));
    }, budgetMs);

    // Attach both handlers immediately. If this promise loses the race, a late
    // rejection is still handled and cannot become an unhandled rejection.
    void Promise.resolve()
      .then(() => call(controller.signal))
      .then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
  });
}

/** Abortable poll sleep, clamped to the remaining operation budget. */
export function sleepWithDeadline(
  ms: number,
  parentSignal: AbortSignal | undefined,
  deadlineAt: number,
  operation: string,
): Promise<void> {
  if (parentSignal?.aborted) return Promise.reject(new RequestAbortedError(operation));

  const delayMs = Math.min(Math.max(0, ms), remainingMs(deadlineAt));
  if (delayMs <= 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(), delayMs);
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onAbort);
      reject(new RequestAbortedError(operation));
    };

    parentSignal?.addEventListener("abort", onAbort, { once: true });
    if (parentSignal?.aborted) onAbort();
  });
}
