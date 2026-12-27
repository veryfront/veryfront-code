/**
 * Cancellation signals under their current and earlier name.
 *
 * Tool contexts and client options called the signal `abortSignal` before 0.1.1296. Deployed
 * projects still read and pass that name, so the runtime handles both although the types only
 * declare `signal`.
 *
 * @module
 */

import { isAbortSignalWithoutHooks } from "#veryfront/platform/compat/abort-signal.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";

/** An agent's context holds application data too, so a field of this name can be something else. */
function signalOrNothing(value: unknown): AbortSignal | undefined {
  return isAbortSignalWithoutHooks(value) ? value : undefined;
}

/** Read the signal of a tool context or an options object. */
export function readSignal(
  value: { readonly signal?: unknown } | null | undefined,
): AbortSignal | undefined {
  if (value === null || value === undefined) return undefined;
  const signal = signalOrNothing(value.signal);
  const legacy = signalOrNothing((value as { readonly abortSignal?: unknown }).abortSignal);
  if (signal === undefined || signal === legacy) return legacy;
  if (legacy === undefined) return signal;
  // A caller that copied a context and replaced one of the names: either one cancels.
  return joinPrivateAbortSignals(signal, legacy);
}

/** The fields that carry a signal in a tool context: the current name and the earlier one. */
export function signalFields(
  signal: AbortSignal | undefined,
): { signal?: AbortSignal; abortSignal?: AbortSignal } {
  return signal === undefined ? {} : { signal, abortSignal: signal };
}

/** The signal that cancels when either one does. */
export function eitherSignal(
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined {
  return first && second && first !== second
    ? joinPrivateAbortSignals(first, second)
    : first ?? second;
}

/** A signal as a list, to join with others through `AbortSignal.any`. */
export function definedSignals(signal: AbortSignal | undefined): AbortSignal[] {
  return signal === undefined ? [] : [signal];
}
