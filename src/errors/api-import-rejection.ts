import { createError, toError } from "./veryfront-error.ts";

const NativeError = Error;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;

// Keep both the legacy API error and the egress guard's OutboundRequestBlockedError
// intact. Only the validator's own refusals carry this non-enumerable marker.
const API_IMPORT_REJECTION = Symbol.for("veryfront.errors.apiImportRejection");

export function isApiImportRejection(error: unknown): boolean {
  try {
    if (!(error instanceof NativeError)) return false;
    const marker = getOwnPropertyDescriptor(error, API_IMPORT_REJECTION);
    return marker !== undefined && hasOwn(marker, "value") && marker.value === true;
  } catch {
    // An uninspectable error must stay reportable.
    return false;
  }
}

/** Classify an explicit refusal without changing the error's class or response. */
export function markApiImportRejection<T extends Error>(error: T): T {
  defineProperty(error, API_IMPORT_REJECTION, { value: true });
  return error;
}

export function createApiImportRejection(message: string): Error {
  return markApiImportRejection(toError(createError({ type: "api", message })));
}

/** Preserve classification when a loader adds its existing user-facing context. */
export function wrapApiBuildError(message: string, cause: unknown): Error {
  return isApiImportRejection(cause)
    ? createApiImportRejection(message)
    : toError(createError({ type: "api", message }));
}
