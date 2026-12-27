import { chainPrivatePromise, createPrivateDeferred } from "#veryfront/security/private-promise.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { ToolExecutionContext } from "./types.ts";

const observers = createPrivateWeakStore<ToolExecutionContext, (() => void) | undefined>();

/** Capture the dispatch signal synchronously, before resolving the endpoint or headers. */
export function remoteMcpDispatchObserver(context?: ToolExecutionContext) {
  return context && observers.get(context);
}

/**
 * Let the request reach the transport before starting synchronous catalog work.
 * A custom source, shared fetch or early rejection may never signal dispatch.
 * In those cases settlement releases the caller instead.
 */
export async function prepareDuringRemoteMcpRequest<T>(
  context: ToolExecutionContext,
  request: () => Promise<T>,
  prepare: () => void,
): Promise<T> {
  const dispatched = createPrivateDeferred<void>();
  const release = () => dispatched.resolve();
  // Only the synchronous start of this request can capture the observer.
  const previous = observers.get(context);
  observers.set(context, release);
  let pending: Promise<T>;
  try {
    pending = request();
  } finally {
    observers.set(context, previous);
  }
  const settled = chainPrivatePromise(pending, release, release);
  await dispatched.promise;
  try {
    prepare();
  } catch (error) {
    // Join the request without masking the catalog validation error.
    await settled;
    throw error;
  }
  return await pending;
}
