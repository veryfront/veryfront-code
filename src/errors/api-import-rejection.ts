import { createError, toError } from "./veryfront-error.ts";

/** An explicit refusal by the API remote-import validator, preserving legacy responses. */
class ApiImportRejection extends Error {}

/**
 * Brand for refusals that must keep a different class. The allow-list check on
 * remote imports throws `OutboundRequestBlockedError` because callers and the
 * egress guard both branch on that class, so the refusal cannot also extend
 * `ApiImportRejection`. Marking the one instance the validator creates keeps the
 * egress guard's own blocks — same class, genuine server faults — unclassified.
 */
const API_IMPORT_REJECTION = Symbol.for("veryfront.errors.apiImportRejection");

export function isApiImportRejection(error: unknown): boolean {
  if (error instanceof ApiImportRejection) return true;
  return error instanceof Error &&
    (error as unknown as Record<symbol, unknown>)[API_IMPORT_REJECTION] === true;
}

/** Classify an explicit refusal that has to keep its own error class. */
export function markApiImportRejection<T extends Error>(error: T): T {
  Object.defineProperty(error, API_IMPORT_REJECTION, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return error;
}

export function createApiImportRejection(message: string): Error {
  return toError(createError({ type: "api", message }), ApiImportRejection);
}

/** Preserve classification when a loader adds its existing user-facing context. */
export function wrapApiBuildError(message: string, cause: unknown): Error {
  return isApiImportRejection(cause)
    ? createApiImportRejection(message)
    : toError(createError({ type: "api", message }));
}
