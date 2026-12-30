import { nameNoCopy } from "#veryfront/modules/environment-source.ts";

/**
 * Prepare a render failure for an error component or response body. Imports can fail
 * during rendering as well as loading. Keep the error itself, including its type and tags.
 */
export function renderErrorForResponse<T extends Error>(error: T): T;
export function renderErrorForResponse(error: unknown): Error;
export function renderErrorForResponse(error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  nameNoCopy(failure);
  return failure;
}
