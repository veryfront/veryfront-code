import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { getNativeRecoverySnapshotSchema } from "#veryfront/internal-agents/recovery-snapshot.ts";
import {
  getNativeRecoverySuffixPageSchema,
  getRecoverySuffixPageSchema,
  recoverySuffixPayloadHash,
} from "#veryfront/internal-agents/recovery-suffix.ts";
import {
  getNativeRecoveryCheckpointSidecarSchema,
  getRecoveryCheckpointSidecarSchema,
} from "#veryfront/internal-agents/recovery-checkpoint-contract.ts";
import { getNativeRecoveryOwnershipReceiptSchema } from "#veryfront/internal-agents/native-recovery-admission-schema.ts";
import type { NativeRecoverySnapshotV2 } from "#veryfront/runtime/native-recovery-snapshot.ts";

const id = "10000000-0000-4000-8000-000000000001";
const name = "veryfront-server-5000000001";
const identity = {
  projectId: id,
  canonicalRunId: id,
  publicRunId: "run-native-wire",
  agentId: "proof",
  threadId: id,
};
const generation = { workerId: "worker", dispatchNonce: id, transportRecoveryAttempt: 1 };
const source = {
  kind: "execution_snapshot" as const,
  projectId: id,
  executionSnapshotId: id,
  manifestVersion: 1 as const,
  manifestHash: "a".repeat(64),
  fileCount: 1,
  totalBytes: 1,
};
const physicalBinding = {
  installationId: id,
  processId: id,
  projectId: id,
  environmentId: id,
  serverId: id,
  clusterId: id,
  namespaceUid: id,
  pvcUid: id,
  statefulSetUid: id,
  podUid: id,
  namespace: name,
  statefulSet: name,
  pod: `${name}-0`,
  pvc: `data-${name}-0`,
  hostname: `${name}.${name}.svc.cluster.local`,
};
const snapshot = {
  version: 2,
  binding: {
    identity: { ...identity, sourceHash: source.manifestHash },
    generation,
    source,
    physicalBinding,
  },
  acknowledgedEventId: 1,
  acknowledgedExternalSequence: 1,
  messages: [],
  modelTurns: [],
  toolBoundaries: [],
  toolExposureCheckpoint: { version: 2, loadedToolNames: [] },
  runtimeContinuation: {
    version: 1,
    nextStep: 0,
    messages: [],
    toolCalls: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    latestAssistantText: "",
    completed: false,
    recoveredEmptyResponse: false,
    recoveredInterruptedLocalToolBatch: false,
  },
} satisfies NativeRecoverySnapshotV2;

it("native source-specific wire remains disjoint from release ownership, pages and checkpoints", () => {
  assertEquals(getNativeRecoverySnapshotSchema().parse(snapshot), snapshot);
  const ownership = {
    version: 2,
    identity,
    generation,
    source,
    physicalBinding,
    acknowledgedEventId: 1,
    acknowledgedExternalSequence: 1,
    leaseRemainingMs: 30000,
  };
  assertEquals(getNativeRecoveryOwnershipReceiptSchema().parse(ownership), ownership);
  assertThrows(() =>
    getNativeRecoveryOwnershipReceiptSchema().parse({
      ...ownership,
      identity: { ...identity, sourceHash: source.manifestHash },
    })
  );
  assertThrows(() =>
    getNativeRecoveryOwnershipReceiptSchema().parse({
      ...ownership,
      physicalBinding: { ...physicalBinding, projectId: "20000000-0000-4000-8000-000000000001" },
    })
  );
  const {
    acknowledgedEventId: _event,
    acknowledgedExternalSequence: _external,
    ...checkpointSnapshot
  } = snapshot;
  const sidecar = {
    snapshot_event_index: 0,
    pending_model_turn_message_ids: [],
    snapshot: checkpointSnapshot,
  };
  assertEquals(getNativeRecoveryCheckpointSidecarSchema().parse(sidecar), sidecar);
  assertThrows(() => getRecoveryCheckpointSidecarSchema().parse(sidecar));
  assertThrows(() => getNativeRecoveryCheckpointSidecarSchema().parse({ ...sidecar, snapshot }));
  const fact = {
    type: "AGENT_RUN_MANAGED_RECOVERY_CONTINUATION_SEALED",
    version: 2,
    dispatchFactEventId: 1,
    generation,
    source,
    physicalBinding,
    snapshotEventId: 1,
    snapshotExternalSequence: 1,
    snapshot,
  } satisfies ReturnType<
    ReturnType<typeof getNativeRecoverySuffixPageSchema>["parse"]
  >["continuations"][number]["fact"];
  const page = {
    version: 2,
    identity,
    generation,
    leaseRemainingMs: 30000,
    source,
    physicalBinding,
    target: { acknowledgedEventId: 2, acknowledgedExternalSequence: 1 },
    continuations: [{ checkpointEventId: 2, payloadHash: recoverySuffixPayloadHash(fact), fact }],
    events: [],
    nextAfterEventId: null,
  } satisfies ReturnType<ReturnType<typeof getNativeRecoverySuffixPageSchema>["parse"]>;
  assertEquals(getNativeRecoverySuffixPageSchema().parse(page), page);
  assertThrows(() => getRecoverySuffixPageSchema().parse(page));
  assertThrows(() =>
    getNativeRecoverySuffixPageSchema().parse({
      ...page,
      source: {
        sourceHash: source.manifestHash,
        sourceBinding: { projectId: id, environmentId: id, releaseId: id },
      },
    })
  );
  assertThrows(() =>
    getNativeRecoverySuffixPageSchema().parse({
      ...page,
      continuations: [{ ...page.continuations[0], fact: { ...fact, version: 1 } }],
    })
  );
});
