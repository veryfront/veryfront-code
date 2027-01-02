/**
 * The signal of the run that asks a `resolveRuntimeState` hook for its state.
 *
 * The request is a public type without a signal. A hook that runs in another process reads it
 * here, so that the run's cancellation ends the hook.
 *
 * @module agent/runtime/runtime-state-signal
 */

import type { RuntimeStateRequest } from "#veryfront/agent/types.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

const signals = createPrivateWeakStore<RuntimeStateRequest, AbortSignal>();

/** Remember the signal of the run that made `request`, and return the request. */
export function withRuntimeStateSignal(
  request: RuntimeStateRequest,
  signal: AbortSignal | undefined,
): RuntimeStateRequest {
  if (signal) signals.set(request, signal);
  return request;
}

export function readRuntimeStateSignal(request: RuntimeStateRequest): AbortSignal | undefined {
  return signals.get(request);
}
