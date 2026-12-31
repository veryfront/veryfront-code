/**
 * Failures that say how busy the server is, not what the page does.
 *
 * @module rendering/capacity-error
 */

import { unwrapDataResponseMetadataError } from "#veryfront/data/response-metadata.ts";
import { VeryfrontError } from "#veryfront/errors";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import { SSRTimeoutError } from "#veryfront/react/compat/ssr-adapter/timeout.ts";
import { type PageRenderTarget, rendersOnlyInWorker } from "./ssr-isolation-gate.ts";
import { StreamTimeoutError, TimeoutError } from "./utils/stream-utils.ts";

/** The failure that a render wrapped to carry response metadata or an error page. */
function wrappedCause(error: Error): unknown {
  const unwrapped = unwrapDataResponseMetadataError(error);
  if (unwrapped !== error) return unwrapped;
  return (error as { errorBoundaryCause?: unknown }).errorBoundaryCause ?? error.cause;
}

/** The capacity failure or deadline behind an error, without the page that it carries. */
export function getCapacityError(error: unknown): Error | null {
  let cause = error;
  for (let depth = 0; depth < 5 && cause instanceof Error; depth++) {
    if (
      cause instanceof TimeoutError || cause instanceof SSRTimeoutError ||
      cause instanceof StreamTimeoutError || cause instanceof WorkerPoolLimitError ||
      (cause instanceof VeryfrontError && cause.slug === "service-overloaded")
    ) return cause;
    cause = wrappedCause(cause);
  }
  return null;
}

/** Whether a render or data load failed on capacity or a deadline, so a second try adds load. */
export function isCapacityError(error: unknown): boolean {
  return getCapacityError(error) !== null;
}

/**
 * The worker limit that stopped a page which renders nowhere else. Its data and
 * script then answer like the page itself: with the limit's status and retry delay.
 */
export function getWorkerOnlyLimit(
  error: unknown,
  target: PageRenderTarget,
): WorkerPoolLimitError | undefined {
  if (!rendersOnlyInWorker(target)) return undefined;
  const limit = getCapacityError(error);
  return limit instanceof WorkerPoolLimitError ? limit : undefined;
}
