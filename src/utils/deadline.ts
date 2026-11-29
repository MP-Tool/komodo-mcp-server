/**
 * Deadline
 *
 * A signal that aborts once time is up, with a `TimeoutError` as its reason, and the means to stop
 * its timer when the work finished first. Unlike `AbortSignal.timeout()`, it runs on the ordinary
 * `setTimeout`: a finished request clears its timer instead of leaving it to run out, and tests can
 * advance it with mock timers.
 *
 * @module utils/deadline
 */

/** A running deadline. */
export interface Deadline {
  /** Aborts with a `TimeoutError` when the time is up. */
  readonly signal: AbortSignal;
  /** Stop the timer: the signal then never aborts. */
  clear(): void;
}

/**
 * Start a deadline.
 *
 * @param ms - How long until the signal aborts
 * @returns The deadline; clear it once the work is done
 */
export function deadline(ms: number): Deadline {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The deadline passed", "TimeoutError")), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** Whether an abort reason is a deadline's (or `AbortSignal.timeout()`'s). */
export function isDeadlineReason(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}
