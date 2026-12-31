import { createError, toError } from "./veryfront-error.ts";

const NativeError = Error;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;

// Keep both the legacy API error and the egress guard's OutboundRequestBlockedError
// intact. The marker distinguishes caller-facing diagnostics from host faults.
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

// Only the remote origin and status are safe on a hosted error page. Keep them
// separate from diagnostic text, which may contain paths or project source.
const remoteFetchMessages = new WeakMap<Error, string>();

export function recordRemoteFetchFailure<T extends Error>(
  error: T,
  url: string,
  status: number,
): T {
  const origin = new URL(url).origin;
  remoteFetchMessages.set(error, `Failed to fetch ${origin}: ${status}`);
  return error;
}

export function remoteFetchMessage(error: unknown): string | undefined {
  return remoteFetchMessages.get(error as Error);
}

export function createApiImportRejection(message: string, cause?: unknown): Error {
  const error = markApiImportRejection(toError(createError({ type: "api", message })));
  const diagnostic = remoteFetchMessage(cause);
  if (diagnostic) remoteFetchMessages.set(error, diagnostic);
  return error;
}

/** Preserve classification when a loader adds its existing user-facing context. */
export function wrapApiBuildError(message: string, cause: unknown): Error {
  return isApiImportRejection(cause)
    ? createApiImportRejection(message, cause)
    : toError(createError({ type: "api", message }));
}
