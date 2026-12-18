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
