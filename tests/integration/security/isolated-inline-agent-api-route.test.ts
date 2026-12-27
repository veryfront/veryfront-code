/**
 * API routes that run an agent inline under `WORKER_ISOLATION_API`.
 *
 * A project worker runs the route module and the agent built in it, but holds
 * no platform credential. These tests run real project workers and check that
 * the host routes the agent's model and makes its model calls.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { HandlerContext } from "#veryfront/types";
import { __injectDepsForTests, APIRouteHandler } from "#veryfront/routing/api/handler.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import {
  type ScriptedModel,
  scriptedModel,
} from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { registerModelProvider } from "#veryfront/provider/model-registry.ts";
import { seedServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { exists } from "#veryfront/platform/compat/fs.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const AGENT_MODULE_URL = new URL("../../../src/agent/index.ts", import.meta.url).href;
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");
/** The route source comes prepared from the host, so the directory need not exist. */
const PROJECT_DIR = "/test/isolated-inline-agent-project";
const PROJECT_ID = "project-a";
const ROUTE_URL = "http://localhost/api/answer";
/** The platform credential of the request. Only the host may hold it. */
const PLATFORM_TOKEN = "synthetic-platform-token";
const CLOUD_CONTEXT = { apiToken: PLATFORM_TOKEN, projectSlug: "demo", serviceLayer: "cloud" };
const MODEL_REPLY = "hello from the host model";
/** See `isolated-agent-api-route.test.ts`: a source run grants only project roots. */
const FRAMEWORK_READ_ROOT_CANDIDATES = ["src", "extensions", "node_modules", "npm/node_modules"]
  .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
const MODEL_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "MISTRAL_API_KEY",
  "OPENAI_API_KEY",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_TOKEN_FILE",
  "VERYFRONT_DEFAULT_MODEL",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_SERVICE_LAYER",
] as const;

const encoder = new TextEncoder();
const handlers: APIRouteHandler[] = [];
const disposers: Array<() => void> = [];

async function existingFrameworkReadRoots(): Promise<string[]> {
  const present = await Promise.all(FRAMEWORK_READ_ROOT_CANDIDATES.map((root) => exists(root)));
  return FRAMEWORK_READ_ROOT_CANDIDATES.filter((_, index) => present[index]);
}

async function prepareSource(source: string): Promise<{ source: string; sha256: string }> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(source));
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return { source, sha256 };
}

/**
 * Credential names the worker reads from its own environment. A worker without
 * environment access reports `denied`.
 */
const WORKER_CREDENTIAL_PROBE = [
  `function probeCredentials() {`,
  `  const seen = {};`,
  `  for (const name of ["VERYFRONT_API_TOKEN", "OPENAI_API_KEY"]) {`,
  `    try { seen[name] = Deno.env.get(name) ?? null; } catch { seen[name] = "denied"; }`,
  `  }`,
  `  return seen;`,
  `}`,
].join("\n");

/** A route that builds an agent in the worker and answers with its generated text. */
function generateRouteSource(agentConfig: Record<string, unknown>): string {
  return [
    `import { agent } from ${JSON.stringify(AGENT_MODULE_URL)};`,
    WORKER_CREDENTIAL_PROBE,
    `const routeAgent = agent(${JSON.stringify(agentConfig)});`,
    `export async function POST() {`,
    `  const result = await routeAgent.generate({ input: "hello" });`,
    `  return Response.json({ text: result.text, credentials: probeCredentials() });`,
    `}`,
  ].join("\n");
}

/** A route that builds an agent in the worker and answers with its stream. */
function streamRouteSource(agentConfig: Record<string, unknown>): string {
  return [
    `import { agent } from ${JSON.stringify(AGENT_MODULE_URL)};`,
    `const routeAgent = agent(${JSON.stringify(agentConfig)});`,
    `export async function POST() {`,
    `  const result = await routeAgent.stream({ input: "hello" });`,
    `  return result.toDataStreamResponse();`,
    `}`,
  ].join("\n");
}

async function createRouteHandler(workerSource: string): Promise<{
  handler: APIRouteHandler;
  ctx: HandlerContext;
}> {
  const adapter = createMockAdapter();
  adapter.fs.files.set(`${PROJECT_DIR}/app/api/answer/route.ts`, "export const POST = 1;");
  const prepared = await prepareSource(workerSource);
  __injectDepsForTests({
    loadHandlerModule: () => Promise.reject(new Error("the route must run in a project worker")),
    prepareHandlerModule: () => Promise.resolve(prepared),
  });
  const handler = new APIRouteHandler(PROJECT_DIR, adapter);
  handlers.push(handler);
  await handler.initialize();
  return {
    handler,
    // A hosted project: the host serves it without a local project directory.
    ctx: { projectDir: PROJECT_DIR, adapter, securityConfig: null, isLocalProject: false },
  };
}

/** Run the route for a request that carries the platform credential on the host. */
async function postRoute(workerSource: string): Promise<Response | null> {
  const { handler, ctx } = await createRouteHandler(workerSource);
  const request = new Request(ROUTE_URL, { method: "POST" });
  return await runWithVeryfrontCloudContext(
    CLOUD_CONTEXT,
    () =>
      runWithCacheKeyContext(
        { projectId: PROJECT_ID, mode: "preview" as const, versionId: "main" },
        () =>
          runWithExactSourceIntegrationPolicy(
            normalizeSourceIntegrationPolicy({ allow: {} }),
            () => handler.handle(request, ctx),
          ),
      ),
  );
}

async function enableApiIsolation(): Promise<void> {
  const frameworkReadRoots = await existingFrameworkReadRoots();
  setEnv("WORKER_ISOLATION_ENABLED", "1");
  setEnv("WORKER_ISOLATION_API", "1");
  await __resetPoolForTests();
  __setWorkerPoolForTests(
    new WorkerPool({}, {
      createWorker: (options) =>
        new ProjectWorker({
          ...options,
          permissions: {
            ...options.permissions,
            read: [
              ...(Array.isArray(options.permissions.read) ? options.permissions.read : []),
              ...frameworkReadRoots,
            ],
          },
        }),
    }),
  );
}

async function disableApiIsolation(): Promise<void> {
  deleteEnv("WORKER_ISOLATION_ENABLED");
  deleteEnv("WORKER_ISOLATION_API");
  await __resetPoolForTests();
}

function clearModelEnv(): void {
  for (const key of MODEL_ENV_KEYS) {
    try {
      deleteEnv(key);
    } catch {
      // expected: the key may already be unset
    }
  }
}

/**
 * Serve every Veryfront Cloud model on the host with one scripted model. The
 * fake lives in this realm: a call it records was made by the host.
 */
function serveHostModel(): { model: ScriptedModel; resolved: string[] } {
  const model = scriptedModel([{ text: MODEL_REPLY }], {
    provider: "veryfront-cloud",
    modelId: "synthetic-model",
    repeatLastTurn: true,
  });
  const resolved: string[] = [];
  disposers.push(registerModelProvider("veryfront-cloud", (id) => {
    resolved.push(id);
    return model;
  }));
  return { model, resolved };
}

describe("inline agents in API routes of project workers", () => {
  beforeEach(async () => {
    clearModelEnv();
    seedServedCatalogForTests();
    await enableApiIsolation();
  });

  afterEach(async () => {
    while (handlers.length) handlers.pop()?.destroy();
    while (disposers.length) disposers.pop()!();
    __injectDepsForTests(null);
    agentRegistry.clearAll();
    __resetVeryfrontCloudCatalogForTests();
    clearModelEnv();
    await disableApiIsolation();
  });

  it("generates with the default model through the host", async () => {
    const host = serveHostModel();

    const response = await postRoute(
      generateRouteSource({ id: "route-agent", system: "Answer briefly.", skills: false }),
    );

    assert(response, "the route must answer");
    const body = await response.text();
    assertEquals(response.status, 200, body);
    const answer = JSON.parse(body) as { text: string; credentials: Record<string, unknown> };
    assertEquals(answer.text, MODEL_REPLY, "the host model's text reaches the route");
    assert(host.model.callCount >= 1, "the host must make the model call");
    assertEquals(host.resolved.length >= 1, true, "the host must build the model");
    assertEquals(
      answer.credentials,
      { VERYFRONT_API_TOKEN: "denied", OPENAI_API_KEY: "denied" },
      "the worker must hold no credential",
    );
    assertEquals(body.includes(PLATFORM_TOKEN), false, "the platform token must stay on the host");
    assertStringIncludes(
      JSON.stringify(host.model.calls[0]?.prompt),
      "hello",
      "the host model receives the worker's prompt",
    );
  });

  it("generates with an explicit hosted provider model and no provider key", async () => {
    const host = serveHostModel();

    const response = await postRoute(
      generateRouteSource({
        id: "route-agent",
        system: "Answer briefly.",
        model: "openai/gpt-5.4",
        skills: false,
      }),
    );

    assert(response, "the route must answer");
    const body = await response.text();
    assertEquals(response.status, 200, body);
    assertEquals(JSON.parse(body).text, MODEL_REPLY, "the host model's text reaches the route");
    assertEquals(
      [...new Set(host.resolved)],
      ["openai/gpt-5.4"],
      "the host routes the configured model through Veryfront Cloud",
    );
    assert(host.model.callCount >= 1, "the host must make the model call");
  });

  it("streams an inline agent's answer through the host", async () => {
    const host = serveHostModel();

    const response = await postRoute(
      streamRouteSource({ id: "route-agent", system: "Answer briefly.", skills: false }),
    );

    assert(response, "the route must answer");
    const body = await response.text();
    assertEquals(response.status, 200, body);
    assertStringIncludes(body, MODEL_REPLY, "the host model's text is streamed");
    assertEquals(body.includes('"type":"error"'), false, body);
    assert(host.model.callCount >= 1, "the host must make the model call");
    assertEquals(body.includes(PLATFORM_TOKEN), false, "the platform token must stay on the host");
  });
});
