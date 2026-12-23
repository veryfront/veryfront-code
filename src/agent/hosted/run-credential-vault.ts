import { getExecutorBindingSchema } from "../executor/protocol.ts";
import type { ExecutorBinding } from "../executor/protocol.ts";
import type { ExecutorOperationContext } from "../executor/channel.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import {
  type ExecutorProjectRunCredentials,
  snapshotExecutorProjectRunCredentials,
} from "./executor-project-run-context.ts";

const clock = Date.now;
const finite = Number.isFinite;
const freeze = Object.freeze;

/** Internal host capability. Never export to project code or register as a channel operation. */
export interface RunCredentialVault {
  /** Only a trusted host operation may supply the callback or consume its result. */
  withCredentials<T>(
    context: ExecutorOperationContext,
    operation: (credentials: Readonly<ExecutorProjectRunCredentials>) => T,
  ): T;
  /** Bind an admitted operation to revocation, credential expiry and its deadline. */
  signalFor(context: ExecutorOperationContext): AbortSignal;
  /** Release credential references when the admitted allocation settles. Idempotent. */
  close(): void;
}

/**
 * One vault per authenticated allocation. Credentials live only in its closure,
 * never on the capability object or in a JSON channel payload. This is storage
 * for the host hop, not a sandbox: importing it into a project process does not
 * keep that process from reading its own memory. The broker must own it.
 */
export function createRunCredentialVault(options: {
  binding: ExecutorBinding;
  credentials: ExecutorProjectRunCredentials;
  expiresAtMs: number;
  signal: AbortSignal;
  now?: () => number;
}): RunCredentialVault {
  const now = options.now ?? clock;
  const owner = options.signal;
  const expiresAt = options.expiresAtMs;
  const revocation = new AbortController();
  let expected: ExecutorBinding;
  let retained: Readonly<ExecutorProjectRunCredentials> | undefined;
  try {
    const time = now();
    if (owner.aborted || !finite(time) || !finite(expiresAt) || expiresAt <= time) {
      throw new Error();
    }
    const snapshot = snapshotBoundedJsonValue(options.binding);
    if (!snapshot.success) throw new Error();
    expected = freeze(getExecutorBindingSchema().parse(snapshot.value));
    retained = snapshotExecutorProjectRunCredentials(options.credentials);
  } catch {
    throw new TypeError("Invalid run credential admission");
  }
  function close(): void {
    retained = undefined;
    revocation.abort();
    owner.removeEventListener("abort", close);
  }
  owner.addEventListener("abort", close, { once: true });
  // Admission may have invoked caller code while snapshotting its inputs.
  if (owner.aborted) close();
  const vault: RunCredentialVault = freeze({
    withCredentials<T>(
      context: ExecutorOperationContext,
      operation: (credentials: Readonly<ExecutorProjectRunCredentials>) => T,
    ): T {
      const time = now();
      if (owner.aborted || !finite(time) || time >= expiresAt) close();
      if (
        !retained || context.signal.aborted || !finite(context.deadline) ||
        context.deadline <= time ||
        context.binding.allocationId !== expected.allocationId ||
        context.binding.invocationId !== expected.invocationId ||
        context.binding.generation !== expected.generation
      ) throw new Error("Run credentials unavailable");
      return operation(retained);
    },
    signalFor(context: ExecutorOperationContext): AbortSignal {
      return vault.withCredentials(context, () => {
        const time = now();
        if (!finite(time) || time >= expiresAt) {
          close();
          throw new Error("Run credentials unavailable");
        }
        const remaining = Math.min(expiresAt, context.deadline) - time;
        if (remaining <= 0) throw new Error("Run credentials unavailable");
        return AbortSignal.any([
          revocation.signal,
          context.signal,
          AbortSignal.timeout(Math.min(2_147_483_647, Math.ceil(remaining))),
        ]);
      });
    },
    close,
  });
  return vault;
}
