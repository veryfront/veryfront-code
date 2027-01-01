import "#veryfront/schemas/_test-setup.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import type { AgentConfig } from "#veryfront/agent/types.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { defineSchema } from "#veryfront/schemas";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { tool } from "#veryfront/tool";
import { serverLogger } from "#veryfront/utils";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { AgentStreamHandler } from "./agent-stream.handler.ts";
import { createControlPlaneSignature } from "./internal-agent-run.test-helpers.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext as createCtx,
} from "./agent-stream.handler.test-helpers.ts";

const projectId = "10000000-1000-4000-8000-100000000005";

it("writes what the tools and the prompt of an agent run print to the project's logs", async () => {
  const model = scriptedModel([
    { toolCalls: [{ id: "call-1", name: "lookup", input: { query: "private input" } }] },
    { text: "done" },
  ]);
  const printing = agent({
    id: "assistant-1",
    model: model.modelId as AgentConfig["model"],
    system: () => {
      console.log("building the prompt");
      return "Test agent.";
    },
    skills: false,
    maxSteps: 3,
    tools: {
      lookup: tool({
        id: "lookup",
        description: "Look up",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: () => {
          console.log("looking up");
          console.error("lookup failed");
          return "nothing";
        },
      }),
    },
    resolveModelTransport: () => ({ model }),
  });
  const handler = new AgentStreamHandler({
    loadAgentSourceEnvironment: () => Promise.resolve({}),
    ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
    getAgent: () => printing,
    getAllAgentIds: () => ["assistant-1"],
    sessionManager: new AgentRunSessionManager(),
  });
  const body = createAgentStreamRequestBody({ tools: [] });
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
    requestId: "run_1",
    projectId,
  });
  const entries: LogEntry[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => {
    if (entry.event_kind === "route_console") entries.push(entry);
  });
  try {
    await runWithRequestContext(
      {
        logger: serverLogger.child({ project_id: projectId }),
        requestId: "request-1",
        projectId,
      },
      async () => {
        const { response } = await handler.handle(
          new Request("https://example.com/api/control-plane/runs/run_1/stream", {
            method: "POST",
            headers: { "x-veryfront-control-plane-jws": jws },
            body,
          }),
          { ...createCtx(publicKeyPem), projectId },
        );
        assertExists(response);
        const text = await response.text();
        assertEquals(response.status, 200, text);
        assertStringIncludes(text, "done");
      },
    );
  } finally {
    unsubscribe();
  }

  assertEquals(
    entries.map((entry) => [
      entry.level,
      entry.message,
      entry.project_id,
      entry.run_id,
      entry.tool_name,
      entry.context,
    ]),
    [
      ["info", "building the prompt", projectId, "run_1", undefined, undefined],
      ["info", "looking up", projectId, "run_1", "lookup", undefined],
      ["error", "lookup failed", projectId, "run_1", "lookup", undefined],
    ],
  );
});
