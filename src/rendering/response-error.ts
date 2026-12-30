import { nameNoCopy } from "#veryfront/modules/environment-source.ts";

/**
 * Call before passing a failure to an error component or copying its message into output.
 * Loaders preserve the original paths, and imports can also fail during rendering.
 * Keep the error itself, including its type and tags.
 */
export function renderErrorForResponse<T extends Error>(error: T): T;
export function renderErrorForResponse(error: unknown): Error;
export function renderErrorForResponse(error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  nameNoCopy(failure);
  return failure;
}
