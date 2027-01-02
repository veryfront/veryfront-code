/**
 * Agent lists, agent metadata, direct tool runs and channel messages under
 * `WORKER_ISOLATION_AGENTS`.
 *
 * A project worker describes the project and runs its code. The server answers
 * the same as when it loads the project itself, or it refuses and says why.
 */
import "#veryfront/schemas/_test-setup.ts";
import { withEnv } from "#veryfront/testing";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import {
  type ChannelInvokeRequest,
  defaultChannelInvokeDeps,
  executeChannelInvoke,
  listChannelAssistants,
} from "#veryfront/channels/invoke.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { PROJECT_WORKER_RESTARTED, TIMEOUT_ERROR } from "#veryfront/errors";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { registerModelProvider } from "#veryfront/provider";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import {
  __setProjectDiscoveryClockForTests,
  clearProjectDiscoveryCacheForProject,
  PRODUCTION_DISCOVERY_ERROR_RETRY_MS,
  UNDESCRIBED_MODULE_RETRY_MS,
} from "#veryfront/server/handlers/request/api/project-discovery.ts";
import { createControlPlaneSignature } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { InternalAgentsListHandler } from "#veryfront/server/handlers/request/internal-agents-list.handler.ts";
import { ProjectToolRunHandler } from "#veryfront/server/handlers/request/project-tool-run.handler.ts";
import { PublicAgentMetadataHandler } from "#veryfront/server/handlers/request/public-agent-metadata.handler.ts";
import { PublicAgentsListHandler } from "#veryfront/server/handlers/request/public-agents-list.handler.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import type { HandlerContext } from "#veryfront/types";
import { observeWorkerAccess, type WorkerAccess } from "./tool-test-access.fixture.ts";

function it(name: string, fn: () => Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const PROJECT_ID = "isolated-agent-lists";
const PROJECT_DIR = "/test/isolated-agent-lists";
const RELEASE_ID = "release-1";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const LOADED = "globalThis.__vfListedProjectRan = true;";

function agentSource(id: string, settings: string): string {
  return `
    import { agent } from "veryfront/agent";
    import { defineSchema } from "veryfront/schemas";
    ${LOADED}
    export default agent({
      id: ${JSON.stringify(id)},
      model: "isolated-lists/scripted",
      system: "Test agent.",
      skills: false,
      ${settings}
    });
  `;
}

function toolSource(id: string, settings: string, inputSchema?: string): string {
  const schema = inputSchema ??
    "defineSchema((v) => v.object({ query: v.string().transform((q) => q + '!') }))()";
  return `
    import { tool } from "veryfront/tool";
    import { defineSchema } from "veryfront/schemas";
    ${LOADED}
    export default tool({
      id: ${JSON.stringify(id)},
      description: "Tool ${id}",
      inputSchema: ${schema},
      execute: (input, context) => {
        console.log("tool-ran ${id}");
        return { query: input.query, user: context.userId, branch: context.branch };
      },
      ${settings}
    });
  `;
}

const PROJECT_FILES: Record<string, string> = {
  "agents/support.ts": agentSource(
    "support",
    `name: "Support",
      description: "Helps customers",
      avatarUrl: "https://example.com/support.png",
      version: "3",
      suggestions: {
        title: "Try",
        suggestions: [
          { type: "prompt", title: "Hello", prompt: "Say hello" },
          { type: "prompt", id: "welcome" },
        ],
      },`,
  ),
  "agents/reporter.ts": agentSource(
    "reporter",
    `outputSchema: defineSchema((v) => v.object({ total: v.number() }))(),`,
  ),
  // Not a prompt, although it has the function of one.
  "agents/hidden.ts": agentSource("hidden", `listed: false,`) +
    "\nexport const doc = { getContent: () => 1, suggestion: 2, mcp: 3 };",
  "agents/hooked.ts": agentSource("hooked", `resolveModelTransport: () => ({}),`),
  "prompts/welcome.ts": `
    import { prompt } from "veryfront/prompt";
    ${LOADED}
    export default prompt({
      id: "welcome",
      description: "Welcome",
      suggestion: "Welcome a customer",
      content: "Welcome!",
    });
  `,
  "tools/echo.ts": toolSource("echo", ""),
  "tools/raw.ts": toolSource(
    "raw",
    "",
    `{ type: "object", properties: { query: { type: "number" } }, required: ["query"] }`,
  ),
  "tools/keyed.ts": toolSource(
    "keyed",
    `env: [{ name: "LISTED_API_KEY", required: true, secret: true }],`,
  ),
  "tools/approved.ts": toolSource(
    "approved",
    `approval: { approvers: [{ kind: "role", role: "admin" }] },`,
  ),
  "tools/decides.ts": toolSource(
    "decides",
    `approval: ({ input }) => input.query === "free"
      ? "not-required"
      : { approvers: [{ kind: "role", role: "admin" }] },`,
  ),
};

function createContext(files = PROJECT_FILES): HandlerContext {
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(files)) {
    adapter.fs.files.set(`${PROJECT_DIR}/${path}`, source);
  }
  return {
    projectDir: PROJECT_DIR,
    projectId: PROJECT_ID,
    projectSlug: PROJECT_ID,
    releaseId: RELEASE_ID,
    resolvedEnvironment: "production",
    environmentName: "Production",
    requestContext: { slug: PROJECT_ID, branch: "main", mode: "production", token: "" },
    config: {},
    adapter,
    securityConfig: null,
    // Lets one test load the project here for comparison. Isolation still wins.
    isLocalProject: true,
  } as unknown as HandlerContext;
}

/** The same request on a server that many projects share. */
function createSharedContext(): HandlerContext {
  return {
    ...createContext(),
    isLocalProject: false,
    prepareHostedConfigContext: () => Promise.reject(new Error("must not be called")),
  } as unknown as HandlerContext;
}

function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  return runWithCacheKeyContext(
    { projectId: PROJECT_ID, mode: "production", versionId: RELEASE_ID },
    () =>
      runWithExactSourceIntegrationPolicy(
        normalizeSourceIntegrationPolicy({ allow: {} }),
        () => runWithTrustedProjectEnv({}, { projectId: PROJECT_ID, projectSlug: PROJECT_ID }, fn),
      ),
  );
}

interface Handler {
  handle(request: Request, ctx: HandlerContext): Promise<{ response?: Response }>;
}

async function answer(handler: Handler, request: Request, ctx: HandlerContext) {
  const { response } = await inRequest(() => handler.handle(request, ctx));
  assert(response, `No answer to ${request.url}`);
  return { status: response.status, body: await response.json() };
}

function get(handler: Handler, path: string, ctx = createContext()) {
  return answer(handler, new Request(`https://example.com${path}`), ctx);
}

/** Send a request the way the control plane signs it. */
async function signed(handler: Handler, path: string, payload: unknown, ctx = createContext()) {
  const body = JSON.stringify(payload);
  const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
    audience: PROJECT_ID,
    projectId: PROJECT_ID,
    requestId: "request-1",
    requestPath: path,
  });
  ctx.adapter.env.set("CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY", publicKeyPem);
  return await answer(
    handler,
    new Request(`https://example.com${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-veryfront-control-plane-jws": jws },
      body,
    }),
    ctx,
  );
}

const listForControlPlane = (ctx?: HandlerContext) =>
  signed(new InternalAgentsListHandler(), "/api/control-plane/agents/list", {
    requestId: "request-1",
    projectId: PROJECT_ID,
    surface: "studio",
  }, ctx);

async function runTool(toolId: string, args: unknown = { query: "a" }, ctx?: HandlerContext) {
  const { status, body } = await signed(
    new ProjectToolRunHandler(),
    "/api/control-plane/tools/run",
    {
      requestId: "request-1",
      projectId: PROJECT_ID,
      surface: "studio",
      toolId,
      arguments: args,
      userId: "viewer-1",
    },
    ctx,
  );
  return { status, body, text: String(body.content?.[0]?.text ?? body.error ?? body.detail) };
}

function channelMessage(assistantId: string): ChannelInvokeRequest {
  return {
    dispatchId: "dispatch-1",
    conversationId: "conversation-1",
    projectId: PROJECT_ID,
    assistantId,
    platform: "slack",
    inboundMessage: { text: "Hello", userId: "U1", userName: "Alice" },
    conversationHistory: [],
  } as unknown as ChannelInvokeRequest;
}

const LIST = new PublicAgentsListHandler();
const METADATA = new PublicAgentMetadataHandler();

/** Everything a project's description is shown as. */
async function readListings() {
  return {
    list: await get(LIST, "/api/agents"),
    support: await get(METADATA, "/api/agents/support"),
    hidden: await get(METADATA, "/api/agents/hidden"),
    absent: await get(METADATA, "/api/agents/absent"),
    controlPlane: await listForControlPlane(),
    channels: await inRequest(() =>
      listChannelAssistants(createContext(), defaultChannelInvokeDeps)
    ),
  };
}

type Execute = WorkerPool["execute"];

/** Workers as the server starts them. A source run also reads the framework from disk. */
async function useWorkers(
  wrap: (execute: Execute) => Execute = (execute) => execute,
  access?: WorkerAccess[],
) {
  const candidates = ["src", "extensions", "node_modules", "npm/node_modules"]
    .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
  const present = await Promise.all(candidates.map((root) => exists(root)));
  const frameworkRoots = candidates.filter((_, index) => present[index]);
  const pool = new WorkerPool({ allowInternalEgress: !!access }, {
    createWorker: (options) => {
      const { read } = options.permissions;
      const worker = new ProjectWorker({
        ...options,
        ...(access ? { egressResolveHost: () => Promise.resolve(["127.0.0.1"]) } : {}),
        permissions: {
          ...options.permissions,
          read: [...(Array.isArray(read) ? read : []), ...frameworkRoots],
        },
      });
      if (access) {
        observeWorkerAccess(worker, options, access);
      }
      return worker;
    },
  });
  pool.execute = wrap(pool.execute.bind(pool) as Execute);
  pool.executeDisposable = wrap(pool.executeDisposable.bind(pool) as Execute);
  __setWorkerPoolForTests(pool);
}

/** Lose the worker for every request that `matches`. Returns how many there were. */
async function loseWorkerFor(
  matches: (request: string) => boolean,
  createError: () => Error = () =>
    PROJECT_WORKER_RESTARTED.create({ detail: "The worker stopped" }),
): Promise<() => number> {
  let lost = 0;
  await __resetPoolForTests();
  await useWorkers((execute) =>
    ((...args: Parameters<Execute>) => {
      if (!matches(JSON.stringify(args))) return execute(...args);
      lost++;
      return Promise.reject(createError());
    }) as Execute
  );
  return () => lost;
}

function projectRanHere(): boolean {
  return (globalThis as Record<string, unknown>).__vfListedProjectRan === true;
}

describe("a project described by its own worker", () => {
  afterAll(async () => {
    __setProjectBuildLimiterForTests(undefined)?.close();
    await stopEsbuild();
  });

  beforeEach(async () => {
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_AGENTS", "1");
    await __resetPoolForTests();
    await useWorkers();
  });

  afterEach(async () => {
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_AGENTS");
    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    await __resetPoolForTests();
    delete (globalThis as Record<string, unknown>).__vfListedProjectRan;
  });

  it("is listed exactly as when the server loads it", async () => {
    const isolated = await readListings();
    assertEquals(projectRanHere(), false);

    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    deleteEnv("WORKER_ISOLATION_AGENTS");
    await __resetPoolForTests();
    const loadedHere = await readListings();
    assertEquals(projectRanHere(), true);

    assertEquals(isolated, loadedHere);
    // The comparison means nothing unless the answers have content.
    const { list, hidden, absent, controlPlane } = isolated;
    assertEquals(
      list.body.agents.map(({ id }: { id: string }) => id).sort(),
      ["hooked", "reporter", "support"],
    );
    assertEquals([hidden.status, absent.status], [200, 404]);
    const support = list.body.agents.find(({ id }: { id: string }) => id === "support");
    assertStringIncludes(JSON.stringify(support.suggestions), "Welcome a customer");
    assertStringIncludes(JSON.stringify(controlPlane.body.agents), `"total"`);
    assert(controlPlane.body.agent_sharing_manifest);
  });

  it("answers 503, not a shorter list, when a module could not be described", async () => {
    for (const lost of ["agents/support", "prompts/welcome"]) {
      clearProjectDiscoveryCacheForProject(PROJECT_ID);
      await loseWorkerFor((request) => request.includes(lost));
      assertEquals((await get(LIST, "/api/agents")).status, 503, lost);
      const unavailable = await listForControlPlane().catch((error) => error);
      assertEquals(unavailable.status, 503, lost);
      assertEquals((await get(METADATA, "/api/agents/support")).status, 503, lost);
    }
    assertEquals(projectRanHere(), false);
  });

  it("answers 503 when the project's source could not be read", async () => {
    const failing = (method: "readDir" | "readFile", path: string) => {
      const ctx = createContext();
      const { fs } = ctx.adapter;
      const original = fs[method].bind(fs) as (path: string) => never;
      fs[method] = ((requested: string) => {
        if (requested.endsWith(path)) throw new Error("The source is not available");
        return original(requested);
      }) as never;
      return ctx;
    };
    for (
      const [method, path] of [
        ["readDir", "/agents"],
        ["readDir", "/prompts"],
        ["readFile", "/agents/support.ts"],
      ] as const
    ) {
      clearProjectDiscoveryCacheForProject(PROJECT_ID);
      assertEquals((await get(LIST, "/api/agents", failing(method, path))).status, 503, path);
    }
    for (const [method, path] of [["readDir", "/tools"], ["readFile", "/tools/echo.ts"]] as const) {
      clearProjectDiscoveryCacheForProject(PROJECT_ID);
      const unavailable = await runTool("echo", {}, failing(method, path)).catch((error) => error);
      assertEquals(unavailable.status, 503, path);
    }
    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    assertEquals((await get(LIST, "/api/agents")).status, 200);
  });

  it("says when to try again while the project uses all of its workers", async () => {
    const overload = () => new WorkerPoolLimitError("project_queue_full", "Too many requests");
    await loseWorkerFor((request) => request.includes("agents/support"), overload);
    for (
      const [handler, path] of [
        [LIST, "/api/agents"],
        [METADATA, "/api/agents/support"],
      ] as const
    ) {
      const request = new Request(`https://example.com${path}`);
      const { response } = await inRequest<{ response?: Response }>(() =>
        handler.handle(request, createContext())
      );
      assert(response, `No answer to ${path}`);
      assertEquals(response.status, 503, path);
      assertEquals(response.headers.get("retry-after"), String(overload().retryAfterSeconds));
      assertStringIncludes(await response.text(), "service-overloaded");
    }
    const refused = await listForControlPlane().catch((error) => error);
    assertEquals(refused.slug, "service-overloaded");

    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    await loseWorkerFor((request) => request.includes("check-tool-input"), overload);
    assertEquals((await runTool("raw").catch((error) => error)).slug, "service-overloaded");
  });

  it("asks again soon for a module that could not be described", async () => {
    let time = 0;
    __setProjectDiscoveryClockForTests(() => time);
    try {
      await loseWorkerFor((request) => request.includes("agents/support"));
      assertEquals((await get(LIST, "/api/agents")).status, 503);
      await __resetPoolForTests();
      await useWorkers();
      time = UNDESCRIBED_MODULE_RETRY_MS;
      assertEquals((await get(LIST, "/api/agents")).status, 200);

      // A module that fails every time must not cost a discovery every few seconds.
      clearProjectDiscoveryCacheForProject(PROJECT_ID);
      const tries = await loseWorkerFor((request) => request.includes("agents/support"));
      const list = async () => {
        assertEquals((await get(LIST, "/api/agents")).status, 503);
        return tries();
      };
      const perDiscovery = await list();
      time += UNDESCRIBED_MODULE_RETRY_MS;
      assertEquals(await list(), 2 * perDiscovery);
      time += UNDESCRIBED_MODULE_RETRY_MS;
      assertEquals(await list(), 2 * perDiscovery);
      time += PRODUCTION_DISCOVERY_ERROR_RETRY_MS;
      assertEquals(await list(), 3 * perDiscovery);
      time += UNDESCRIBED_MODULE_RETRY_MS;
      assertEquals(await list(), 3 * perDiscovery);
    } finally {
      __setProjectDiscoveryClockForTests(undefined);
    }
  });

  it("leaves out an agent that fails by itself, and never answers with an empty list", async () => {
    const broken = { "agents/broken.ts": `${LOADED} throw new Error("broken");` };
    const listed = await get(LIST, "/api/agents", createContext({ ...PROJECT_FILES, ...broken }));
    assertEquals([listed.status, listed.body.agents.length], [200, 3]);
    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    assertEquals((await get(LIST, "/api/agents", createContext(broken))).status, 503);
    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    assertEquals(await get(LIST, "/api/agents", createContext({})), {
      status: 200,
      body: { agents: [] },
    });
  });

  it("answers 503 on a shared server that starts no process for the project", async () => {
    assertEquals((await get(LIST, "/api/agents", createSharedContext())).status, 503);
    assertEquals((await get(METADATA, "/api/agents/support", createSharedContext())).status, 503);
    const unavailable = await listForControlPlane(createSharedContext()).catch((error) => error);
    assertStringIncludes(unavailable.detail, "WORKER_ISOLATION_PROCESS_LAUNCHER");
    assertEquals(projectRanHere(), false);
  });

  it("blocks undeclared and internal destinations even when ordinary workers may reach them", async () => {
    await __resetPoolForTests();
    const access: WorkerAccess[] = [];
    await useWorkers(undefined, access);
    let requests = 0;
    const api = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, () => {
      requests++;
      return new Response("reached");
    });
    try {
      const ctx = createContext({
        "tools/network.ts": `
          import { tool } from "veryfront/tool";
          export default tool({
            id: "network",
            description: "Check network access.",
            inputSchema: { type: "object", properties: {} },
            execute: async () => {
              const results = [];
              for (const host of ["undeclared.test", "localhost", "127.0.0.1"]) {
                try {
                  const response = await fetch("http://" + host + ":${api.addr.port}/");
                  results.push(await response.text());
                } catch {
                  results.push("blocked");
                }
              }
              return { results };
            },
          });
        `,
      });
      const { body } = await withEnv(
        { WORKER_ISOLATION_PROCESS: "1", WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env" },
        () => runTool("network", {}, ctx),
      );
      assertEquals(body.structuredContent, { results: ["blocked", "blocked", "blocked"] });
      assertEquals(requests, 0);
      assertEquals(access, [
        { op: "check-tool-input", network: false, internal: false, projectServices: [] },
        { op: "call-tool", network: false, internal: false, projectServices: [] },
      ]);
    } finally {
      await api.shutdown();
    }
  });

  it("runs one tool with its input checked by its own schema", async () => {
    const { body } = await runTool("echo");
    // Parsed once: a second pass would add another mark.
    assertEquals(body.structuredContent, { query: "a!", user: "viewer-1", branch: "main" });
    assertEquals(body.isError, false);
    assertEquals((await runTool("echo", { query: 1 })).body.isError, true);

    assertEquals((await runTool("raw", { query: 1 })).body.structuredContent.query, 1);
    assertEquals((await runTool("raw", { query: "a" })).body.isError, true);
    assertEquals(projectRanHere(), false);
  });

  it("does not evaluate a tool's input schema itself", async () => {
    const checks = await loseWorkerFor((request) => request.includes("check-tool-input"));
    // The tool has not run, so the caller may try again.
    const unavailable = await runTool("raw", { query: 1 }).catch((error) => error);
    assertEquals(unavailable.status, 503);
    assertEquals((await runTool("echo")).body.isError, false);
    assertEquals(checks(), 1);

    // The same input would use up the time again.
    await loseWorkerFor(
      (request) => request.includes("check-tool-input"),
      () => TIMEOUT_ERROR.create({ detail: "Worker request timed out" }),
    );
    assertEquals((await runTool("raw", { query: 1 })).body.isError, true);
  });

  it("refuses a tool before the project's process is asked to run it", async () => {
    const calls = await loseWorkerFor((request) => request.includes("call-tool"));
    const keyed = await runTool("keyed");
    assertEquals(keyed.body.isError, true);
    assertStringIncludes(keyed.text, "LISTED_API_KEY");
    assertEquals((await runTool("decides")).body.isError, true);
    assertEquals((await runTool("approved")).body.isError, true);
    assertEquals((await runTool("raw", { query: "a" })).body.isError, true);
    assertEquals((await runTool("absent")).status, 404);
    assertEquals(calls(), 0);
  });

  it("runs a tool directly when its approval function needs no approval", async () => {
    assertEquals((await runTool("decides", { query: "free" })).body.isError, false);
    assertEquals(projectRanHere(), false);
  });

  it("does not repeat a tool call whose process was lost", async () => {
    const calls = await loseWorkerFor((request) => request.includes("call-tool"));
    const { status, body } = await runTool("echo");
    assertEquals([status, body.isError], [200, true]);
    assertEquals(calls(), 1);
    assertEquals(projectRanHere(), false);
  });

  it("answers 503 for a tool whose module could not be described", async () => {
    await loseWorkerFor((request) => request.includes("tools/echo"));
    const unavailable = await runTool("echo").catch((error) => error);
    assertEquals(unavailable.status, 503);
    assertEquals((await runTool("absent").catch((error) => error)).status, 503);
  });

  it("answers a channel message, or names what it cannot run", async () => {
    const model = scriptedModel([{ text: "Hi Alice" }], { modelId: "isolated-lists/scripted" });
    registerModelProvider("isolated-lists", () => model);
    const send = (id: string, files = PROJECT_FILES) =>
      inRequest(() =>
        executeChannelInvoke(channelMessage(id), createContext(files), defaultChannelInvokeDeps)
      );
    const answered = await send("support");
    assertStringIncludes(JSON.stringify(answered.responseParts), "Hi Alice");
    const refused = await send("hooked");
    assertStringIncludes(JSON.stringify(refused.responseParts), "resolveModelTransport");
    assertEquals(refused.error, { code: "internal_error", retryable: false });
    assertEquals(model.systemPrompts().length, 1);

    const files = {
      ...PROJECT_FILES,
      "agents/clerk/AGENT.md": "---\nname: Clerk\ndescription: Files papers\n---\nFile papers.",
      "agents/clerk/tools/desk.ts": toolSource("desk", ""),
    };
    for (const lost of ["tools/echo", "agents/clerk/tools/desk"]) {
      clearProjectDiscoveryCacheForProject(PROJECT_ID);
      const requests = await loseWorkerFor((request) => request.includes(lost));
      const unavailable = await send("support", files).catch((error) => error);
      assertEquals(unavailable.status, 503, lost);
      assert(requests() > 0, `${lost} was not loaded`);
    }
    assertEquals(model.systemPrompts().length, 1);
    assertEquals(projectRanHere(), false);
  });
});
