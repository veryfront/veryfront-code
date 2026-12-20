/**
 * Streamed responses of API routes under `WORKER_ISOLATION_API`.
 *
 * These tests run real project workers and check that a route's live body
 * reaches the client while the route is still producing it, and that a body
 * of a declared length is still returned whole.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { HandlerContext } from "#veryfront/types";
import { __injectDepsForTests, APIRouteHandler } from "#veryfront/routing/api/handler.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
} from "#veryfront/security/sandbox/worker-pool.ts";
import {
  ProjectWorker,
  type ProjectWorkerExecuteOptions,
} from "#veryfront/security/sandbox/project-worker.ts";
import type { WorkerRequest, WorkerResponse } from "#veryfront/security/sandbox/worker-types.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { fromFileUrl } from "#veryfront/compat/path";
import { exists } from "#veryfront/platform/compat/fs.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

/** The route source comes prepared from the host, so the directory need not exist. */
const PROJECT_DIR = "/test/isolated-streaming-project";
const PROJECT_ID = "project-a";
const ROUTE_URL = "http://localhost/api/answer";
/** The deadline for a response head in these tests. */
const HEAD_DEADLINE_MS = 5_000;
const POLICY_CONTEXT_MODULE_URL =
  new URL("../../../src/integrations/source-policy-context.ts", import.meta.url).href;
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");
/** A route that imports framework source must be able to read it. */
const FRAMEWORK_READ_ROOT_CANDIDATES = ["src", "extensions", "node_modules", "npm/node_modules"]
  .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
const APP_ROUTE_FILE = "app/api/answer/route.ts";
const PAGES_ROUTE_FILE = "pages/api/answer.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const handlers: APIRouteHandler[] = [];
/** How each worker request was answered: whole (`result`) or as a stream. */
const answers: string[] = [];

/** How many project workers the pool has started. */
let workersStarted = 0;
let pool: WorkerPool | undefined;
let frameworkReadRoots: string[] = [];

/** Serve the tests' routes from a new pool with these limits. */
function usePool(config: ConstructorParameters<typeof WorkerPool>[0] = {}): void {
  pool = new WorkerPool({ requestTimeoutMs: HEAD_DEADLINE_MS, ...config }, {
    createWorker: (options) => {
      workersStarted++;
      const read = Array.isArray(options.permissions.read) ? options.permissions.read : [];
      return new RecordingWorker({
        ...options,
        permissions: { ...options.permissions, read: [...read, ...frameworkReadRoots] },
      });
    },
  });
  __setWorkerPoolForTests(pool);
}

function activeRequests(): number {
  return Object.values(pool!.getStats().workers).reduce((sum, w) => sum + w.activeRequests, 0);
}

/** Wait, for at most `ms`, until the pool runs no request. Returns whether it got there. */
async function requestsEnded(ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (activeRequests() !== 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return activeRequests() === 0;
}

class RecordingWorker extends ProjectWorker {
  override async execute(
    request: WorkerRequest,
    options?: ProjectWorkerExecuteOptions,
  ): Promise<WorkerResponse> {
    const response = await super.execute(request, options);
    answers.push(response.type);
    return response;
  }
}

/**
 * A route whose body is a live stream: one event at once, then one every
 * `everyMs`. Each event carries the time the route produced it.
 */
function eventRouteSource(
  options: { events: number; everyMs: number; failAfter?: number; contentLength?: number },
): string {
  return [
    `const options = ${JSON.stringify(options)};`,
    `export function GET() {`,
    `  const encoder = new TextEncoder();`,
    `  let sent = 0;`,
    `  const body = new ReadableStream({`,
    `    async pull(controller) {`,
    `      if (sent > 0) await new Promise((resolve) => setTimeout(resolve, options.everyMs));`,
    `      if (sent === options.failAfter) return controller.error(new Error("route failed"));`,
    `      if (sent === options.events) return controller.close();`,
    `      controller.enqueue(encoder.encode("data: " + Date.now() + "\\n\\n"));`,
    `      sent++;`,
    `    },`,
    `  });`,
    `  const headers = { "content-type": "text/event-stream" };`,
    `  if (options.contentLength) headers["content-length"] = String(options.contentLength);`,
    `  return new Response(body, { headers });`,
    `}`,
  ].join("\n");
}

async function prepareSource(source: string): Promise<{ source: string; sha256: string }> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(source));
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return { source, sha256 };
}

/**
 * A route whose body reports, in each event, whether the source integration
 * policy of its request is active where the event is produced. The first
 * event is produced at once; the later ones after the handler has returned.
 */
function policyRouteSource(): string {
  return [
    `import { getActiveSourceIntegrationPolicy } from ${
      JSON.stringify(POLICY_CONTEXT_MODULE_URL)
    };`,
    `export function GET() {`,
    `  let sent = 0;`,
    `  const body = new ReadableStream({`,
    `    async pull(controller) {`,
    `      if (sent > 0) await new Promise((resolve) => setTimeout(resolve, 50));`,
    `      if (sent === 6) return controller.close();`,
    `      const policy = getActiveSourceIntegrationPolicy() ?? null;`,
    `      controller.enqueue(new TextEncoder().encode(JSON.stringify(policy) + "\\n"));`,
    `      sent++;`,
    `    },`,
    `  });`,
    `  return new Response(body, { headers: { "content-type": "application/x-ndjson" } });`,
    `}`,
  ].join("\n");
}

/**
 * A route with an endless body whose own cancel work takes `cancelMs`, or
 * never finishes when that is null.
 */
function slowCancelRouteSource(cancelMs: number | null): string {
  return [
    `export function GET() {`,
    `  const body = new ReadableStream({`,
    `    async pull(controller) {`,
    `      await new Promise((resolve) => setTimeout(resolve, 20));`,
    `      controller.enqueue(new TextEncoder().encode("data: tick\\n\\n"));`,
    `    },`,
    `    cancel() {`,
    `      const cancelMs = ${JSON.stringify(cancelMs)};`,
    `      return new Promise((resolve) => {`,
    `        if (cancelMs !== null) setTimeout(resolve, cancelMs);`,
    `      });`,
    `    },`,
    `  });`,
    `  return new Response(body, { headers: { "content-type": "text/event-stream" } });`,
    `}`,
  ].join("\n");
}

/**
 * A route that records the source integration policy active in its handler,
 * in the abort listener of its request and in the cancel hook of its body.
 * With `?hang` it answers only once its request is aborted; with `?report`
 * it answers what earlier requests to the same worker recorded.
 */
function cancelPolicyRouteSource(): string {
  return [
    `import { getActiveSourceIntegrationPolicy } from ${
      JSON.stringify(POLICY_CONTEXT_MODULE_URL)
    };`,
    // The worker's global outlives a module that is loaded again.
    `const seen = globalThis.__cancelPolicySeen ??= {};`,
    `const activePolicy = () => getActiveSourceIntegrationPolicy() ?? null;`,
    `export async function GET(arg) {`,
    `  const request = arg.request ?? arg;`,
    `  const query = new URL(request.url).searchParams;`,
    `  if (query.has("report")) return Response.json(seen);`,
    `  seen.handler = activePolicy();`,
    `  const aborted = new Promise((resolve) => {`,
    `    request.signal.addEventListener("abort", () => {`,
    `      seen.abort = activePolicy();`,
    `      resolve();`,
    `    });`,
    `  });`,
    `  if (query.has("hang")) await aborted;`,
    `  const body = new ReadableStream({`,
    `    async pull(controller) {`,
    `      await new Promise((resolve) => setTimeout(resolve, 20));`,
    `      controller.enqueue(new TextEncoder().encode("data: tick\\n\\n"));`,
    `    },`,
    `    cancel() {`,
    `      seen.cancel = activePolicy();`,
    `    },`,
    `  });`,
    `  return new Response(body, { headers: { "content-type": "text/event-stream" } });`,
    `}`,
  ].join("\n");
}

type RouteClient = (signal?: AbortSignal, url?: string) => Promise<Response>;

/** Serve one route source; every request made with the result reaches the same route. */
async function openRoute(workerSource: string, routeFile = APP_ROUTE_FILE): Promise<RouteClient> {
  const adapter = createMockAdapter();
  adapter.fs.files.set(`${PROJECT_DIR}/${routeFile}`, "export const GET = 1;");
  const prepared = await prepareSource(workerSource);
  __injectDepsForTests({
    loadHandlerModule: () => Promise.reject(new Error("the route must run in a project worker")),
    prepareHandlerModule: () => Promise.resolve(prepared),
  });
  const handler = new APIRouteHandler(PROJECT_DIR, adapter);
  handlers.push(handler);
  await handler.initialize();
  const ctx: HandlerContext = {
    projectDir: PROJECT_DIR,
    adapter,
    securityConfig: null,
    isLocalProject: false,
  };
  return async (signal, url = ROUTE_URL) => {
    const response = await runWithCacheKeyContext(
      { projectId: PROJECT_ID, mode: "preview" as const, versionId: "main" },
      () =>
        runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy({ allow: {} }),
          () => handler.handle(new Request(url, { signal }), ctx),
        ),
    );
    assert(response, "the route must answer");
    return response;
  };
}

async function getRoute(
  workerSource: string,
  signal?: AbortSignal,
  routeFile = APP_ROUTE_FILE,
): Promise<Response> {
  const request = await openRoute(workerSource, routeFile);
  return await request(signal);
}

/** Read one chunk, failing instead of hanging when none arrives in time. */
async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("no chunk arrived within 20s")), 20_000);
  });
  try {
    return await Promise.race([reader.read(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** The times the route stamped on the events in `text`. */
function eventTimes(text: string): number[] {
  return [...text.matchAll(/data: (\d+)\n\n/g)].map((match) => Number(match[1]));
}

describe("streamed responses of API routes in project workers", () => {
  beforeEach(async () => {
    answers.length = 0;
    workersStarted = 0;
    setEnv("WORKER_ISOLATION_ENABLED", "1");
    setEnv("WORKER_ISOLATION_API", "1");
    await __resetPoolForTests();
    const present = await Promise.all(FRAMEWORK_READ_ROOT_CANDIDATES.map((root) => exists(root)));
    frameworkReadRoots = FRAMEWORK_READ_ROOT_CANDIDATES.filter((_, index) => present[index]);
    usePool();
  });

  afterEach(async () => {
    while (handlers.length) handlers.pop()?.destroy();
    __injectDepsForTests(null);
    deleteEnv("WORKER_ISOLATION_ENABLED");
    deleteEnv("WORKER_ISOLATION_API");
    await __resetPoolForTests();
  });

  it("delivers an event to the client before the route produces its last", async () => {
    const response = await getRoute(eventRouteSource({ events: 3, everyMs: 400 }));
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-type"), "text/event-stream");
    const reader = response.body!.getReader();

    const first = await readChunk(reader);
    const firstArrivedAt = Date.now();
    assertEquals(first.done, false);
    let text = decoder.decode(first.value, { stream: true });
    for (let next = await readChunk(reader); !next.done; next = await readChunk(reader)) {
      text += decoder.decode(next.value, { stream: true });
    }

    const produced = eventTimes(text);
    assertEquals(produced.length, 3, text);
    assert(
      firstArrivedAt < produced[2]!,
      `the first event arrived at ${firstArrivedAt}, after the last was produced at ${produced[2]}`,
    );
    assertEquals(answers, ["route-stream"]);
  });

  it("serves a body that takes longer than the deadline for its head", async () => {
    const events = 13;
    const startedAt = Date.now();
    const response = await getRoute(eventRouteSource({ events, everyMs: 500 }));
    const text = await response.text();

    assertEquals(response.status, 200);
    assertEquals(eventTimes(text).length, events, text);
    assert(
      Date.now() - startedAt > HEAD_DEADLINE_MS,
      "the body must outlast the deadline for the response head",
    );
  });

  it("returns a body of a declared length whole", async () => {
    // Each event is "data: <13 digits>\n\n".
    const response = await getRoute(
      eventRouteSource({ events: 2, everyMs: 200, contentLength: 42 }),
    );
    const text = await response.text();

    assertEquals(response.status, 200);
    assertEquals(eventTimes(text).length, 2, text);
    assertEquals(answers, ["result"]);
  });

  it("returns a body that needs no waiting whole", async () => {
    const response = await getRoute(`export const GET = () => Response.json({ ok: true });`);

    assertEquals(await response.json(), { ok: true });
    assertEquals(answers, ["result"]);
  });

  it("stops a route whose client goes away and keeps its worker", async () => {
    const source = [
      `let produced = 0;`,
      `export function GET() {`,
      `  const body = new ReadableStream({`,
      `    async pull(controller) {`,
      `      await new Promise((resolve) => setTimeout(resolve, 20));`,
      `      controller.enqueue(new TextEncoder().encode("data: " + ++produced + "\\n\\n"));`,
      `    },`,
      `  });`,
      `  return new Response(body, { headers: { "content-type": "text/event-stream" } });`,
      `}`,
    ].join("\n");
    const client = new AbortController();
    const response = await getRoute(source, client.signal);
    const reader = response.body!.getReader();
    assertEquals((await readChunk(reader)).done, false);

    client.abort();
    const failure = await readChunk(reader).then(() => undefined, (error) => error);
    assert(failure !== undefined, "the client's body must fail");
    assertEquals(String(failure).includes("no chunk arrived"), false, String(failure));

    assert(await requestsEnded(4_000), "the worker must stop the request before the grace ends");
    assertEquals(workersStarted, 1, "the worker is kept");
  });

  for (const routeFile of [APP_ROUTE_FILE, PAGES_ROUTE_FILE]) {
    it(`keeps the request's source integration policy while ${routeFile} streams`, async () => {
      const response = await getRoute(policyRouteSource(), undefined, routeFile);
      // A client that is slow to read lets the route's stream fill up and
      // stop, so its later events are produced only when the worker reads on.
      await new Promise((resolve) => setTimeout(resolve, 600));
      const body = await response.text();
      assertEquals(response.status, 200, body);
      assertEquals(answers, ["route-stream"]);

      const policies = body.trim().split("\n").map((line) => JSON.parse(line));
      assertEquals(policies.length, 6, body);
      assert(policies[0] !== null, "the policy is active while the handler runs");
      for (const policy of policies) {
        assertEquals(policy, policies[0], `the policy stays active for the whole body: ${body}`);
      }
    });
  }

  for (const routeFile of [APP_ROUTE_FILE, PAGES_ROUTE_FILE]) {
    it(`stops a cancelled ${routeFile} body under its request's source integration policy`, async () => {
      const request = await openRoute(cancelPolicyRouteSource(), routeFile);
      const client = new AbortController();
      const response = await request(client.signal);
      assertEquals(response.status, 200);
      // Nothing is read, so the worker is waiting for room when the client goes away.
      await new Promise((resolve) => setTimeout(resolve, 200));
      client.abort();
      assert(await requestsEnded(4_000), "the worker must stop the request before the grace ends");

      const report = await request(undefined, `${ROUTE_URL}?report`);
      const seen = await report.json();
      assert(seen.handler, `the handler runs under a policy: ${JSON.stringify(seen)}`);
      assertEquals(
        { abortListener: seen.abort, cancelHook: seen.cancel },
        { abortListener: seen.handler, cancelHook: seen.handler },
        "the abort listener and the body's cancel hook run under the policy",
      );
      assertEquals(workersStarted, 1, "the worker is kept");
    });

    it(`stops a cancelled ${routeFile} handler before its head under the same policy`, async () => {
      const request = await openRoute(cancelPolicyRouteSource(), routeFile);
      const client = new AbortController();
      // How the host answers a request cancelled before its head is not at issue here.
      const hanging = request(client.signal, `${ROUTE_URL}?hang`)
        .then((response) => response.body?.cancel(), () => {});
      // The handler has started once a second request can report that it ran.
      const started = Date.now();
      let handlerRan = false;
      while (!handlerRan && Date.now() - started < 15_000) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const progress = await (await request(undefined, `${ROUTE_URL}?report`)).json();
        handlerRan = Boolean(progress.handler);
      }
      assert(handlerRan, "the handler must start before the client goes away");
      client.abort();
      await hanging;
      assert(await requestsEnded(4_000), "the worker must stop the request before the grace ends");

      const report = await request(undefined, `${ROUTE_URL}?report`);
      const seen = await report.json();
      assert(seen.handler, `the handler runs under a policy: ${JSON.stringify(seen)}`);
      assertEquals(seen.abort, seen.handler, "the abort listener runs under the policy");
      assertEquals(workersStarted, 1, "the worker is kept");
    });
  }

  it("ends a cancelled request only when its body's own cancel work has finished", async () => {
    const cancelMs = 400;
    const client = new AbortController();
    const response = await getRoute(slowCancelRouteSource(cancelMs), client.signal);
    const reader = response.body!.getReader();
    assertEquals((await readChunk(reader)).done, false);

    const cancelledAt = Date.now();
    client.abort();
    await readChunk(reader).catch(() => {});
    assert(await requestsEnded(4_000), "the worker must stop the request before the grace ends");
    const took = Date.now() - cancelledAt;
    // Some slack for a timer that fires a little early.
    assert(took >= cancelMs - 50, `the request ended ${took}ms after its cancel, before its body`);
    assertEquals(workersStarted, 1, "the worker is kept");
  });

  it("replaces a worker whose cancelled body never finishes its cancel work", async () => {
    await __resetPoolForTests();
    usePool({ streamCancelGraceMs: 300 });
    const client = new AbortController();
    const response = await getRoute(slowCancelRouteSource(null), client.signal);
    const reader = response.body!.getReader();
    assertEquals((await readChunk(reader)).done, false);

    const cancelledAt = Date.now();
    client.abort();
    await readChunk(reader).catch(() => {});
    assert(await requestsEnded(4_000), "the grace must end the request");
    const took = Date.now() - cancelledAt;
    assert(took >= 250, `the request ended ${took}ms after its cancel, before the grace`);

    const next = await getRoute(`export const GET = () => new Response("still serving");`);
    assertEquals(await next.text(), "still serving");
    assertEquals(workersStarted, 2, "the worker was replaced");
  });

  it("fails the client's body when the route's stream fails part way", async () => {
    const response = await getRoute(eventRouteSource({ events: 5, everyMs: 200, failAfter: 2 }));
    assertEquals(response.status, 200, "the head was sent before the failure");
    const reader = response.body!.getReader();

    let text = "";
    let failure: unknown;
    try {
      for (let next = await readChunk(reader); !next.done; next = await readChunk(reader)) {
        text += decoder.decode(next.value, { stream: true });
      }
    } catch (error) {
      failure = error;
    }

    assert(failure !== undefined, "the body must fail, not end");
    assertEquals(eventTimes(text).length, 2, "the events before the failure arrive");
    assertEquals(String(failure).includes("no chunk arrived"), false, String(failure));
    assertEquals(
      String(failure).includes(PROJECT_DIR),
      false,
      "no project path reaches the client",
    );

    // The failure ended one request; the project's worker still serves others.
    const next = await getRoute(`export const GET = () => new Response("still serving");`);
    assertEquals(await next.text(), "still serving");
  });
});
