import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { AgentRunEventSink } from "./model-call-context.ts";
import type { ConversationRunChunkMirror } from "../agent/conversation/run-chunk-mirror.ts";

/** A host-created mirror or sink that persists exactly one run. */
type RunIdentityCarrier = ConversationRunChunkMirror | AgentRunEventSink;

/**
 * Host-owned canonical run identity, carried from a run's exact writer authority
 * to the mirror and sink that persist that run. It is independent of exact
 * model-call capture, which hosted deployments enable separately.
 */
const runIdentities = createPrivateWeakStore<RunIdentityCarrier, string>();

/** @internal Bind the canonical run id that a host-created mirror or sink persists. */
export function bindRunIdentity(target: RunIdentityCarrier, canonicalRunId: string): void {
  const existing = runIdentities.get(target);
  if (existing !== undefined && existing !== canonicalRunId) {
    throw new TypeError("Run identity is already bound to another run");
  }
  runIdentities.set(target, canonicalRunId);
}

/** @internal Share a bound run identity with a wrapper around the same persistence. */
export function aliasRunIdentity(
  source: RunIdentityCarrier,
  target: RunIdentityCarrier,
): void {
  const canonicalRunId = runIdentities.get(source);
  if (canonicalRunId !== undefined) bindRunIdentity(target, canonicalRunId);
}

/** @internal Read only a host-bound run identity, never agent-authored context. */
export function getRunIdentity(target: RunIdentityCarrier | undefined): string | undefined {
  return target === undefined ? undefined : runIdentities.get(target);
}

const scopedRunIdentity = createPrivateAsyncLocalStorage<string | undefined>();
const storageRun = scopedRunIdentity.run;
const storageGetStore = scopedRunIdentity.getStore;
const apply = Reflect.apply;

/**
 * @internal Scope the canonical run id an executor received from its broker.
 * An executor runs the agent loop away from the broker's persisting sink, so the
 * identity crosses the channel as data and is bound here before the loop starts.
 */
export function runWithRunIdentity<T>(canonicalRunId: string, operation: () => T): T {
  return apply(storageRun, scopedRunIdentity, [canonicalRunId, operation]) as T;
}

/** @internal Read the run id scoped by {@link runWithRunIdentity}, if any. */
export function getScopedRunIdentity(): string | undefined {
  return apply(storageGetStore, scopedRunIdentity, []) as string | undefined;
}
