import "#veryfront/schemas/_test-setup.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { getEnv } from "#veryfront/platform/compat/process.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { AgentStreamHandler } from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import {
  createAgent,
  createControlPlaneSignature,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext as createCtx,
} from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";

describe("in-process run credential isolation", () => {
  for (const surface of ["environment", "token file", "tool context"] as const) {
    it(`keeps the run credential out of the project ${surface}`, async () => {
      let observed: unknown;
      let executed = false;
      const handler = new AgentStreamHandler({
        loadAgentSourceEnvironment: () =>
          Promise.resolve({
            VERYFRONT_API_TOKEN: "fixture-project-variable-token",
            VERYFRONT_API_TOKEN_FILE: "/fixture/token",
          }),
        ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
        getAgent: () => createAgent("assistant-1"),
        getAllAgentIds: () => ["assistant-1"],
        sessionManager: new AgentRunSessionManager(),
        createRuntime: () => ({
          stream: (_messages, context) => {
            executed = true;
            if (surface === "tool context") observed = context?.authToken;
            else {
              const key = surface === "environment"
                ? "VERYFRONT_API_TOKEN"
                : "VERYFRONT_API_TOKEN_FILE";
              observed = getEnv(key);
            }
            return Promise.resolve(
              new ReadableStream<Uint8Array>({
                start: (controller) => controller.close(),
              }),
            );
          },
        }),
      });
      const body = createAgentStreamRequestBody({
        credentials: { authToken: "fixture-invocation-token" },
      });
      const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-veryfront-control-plane-jws": jws,
          },
          body,
        }),
        { ...createCtx(publicKeyPem), proxyToken: "fixture-project-runtime-token" },
      );
      assertExists(result.response);
      assertEquals(result.response.status, 200);
      await result.response.text();
      assertEquals(executed, true);
      assertEquals(observed, undefined);
    });
  }
});
