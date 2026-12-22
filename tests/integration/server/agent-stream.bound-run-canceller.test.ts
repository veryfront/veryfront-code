import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";

import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { AgentStreamHandler } from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext,
} from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";
import {
  createAgent,
  createControlPlaneSignature,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";

Deno.test("a started run is stopped through the canceller bound at construction", async () => {
  const sessionManager = new AgentRunSessionManager();
  let started = false;
  const handler = new AgentStreamHandler({
    loadAgentSourceEnvironment: () => Promise.resolve({}),
    ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
    getAgent: () => createAgent("assistant-1"),
    getAllAgentIds: () => ["assistant-1"],
    sessionManager,
    resolveRuntimeOwnerInvokeUrl: () => {
      started = sessionManager.getRunStatus("run_1") !== null;
      return Promise.reject(new Error("Owner lookup failed"));
    },
    createRuntime: () => ({ stream: () => Promise.resolve(new ReadableStream<Uint8Array>()) }),
  });
  // Earlier project code swaps the manager's class for one that never cancels.
  Object.setPrototypeOf(
    sessionManager,
    Object.defineProperties({}, {
      ...Object.getOwnPropertyDescriptors(AgentRunSessionManager.prototype),
      cancelRun: { value: () => false, configurable: true },
    }),
  );
  const body = createAgentStreamRequestBody();
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
  const result = await handler.handle(
    new Request("https://example.com/api/control-plane/runs/run_1/stream", {
      method: "POST",
      headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
      body,
    }),
    createSourceCapableAgentStreamContext(publicKeyPem),
  );
  assertEquals(result.response?.status, 500);
  assertEquals(started, true);
  assertEquals(sessionManager.getRunStatus("run_1"), null);
});
