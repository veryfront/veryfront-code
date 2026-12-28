/**
 * Failures that say how busy the server is, not what the page does.
 *
 * @module rendering/capacity-error
 */

import { unwrapDataResponseMetadataError } from "#veryfront/data/response-metadata.ts";
import { VeryfrontError } from "#veryfront/errors";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import { SSRTimeoutError } from "#veryfront/react/compat/ssr-adapter/timeout.ts";
import { StreamTimeoutError, TimeoutError } from "./utils/stream-utils.ts";

/** Whether a render or data load failed on capacity or a deadline, so a second try adds load. */
export function isCapacityError(error: unknown): boolean {
  const cause = error instanceof Error ? unwrapDataResponseMetadataError(error) : error;
  return cause instanceof TimeoutError || cause instanceof SSRTimeoutError ||
    cause instanceof StreamTimeoutError || cause instanceof WorkerPoolLimitError ||
    (cause instanceof VeryfrontError && cause.slug === "service-overloaded");
}
