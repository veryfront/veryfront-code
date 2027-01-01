import "#veryfront/schemas/_test-setup.ts";
import { type Agent, agent as defineAgent } from "#veryfront/agent";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME } from "#veryfront/internal-agents/run-stream.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { AgentStreamHandler } from "./agent-stream.handler.ts";
import { createControlPlaneSignature } from "./internal-agent-run.test-helpers.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext,
} from "./agent-stream.handler.test-helpers.ts";

type ReplayConfig = Agent["config"] & {
  __vfProviderReplayCheckpointTurnComplete?: () => Promise<void>;
};

describe("agent stream masking inheritance negotiation", () => {
  for (const header of ["1", "0", undefined]) {
    it(`reports caller masking only for capability ${header ?? "absent"}`, async () => {
      const handler = new AgentStreamHandler({
        loadAgentSourceEnvironment: () => Promise.resolve({}),
        ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
        getAgent: () =>
          defineAgent({
            id: "assistant-1",
            model: "test/caller",
            system: "Test.",
            skills: false,
            security: { output: { filterStreamedPII: true } },
          }),
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        providerReplayCheckpointEmissionEnabled: true,
        createRunScopedProviderReplayCheckpointPersister: () => () => Promise.resolve(),
        createRuntime: (runtimeAgent) => ({
          stream: async () => {
            await (runtimeAgent.config as ReplayConfig)
              .__vfProviderReplayCheckpointTurnComplete?.();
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
      });
      const body = createAgentStreamRequestBody();
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
        requestId: "run_1",
        projectId: "10000000-1000-4000-8000-100000000005",
        audience: "test-project",
      });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "x-veryfront-control-plane-jws": jws,
            ...(header === undefined ? {} : { "X-Veryfront-Streamed-PII-Inheritance": header }),
          },
          body,
        }),
        {
          ...createSourceCapableAgentStreamContext(publicKeyPem),
          projectId: "10000000-1000-4000-8000-100000000005",
          projectSlug: "test-project",
        },
      );
      assertExists(result.response);
      const text = await result.response.text();
      assertEquals(result.response.status, 200, text);
      const frame = text.split("\n\n").find((value) =>
        value.startsWith(`event: ${PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME}\n`)
      );
      assertExists(frame, text);
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      assertExists(data);
      assertEquals(JSON.parse(data).callerFiltersStreamedPII, header === "1" ? true : undefined);
    });
  }
});
