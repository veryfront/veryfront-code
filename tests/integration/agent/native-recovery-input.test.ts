import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  buildRuntimeAgentControlPlaneStreamRequestFromInvocation,
  parseRuntimeAgentRunInvocationValue,
} from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import { assertNativeRecoveryExecutionBinding } from "#veryfront/internal-agents/managed-recovery-input.ts";
import { getInternalAgentStreamRequestSchema } from "#veryfront/internal-agents/schema.ts";
import { createAgentStreamRequestBody } from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";

it("native binding accepts the real projector's absent environment and refuses explicit mismatches", () => {
  const invocation = parseRuntimeAgentRunInvocationValue(
    JSON.parse(createAgentStreamRequestBody()),
  );
  const projected = buildRuntimeAgentControlPlaneStreamRequestFromInvocation(invocation);
  const input = getInternalAgentStreamRequestSchema().parse(projected);
  assertEquals(input.runtimeTargetEnvironmentId, null);
  const id = invocation.run.project.projectId;
  const name = "veryfront-server-5000000001";
  const binding = {
    identity: {
      projectId: id,
      canonicalRunId: id,
      publicRunId: input.runId,
      agentId: input.agentId,
      threadId: input.threadId,
      sourceHash: "a".repeat(64),
    },
    physicalBinding: {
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
    },
  };
  assertNativeRecoveryExecutionBinding(input, binding, id);
  assertNativeRecoveryExecutionBinding(
    { ...input, runtimeTargetEnvironmentId: undefined },
    binding,
    id,
  );
  assertNativeRecoveryExecutionBinding({ ...input, runtimeTargetEnvironmentId: id }, binding, id);
  for (
    const mismatch of [
      { ...input, runtimeTargetEnvironmentId: "20000000-0000-4000-8000-000000000001" },
      { ...input, runId: "wrong-run" },
      { ...input, agentId: "wrong-agent" },
      { ...input, threadId: "wrong-thread" },
      { ...input, sourceProject: invocation.run.project },
    ]
  ) assertThrows(() => assertNativeRecoveryExecutionBinding(mismatch, binding, id));
  assertThrows(() => assertNativeRecoveryExecutionBinding(input, binding, "wrong-project"));
});
