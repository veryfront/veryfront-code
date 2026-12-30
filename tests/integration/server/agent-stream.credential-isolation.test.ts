import "#veryfront/schemas/_test-setup.ts";
import { loadWorkerAgentModule } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import {
  AGENT_KNOWLEDGE_SEARCH_SERVICE,
  AGENT_SANDBOX_REQUEST_SERVICE,
} from "#veryfront/agent/hosted/worker-agent-work-protocol.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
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

describe("worker host services during an isolated agent stream", () => {
  it("keeps private authority for knowledge and sandbox calls out of the worker", async () => {
    const observed: string[] = [];
    let workerCalled = false;
    const module = await loadWorkerAgentModule(async (work, options) => {
      if (work.op === "describe-module") {
        return {
          items: [{
            kind: "tool",
            exportNames: ["lookup"],
            tool: {
              id: "lookup",
              description: "Lookup",
              parameters: { type: "object", properties: {} },
              parsesInput: false,
              unsupported: [],
            },
          }],
        };
      }
      if (work.op !== "call-tool") throw new Error("Unexpected work");
      workerCalled = true;
      assertEquals("authToken" in (work.context ?? {}), false);
      const services = options?.hostServices;
      assertExists(services);
      const signal = new AbortController().signal;
      const call = async (name: string, input: unknown) => {
        const result = await services[name](JSON.stringify(input), { signal } as never);
        assertEquals(JSON.parse(result as string).error, undefined);
      };
      await call(AGENT_KNOWLEDGE_SEARCH_SERVICE, { input: { query: "fixture" }, config: {} });
      await call(AGENT_SANDBOX_REQUEST_SERVICE, {
        id: crypto.randomUUID(),
        request: { method: "GET", path: "/sandboxes" },
      });
      return { result: "done" };
    });
    const handler = new AgentStreamHandler({
      loadAgentSourceEnvironment: () => Promise.resolve({}),
      ensureProjectDiscovery: () => Promise.resolve(createEmptyDiscoveryResult()),
      getAgent: () => createAgent("assistant-1"),
      getAllAgentIds: () => ["assistant-1"],
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: async (_messages, context) => {
          assertEquals(context?.authToken, undefined);
          await (module.lookup as Tool).execute({}, context);
          return new ReadableStream<Uint8Array>({ start: (c) => c.close() });
        },
      }),
    });
    const body = createAgentStreamRequestBody({
      credentials: { authToken: "fixture-invocation-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, { requestId: "run_1" });
    await withMockFetch((input, init) => {
      const request = new Request(input, init);
      assertEquals(request.headers.get("authorization"), "Bearer fixture-project-runtime-token");
      observed.push(
        new URL(request.url).pathname,
      );
      return Promise.resolve(
        Response.json({
          query: "fixture",
          mode: "search",
          limit: 8,
          data: [],
          returned: 0,
          total_matches: 0,
          page_info: { self: null, first: null, next: null, prev: null },
          shard: { shard_index: 0, shard_count: 1, total_items: 0 },
        }),
      );
    }, async () => {
      const result = await handler.handle(
        new Request("https://example.com/api/control-plane/runs/run_1/stream", {
          method: "POST",
          headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
          body,
        }),
        { ...createCtx(publicKeyPem), proxyToken: "fixture-project-runtime-token" },
      );
      assertExists(result.response);
      assertEquals(result.response.status, 200);
      await result.response.text();
    });
    assertEquals(workerCalled, true);
    assertEquals(observed, ["/projects/demo-project/files", "/sandboxes"]);
  });
});
