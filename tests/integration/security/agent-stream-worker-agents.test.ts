import "#veryfront/schemas/_test-setup.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { loadWorkerAgentModule } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { runWorkerAgentWork } from "#veryfront/agent/hosted/worker-agent-work.ts";
import { agent } from "#veryfront/agent/factory.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import {
  AgentStreamHandler,
  withVeryfrontPlatformRemoteTools,
} from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import {
  createAgentStreamRequestBody,
  createSourceCapableAgentStreamContext as createCtx,
} from "#veryfront/server/handlers/request/agent-stream.handler.test-helpers.ts";

/** Starts a run of an agent the project worker described with `unsupported` settings. */
async function startRun(unsupported: string[]): Promise<{ response: Response; runs: number }> {
  const module = await loadWorkerAgentModule(() =>
    Promise.resolve({
      items: [{
        kind: "agent",
        exportNames: ["default"],
        config: { id: "assistant-1", system: "Test agent.", skills: false },
        systemFunction: false,
        inlineTools: {},
        unsupported,
      }],
    })
  );
  let runs = 0;
  const handler = new AgentStreamHandler({
    loadAgentSourceEnvironment: () => Promise.resolve({}),
    ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
    getAgent: () => module.default as Agent,
    getAllAgentIds: () => ["assistant-1"],
    sessionManager: new AgentRunSessionManager(),
    createRuntime: () => ({
      stream: () => {
        runs++;
        return Promise.resolve(new ReadableStream<Uint8Array>({ start: (c) => c.close() }));
      },
    }),
  });
  const body = createAgentStreamRequestBody();
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
  const result = await handler.handle(
    new Request("https://example.com/api/control-plane/runs/run_1/stream", {
      method: "POST",
      headers: { "x-veryfront-control-plane-jws": jws },
      body,
    }),
    createCtx(publicKeyPem),
  );
  assertExists(result.response);
  return { response: result.response, runs };
}

describe("agent stream with agents in the project worker", () => {
  afterEach(async () => {
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    await __resetPoolForTests();
  });

  it("refuses an agent the worker cannot fully run, and names the setting", async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await __resetPoolForTests();

    const refused = await startRun(["onToolResult"]);
    assertEquals([refused.response.status, refused.runs], [400, 0]);
    assertStringIncludes(await refused.response.text(), "onToolResult");

    const started = await startRun([]);
    assertEquals(started.response.status, 200);
    await started.response.text();
    assertEquals(started.runs, 1);
  });

  it("adds the default platform tools only when the agent omits mcpServers", async () => {
    for (const [mcpServers, expected] of [[undefined, 1], [[], 0]] as const) {
      const authored = agent({
        id: "platform-tools-agent",
        model: "test/model",
        system: "Test agent.",
        skills: false,
        tools: { get_file: true },
        ...(mcpServers ? { mcpServers: [...mcpServers] } : {}),
      });
      const module = await loadWorkerAgentModule(async (input) =>
        JSON.parse(JSON.stringify(
          await runWorkerAgentWork({
            module: { authored },
            moduleId: "platform-tools",
            input,
            signal: new AbortController().signal,
          }),
        ))
      );
      for (const target of [authored, module.authored as Agent]) {
        let listings = 0;
        const prepared = await withVeryfrontPlatformRemoteTools({
          agent: target,
          token: "synthetic-token",
          projectId: "project-1",
          ownRemoteToolSource: () => ({
            id: "veryfront-api",
            listTools: () => {
              listings++;
              return Promise.resolve([{ name: "get_file", description: "", parameters: {} }]);
            },
            executeTool: () => Promise.reject(new Error("unused")),
          }),
        });
        const { __vfRemoteToolSources: sources = [] } = prepared.config as {
          __vfRemoteToolSources?: unknown[];
        };
        assertEquals([listings, sources.length], [expected, expected]);
      }
    }
  });
});
