import { createError, toError } from "./veryfront-error.ts";

/** An explicit refusal by the API remote-import validator, preserving legacy responses. */
class ApiImportRejection extends Error {}

export function isApiImportRejection(error: unknown): boolean {
  return error instanceof ApiImportRejection;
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
