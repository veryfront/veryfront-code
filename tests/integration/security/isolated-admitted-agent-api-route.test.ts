/**
 * API routes that run an admitted agent under `WORKER_ISOLATION_API`.
 *
 * On the host path an AG-UI route given an agent object admits an application
 * inference run and calls its model with the admitted credential. These tests
 * run real project workers and check that the isolated path does the same
 * through the host, and that an inline agent call is still not admitted.
 */
import "#veryfront/schemas/_test-setup.ts";
import { checkProjectProcess, fixtureCredential } from "./runner-inputs.fixture.ts";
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
  type ApplicationInferenceFinalizeStatus,
  runWithApplicationInferenceAdmission,
} from "#veryfront/agent/runtime/application-inference-admission.ts";
import {
  type ScriptedModel,
  scriptedModel,
} from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { registerModelProvider } from "#veryfront/provider/model-registry.ts";
import {
  seedServedCatalogForTests,
  servedCatalogPayload,
} from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  __installOutboundFetchTransportForTests,
} from "#veryfront/security/http/outbound-fetch.ts";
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
const PROJECT_DIR = "/test/isolated-admitted-agent-project";
const PROJECT_ID = "project-a";
const ROUTE_URL = "http://localhost/api/answer";
const AGENT_ID = "route-agent";
const RUN_ID = "550e8400-e29b-41d4-a716-446655440000";
/** The request's own platform credential. An admitted run must not call with it. */
const PLATFORM_TOKEN = fixtureCredential();
/** The admitted run's credential. Only the host may hold it. */
const INFERENCE_TOKEN = fixtureCredential();
/** Appends the admitted run's events. Only the host may hold it. */
const RUN_EVENT_TOKEN = fixtureCredential();
const CLOUD_CONTEXT = { apiToken: PLATFORM_TOKEN, projectSlug: "demo", serviceLayer: "cloud" };
const AMBIENT_REPLY = "hello from the request's own model";
const ADMITTED_REPLY = "hello from the admitted run";
const STUB_PINNED_ADDRESS = "192.0.2.1";
/** Not in the served catalog, so the gateway call uses the default wire. */
const AGENT_CONFIG = {
  id: AGENT_ID,
  system: "Answer briefly.",
  model: "openai/gpt-test",
  skills: false,
};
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

/** A route that hands an agent object built in the worker to the AG-UI handler. */
function agUiRouteSource(): string {
  return [
    `import { agent, createAgUiHandler } from ${JSON.stringify(AGENT_MODULE_URL)};`,
    `const routeAgent = agent(${JSON.stringify(AGENT_CONFIG)});`,
    `export const POST = createAgUiHandler({ agent: routeAgent });`,
  ].join("\n");
}

/**
 * A route that answers with an open stream at once and hands the request to
 * the AG-UI handler only later, so the run is admitted after the response
 * head has left the worker.
 */
function lateAgUiRouteSource(): string {
  return [
    `import { agent, createAgUiHandler } from ${JSON.stringify(AGENT_MODULE_URL)};`,
    `const routeAgent = agent(${JSON.stringify(AGENT_CONFIG)});`,
    `const handler = createAgUiHandler({ agent: routeAgent });`,
    `export function POST(request) {`,
    `  const body = new ReadableStream({`,
    `    async start(controller) {`,
    `      controller.enqueue(new TextEncoder().encode(": open\\n\\n"));`,
    `      await new Promise((resolve) => setTimeout(resolve, 300));`,
    `      const run = await handler(request);`,
    `      for await (const chunk of run.body) controller.enqueue(chunk);`,
    `      controller.close();`,
    `    },`,
    `  });`,
    `  return new Response(body, { headers: { "content-type": "text/event-stream" } });`,
    `}`,
  ].join("\n");
}

/** A route that calls an agent built in the worker inline. */
function generateRouteSource(): string {
  return [
    `import { agent } from ${JSON.stringify(AGENT_MODULE_URL)};`,
    `const routeAgent = agent(${JSON.stringify(AGENT_CONFIG)});`,
    `export async function POST() {`,
    `  const result = await routeAgent.generate({ input: "hello" });`,
    `  return Response.json({ text: result.text });`,
    `}`,
  ].join("\n");
}

function agUiRequest(): Request {
  return new Request(ROUTE_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      threadId: "8c4f0b8e-2a63-4c55-9d43-0f5a4b8e7c11",
      runId: "0b5e9a7c-3d2f-4e18-8a6b-1c9d2e3f4a5b",
      messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
    }),
  });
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
    ctx: { projectDir: PROJECT_DIR, adapter, securityConfig: null, isLocalProject: false },
  };
}

interface HostRecord {
  /** Agent IDs the admission scope was asked to admit. */
  admitted: string[];
  finalized: ApplicationInferenceFinalizeStatus[];
  /** Authorization headers of the model calls that reached the gateway. */
  gatewayCalls: string[];
  /** Events appended to the run, in the order they arrived. */
  appended: Record<string, unknown>[];
  /** Authorization headers of the appends. */
  appendAuthorizations: string[];
  /** Each append and the run's finalization, in the order they happened. */
  order: string[];
  /** The model the request's own access resolves. Lives in this realm. */
  ambient: ScriptedModel;
}

type Gateway = (request: Request) => Response | Promise<Response>;

function gatewayStream(): Response {
  const events = [
    { choices: [{ delta: { content: ADMITTED_REPLY } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ];
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/**
 * Serve the host's models: the gateway answers calls made with a credential,
 * and one scripted model answers the request's own Veryfront Cloud access.
 */
function serveHost(gateway: Gateway = gatewayStream): HostRecord {
  const ambient = scriptedModel([{ text: AMBIENT_REPLY }], {
    provider: "veryfront-cloud",
    modelId: "gpt-test",
    repeatLastTurn: true,
  });
  disposers.push(registerModelProvider("veryfront-cloud", () => ambient));
  const gatewayCalls: string[] = [];
  const appended: Record<string, unknown>[] = [];
  const appendAuthorizations: string[] = [];
  const order: string[] = [];
  const append = async (request: Request): Promise<Response> => {
    const { events } = await request.json() as { events: Record<string, unknown>[] };
    appendAuthorizations.push(request.headers.get("authorization") ?? "");
    appended.push(...events);
    order.push("append");
    const first = appended.length - events.length + 1;
    return Response.json({
      run_id: RUN_ID,
      latest_event_id: appended.length,
      latest_external_event_sequence: appended.length,
      appended_count: events.length,
      acknowledged_event_ids: events.map((_, index) => first + index),
    });
  };
  const fetch = ((input: URL | Request | string, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === "/ai/models") {
      return Promise.resolve(Response.json(servedCatalogPayload()));
    }
    if (pathname.endsWith(`/runs/${RUN_ID}/events`)) return append(request);
    gatewayCalls.push(request.headers.get("authorization") ?? "");
    return Promise.resolve(gateway(request));
  }) as typeof globalThis.fetch;
  disposers.push(__installOutboundFetchTransportForTests({
    fetch,
    pinnedFetch: (url, _addresses, init) => fetch(url, init),
    resolveHost: () => Promise.resolve([STUB_PINNED_ADDRESS]),
  }, { allowedResolvedAddresses: [STUB_PINNED_ADDRESS] }));
  return {
    admitted: [],
    finalized: [],
    gatewayCalls,
    appended,
    appendAuthorizations,
    order,
    ambient,
  };
}

/**
 * Run the route for a request the host handles inside an admission scope, as
 * the API handler does for a request that may run application inference.
 */
async function postRoute(
  host: HostRecord,
  workerSource: string,
  request: Request,
  runEventToken?: string,
): Promise<Response | null> {
  const { handler, ctx } = await createRouteHandler(workerSource);
  const handle = () =>
    runWithCacheKeyContext(
      { projectId: PROJECT_ID, mode: "preview" as const, versionId: "main" },
      () =>
        runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy({ allow: {} }),
          () => handler.handle(request, ctx),
        ),
    );
  return await runWithVeryfrontCloudContext(
    CLOUD_CONTEXT,
    () =>
      runWithApplicationInferenceAdmission(
        (agentId) => {
          host.admitted.push(agentId);
          return Promise.resolve({
            runId: RUN_ID,
            inferenceToken: INFERENCE_TOKEN,
            ...(runEventToken === undefined ? {} : { runEventToken }),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            finalize: (status) => {
              host.order.push(`finalize:${status}`);
              host.finalized.push(status);
            },
          });
        },
        handle,
        request.signal,
      ),
  );
}

async function until(condition: () => boolean, message: string): Promise<void> {
  for (let turn = 0; turn < 500 && !condition(); turn++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert(condition(), message);
}

async function enableApiIsolation(
  config: ConstructorParameters<typeof WorkerPool>[0] = {},
): Promise<void> {
  const frameworkReadRoots = await existingFrameworkReadRoots();
  setEnv("WORKER_ISOLATION_ENABLED", "1");
  setEnv("WORKER_ISOLATION_API", "1");
  await __resetPoolForTests();
  __setWorkerPoolForTests(
    new WorkerPool(config, {
      // These assertions exercise admission and model outcomes. Process-wide RSS also includes
      // concurrent test isolates; memory-budget behavior has its own controlled pool tests.
      readMemoryUsage: () => ({ rss: 0, hostHeapTotal: 0 }),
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

describe("admitted agents in API routes of project workers", () => {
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

  it("admits an AG-UI run of an agent object once and calls its model with the admitted credential", async () => {
    const host = serveHost();

    const response = await postRoute(host, agUiRouteSource(), agUiRequest());

    assert(response, "the route must answer");
    const body = await response.text();
    assertEquals(response.status, 200, body);
    assertStringIncludes(body, ADMITTED_REPLY, "the admitted model's text is streamed");
    assertStringIncludes(body, "RunFinished", "the run finishes");
    assertStringIncludes(body, RUN_ID, "the run streams under the admitted run ID");
    assertEquals(host.admitted, [AGENT_ID], "the host admits the agent's run once");
    assertEquals(
      host.gatewayCalls,
      [`Bearer ${INFERENCE_TOKEN}`],
      "the host calls the model with the admitted credential",
    );
    assertEquals(host.ambient.callCount, 0, "the request's own model must not be called");
    await until(() => host.finalized.length > 0, "the host must finalize the admission");
    assertEquals(host.finalized, ["completed"], "the run completes once");
    for (const credential of [INFERENCE_TOKEN, PLATFORM_TOKEN]) {
      assertEquals(body.includes(credential), false, "no credential reaches the response");
    }
  });

  async function checkAdmittedRunWithEvents() {
    const host = serveHost();

    const response = await postRoute(host, agUiRouteSource(), agUiRequest(), RUN_EVENT_TOKEN);

    assert(response, "the route must answer");
    const body = await response.text();
    assertEquals(response.status, 200, body);
    assertStringIncludes(body, ADMITTED_REPLY, "the admitted model's text is streamed");
    await until(() => host.finalized.length > 0, "the host must finalize the admission");
    assertEquals(host.finalized, ["completed"], "the run completes once");
    const text = host.appended
      .map((event) => typeof event.delta === "string" ? event.delta : "")
      .join("");
    assertEquals(text, ADMITTED_REPLY, "the run's answer is recorded on the run");
    assertEquals(
      host.appended.map((event) => String(event.type)).filter((type) => type.startsWith("TEXT_")),
      ["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"],
      "the whole message is recorded, in order",
    );
    assertEquals(
      [...new Set(host.appendAuthorizations)],
      [`Bearer ${RUN_EVENT_TOKEN}`],
      "the host appends with the run's event credential",
    );
    assertEquals(host.order.at(-1), "finalize:completed", "the run is finished after its events");
    assertEquals(host.gatewayCalls, [`Bearer ${INFERENCE_TOKEN}`], "appends are no model calls");
    for (const credential of [RUN_EVENT_TOKEN, INFERENCE_TOKEN, PLATFORM_TOKEN]) {
      assertEquals(body.includes(credential), false, "no credential reaches the response");
    }
  }

  it(
    "records an admitted AG-UI run's events on the run before finishing it",
    checkAdmittedRunWithEvents,
  );

  it("keeps the gateway and event credentials out of the admitted agent's project process", async () => {
    await checkProjectProcess(
      { platform: PLATFORM_TOKEN, inference: INFERENCE_TOKEN, events: RUN_EVENT_TOKEN },
      [ADMITTED_REPLY],
      checkAdmittedRunWithEvents,
    );
  });

  it("streams an admitted AG-UI run while its model is still answering", async () => {
    // The model sends its text, then finishes only when the test lets it.
    // Terminate the token so PII masking can release it before the model ends.
    const streamedReply = `${ADMITTED_REPLY}!`;
    const finish = Promise.withResolvers<void>();
    let finishing = false;
    const host = serveHost(() =>
      new Response(
        new ReadableStream({
          async start(controller) {
            const text = { choices: [{ delta: { content: streamedReply } }] };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(text)}\n\n`));
            await finish.promise;
            const end = { choices: [{ delta: {}, finish_reason: "stop" }] };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(end)}\n\n`));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    );
    const letModelFinish = () => {
      finishing = true;
      finish.resolve();
    };
    // A response that is not streamed never arrives; end the model then.
    const giveUp = setTimeout(letModelFinish, 30_000);

    try {
      const response = await postRoute(host, agUiRouteSource(), agUiRequest());
      assert(response?.body, "the route must answer with a body");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let body = "";
      while (!body.includes(streamedReply)) {
        const { done, value } = await reader.read();
        assertEquals(done, false, `the body ended before the model's text: ${body}`);
        body += decoder.decode(value, { stream: true });
      }
      assertEquals(finishing, false, "the text must arrive while the model is still answering");
      assertEquals(body.includes("RunFinished"), false, "the run is still going");
      assertEquals(host.finalized, [], "the run is not finalized while its body is open");

      letModelFinish();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        body += decoder.decode(next.value, { stream: true });
      }
      assertStringIncludes(body, "RunFinished", "the run finishes");
      await until(() => host.finalized.length > 0, "the host must finalize the admission");
      assertEquals(host.finalized, ["completed"], "the run completes once");
      assertEquals(host.gatewayCalls, [`Bearer ${INFERENCE_TOKEN}`]);
    } finally {
      clearTimeout(giveUp);
      letModelFinish();
    }
  });

  it("admits a run that starts after the response head was sent", async () => {
    const host = serveHost();

    const response = await postRoute(host, lateAgUiRouteSource(), agUiRequest());

    assert(response, "the route must answer");
    assertEquals(host.admitted, [], "the head arrives before the run is admitted");
    const body = await response.text();
    assertEquals(response.status, 200, body);
    assertStringIncludes(body, ADMITTED_REPLY, "the admitted model's text is streamed");
    assertEquals(host.admitted, [AGENT_ID], "the host admits the agent's run once");
    assertEquals(host.gatewayCalls, [`Bearer ${INFERENCE_TOKEN}`]);
    await until(() => host.finalized.length > 0, "the host must finalize the admission");
    assertEquals(host.finalized, ["completed"], "the run completes once");
  });

  it("fails the admitted run when its model call fails", async () => {
    const host = serveHost(() =>
      Response.json({ error: { type: "rate_limit_error", message: "synthetic" } }, { status: 429 })
    );

    const response = await postRoute(host, agUiRouteSource(), agUiRequest());

    assert(response, "the route must answer");
    const body = await response.text();
    assertEquals(body.includes(ADMITTED_REPLY), false, "no model text is streamed");
    assertEquals(host.admitted, [AGENT_ID], "the host admits the agent's run once");
    assert(host.gatewayCalls.length >= 1, "the host makes the model call");
    assertEquals(
      [...new Set(host.gatewayCalls)],
      [`Bearer ${INFERENCE_TOKEN}`],
      "every call uses the admitted credential",
    );
    await until(() => host.finalized.length > 0, "the host must finalize the admission");
    assertEquals(host.finalized, ["failed"], "the run fails once");
    assertEquals(host.ambient.callCount, 0, "the request's own model must not be called");
  });

  it("cancels the admitted run when the request ends before its model answers", async () => {
    const modelStarted = Promise.withResolvers<void>();
    const requestAbort = new AbortController();
    const host = serveHost((request) =>
      new Promise<Response>((_resolve, reject) => {
        modelStarted.resolve();
        request.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      })
    );

    const pendingResponse = postRoute(
      host,
      agUiRouteSource(),
      new Request(agUiRequest(), { signal: requestAbort.signal }),
    ).catch(() => null);
    await modelStarted.promise;
    requestAbort.abort();
    const response = await pendingResponse;
    await response?.text().catch(() => {});

    await until(() => host.finalized.length > 0, "the host must finalize the admission");
    assertEquals(host.admitted, [AGENT_ID], "the host admits the agent's run once");
    assertEquals(host.gatewayCalls, [`Bearer ${INFERENCE_TOKEN}`], "the model call was made");
    assertEquals(host.finalized, ["cancelled"], "the run is cancelled once");
  });

  it("does not admit an inline agent call", async () => {
    const host = serveHost();

    const response = await postRoute(
      host,
      generateRouteSource(),
      new Request(ROUTE_URL, { method: "POST" }),
    );

    assert(response, "the route must answer");
    const body = await response.text();
    assertEquals(response.status, 200, body);
    assertEquals(JSON.parse(body).text, AMBIENT_REPLY, "the request's own model answers");
    assertEquals(host.admitted, [], "an inline call is not admitted");
    assertEquals(host.finalized, [], "nothing is finalized");
    assertEquals(host.gatewayCalls, [], "no call uses an admitted credential");
    assert(host.ambient.callCount >= 1, "the host calls the request's own model");
  });
});
