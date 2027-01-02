/**
 * MCP servers and sandboxes of agents under `WORKER_ISOLATION_AGENTS`.
 *
 * The agents are described by a real project worker. The server connects to
 * their MCP servers and attaches to their sandbox.
 */
import "#veryfront/schemas/_test-setup.ts";
import { checkProjectProcess, fixtureCredential } from "./runner-inputs.fixture.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing";
import { withMockHostTransport } from "#veryfront/testing/mock-fetch.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import type { Agent } from "#veryfront/agent/types.ts";
import { assertWorkerAgentSupported } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import type { DiscoveryResult } from "#veryfront/discovery";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createRuntimeAgentStreamResponse } from "#veryfront/internal-agents/run-stream.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import type {
  AgentServiceSandboxToolsOptions,
  AgentServiceSandboxToolsResult,
} from "#veryfront/sandbox/agent-service-tools.ts";
import type { CreateSandboxBashTool } from "#veryfront/sandbox/shell-tools.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
} from "#veryfront/security/sandbox/worker-pool.ts";
import {
  clearProjectDiscoveryCacheForProject,
  ensureProjectDiscovery,
} from "#veryfront/server/handlers/request/api/project-discovery.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import type { HandlerContext } from "#veryfront/types";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const PROJECTS = ["isolated-servers-one", "isolated-servers-two"] as const;
const PROJECT_DIR = "/test/isolated-agent-servers";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");

function agentSource(id: string, settings = ""): string {
  return `
    import { agent } from "veryfront/agent";
    export default agent({
      id: ${JSON.stringify(id)},
      model: "isolated-servers/scripted",
      system: "Agent ${id}.",
      skills: false,
      maxSteps: 3,
      ${settings}
    });
  `;
}

function serverSetting(url: string, token: string, more = ""): string {
  return `mcpServers: [{
    id: "docs",
    transport: { type: "http", url: ${JSON.stringify(url)} },
    auth: { type: "bearer", token: ${JSON.stringify(token)} },
    ${more}
  }],`;
}

function inProject<T>(
  projectId: string,
  fn: () => Promise<T>,
  env: Record<string, string> = {},
): Promise<T> {
  return runWithCacheKeyContext(
    { projectId, mode: "preview", versionId: "main" },
    () =>
      runWithExactSourceIntegrationPolicy(
        normalizeSourceIntegrationPolicy({ allow: {} }),
        () => runWithTrustedProjectEnv(env, { projectId, projectSlug: projectId }, fn),
      ),
  );
}

function discover(projectId: string, files: Record<string, string>): Promise<DiscoveryResult> {
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(files)) {
    adapter.fs.files.set(`${PROJECT_DIR}/${path}`, source);
  }
  const ctx = {
    projectDir: PROJECT_DIR,
    projectId,
    projectSlug: projectId,
    resolvedEnvironment: "preview",
    requestContext: { slug: projectId, branch: "main", mode: "preview", token: "" },
    adapter,
    securityConfig: null,
    isLocalProject: false,
    // Selects discovery through a project worker.
    prepareHostedConfigContext: () => Promise.reject(new Error("must not be called")),
  } as unknown as HandlerContext;
  return inProject(projectId, () => ensureProjectDiscovery(ctx));
}

/** A source run also needs the framework's source, which a compiled worker embeds. */
async function useWorkersThatReadTheFramework(
  limits: ConstructorParameters<typeof WorkerPool>[0] = {},
): Promise<void> {
  const candidates = ["src", "extensions", "node_modules", "npm/node_modules"]
    .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
  const present = await Promise.all(candidates.map((root) => exists(root)));
  const frameworkRoots = candidates.filter((_, index) => present[index]);
  __setWorkerPoolForTests(
    new WorkerPool(limits, {
      createWorker: (options) => {
        const { read } = options.permissions;
        return new ProjectWorker({
          ...options,
          permissions: {
            ...options.permissions,
            read: [...(Array.isArray(read) ? read : []), ...frameworkRoots],
          },
        });
      },
    }),
  );
}

type McpCall = { host: string; authorization: string | null; method: string };

/** An MCP server per host. Each lists `search` and a tool named after its host. */
function mcpServers(calls: McpCall[]): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init as RequestInit);
    const { hostname } = new URL(request.url);
    const body = await request.json();
    calls.push({
      host: hostname,
      authorization: request.headers.get("Authorization"),
      method: body.method,
    });
    const name = hostname.split(".")[0]!;
    // Let other runs in between.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const tool = (toolName: string) => ({
      name: toolName,
      description: toolName,
      inputSchema: { type: "object", properties: {} },
    });
    const result = body.method === "tools/list"
      ? { resultType: "complete", tools: [tool("search"), tool(`${name}_only`)] }
      : { resultType: "complete", content: [{ type: "text", text: `found by ${name}` }] };
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  };
}

/** Runs the agent with a model that calls `search` once. */
function useSearchingModel() {
  const model = scriptedModel(
    [
      { toolCalls: [{ id: "call-1", name: "search", input: {} }] },
      { text: "done" },
    ],
    { modelId: "isolated-servers/scripted" },
  );
  registerModelProvider("isolated-servers", () => model);
  return model;
}

describe("MCP servers and sandboxes of agents in the project worker", () => {
  beforeEach(async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await __resetPoolForTests();
    await useWorkersThatReadTheFramework();
  });

  afterEach(async () => {
    for (const projectId of PROJECTS) clearProjectDiscoveryCacheForProject(projectId);
    clearModelProviders();
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    await __resetPoolForTests();
  });

  afterAll(async () => {
    __setProjectBuildLimiterForTests(undefined)?.close();
    await stopEsbuild();
  });

  it("keeps the servers of two projects and of two agents apart", async () => {
    const [one, two] = await Promise.all(PROJECTS.map((projectId, index) =>
      discover(projectId, {
        "agents/reader.ts": agentSource(
          "reader",
          serverSetting(`https://server${index}.example.test/mcp`, `token-${index}`),
        ),
        "agents/plain.ts": agentSource("plain"),
      })
    ));
    const calls: McpCall[] = [];
    const run = (index: number, agent: Agent, runId: string) =>
      inProject(PROJECTS[index]!, () => {
        assertWorkerAgentSupported(agent);
        return agent.generate({
          input: "Search",
          context: { runId, authToken: "run-token" },
        });
      });
    registerModelProvider("isolated-servers", () =>
      scriptedModel([
        ({ tools }) => {
          // The catalog of this run only, whichever run reaches the model first.
          const names = (tools ?? []).map((tool) => (tool as { name: string }).name);
          const own = names.filter((name) => name.endsWith("_only"));
          return own.length === 0
            ? { text: JSON.stringify(own) }
            : { toolCalls: [{ id: JSON.stringify(own), name: "search", input: {} }] };
        },
        { text: "done" },
      ], { modelId: "isolated-servers/scripted" }));

    await withMockHostTransport(mcpServers(calls), async () => {
      const responses = await Promise.all([
        run(0, one!.agents.get("reader")!, "run-a"),
        run(1, two!.agents.get("reader")!, "run-b"),
        run(0, one!.agents.get("reader")!, "run-c"),
        run(0, one!.agents.get("plain")!, "run-d"),
      ]);
      assertEquals(
        responses.map(({ toolCalls }) => toolCalls.map(({ id, result }) => [id, result])),
        [
          [['["server0_only"]', "found by server0"]],
          [['["server1_only"]', "found by server1"]],
          [['["server0_only"]', "found by server0"]],
          [],
        ],
      );
      assertEquals(responses[3]!.text, "[]");
    });
    // Each server sees the token its own agent names, and no credential of a run.
    assertEquals(
      new Set(calls.map(({ host, authorization }) => `${host} ${authorization}`)),
      new Set([
        "server0.example.test Bearer token-0",
        "server1.example.test Bearer token-1",
      ]),
    );
  });

  it("asks the project's process for the URL and credentials of a server", async () => {
    const authToken = fixtureCredential();
    const marker = crypto.randomUUID();
    const source = agentSource(
      "reader",
      `mcpServers: [{
        id: "docs",
        transport: { type: "http", url: () => \`https://\${getEnv("DOCS_HOST")}.example.test/mcp\` },
        auth: { type: "bearer", token: ({ userId, ...context }) =>
          [loaded ?? "unset", getEnv("DOCS_TOKEN"), userId, "authToken" in context].join("/") },
      }, {
        id: "notes",
        transport: { type: "http", url: "https://notes.example.test/mcp" },
        auth: { type: "headers", headers: async () =>
          new Headers({ Authorization: process.env.DOCS_TOKEN ?? "" }) },
      }],`,
    );
    const files = {
      "agents/reader.ts": `
        import { getEnv } from "veryfront/platform/env";
        globalThis.__vfProjectCodeRan = true;
        const loaded = getEnv("DOCS_TOKEN");
        ${source}
      `,
    };
    const calls: McpCall[] = [];
    await checkProjectProcess({ authToken }, [marker], async () => {
      const agents: Agent[] = [];
      for (const projectId of PROJECTS) {
        agents.push((await discover(projectId, files)).agents.get("reader")!);
      }
      registerModelProvider("isolated-servers", () =>
        scriptedModel([
          { toolCalls: [{ id: "call-1", name: "search", input: {} }] },
          { text: "done" },
        ], { modelId: "isolated-servers/scripted" }));
      const run = (index: number, userId: string) =>
        inProject(PROJECTS[index]!, () => {
          assertWorkerAgentSupported(agents[index]!);
          return agents[index]!.generate({
            input: "Search",
            context: { runId: `run-${userId}`, userId, authToken },
          });
        }, { DOCS_HOST: `server${index}`, DOCS_TOKEN: `token-${index}` });
      await withMockHostTransport(mcpServers(calls), async () => {
        const responses = await Promise.all([run(0, marker), run(0, "user-b"), run(1, "user-c")]);
        assertEquals(
          responses.map(({ toolCalls }) => toolCalls[0]?.result),
          ["found by server0", "found by server0", "found by server1"],
        );
      });
      // A listing shows neither the functions nor what they gave.
      assertEquals(JSON.stringify(agents[0]!.config).includes("token-0"), false);
    });
    // The variables are set when a function runs, and not while the module loads to be described.
    const seen = (project: number, userId: string) => {
      const token = `token-${project}`;
      return `server${project}.example.test Bearer ${token}/${token}/${userId}/false`;
    };
    assertEquals(
      new Set(calls.map(({ host, authorization }) => `${host} ${authorization}`)),
      new Set([
        seen(0, marker),
        seen(0, "user-b"),
        seen(1, "user-c"),
        "notes.example.test token-0",
        "notes.example.test token-1",
      ]),
    );
    assertEquals((globalThis as Record<string, unknown>).__vfProjectCodeRan, undefined);
  });

  it("refuses a fixed token that reads a variable while the module loads", async () => {
    const { agents } = await discover(PROJECTS[0], {
      "agents/reader.ts": `
        import { getEnv } from "veryfront/platform/env";
        ${
        agentSource(
          "reader",
          `mcpServers: [{
            id: "docs",
            transport: { type: "http", url: "https://server0.example.test/mcp" },
            auth: { type: "bearer", token: getEnv("DOCS_TOKEN") },
          }],`,
        )
      }
      `,
    });
    await assertRejects(
      () =>
        inProject(
          PROJECTS[0],
          () => agents.get("reader")!.generate({ input: "Search" }),
          { DOCS_TOKEN: "token-0" },
        ),
      Error,
      "cannot run in a project worker: mcpServers",
    );
  });

  it("does not connect to a private address that a function gives", async () => {
    let reached = 0;
    const internal = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, () => {
      reached++;
      return new Response();
    });
    try {
      const url = `http://127.0.0.1:${internal.addr.port}/mcp`;
      const { agents } = await discover(PROJECTS[0], {
        "agents/reader.ts": agentSource(
          "reader",
          `mcpServers: [{ id: "docs", transport: { type: "http", url: () => "${url}" } }],`,
        ),
      });
      const model = scriptedModel([{ text: "done" }], { modelId: "isolated-servers/scripted" });
      registerModelProvider("isolated-servers", () => model);
      await inProject(PROJECTS[0], () => agents.get("reader")!.generate({ input: "Search" }));
      assertEquals(model.toolNames(0), []);
      assertEquals(reached, 0);
    } finally {
      await internal.shutdown();
    }
  });

  it("drops a server whose function hangs, and soon frees the worker", async () => {
    const files = (hang: string) => ({
      "agents/reader.ts": agentSource(
        "reader",
        `mcpServers: [{
          id: "stuck",
          transport: { type: "http", url: "https://stuck.example.test/mcp" },
          auth: { type: "bearer", token: () => { ${hang} } },
        }, {
          id: "docs",
          transport: { type: "http", url: () => "https://server0.example.test/mcp" },
        }],`,
      ),
    });
    const names = async (hang: string) => {
      clearProjectDiscoveryCacheForProject(PROJECTS[0]);
      const { agents } = await discover(PROJECTS[0], files(hang));
      const model = scriptedModel([{ text: "done" }], { modelId: "isolated-servers/scripted" });
      registerModelProvider("isolated-servers", () => model);
      const started = performance.now();
      await withMockHostTransport(
        mcpServers([]),
        () => inProject(PROJECTS[0], () => agents.get("reader")!.generate({ input: "Search" })),
      );
      assertEquals(performance.now() - started < 40_000, true);
      return model.toolNames(0);
    };
    assertEquals(await names("return new Promise(() => {});"), ["search", "server0_only"]);
    // A function that never lets go of the process stops the others of its round too.
    assertEquals(await names("while (true);"), []);
  });

  it("waits for a worker when more runs start than the project has workers and queue", async () => {
    const { agents } = await discover(PROJECTS[0], {
      "agents/reader.ts": agentSource(
        "reader",
        `mcpServers: [{
          id: "docs",
          transport: { type: "http", url: "https://server0.example.test/mcp" },
          auth: { type: "bearer", token: ({ userId }) => "for-" + userId },
        }],`,
      ),
    });
    await __resetPoolForTests();
    await useWorkersThatReadTheFramework({
      maxWorkersPerProject: 2,
      maxQueuedRequestsPerProject: 1,
    });
    registerModelProvider(
      "isolated-servers",
      () => scriptedModel([{ text: "done" }], { modelId: "isolated-servers/scripted" }),
    );
    const calls: McpCall[] = [];
    await withMockHostTransport(
      mcpServers(calls),
      () =>
        Promise.all(
          Array.from({ length: 8 }, (_, index) =>
            inProject(PROJECTS[0], () =>
              agents.get("reader")!.generate({
                input: "Search",
                context: { runId: `run-${index}`, userId: `user-${index}` },
              }))),
        ),
    );
    assertEquals(
      calls.map(({ authorization }) => authorization).toSorted(),
      Array.from({ length: 8 }, (_, index) => `Bearer for-user-${index}`),
    );
  });

  it("ends a token function that hangs when its run is cancelled", async () => {
    const { agents } = await discover(PROJECTS[0], {
      "agents/reader.ts": agentSource(
        "reader",
        `mcpServers: [{
          id: "docs",
          transport: { type: "http", url: "https://server0.example.test/mcp" },
          auth: { type: "bearer", token: () => { while (true); } },
        }],`,
      ),
    });
    const calls: McpCall[] = [];
    const model = useSearchingModel();
    const cancel = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => cancel.abort(new Error("cancelled by the caller")), 3_000);
    try {
      await withMockHostTransport(mcpServers(calls), () =>
        assertRejects(
          () =>
            inProject(
              PROJECTS[0],
              () => agents.get("reader")!.generate({ input: "Search", signal: cancel.signal }),
            ),
          Error,
          "cancelled by the caller",
        ));
    } finally {
      clearTimeout(timer);
    }
    // The function ends with its run, long before its own time limit of a minute.
    assertEquals(performance.now() - started < 30_000, true);
    assertEquals([calls.length, model.callCount], [0, 0]);
  });

  it("applies the tool filter of a server", async () => {
    const { agents } = await discover(PROJECTS[0], {
      "agents/reader.ts": agentSource(
        "reader",
        serverSetting("https://server0.example.test/mcp", "t", `toolPolicy: { deny: ["search"] },`),
      ),
    });
    const calls: McpCall[] = [];
    const model = useSearchingModel();
    await withMockHostTransport(
      mcpServers(calls),
      () =>
        inProject(PROJECTS[0], () => agents.get("reader")!.generate({ input: "Search" }))
          .catch(() => undefined),
    );
    assertEquals(model.toolNames(0).includes("server0_only"), true);
    assertEquals(model.toolNames(0).includes("search"), false);
    assertEquals(calls.some(({ method }) => method === "tools/call"), false);
  });

  it("does not connect to a private address or follow a redirect", async () => {
    let reached = 0;
    const internal = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, () => {
      reached++;
      return new Response();
    });
    const internalUrl = `http://127.0.0.1:${internal.addr.port}/mcp`;
    try {
      const { agents } = await discover(PROJECTS[0], {
        "agents/internal.ts": agentSource("internal", serverSetting(internalUrl, "t")),
        "agents/moved.ts": agentSource(
          "moved",
          serverSetting("https://moved.example.test/mcp", "t"),
        ),
      });
      // A server that cannot be listed offers no tools. The run goes on without it.
      const offeredTools = async (id: string) => {
        const agent = agents.get(id)!;
        const model = scriptedModel([{ text: "done" }], {
          modelId: "isolated-servers/scripted",
        });
        registerModelProvider("isolated-servers", () => model);
        await inProject(PROJECTS[0], () => {
          assertWorkerAgentSupported(agent);
          return agent.generate({ input: "Search" });
        });
        return model.toolNames(0);
      };
      assertEquals(await offeredTools("internal"), []);
      const requests: string[] = [];
      await withMockHostTransport((input) => {
        requests.push(new URL(String(input)).host);
        return Promise.resolve(
          new Response(null, { status: 307, headers: { Location: internalUrl } }),
        );
      }, async () => assertEquals(await offeredTools("moved"), []));
      assertEquals(new Set(requests), new Set(["moved.example.test"]));
      assertEquals(reached, 0);
    } finally {
      await internal.shutdown();
    }
  });

  it("does not read a tool list beyond the limits", async () => {
    const { agents } = await discover(PROJECTS[0], {
      "agents/reader.ts": agentSource(
        "reader",
        serverSetting("https://server0.example.test/mcp", "t"),
      ),
    });
    const offeredTools = async (filler: number) => {
      const model = scriptedModel([{ text: "done" }], { modelId: "isolated-servers/scripted" });
      registerModelProvider("isolated-servers", () => model);
      await withMockHostTransport(async (input, init) => {
        const { id } = await new Request(input, init as RequestInit).json();
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            resultType: "complete",
            tools: [{
              name: "search",
              description: "",
              inputSchema: { type: "object", properties: {} },
            }],
            _meta: { filler: "x".repeat(filler) },
          },
        });
      }, () => inProject(PROJECTS[0], () => agents.get("reader")!.generate({ input: "Search" })));
      return model.toolNames(0);
    };
    assertEquals(await offeredTools(1024 * 1024), ["search"]);
    assertEquals(await offeredTools(3 * 1024 * 1024), []);
  });

  it("uses the server's platform connection only for the server's own project", async () => {
    const files = {
      "agents/implicit.ts": agentSource("implicit", "tools: { get_file: true },"),
      "agents/explicit.ts": agentSource(
        "explicit",
        `tools: { get_file: true }, mcpServers: [{ kind: "veryfront-api" }],`,
      ),
      "agents/notes.md": "---\nname: Notes\nmodel: isolated-servers/scripted\n" +
        "tools: [get_file]\nmcp-servers:\n  - kind: veryfront-api\n---\n\nHelp.\n",
    };
    const projects = await Promise.all(PROJECTS.map((projectId) => discover(projectId, files)));
    const callsOf = async (index: number, id: string) => {
      const calls: McpCall[] = [];
      registerModelProvider(
        "isolated-servers",
        () => scriptedModel([{ text: "done" }], { modelId: "isolated-servers/scripted" }),
      );
      const failure = await withMockHostTransport(
        mcpServers(calls),
        () =>
          inProject(
            PROJECTS[index]!,
            () => projects[index]!.agents.get(id)!.generate({ input: "Search" }),
          )
            .then(() => undefined, (error: Error) => error.message),
      );
      return { asked: calls.length > 0, failure };
    };
    await withEnv({
      VERYFRONT_API_TOKEN: "synthetic",
      VERYFRONT_API_URL: "https://api.example.test",
      VERYFRONT_PROJECT_SLUG: PROJECTS[0],
    }, async () => {
      for (const id of ["implicit", "explicit", "notes"]) {
        assertEquals((await callsOf(0, id)).asked, true, id);
        const { asked, failure } = await callsOf(1, id);
        assertEquals(asked, false, id);
        if (id !== "implicit") assertStringIncludes(failure ?? "", "set up for another project");
      }
    });
  });

  it("attaches only to a sandbox of the run's project", async () => {
    const requests: string[] = [];
    const api = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (request) => {
      const id = new URL(request.url).pathname.split("/").at(-1);
      requests.push(`${id} ${request.headers.get("Authorization")}`);
      return Response.json({
        project_id: id === "own" ? PROJECTS[0] : PROJECTS[1],
        access_scope: "project",
      });
    });
    const sandboxes: AgentServiceSandboxToolsOptions[] = [];
    const start = (agent: Agent) =>
      inProject(PROJECTS[0], () =>
        createRuntimeAgentStreamResponse(
          {
            threadId: crypto.randomUUID(),
            runId: crypto.randomUUID(),
            messages: [],
            tools: [],
            context: [],
          },
          agent,
          {
            sessionManager: new AgentRunSessionManager(),
            projectAgentSandbox: {
              apiUrl: `http://127.0.0.1:${api.addr.port}`,
              authToken: "run-token",
              projectId: PROJECTS[0],
            },
            createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
            createAgentServiceSandboxTools: (options) => {
              sandboxes.push(options);
              return Promise.resolve({
                tools: {},
                sandbox: {} as AgentServiceSandboxToolsResult["sandbox"],
                closeSandbox: () => Promise.resolve(),
              });
            },
            createRuntime: () => ({
              stream: () =>
                Promise.resolve(new ReadableStream<Uint8Array>({ start: (c) => c.close() })),
            }),
          },
        ));
    try {
      const settings = (sandbox: string) => `tools: { bash: true }, sandbox: ${sandbox},`;
      const { agents } = await discover(PROJECTS[0], {
        "agents/own.ts": agentSource("own", settings(`{ id: "own" }`)),
        "agents/other.ts": agentSource("other", settings(`{ id: "other" }`)),
        "agents/project.ts": agentSource("project", settings(`{ projectId: "${PROJECTS[1]}" }`)),
        "agents/endpoint.ts": agentSource(
          "endpoint",
          settings(`{ id: "own", endpoint: "http://127.0.0.1:${api.addr.port}" }`),
        ),
      });
      const response = await start(agents.get("own")!);
      await response.text();
      assertEquals(
        sandboxes.map(({ sandboxId, sandboxEndpoint, deleteOnClose, getProjectId }) => [
          sandboxId,
          sandboxEndpoint,
          deleteOnClose,
          getProjectId?.(),
        ]),
        [["own", undefined, false, PROJECTS[0]]],
      );
      await assertRejects(() => start(agents.get("other")!), Error, "no shared sandbox");
      await assertRejects(() => start(agents.get("project")!), Error, "its own project");
      await assertRejects(
        () => Promise.resolve().then(() => assertWorkerAgentSupported(agents.get("endpoint")!)),
        Error,
        "cannot run in a project worker: sandbox",
      );
      assertEquals(requests, ["own Bearer run-token", "other Bearer run-token"]);
      assertEquals(sandboxes.length, 1);
    } finally {
      await api.shutdown();
    }
  });

  it("gives code and Markdown agents the same platform servers", async () => {
    const markdown = (servers: string) =>
      `---\nname: Notes\nmodel: isolated-servers/scripted\nmcp-servers:\n${servers}\n---\n\nHelp.\n`;
    const result = await discover(PROJECTS[0], {
      "agents/code.ts": agentSource(
        "code",
        `mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: ["get_file"] } }],`,
      ),
      "agents/notes.md": markdown(
        "  - kind: veryfront-api\n    toolPolicy:\n      allow: [get_file]",
      ),
      "agents/remote.md": markdown(
        "  - id: docs\n    transport:\n      type: http\n      url: https://docs.example.test/mcp",
      ),
    });
    const [code, notes] = ["code", "notes"].map((id) => result.agents.get(id)!);
    for (const agent of [code!, notes!]) assertWorkerAgentSupported(agent);
    assertEquals(code!.config.mcpServers, notes!.config.mcpServers);
    assertEquals(result.agents.has("remote"), false);
    assertStringIncludes(result.errors.map(({ file }) => file).join(), "remote.md");
  });
});
