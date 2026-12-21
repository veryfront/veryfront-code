import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";

/**
 * Ambient cancellation for Veryfront API calls made on behalf of one caller.
 *
 * A caller that enforces a deadline (entity resolution) can only race its
 * lookup against the deadline; the underlying API requests keep running and
 * retrying long after the caller has given up. Running the lookup inside this
 * scope lets the API client abort those requests when the caller does.
 *
 * Shared work uses its own reference-counted signal in this scope. Each
 * caller joins with its signal; the physical operation aborts only when its
 * last waiter leaves. Independent background work uses
 * `runWithoutAmbientAbortSignal` so it does not inherit a caller's deadline.
 */
const storage = new AsyncLocalStorage<AbortSignal | null>();

export function runWithAmbientAbortSignal<T>(signal: AbortSignal, fn: () => T): T {
  return storage.run(signal, fn);
}

export function runWithoutAmbientAbortSignal<T>(fn: () => T): T {
  return storage.run(null, fn);
}

/** The caller's explicit signal wins; otherwise the ambient one, if any. */
export function resolveRequestSignal(explicit: AbortSignal | undefined): AbortSignal | undefined {
  return explicit ?? storage.getStore() ?? undefined;
}
