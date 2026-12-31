import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { RemoteToolSource, ToolExecutionContext } from "#veryfront/tool";
import { executeConfiguredTool, getAvailableTools } from "#veryfront/agent/runtime/tool-helpers.ts";
import { createHostedProjectRemoteToolSources } from "#veryfront/agent/hosted/project-remote-tool-source.ts";
import { useServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { createDefaultHostedChatRuntime } from "#veryfront/agent/hosted/default-chat-runtime.ts";
import { registerHostedToolRunAuthorization } from "#veryfront/agent/hosted/tool-run-authorization.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";

const MCP_URL = "https://93.184.216.34/mcp";
const RUN_TOOL = "veryfront__get_run";
const PROFILE_TOOL = "veryfront__get_tool_access_profile";

type FakeServer = {
  /** Every JSON-RPC request, as `method` or `tools/call <name>`. */
  requests: string[];
  /** Project path of every catalog listing, in order. */
  listedProjects: string[];
  count(request: string): number;
  listReceived: PromiseWithResolvers<void>;
  profileReceived: PromiseWithResolvers<void>;
  /** The tools the next listing advertises. */
  tools: string[];
  /** Answer the next `n` listings with HTTP 500. */
  failListings: number;
  /** Answer the next `n` calls of the run tool with a JSON-RPC unknown-tool error. */
  unknownRunToolCalls: number;
  /** Held open until released, so concurrent listings overlap. */
  listGate?: Promise<void>;
  /** Holds access profile answers open until released. */
  profileGate?: Promise<void>;
  /** Answer the next `n` access profile calls with HTTP 400. */
  failProfiles?: number;
};

function createFakeServer(): FakeServer {
  const server: FakeServer = {
    requests: [],
    listedProjects: [],
    count: (request) => server.requests.filter((entry) => entry === request).length,
    listReceived: Promise.withResolvers<void>(),
    profileReceived: Promise.withResolvers<void>(),
    tools: [RUN_TOOL, PROFILE_TOOL],
    failListings: 0,
    unknownRunToolCalls: 0,
  };
  return server;
}

function fakeFetch(server: FakeServer): typeof globalThis.fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = await request.json();
    const method = typeof body.method === "string" ? body.method : "";
    const name = typeof body.params?.name === "string" ? body.params.name : "";
    server.requests.push(method === "tools/call" ? `tools/call ${name}` : method);

    if (method === "tools/list") {
      server.listedProjects.push(new URL(request.url).pathname);
      server.listReceived.resolve();
      await server.listGate;
      if (server.failListings > 0) {
        server.failListings--;
        return new Response("upstream unavailable", { status: 500 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: server.tools.map((tool) => ({
            name: tool,
            description: `${tool} description`,
            inputSchema: { type: "object", properties: { run_id: { type: "string" } } },
          })),
        },
      });
    }

    if (name === PROFILE_TOOL) {
      server.profileReceived.resolve();
      await server.profileGate;
      if (server.failProfiles) {
        server.failProfiles--;
        return new Response("session required", { status: 400 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          structuredContent: {
            version: 1,
            freshness: {
              resolved_at: new Date().toISOString(),
              valid_for_ms: 600_000,
              fail_closed_on_expiry: true,
            },
            families: [],
          },
        },
      });
    }

    if (name === RUN_TOOL && server.unknownRunToolCalls > 0) {
      server.unknownRunToolCalls--;
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32602, message: `Unknown tool: ${RUN_TOOL}` },
      });
    }

    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: { structuredContent: { status: "completed" } },
    });
  };
}

/** The tool sources one hosted run builds, with mutable project and branch. */
function createRun(scope: { projectId: string; branchId: string | null }): RemoteToolSource[] {
  return createHostedProjectRemoteToolSources({
    authToken: "test-run-token",
    apiMcpUrl: MCP_URL,
    mcpServers: [{ kind: "veryfront-api" }],
    getProjectId: () => scope.projectId,
    defaultProjectId: () => scope.projectId,
    getActiveBranchId: () => scope.branchId,
  });
}

function runContext(scope: { projectId: string }): ToolExecutionContext {
  return { projectId: scope.projectId, runId: "run-1" };
}

/** Prepare one model step: list every tool the run can call. */
async function prepareStep(
  sources: RemoteToolSource[],
  context: ToolExecutionContext,
): Promise<string[]> {
  const definitions = await getAvailableTools(true, {
    includeIntegrationTools: false,
    remoteToolSources: sources,
    remoteToolContext: context,
  });
  return definitions.map(({ name }) => name).filter((name) => name === RUN_TOOL);
}

function callRunTool(
  sources: RemoteToolSource[],
  context: ToolExecutionContext,
): Promise<unknown> {
  return executeConfiguredTool(
    RUN_TOOL,
    { run_id: "run-1" },
    {},
    context,
    undefined,
    sources,
  );
}

/** Resolve once `promise` settles, or fail with `message` after five seconds. */
async function settlesWithin(promise: Promise<void>, message: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("hosted remote tool catalog per-run cache", () => {
  for (const admitted of [true, false]) {
    it(`reuses startup discovery through the first hosted call (admitted: ${admitted})`, async () => {
      using _catalog = useServedCatalogForTests();
      const server = createFakeServer();
      const options = {
        projectId: "project-1",
        branchId: "branch-1",
        runId: "run-1",
        agentId: "catalog-agent",
        authToken: "test-run-token",
        instructions: "Check the run.",
        model: "test/hosted-catalog",
        allowedTools: [RUN_TOOL],
      };
      if (admitted) {
        registerHostedToolRunAuthorization(options, {
          projectId: options.projectId,
          runId: options.runId,
        });
      }
      const model = scriptedModel([
        { toolCalls: [{ id: "run-call", name: RUN_TOOL, input: { run_id: options.runId } }] },
        { text: "done" },
      ], { provider: "test", modelId: options.model });
      clearModelProviders();
      registerModelProvider("test", () => model);
      try {
        const order: string[] = [];
        const respond = fakeFetch(server);
        let markProfileDispatched!: () => void;
        const profileDispatched = new Promise<void>((resolve) => markProfileDispatched = resolve);
        await withMockFetch(async (input, init) => {
          // Observe the transport synchronously, before reading the request body yields.
          const body = init?.body;
          const message = typeof body === "string" ? JSON.parse(body) : undefined;
          if (message?.method === "tools/list") {
            // A bound hosted run requests the profile before its catalog can answer.
            if (admitted) {
              await settlesWithin(
                profileDispatched,
                "the access profile was not requested while the catalog was listed",
              );
            }
            const response = await respond(input, init);
            order.push("catalog answered");
            return response;
          }
          if (message?.params?.name !== PROFILE_TOOL) {
            return respond(input, init);
          }
          order.push("profile dispatched");
          markProfileDispatched();
          const response = await respond(input, init);
          order.push("profile answered");
          return response;
        }, async () => {
          const phases: string[] = [];
          const runtime = await createDefaultHostedChatRuntime({
            traceRemoteTools: (name, operation) => {
              phases.push(name);
              if (name === "chat.normalizeRemoteCatalog") order.push("normalize");
              return operation();
            },
            sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
            options,
            config: {
              apiUrl: "https://93.184.216.34",
              apiMcpUrl: MCP_URL,
              mcpServers: [{ kind: "veryfront-api" }],
            },
            // The account has no approval rules.
            approvalFetch: () => Promise.resolve(Response.json({ data: [] })),
            buildLocalTools: () => ({}),
            preloadLatestConversationUserText: false,
          });
          try {
            assertEquals(server.count("tools/list"), 1);
            if (admitted) {
              // A bound hosted run requests the profile while the catalog is listed.
              assertEquals(order[0], "profile dispatched");
              assertEquals(
                order.indexOf("profile dispatched") < order.indexOf("catalog answered"),
                true,
              );
              assertEquals(order.filter((step) => step === "normalize"), ["normalize"]);
            } else {
              assertEquals(order, [
                "catalog answered",
                "profile dispatched",
                "normalize",
                "profile answered",
              ]);
            }
            assertEquals(phases, [
              "chat.listRemoteTools",
              "chat.fetchRemoteCatalog",
              "chat.fetchToolAccessProfile",
              "chat.normalizeRemoteCatalog",
              "chat.listRemoteToolNames",
            ]);
            const stream = await runtime.agent.stream({
              messages: [],
              abortSignal: new AbortController().signal,
            });
            for await (const _chunk of stream.toUIMessageStream()) { /* drain both steps */ }
            assertEquals(server.count(`tools/call ${RUN_TOOL}`), 1);
            assertEquals(server.count("tools/list"), 1);
            assertEquals(server.count(`tools/call ${PROFILE_TOOL}`), 1);
            const count = (phase: string) => phases.filter((name) => name === phase).length;
            assertEquals(count("chat.fetchRemoteCatalog"), 1);
            assertEquals(count("chat.fetchToolAccessProfile"), 1);
            assertEquals(count("chat.prepareRemoteTool"), 1);
            assertEquals(count("chat.executeRemoteTool"), 1);
            assertEquals(count("chat.normalizeRemoteCatalog"), 1);
            assertEquals(count("chat.listRemoteToolNames"), 1);
            assertEquals(
              count("chat.copyRemoteCatalog") + count("chat.listRemoteToolNames"),
              count("chat.listRemoteTools") + count("chat.prepareRemoteTool"),
            );
          } finally {
            await runtime.cleanup();
          }
        });
      } finally {
        clearModelProviders();
      }
    });
  }

  it("lists the catalog once across the steps and tool calls of one run", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: "branch-1" };
    const sources = createRun(scope);
    const context = runContext(scope);

    await withMockFetch(fakeFetch(server), async () => {
      for (let step = 0; step < 3; step++) {
        assertEquals(await prepareStep(sources, context), [RUN_TOOL]);
        assertEquals(await callRunTool(sources, context), { status: "completed" });
        assertEquals(await callRunTool(sources, context), { status: "completed" });
      }
    });

    assertEquals(server.count("tools/list"), 1);
    assertEquals(server.count(`tools/call ${PROFILE_TOOL}`), 1);
    assertEquals(server.count(`tools/call ${RUN_TOOL}`), 6);
  });

  it("shares one in-flight catalog fetch between parallel tool calls", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: null };
    const sources = createRun(scope);
    const context = runContext(scope);
    let release!: () => void;
    server.listGate = new Promise((resolve) => release = resolve);

    await withMockFetch(fakeFetch(server), async () => {
      const calls = Promise.all([1, 2, 3, 4].map(() => callRunTool(sources, context)));
      try {
        await settlesWithin(server.listReceived.promise, "catalog listing was not requested");
      } finally {
        release();
        await calls;
      }
      assertEquals(await calls, Array(4).fill({ status: "completed" }));
    });

    assertEquals(server.count("tools/list"), 1);
    assertEquals(server.count(`tools/call ${RUN_TOOL}`), 4);
  });

  it("requests the access profile while the catalog listing is in flight", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: null };
    const sources = createRun(scope);
    const context = { ...runContext(scope), runIdBindsToolAuthorization: true };
    let release!: () => void;
    server.listGate = new Promise((resolve) => release = resolve);

    await withMockFetch(fakeFetch(server), async () => {
      const step = prepareStep(sources, context);
      try {
        await settlesWithin(server.listReceived.promise, "catalog listing was not requested");
        await settlesWithin(server.profileReceived.promise, "access profile was not requested");
        assertEquals(server.count("tools/list"), 1);
        assertEquals(server.count(`tools/call ${PROFILE_TOOL}`), 1);
      } finally {
        release();
        await step;
      }
      assertEquals(await step, [RUN_TOOL]);
      assertEquals(await callRunTool(sources, context), { status: "completed" });
      assertEquals(await prepareStep(sources, context), [RUN_TOOL]);
    });

    assertEquals(server.count("tools/list"), 1);
    assertEquals(server.count(`tools/call ${PROFILE_TOOL}`), 1);
  });

  it("ends a failed listing only after its access profile request settles", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: null };
    const sources = createRun(scope);
    const context = { ...runContext(scope), runIdBindsToolAuthorization: true };
    let release!: () => void;
    server.profileGate = new Promise((resolve) => release = resolve);
    server.failListings = 1;

    await withMockFetch(fakeFetch(server), async () => {
      let ended = false;
      const step = prepareStep(sources, context).finally(() => ended = true);
      try {
        await settlesWithin(server.listReceived.promise, "catalog listing was not requested");
        await settlesWithin(server.profileReceived.promise, "access profile was not requested");
        assertEquals(server.count("tools/list"), 1);
        // Let the mock listing failure propagate before releasing the profile response.
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEquals(ended, false);
      } finally {
        release();
        await step;
      }
      assertEquals(await step, []);
      assertEquals(await prepareStep(sources, context), [RUN_TOOL]);
    });

    assertEquals(server.count("tools/list"), 2);
    assertEquals(server.count(`tools/call ${PROFILE_TOOL}`), 1);
  });

  it("requests the access profile again when the early request fails", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: null };
    const sources = createRun(scope);
    const context = { ...runContext(scope), runIdBindsToolAuthorization: true };
    server.failProfiles = 1;

    await withMockFetch(fakeFetch(server), async () => {
      assertEquals(await prepareStep(sources, context), [RUN_TOOL]);
    });

    assertEquals(server.count("tools/list"), 1);
    assertEquals(server.count(`tools/call ${PROFILE_TOOL}`), 2);
  });

  it("refetches the catalog when the project or branch changes", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: "branch-1" as string | null };
    const sources = createRun(scope);

    await withMockFetch(fakeFetch(server), async () => {
      await prepareStep(sources, runContext(scope));
      await callRunTool(sources, runContext(scope));
      assertEquals(server.count("tools/list"), 1);

      scope.branchId = "branch-2";
      await prepareStep(sources, runContext(scope));
      await callRunTool(sources, runContext(scope));
      assertEquals(server.count("tools/list"), 2);

      scope.projectId = "project-2";
      await prepareStep(sources, runContext(scope));
      await callRunTool(sources, runContext(scope));
      assertEquals(server.count("tools/list"), 3);
    });

    assertEquals(server.listedProjects, [
      "/projects/project-1/mcp",
      "/projects/project-1/mcp",
      "/projects/project-2/mcp",
    ]);
  });

  it("returns an unknown-tool answer as is and refetches the catalog for the next call", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: null };
    const sources = createRun(scope);
    const context = runContext(scope);

    await withMockFetch(fakeFetch(server), async () => {
      await prepareStep(sources, context);
      server.unknownRunToolCalls = 1;
      server.tools = [PROFILE_TOOL];
      const answer = await callRunTool(sources, context);
      assertEquals((answer as { json_rpc_code?: number }).json_rpc_code, -32602);
      assertEquals(server.count("tools/list"), 1);

      await assertRejects(() => callRunTool(sources, context), Error);
    });

    // The unknown-tool answer is never replayed; the next call refetches once.
    assertEquals(server.count("tools/list"), 2);
    assertEquals(server.count(`tools/call ${RUN_TOOL}`), 1);
  });

  it("finds a tool the server adds during the run with one refetch", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: null };
    const sources = createRun(scope);
    const context = runContext(scope);
    server.tools = [PROFILE_TOOL];

    await withMockFetch(fakeFetch(server), async () => {
      assertEquals(await prepareStep(sources, context), []);
      server.tools = [RUN_TOOL, PROFILE_TOOL];
      assertEquals(await callRunTool(sources, context), { status: "completed" });
      assertEquals(await prepareStep(sources, context), [RUN_TOOL]);
    });

    assertEquals(server.count("tools/list"), 2);
    assertEquals(server.count(`tools/call ${RUN_TOOL}`), 1);
  });

  it("refetches once, then refuses a tool no catalog lists", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: null };
    const sources = createRun(scope);
    const context = runContext(scope);

    await withMockFetch(fakeFetch(server), async () => {
      await prepareStep(sources, context);
      await assertRejects(() =>
        executeConfiguredTool(
          "veryfront__not_a_tool",
          {},
          {},
          context,
          undefined,
          sources,
        )
      );
    });

    assertEquals(server.count("tools/list"), 2);
    assertEquals(server.count("tools/call veryfront__not_a_tool"), 0);
  });

  it("does not cache a failed catalog fetch", async () => {
    const server = createFakeServer();
    const scope = { projectId: "project-1", branchId: null };
    const sources = createRun(scope);
    const context = runContext(scope);

    await withMockFetch(fakeFetch(server), async () => {
      server.failListings = 1;
      assertEquals(await prepareStep(sources, context), []);
      assertEquals(await prepareStep(sources, context), [RUN_TOOL]);
      assertEquals(await callRunTool(sources, context), { status: "completed" });
    });

    assertEquals(server.count("tools/list"), 2);
  });

  it("does not share a cached catalog between runs", async () => {
    const server = createFakeServer();
    const firstScope = { projectId: "project-1", branchId: null };
    const secondScope = { projectId: "project-1", branchId: null };
    const firstRun = createRun(firstScope);
    const secondRun = createRun(secondScope);

    await withMockFetch(fakeFetch(server), async () => {
      await prepareStep(firstRun, runContext(firstScope));
      await callRunTool(firstRun, runContext(firstScope));
      await prepareStep(secondRun, runContext(secondScope));
      await callRunTool(secondRun, runContext(secondScope));
    });

    assertEquals(server.count("tools/list"), 2);
    assertEquals(server.count(`tools/call ${PROFILE_TOOL}`), 2);
  });
});
