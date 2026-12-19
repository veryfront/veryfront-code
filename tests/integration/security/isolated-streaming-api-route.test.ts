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

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const handlers: APIRouteHandler[] = [];
/** How each worker request was answered: whole (`result`) or as a stream. */
const answers: string[] = [];

/** How many project workers the pool has started. */
let workersStarted = 0;
let pool: WorkerPool | undefined;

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

async function getRoute(workerSource: string, signal?: AbortSignal): Promise<Response> {
  const adapter = createMockAdapter();
  adapter.fs.files.set(`${PROJECT_DIR}/app/api/answer/route.ts`, "export const GET = 1;");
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
  const response = await runWithCacheKeyContext(
    { projectId: PROJECT_ID, mode: "preview" as const, versionId: "main" },
    () =>
      runWithExactSourceIntegrationPolicy(
        normalizeSourceIntegrationPolicy({ allow: {} }),
        () => handler.handle(new Request(ROUTE_URL, { signal }), ctx),
      ),
  );
  assert(response, "the route must answer");
  return response;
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
    pool = new WorkerPool({ requestTimeoutMs: HEAD_DEADLINE_MS }, {
      createWorker: (options) => {
        workersStarted++;
        return new RecordingWorker(options);
      },
    });
    __setWorkerPoolForTests(pool);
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

    const activeRequests = () =>
      Object.values(pool!.getStats().workers).reduce((sum, w) => sum + w.activeRequests, 0);
    const deadline = Date.now() + 4_000;
    while (activeRequests() !== 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assertEquals(activeRequests(), 0, "the worker must stop the request before the grace ends");
    assertEquals(workersStarted, 1, "the worker is kept");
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
