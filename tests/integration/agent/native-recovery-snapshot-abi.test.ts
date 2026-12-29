import "#veryfront/schemas/_test-setup.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import {
  type NativeRecoverySnapshotV2,
  parseNativeRecoverySnapshotV2,
} from "#veryfront/runtime/native-recovery-snapshot.ts";
import {
  type ManagedRecoverySnapshotV1,
  parseManagedRecoverySnapshotV1,
} from "#veryfront/runtime/managed-recovery-snapshot.ts";
const vector = {
  version: 1,
  binding: {
    identity: {
      projectId: "11111111-1111-4111-8111-111111111111",
      canonicalRunId: "22222222-2222-4222-8222-222222222222",
      publicRunId: "run-abi-proof",
      agentId: "proof-agent",
      threadId: "77777777-7777-4777-8777-777777777777",
      sourceHash: "a".repeat(64),
    },
    generation: {
      workerId: "worker-a",
      dispatchNonce: "66666666-6666-4666-8666-000000000001",
      transportRecoveryAttempt: 1,
    },
    sourceBinding: {
      projectId: "11111111-1111-4111-8111-111111111111",
      environmentId: "33333333-3333-4333-8333-333333333333",
      releaseId: "44444444-4444-4444-8444-444444444444",
    },
  },
  acknowledgedEventId: 91,
  acknowledgedExternalSequence: 17,
  messages: [],
  modelTurns: [],
  toolBoundaries: [],
  toolExposureCheckpoint: { version: 2, loadedToolNames: [] },
  runtimeContinuation: {
    version: 1,
    nextStep: 3,
    messages: [],
    toolCalls: [],
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    latestAssistantText: "",
    completed: false,
    recoveredEmptyResponse: false,
    recoveredInterruptedLocalToolBatch: false,
  },
} satisfies ManagedRecoverySnapshotV1;

it("native v2 snapshots retain exact source and physical custody with full continuation validation", () => {
  const id = vector.binding.identity.projectId;
  const source = {
    kind: "execution_snapshot",
    projectId: id,
    executionSnapshotId: id,
    manifestVersion: 1,
    manifestHash: vector.binding.identity.sourceHash,
    fileCount: 1,
    totalBytes: 1,
  } satisfies NativeRecoverySnapshotV2["binding"]["source"];
  const name = "veryfront-server-5000000001";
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
  const native = {
    ...vector,
    version: 2,
    detachedFinalText: "",
    binding: {
      identity: vector.binding.identity,
      generation: vector.binding.generation,
      source,
      physicalBinding,
    },
  } satisfies NativeRecoverySnapshotV2;
  const parsed: NativeRecoverySnapshotV2 = parseNativeRecoverySnapshotV2(native);
  assertEquals(parsed.version, 2);
  assertEquals<unknown>(parsed, native);
  assertThrows(() => parseManagedRecoverySnapshotV1(native));
  assertThrows(() => parseNativeRecoverySnapshotV2(vector));
  assertThrows(() =>
    parseNativeRecoverySnapshotV2({
      ...native,
      binding: {
        ...native.binding,
        source: { ...source, manifestHash: "b".repeat(64) },
      },
    })
  );
  assertThrows(() =>
    parseNativeRecoverySnapshotV2({
      ...native,
      binding: {
        ...native.binding,
        physicalBinding: { ...physicalBinding, projectId: vector.binding.identity.canonicalRunId },
      },
    })
  );
  assertThrows(() =>
    parseNativeRecoverySnapshotV2({
      ...native,
      binding: {
        ...native.binding,
        sourceBinding: vector.binding.sourceBinding,
      },
    })
  );
  assertThrows(() =>
    parseNativeRecoverySnapshotV2({
      ...native,
      runtimeContinuation: {
        ...native.runtimeContinuation,
        messages: [{ id: "unknown", role: "user", parts: [] }],
      },
    })
  );
});
