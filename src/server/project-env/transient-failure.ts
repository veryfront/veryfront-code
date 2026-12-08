/**
 * Marks project environment fetch failures that a retry can fix.
 *
 * The mark is held in module state rather than on the error, so neither a
 * response body nor project code can make an authorization failure look
 * transient. Anything not marked is treated as permanent: retry and
 * stale-if-error stay opt-in per failure.
 *
 * @module server/project-env/transient-failure
 */

const transientFailures = new WeakSet<object>();

/** Upstream statuses that report a temporary condition rather than a decision. */
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

/** Whether an upstream HTTP status reports a temporary condition. */
export function isTransientProjectEnvStatus(status: number): boolean {
  return TRANSIENT_HTTP_STATUSES.has(status);
}

/** Mark `error` as a transient failure and return it. */
export function markTransientProjectEnvFailure<T extends object>(error: T): T {
  transientFailures.add(error);
  return error;
}

/** Whether `error` was marked as a transient failure. */
export function isTransientProjectEnvFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && transientFailures.has(error);
}
