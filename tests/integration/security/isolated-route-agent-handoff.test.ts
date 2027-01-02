/**
 * An API route that hands its request to one of the project's agents, on a
 * server that loads no project code.
 *
 * The route and the agent's tool run in processes of the project's own. The
 * server runs the agent loop from what those processes describe.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import {
  type ApplicationInferenceAdmissionCallback,
  runWithApplicationInferenceAdmission,
} from "#veryfront/agent/runtime/application-inference-admission.ts";
import { FakeDeployedChatApi } from "#veryfront/chat/backend/deployed-api.test-helpers.ts";
import { chatOwnerOf } from "#veryfront/chat/backend/owner.ts";
import { servedCatalogPayload } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { registerModelProvider } from "#veryfront/provider";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
  type WorkerPoolLimitConfig,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { ApiHandlerWrapper } from "#veryfront/server/handlers/request/api/api-handler-wrapper.ts";
import { resetApiHandler } from "#veryfront/server/handlers/request/api/pages-api-handler.ts";
import { clearProjectDiscoveryCacheForProject } from "#veryfront/server/handlers/request/api/project-discovery.ts";
import { prepareProjectWork } from "#veryfront/server/handlers/request/api/project-work-runner.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { runMiddlewareInWorker } from "#veryfront/server/runtime-handler/worker-middleware.ts";
import type { HandlerContext } from "#veryfront/types";

const PROJECT_ID = "isolated-route-agent-handoff";
const OTHER_PROJECT_ID = "isolated-route-mcp-other";
const SAVED_PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_DIR = "/test/isolated-route-agent-handoff";
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const LOADED = "globalThis.__vfHandoffProjectRan = true;";

const RUNNER_SETTINGS = {
  WORKER_ISOLATION_ENABLED: "1",
  WORKER_ISOLATION_API: "1",
  WORKER_ISOLATION_AGENTS: "1",
  WORKER_ISOLATION_PROCESS: "1",
  // Any program that runs its arguments is a launcher.
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
};

/** Values of the run that only the server may set. */
const ROUTE_CONTEXT = {
  apiUrl: "https://route-value.example",
  authToken: "route-value-token",
  projectId: "route-value-project",
  projectSlug: "route-value-slug",
  releaseId: "route-value-release",
  branch: "route-value-branch",
  environmentName: "route-value-environment",
  productionMode: true,
  runIdBindsToolAuthorization: true,
  unknownSetting: "route-value-unknown",
};

function agentSource(id: string, settings = ""): string {
  return `
    import { agent } from "veryfront/agent";
    ${LOADED}
    export default agent({
      id: "${id}",
      model: "route-handoff/scripted",
      system: "Test agent.",
      skills: false,
      tools: { where: true },
      ${settings}
    });
  `;
}

function routeSource(args: string): string {
  return `
    import { createAgUiHandler } from "veryfront/agent";
    ${LOADED}
    export const POST = createAgUiHandler(${args});
  `;
}

const PROJECT_FILES: Record<string, string> = {
  "agents/assistant.ts": agentSource("assistant"),
  "agents/hooked.ts": agentSource(
    "hooked",
    `listed: false, middleware: [(_context, next) => next()],`,
  ),
  "app/api/named/route.ts": routeSource(`"assistant", { context: { team: "north" } }`),
  "app/api/unnamed/route.ts": routeSource(""),
  "agents/saver.ts": agentSource("saver", "listed: false,")
    .replace("route-handoff/scripted", "veryfront-cloud/openai/gpt-test"),
  "app/api/saved/route.ts": routeSource(`"saver", { durable: true }`) +
    "export { POST as GET, POST as DELETE };",
  "app/api/saved-object/route.ts": `
    import { agent, createAgUiHandler } from "veryfront/agent";
    ${LOADED}
    const own = agent({ id: "own", model: "route-handoff/scripted", system: "Test agent." });
    export const POST = createAgUiHandler({ agent: own, durable: true });
  `,
  "app/api/hooked/route.ts": routeSource(`"hooked"`),
  "agents/chooser.ts": agentSource("chooser", `listed: false,`).replace("where", "decides"),
  "app/api/chooser/route.ts": routeSource(`"chooser"`),
  "middleware.ts": `
    ${LOADED}
    export default async (_ctx, next) => {
      const response = await next();
      response?.headers.set("x-middleware-pid", String(Deno.pid));
      return response;
    };
  `,
  "tools/decides.ts": `
    import { tool } from "veryfront/tool";
    import { defineSchema } from "veryfront/schemas";
    ${LOADED}
    export default tool({
      id: "decides",
      description: "Needs a decision",
      inputSchema: defineSchema((v) => v.object({}))(),
      approval: () => "not-required",
      execute: () => "decided",
    });
  `,
  "agents/reader.ts": agentSource("reader", `listed: false, knowledge: true,`)
    .replace("where: true", "who: true"),
  "app/api/reader/route.ts": routeSource(
    `"reader", { context: ${JSON.stringify({ ...ROUTE_CONTEXT, userId: "visitor-1" })} }`,
  ),
  "app/api/hook/route.ts": routeSource(
    `"reader", {
      context: { userId: "visitor-1" },
      beforeStream: ({ context, lastUserText }) => ({
        prepend: [
          { role: "system", trusted: true, parts: [{ type: "text", text: "Rule of the route" }] },
          { role: "system", parts: [{ type: "text", text: "Found for " + lastUserText }] },
        ],
        context: { ...context, ...${JSON.stringify(ROUTE_CONTEXT)}, userId: "visitor-2" },
      }),
    }`,
  ),
  "tools/who.ts": `
    import { tool } from "veryfront/tool";
    import { defineSchema } from "veryfront/schemas";
    ${LOADED}
    export default tool({
      id: "who",
      description: "Report the call's context",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: (_input, context) => "context " + JSON.stringify(context) + " end",
    });
  `,
  "app/api/absent/route.ts": routeSource(`"absent"`),
  "app/api/plain/route.ts": `${LOADED} export const POST = () => Response.json({ pid: Deno.pid });`,
  "tools/where.ts": `
    import { tool } from "veryfront/tool";
    import { getEnv } from "veryfront/platform/env";
    import { defineSchema } from "veryfront/schemas";
    ${LOADED}
    export default tool({
      id: "where",
      description: "Report the process",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => "tool process " + Deno.pid + " in " + getEnv("REGION"),
    });
  `,
};

function createSharedContext(
  files: Record<string, string>,
  projectId = PROJECT_ID,
  releaseId?: string,
): HandlerContext {
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(files)) {
    adapter.fs.files.set(`${PROJECT_DIR}/${path}`, source);
  }
  return {
    projectDir: PROJECT_DIR,
    projectId,
    projectSlug: projectId,
    resolvedEnvironment: releaseId ? "production" : "preview",
    ...(releaseId ? { releaseId } : {}),
    requestContext: {
      slug: projectId,
      branch: "main",
      mode: releaseId ? "production" : "preview",
      token: "",
    },
    config: {},
    adapter,
    securityConfig: null,
    isLocalProject: false,
    // Marks a server that many projects share.
    prepareHostedConfigContext: () => Promise.reject(new Error("must not be called")),
  } as unknown as HandlerContext;
}

/** Workers as the server starts them. A source run also reads the framework from disk. */
async function useWorkers(
  overloadedFor?: string,
  limits: Partial<WorkerPoolLimitConfig> = {},
): Promise<WorkerPool> {
  const candidates = ["src", "extensions", "node_modules", "npm/node_modules"]
    .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
  const present = await Promise.all(candidates.map((root) => exists(root)));
  const frameworkRoots = candidates.filter((_, index) => present[index]);
  const pool = new WorkerPool(limits, {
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
  });
  const execute = pool.execute.bind(pool) as (...args: unknown[]) => Promise<never>;
  pool.execute =
    ((...args: unknown[]) =>
      overloadedFor && JSON.stringify(args).includes(overloadedFor)
        ? Promise.reject(new WorkerPoolLimitError("project_queue_full", "Too many requests"))
        : execute(...args)) as typeof pool.execute;
  __setWorkerPoolForTests(pool);
  return pool;
}

interface PostOptions {
  projectId?: string;
  releaseId?: string;
  files?: Record<string, string>;
  agentId?: string;
  /** A file whose source cannot be read. */
  unreadable?: string;
  /** Puts the project's middleware in front of the route. */
  middleware?: boolean;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  method?: string;
  query?: string;
  signal?: AbortSignal;
  /** More of what the server knows about the request. */
  context?: Partial<HandlerContext>;
  /** Admits the model calls of the request. */
  admit?: ApplicationInferenceAdmissionCallback;
}

async function post(
  route: string,
  options: PostOptions = {},
): Promise<{ status: number; body: string; headers: Headers }> {
  const response = await open(route, options);
  // The agent streams after the handler has returned, outside its context.
  return {
    status: response.status,
    body: await response.text(),
    headers: response.headers,
  };
}

async function open(
  route: string,
  {
    files = PROJECT_FILES,
    projectId = PROJECT_ID,
    releaseId,
    agentId,
    unreadable,
    middleware,
    admit,
    method = "POST",
    query = "",
    context,
    ...sent
  }: PostOptions,
): Promise<Response> {
  const ctx = { ...createSharedContext(files, projectId, releaseId), ...context };
  const { fs } = ctx.adapter;
  const readFile = fs.readFile.bind(fs);
  fs.readFile = (path) =>
    unreadable && path.endsWith(unreadable)
      ? Promise.reject(new Error("The source is not available"))
      : readFile(path);
  const request = new Request(`https://example.com/api/${route}${query}`, {
    method,
    signal: sent.signal,
    headers: { "content-type": "application/json", ...sent.headers },
    body: method !== "POST" ? undefined : JSON.stringify(
      sent.body ?? {
        threadId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        messages: [{ id: crypto.randomUUID(), role: "user", content: "Where do you run?" }],
        ...(agentId ? { agentId } : {}),
      },
    ),
  });
  const response = await runWithCacheKeyContext(
    { projectId, mode: releaseId ? "production" : "preview", versionId: releaseId ?? "main" },
    () =>
      runWithExactSourceIntegrationPolicy(
        normalizeSourceIntegrationPolicy({ allow: {} }),
        () =>
          runWithTrustedProjectEnv(
            { REGION: "north" },
            { projectId, projectSlug: projectId },
            async () => {
              const callRoute = async () =>
                (await new ApiHandlerWrapper(PROJECT_DIR, ctx.adapter).handle(request, ctx))
                  .response;
              const handle = async () =>
                middleware
                  ? await runMiddlewareInWorker({
                    run: await prepareProjectWork(ctx, {
                      kind: "middleware",
                      scopeId: `middleware:${PROJECT_ID}`,
                      file: "middleware.ts",
                    }),
                    sourceFile: "middleware.ts",
                    request,
                    identity: null,
                    next: callRoute,
                  })
                  : await callRoute();
              return admit
                ? await runWithApplicationInferenceAdmission(admit, handle)
                : await handle();
            },
          ),
      ),
  );
  assert(response, `No answer to ${route}`);
  return response;
}

function scriptModel(): ReturnType<typeof scriptedModel> {
  const model = scriptedModel([
    { toolCalls: [{ id: "call-1", name: "where", input: {} }] },
    { text: "done" },
  ], { modelId: "route-handoff/scripted" });
  registerModelProvider("route-handoff", () => model);
  return model;
}

describe("a route that hands its request to an agent", { ignore: !isDeno }, () => {
  function it(name: string, fn: () => Promise<void>): void {
    bddIt(name, async () => {
      await fn();
      assertEquals((globalThis as Record<string, unknown>).__vfHandoffProjectRan, undefined);
    });
  }

  beforeEach(async () => {
    for (const [name, value] of Object.entries(RUNNER_SETTINGS)) setEnv(name, value);
    await __resetPoolForTests();
    await useWorkers();
  });

  afterEach(async () => {
    for (const name of Object.keys(RUNNER_SETTINGS)) deleteEnv(name);
    clearProjectDiscoveryCacheForProject(PROJECT_ID);
    clearProjectDiscoveryCacheForProject(OTHER_PROJECT_ID);
    await resetApiHandler();
    await __resetPoolForTests();
    delete (globalThis as Record<string, unknown>).__vfHandoffProjectRan;
  });

  for (const route of ["named", "unnamed"]) {
    it(`answers from the agent of a ${route} route, with its tool in another process`, async () => {
      scriptModel();
      const { status, body } = await post(route);
      assertEquals(status, 200, body);
      const pid = Number(/tool process (\d+)/.exec(body)?.[1]);
      assert(pid > 0 && pid !== Deno.pid, body);
      assertStringIncludes(body, `${pid} in north`);
      assertStringIncludes(body, "done");
    });
  }

  it("serves discovered resources and prompts through an authenticated MCP route in a project process", async () => {
    const route = `
      import { createMCPServer } from "veryfront/mcp";
      ${LOADED}
      export const POST = createMCPServer({
        enabled: true,
        auth: { type: "bearer", validate: (token) => token === "fixture-mcp" },
      }).createHTTPHandler();
    `;
    function files(label: string) {
      return {
        "app/api/mcp/route.ts": route,
        "resources/people/[id].ts": `
          import { resource } from "veryfront/resource";
          import { defineSchema } from "veryfront/schemas";
          ${LOADED}
          export default resource({
            pattern: "/${label}/:id", description: "Profile",
            paramsSchema: defineSchema(v => v.object({ id: v.string().transform(id => id.toUpperCase()) }))(),
            load: ({ id }) => ({ id, label: "${label}", pid: Deno.pid }),
          });
        `,
        "resources/contact.ts": `
          import { resource } from "veryfront/resource";
          import { defineSchema } from "veryfront/schemas";
          export default resource({ pattern: "hello://${label}", description: "Contact", paramsSchema: defineSchema(v => v.object({}))(), load: () => "${label}" });
        `,
        "prompts/greet.ts": `
          import { prompt } from "veryfront/prompt";
          ${LOADED}
          export default prompt({ id: "greet", description: "Greeting", generate: ({ name }) => "${label}: " + name });
        `,
        "prompts/hidden.ts": `
          import { prompt } from "veryfront/prompt";
          export default prompt({ id: "hidden", description: "Hidden", content: "hidden", mcp: { enabled: false } });
        `,
      };
    }
    async function client(projectId: string, label: string, releaseId?: string) {
      const options = { projectId, files: files(label), releaseId };
      const initBody = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {} },
      };
      assertEquals((await post("mcp", { ...options, body: initBody })).status, 401);
      const authorization = "Bearer fixture-mcp";
      const initialized = await post("mcp", {
        ...options,
        headers: { authorization },
        body: initBody,
      });
      assertEquals(initialized.status, 200, initialized.body);
      const session = initialized.headers.get("MCP-Session-Id");
      assert(session);
      return async (
        method: string,
        params?: Record<string, unknown>,
        override?: Record<string, string>,
      ) => {
        const response = await post("mcp", {
          ...options,
          files: override ?? options.files,
          headers: { authorization, "MCP-Session-Id": session },
          body: { jsonrpc: "2.0", id: 2, method, params },
        });
        assertEquals(response.status, 200, response.body);
        return JSON.parse(response.body);
      };
    }
    const first = await client(PROJECT_ID, "alpha");
    const listed = await first("resources/list");
    assertEquals(listed.error, undefined, JSON.stringify(listed));
    assertEquals(
      listed.result.resources.map((item: { uri: string }) => item.uri),
      ["hello://alpha"],
    );
    assertEquals(
      (await first("resources/templates/list")).result.resourceTemplates.map((
        item: { uriTemplate: string },
      ) => item.uriTemplate),
      ["/alpha/{id}"],
    );
    for (const uri of ["/alpha/ada", "/people/ada"]) {
      const response = await first("resources/read", { uri });
      assertEquals(response.error, undefined);
      const result = JSON.parse(response.result.contents[0].text);
      assertEquals([result.id, result.label], ["ADA", "alpha"]);
      assert(result.pid > 0 && result.pid !== Deno.pid);
    }
    assertEquals(
      (await first("resources/read", { uri: "/contact" })).result.contents[0].text,
      JSON.stringify("alpha"),
    );
    assertEquals(
      (await first("prompts/list")).result.prompts.map((item: { name: string }) => item.name),
      ["greet"],
    );
    assertEquals(
      (await first("prompts/get", { name: "greet", arguments: { name: "Ada" } })).result.messages[0]
        .content.text,
      "alpha: Ada",
    );
    assert((await first("prompts/get", { name: "hidden" })).error);
    const second = await client(OTHER_PROJECT_ID, "beta");
    assertEquals(
      (await second("resources/list")).result.resources.map((item: { uri: string }) => item.uri),
      ["hello://beta"],
    );
    assert((await second("resources/read", { uri: "hello://alpha" })).error);
    assertEquals(
      (await second("resources/read", { uri: "/contact" })).result.contents[0].text,
      JSON.stringify("beta"),
    );
    assertEquals(
      (await first("resources/read", { uri: "/contact" })).result.contents[0].text,
      JSON.stringify("alpha"),
    );
    assert((await first("resources/read", { uri: "hello://beta" })).error);
    assertEquals(
      (await second("prompts/get", { name: "greet", arguments: { name: "Ada" } })).result
        .messages[0].content.text,
      "beta: Ada",
    );
    const released = await client(PROJECT_ID, "released", "release-one");
    const newerRelease = await client(PROJECT_ID, "newer", "release-two");
    assertEquals(
      (await released("resources/read", { uri: "/contact" })).result.contents[0].text,
      JSON.stringify("released"),
    );
    assertEquals(
      (await newerRelease("resources/read", { uri: "/contact" })).result.contents[0].text,
      JSON.stringify("newer"),
    );
    assert((await newerRelease("resources/read", { uri: "hello://released" })).error);
    assertEquals(
      (await released("resources/read", { uri: "/contact" })).result.contents[0].text,
      JSON.stringify("released"),
    );
    const broken = {
      ...files("alpha"),
      "resources/broken.ts": 'throw new Error("cannot load"); export default {};',
    };
    assert((await first("resources/list", undefined, broken)).error);
    assertEquals(
      (await first("resources/list")).result.resources.map((item: { uri: string }) => item.uri),
      ["hello://alpha"],
    );

    await __resetPoolForTests();
    const constrained = await useWorkers(undefined, {
      maxWorkersPerProject: 1,
      queueTimeoutMs: 100,
    });
    const queued: number[] = [];
    const execute = constrained.execute.bind(constrained);
    constrained.execute = (...args) => {
      const answer = execute(...args);
      if (args[2].type === "run-work") queued.push(constrained.getMetrics().queuedRequests);
      return answer;
    };
    const limited = await client(PROJECT_ID, "constrained");
    assert((await limited("resources/list")).error);
    assert(queued.length > 0);
    assertEquals(queued.every((count) => count === 0), true);

    await __resetPoolForTests();
    await useWorkers();
    const recovered = await client(PROJECT_ID, "constrained");
    assertEquals(
      (await recovered("resources/list")).result.resources.map((item: { uri: string }) => item.uri),
      ["hello://constrained"],
    );
  });

  it("answers from an agent, or refuses it, behind the project's middleware", async () => {
    scriptModel();
    const { status, body, headers } = await post("named", { middleware: true });
    assertEquals(status, 200, body);
    const middlewarePid = Number(headers.get("x-middleware-pid"));
    assert(middlewarePid > 0 && middlewarePid !== Deno.pid);
    assertStringIncludes(body, "tool process ");
    assertStringIncludes(body, "done");
    assertEquals((await post("hooked", { middleware: true })).status, 501);
  });

  it("saves the chat of the verified user, also when the browser leaves", async () => {
    setEnv("VERYFRONT_API_INTERNAL_USER", "host");
    setEnv("VERYFRONT_API_INTERNAL_PASS", "host-password");
    const ada = { issuer: "https://id.example.test", subject: "ada" };
    const optionsFor = (subject: string): PostOptions => ({
      projectId: SAVED_PROJECT_ID,
      releaseId: "22222222-2222-4222-8222-222222222222",
      context: {
        environmentName: "production",
        proxyToken: "project-token",
        applicationIdentity: {
          ...ada,
          subject,
          groups: [],
          roles: [],
          groupsComplete: true,
          claims: {},
        },
      },
    });
    const api = new FakeDeployedChatApi();
    const gate = Promise.withResolvers<void>();
    let modelCalls = 0;
    const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname === "/ai/models") return Response.json(servedCatalogPayload());
      if (!pathname.includes("/chat/completions")) return await api.fetch(request);
      modelCalls++;
      if (modelCalls === 1) await gate.promise;
      const delta = modelCalls === 1
        ? {
          tool_calls: [{
            index: 0,
            id: "call-1",
            type: "function",
            function: { name: "where", arguments: "{}" },
          }],
        }
        : { content: "saved answer" };
      const events = [
        { choices: [{ delta }] },
        { choices: [{ delta: {}, finish_reason: modelCalls === 1 ? "tool_calls" : "stop" }] },
      ];
      const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
      return new Response(`${body}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    };
    try {
      await withMockFetch(respond, async () => {
        const browser = new AbortController();
        const response = await open("saved", { ...optionsFor("ada"), signal: browser.signal });
        assertEquals(response.status, 200, response.ok ? "" : await response.text());
        browser.abort();
        await response.body!.cancel();
        gate.resolve();
        for (let turn = 0; turn < 500 && api.runs[0]!.status === "running"; turn++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assertEquals(api.runs[0]!.status, "completed");
        assertEquals(api.chats.map(({ owner }) => owner), [await chatOwnerOf(ada)]);
        const results = api.runs[0]!.events.filter(({ type }) => type === "TOOL_CALL_RESULT");
        const pid = Number(/tool process (\d+)/.exec(JSON.stringify(results))?.[1]);
        assert(pid > 0 && pid !== Deno.pid, JSON.stringify(results));

        const read = { method: "GET", query: `?threadId=${api.chats[0]!.id}` };
        const own = await post("saved", { ...optionsFor("ada"), ...read });
        assertEquals(own.status, 200, own.body);
        assertStringIncludes(own.body, "saved answer");
        assertEquals((await post("saved", { ...optionsFor("bob"), ...read })).status, 404);
        const remove = { ...read, method: "DELETE" };
        assertEquals((await post("saved", { ...optionsFor("bob"), ...remove })).status, 404);
        assertEquals((await post("saved", { ...optionsFor("ada"), ...remove })).status, 204);
        assertEquals(api.chats, []);

        // An agent object exists only in the project's process, which cannot save chats.
        const object = await post("saved-object", optionsFor("ada"));
        assertEquals(object.status, 501, object.body);
        assertStringIncludes(object.body, "Name the agent by its ID");
      });
    } finally {
      gate.resolve();
      deleteEnv("VERYFRONT_API_INTERNAL_USER");
      deleteEnv("VERYFRONT_API_INTERNAL_PASS");
      clearProjectDiscoveryCacheForProject(SAVED_PROJECT_ID);
    }
  });

  it("takes only the user from the route's context", async () => {
    const model = scriptedModel([
      { toolCalls: [{ id: "call-1", name: "veryfront__search_knowledge", input: { query: "a" } }] },
      { toolCalls: [{ id: "call-2", name: "who", input: {} }] },
      { text: "done" },
    ], { modelId: "route-handoff/scripted" });
    registerModelProvider("route-handoff", () => model);
    const requests: { url: string; authorization: string | null }[] = [];
    const respond = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push({ url: request.url, authorization: request.headers.get("authorization") });
      return Promise.resolve(Response.json({ data: [], page_info: {} }));
    };
    const answer = await withMockFetch(respond, () =>
      runWithRuntimeRequestContext(
        {
          token: "request-token",
          projectId: PROJECT_ID,
          projectSlug: PROJECT_ID,
          productionMode: false,
        },
        () => post("reader"),
      ));
    assertEquals(answer.status, 200, answer.body);
    assertEquals([...new Set(requests.map(({ url }) => new URL(url).origin))], [
      "https://api.veryfront.com",
    ]);
    assertEquals([...new Set(requests.map(({ authorization }) => authorization))], [
      "Bearer request-token",
    ]);
    const projects = requests.flatMap(({ url }) => /\/projects\/([^/?]+)/.exec(url)?.[1] ?? []);
    assertEquals([...new Set(projects)], [PROJECT_ID]);
    assertStringIncludes(answer.body, "visitor-1");
    assertEquals(answer.body.includes("route-value"), false, answer.body);
  });

  it("applies the messages of beforeStream and takes only the user from its context", async () => {
    const model = scriptedModel([
      { toolCalls: [{ id: "call-1", name: "who", input: {} }] },
      { text: "done" },
    ], { modelId: "route-handoff/scripted" });
    registerModelProvider("route-handoff", () => model);
    const { status, body } = await withMockFetch(
      () => Promise.resolve(Response.json({ data: [], page_info: {} })),
      () => post("hook"),
    );
    assertEquals(status, 200, body);
    assertStringIncludes(body, "visitor-2");
    assertEquals(body.includes("visitor-1"), false, body);
    assertEquals(body.includes("route-value"), false, body);
    assertEquals(model.calls.length, 2);
    const prompt = JSON.stringify(model.calls[0]);
    assertStringIncludes(prompt, "Rule of the route");
    assertStringIncludes(prompt, "<retrieved_documents>\\nFound for Where do you run?");
  });

  it("answers an agent check as it answers a message", async () => {
    const headers = { "x-agent-check": "1" };
    const found = await post("named", { headers });
    assertEquals([found.status, found.headers.get("x-agent-id")], [204, "assistant"]);
    assertEquals((await post("hooked", { headers })).status, 501);
  });

  it("takes a form answer while an agent or tool is missing", async () => {
    const options = {
      headers: { "x-agent-form-answer": "1" },
      body: { invalid: true },
      unreadable: "/tools/decides.ts",
    };
    const { status, body } = await post("named", options);
    assertEquals(status, 400, body);
    assertStringIncludes(body, "Could not submit the form");

    // A server that runs no agents for a route takes no form answer for one either.
    deleteEnv("WORKER_ISOLATION_AGENTS");
    await __resetPoolForTests();
    await useWorkers();
    assertEquals((await post("named", options)).status, 503);
  });

  it("refuses an agent that a project worker cannot run", async () => {
    const model = scriptModel();
    let admissions = 0;
    const admit = () => {
      admissions++;
      return Promise.reject(new Error("must not be admitted"));
    };
    for (const options of [{}, { admit }]) {
      for (const [route, setting] of [["hooked", "middleware"], ["chooser", "decides"]]) {
        const { status, body } = await post(route!, options);
        assertEquals(status, 501, body);
        assertStringIncludes(body, "cannot run in a project worker");
        // Anyone can call the route, so only the server's log names the setting.
        assertEquals(body.includes(setting!), false);
      }
    }
    assertEquals(admissions, 0);
    assertEquals(model.systemPrompts(), []);
  });

  it("does not run an agent when one of the project's tools is missing", async () => {
    const model = scriptModel();
    const { status, body } = await post("named", { unreadable: "/tools/decides.ts" });
    assertEquals(status, 503, body);
    assertEquals(model.systemPrompts(), []);
  });

  it("says when to try again while the project uses all of its workers", async () => {
    await __resetPoolForTests();
    await useWorkers("describe-module");
    const { status, body, headers } = await post("named");
    assertEquals(status, 503, body);
    assertStringIncludes(body, "service-overloaded");
    assert(headers.get("retry-after"), "No Retry-After");
  });

  it("does not offer an agent the project does not", async () => {
    scriptModel();
    assertEquals((await post("absent")).status, 404);
    assertEquals((await post("unnamed", { agentId: "hooked" })).status, 404);
  });

  it("answers 503 when agents run in no process of their own", async () => {
    deleteEnv("WORKER_ISOLATION_AGENTS");
    await __resetPoolForTests();
    await useWorkers();
    const { status, body } = await post("named");
    assertEquals(status, 503, body);
    assertStringIncludes(body, "does not run a project's agents");
  });

  it("describes the agents only for a route that needs one", async () => {
    const broken = { ...PROJECT_FILES, "agents/assistant.ts": `throw new Error("broken");` };
    for (const id of ["hooked", "chooser", "reader", "saver"]) {
      delete (broken as Record<string, string>)[`agents/${id}.ts`];
    }
    assertEquals((await post("plain", { files: broken })).status, 200);
    const { status, body } = await post("named", { files: broken });
    assertEquals(status, 503, body);
  });
});
