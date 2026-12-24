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

const transientFailures = new WeakMap<object, "http" | "transport">();

/** Upstream statuses that report a temporary condition rather than a decision. */
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

/** Mark only responses that explicitly signal a temporary upstream condition. */
export function markTransientProjectEnvHttpFailure<T extends object>(error: T, status: number): T {
  if (TRANSIENT_HTTP_STATUSES.has(status)) transientFailures.set(error, "http");
  return error;
}

/** Allow retries for a connection failure or a local timeout. */
export function markTransientProjectEnvFailure<T extends object>(error: T): T {
  transientFailures.set(error, "transport");
  return error;
}

/** Whether `error` was marked as a transient failure. */
export function isTransientProjectEnvFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && transientFailures.has(error);
}

/** A rejected fetch may be a persistent configuration fault such as a redirect. */
export function isTransientProjectEnvHttpFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && transientFailures.get(error) === "http";
}
