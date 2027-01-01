import "#veryfront/schemas/_test-setup.ts";
import type { Agent } from "#veryfront/agent";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createRuntimeAgentStreamResponse,
  PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME,
  type RuntimeAgentStreamExecutionDeps,
} from "./run-stream.ts";
import { AgentRunSessionManager } from "./session-manager.ts";

type ReplayConfig = Agent["config"] & {
  __vfProviderReplayCheckpointTurnComplete?: () => Promise<void>;
};

async function completedBoundary(
  security: Agent["config"]["security"],
  supported: boolean,
  inherited?: true,
): Promise<Record<string, unknown>> {
  const agent = {
    id: "caller",
    config: { id: "caller", model: "test/caller", system: "Test.", security },
  } as Agent;
  const deps = {
    sessionManager: new AgentRunSessionManager(),
    providerReplayCheckpointEmissionEnabled: true,
    streamedPIIInheritanceSupported: supported,
    persistProviderReplayCheckpoint: () => Promise.resolve(),
    createRuntime: (runtimeAgent: Agent) => ({
      stream: async () => {
        await (runtimeAgent.config as ReplayConfig).__vfProviderReplayCheckpointTurnComplete?.();
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('data: {"type":"text-delta","delta":"ok"}\n\n'),
            );
            controller.close();
          },
        });
      },
    }),
  } satisfies RuntimeAgentStreamExecutionDeps;
  const response = await createRuntimeAgentStreamResponse(
    {
      agentId: "caller",
      threadId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      messages: [],
      tools: [],
      context: [],
      ...(inherited ? { forwardedProps: { runtimeOverrides: { filterStreamedPII: true } } } : {}),
    },
    agent,
    deps,
  );
  const frame = (await response.text()).split("\n\n").find((value) =>
    value.startsWith(`event: ${PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME}\n`)
  );
  assertExists(frame);
  const data = /^data: (.+)$/m.exec(frame)?.[1];
  assertExists(data);
  return JSON.parse(data);
}

describe("effective caller masking on private replay boundaries", () => {
  for (
    const [name, security, inherited, expected] of [
      ["own enabled setting", { output: { filterStreamedPII: true } }, undefined, true],
      ["inherited enabled setting", undefined, true, true],
      ["unset setting", undefined, undefined, false],
      ["own disabled setting", { output: { filterStreamedPII: false } }, true, false],
      ["disabled security", false, true, false],
    ] as const
  ) {
    it(`reports ${name} to a supporting control plane`, async () => {
      const boundary = await completedBoundary(security, true, inherited);
      assertEquals(boundary.callerFiltersStreamedPII, expected);
    });
  }

  it("keeps the previous boundary shape for older control planes", async () => {
    const boundary = await completedBoundary({ output: { filterStreamedPII: true } }, false);
    assertEquals(Object.hasOwn(boundary, "callerFiltersStreamedPII"), false);
  });
});
