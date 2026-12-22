import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { ProjectWorker, type ProjectWorkerExecuteOptions } from "./project-worker.ts";
import { WorkerPool } from "./worker-pool.ts";
import type { WorkerPermissions } from "./worker-permissions.ts";
import {
  MAX_WORKER_ROUTE_STREAM_FRAME_BYTES,
  type RouteStreamLimits,
  type WorkerRequest,
  type WorkerResponse,
  type WorkerRouteStreamResponse,
} from "./worker-types.ts";

// Project workers are Deno Workers.
const testSuite = isDeno ? describe : describe.skip;

const PERMISSIONS: WorkerPermissions = {
  read: true,
  write: false,
  net: false,
  env: false,
  run: false,
  ffi: false,
  sys: false,
  import: false,
};

/** One step of what the scripted worker does for a request. */
type Step =
  | { do: "head" }
  | { do: "frame"; text: string }
  | { do: "bytes"; size: number }
  | { do: "drip"; count: number; everyMs: number }
  | { do: "end"; trace?: string }
  | { do: "raw"; message: Record<string, unknown> }
  | { do: "raw-frame"; sequence: number }
  | { do: "sleep"; ms: number }
  | { do: "result"; header?: "credits" }
  | { do: "host-call"; service: string; payload: unknown }
  | { do: "await-cancel"; acknowledge: boolean };

/**
 * A worker that follows the plan carried in each request's params. It speaks
 * the streamed response protocol by hand, so a plan can also break it.
 */
const SCRIPTED_WORKER_URL = `data:application/typescript,${
  encodeURIComponent(`
    const granted = new Map();
    const waiters = new Map();
    const cancels = new Map();
    const hostCalls = new Map();
    let creditsSeen = 0;
    const wake = (map, id, value) => { const fn = map.get(id); map.delete(id); fn?.(value); };
    const credit = (id, sequence) =>
      granted.get(id) === sequence
        ? Promise.resolve()
        : new Promise((resolve) => waiters.set(id, resolve)).then(() => credit(id, sequence));
    const head = { status: 200, statusText: "", headers: [["content-type", "text/plain"]] };
    async function run(id, plan) {
      let sequence = 0;
      const frame = async (chunk) => {
        await credit(id, sequence);
        self.postMessage({ type: "route-stream-frame", id, sequence: sequence++, chunk });
      };
      for (const step of plan) {
        if (step.do === "head") self.postMessage({ type: "route-stream-head", id, response: head });
        if (step.do === "frame") await frame(new TextEncoder().encode(step.text));
        if (step.do === "bytes") await frame(new Uint8Array(step.size).fill(7));
        if (step.do === "drip") {
          for (let index = 0; index < step.count; index++) {
            await frame(new TextEncoder().encode("."));
            await new Promise((resolve) => setTimeout(resolve, step.everyMs));
          }
        }
        if (step.do === "end") {
          await credit(id, sequence);
          self.postMessage({ type: "route-stream-end", id, sequence, traceRecords: step.trace });
        }
        if (step.do === "raw") self.postMessage({ ...step.message, id });
        if (step.do === "raw-frame") {
          self.postMessage({
            type: "route-stream-frame", id, sequence: step.sequence, chunk: new Uint8Array(1),
          });
        }
        if (step.do === "sleep") await new Promise((resolve) => setTimeout(resolve, step.ms));
        if (step.do === "result") {
          const headers = step.header === "credits" ? [["x-credits", String(creditsSeen)]] : [];
          self.postMessage({
            type: "result",
            id,
            response: { status: 200, statusText: "", headers, body: null },
          });
        }
        if (step.do === "host-call") {
          const callId = crypto.randomUUID();
          const answered = new Promise((resolve) => hostCalls.set(callId, resolve));
          self.postMessage({
            type: "host-call", id, callId, service: step.service, payload: step.payload,
          });
          await frame(new TextEncoder().encode(JSON.stringify(await answered)));
        }
        if (step.do === "await-cancel") {
          await new Promise((resolve) => cancels.set(id, resolve));
          if (step.acknowledge) self.postMessage({ type: "route-cancelled", id });
        }
      }
    }
    self.onmessage = ({ data }) => {
      if (data.type === "ping") return self.postMessage({ type: "pong", id: data.id });
      if (data.type === "route-stream-credit") {
        creditsSeen++;
        granted.set(data.id, data.sequence);
        return wake(waiters, data.id);
      }
      if (data.type === "route-cancel") return wake(cancels, data.id);
      if (data.type === "host-call-result") {
        return wake(hostCalls, data.callId, { ok: data.ok, value: data.value });
      }
      if (data.type === "execute-app-route") run(data.id, JSON.parse(data.params.plan));
    };
  `)
}`;

const workers: ProjectWorker[] = [];
let nextRequest = 0;

function createWorker(
  limits: Partial<RouteStreamLimits> = {},
  requestTimeoutMs = 5_000,
): ProjectWorker {
  const worker = new ProjectWorker({
    projectId: "route-stream-test",
    permissions: PERMISSIONS,
    requestTimeoutMs,
    routeStreamLimits: limits,
    allowInternalEgress: false,
    workerScriptUrl: SCRIPTED_WORKER_URL,
  });
  workers.push(worker);
  worker.start();
  return worker;
}

function routeRequest(plan: Step[]): WorkerRequest {
  return {
    type: "execute-app-route",
    id: `request-${nextRequest++}`,
    module: { source: "export {};", sha256: "0".repeat(64) },
    modulePath: "/tmp/route.ts",
    method: "GET",
    request: { url: "http://localhost/test", method: "GET", headers: [], body: null },
    params: { plan: JSON.stringify(plan) },
    projectDir: "/tmp",
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    applicationIdentity: null,
  };
}

/** Fail instead of hanging when `promise` does not settle in time. */
function within<T>(promise: Promise<T>, what: string, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert(condition(), what);
}

function streamed(response: WorkerResponse): WorkerRouteStreamResponse {
  assertEquals(response.type, "route-stream", "the request must resolve at the response head");
  return response as WorkerRouteStreamResponse;
}

async function openStream(
  worker: ProjectWorker,
  plan: Step[],
  options?: ProjectWorkerExecuteOptions,
): Promise<WorkerRouteStreamResponse> {
  return streamed(await within(worker.execute(routeRequest(plan), options), "the response head"));
}

async function readText(response: WorkerRouteStreamResponse): Promise<string> {
  return await within(new Response(response.response.body).text(), "the response body");
}

/** The message a body ends with when it fails, or undefined when it ends normally. */
async function bodyFailure(response: WorkerRouteStreamResponse): Promise<string | undefined> {
  // Only the body's own failure counts: a body that never ends fails the test.
  return await within(
    new Response(response.response.body).text().then(
      () => undefined,
      (error) => error instanceof Error ? error.message : String(error),
    ),
    "the response body",
  );
}

testSuite("streamed route responses of a project worker", () => {
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.shutdown()));
  });

  it("delivers the head, then frames in order, one credit at a time", async () => {
    const worker = createWorker();
    const response = await openStream(worker, [
      { do: "head" },
      { do: "frame", text: "a" },
      { do: "frame", text: "b" },
      { do: "frame", text: "c" },
      { do: "end", trace: "trace-records" },
    ]);
    assertEquals(response.response.status, 200);
    assertEquals(response.response.headers, [["content-type", "text/plain"]]);

    // Nothing has been read, so the host holds one frame and asks for no more.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const probe = await within(
      worker.execute(routeRequest([{ do: "result", header: "credits" }])),
      "the probe",
    );
    assertEquals(probe.type === "result" && probe.response.headers, [["x-credits", "1"]]);
    assertEquals(worker.hasPendingRequests, true, "the request is pending until its body ends");

    assertEquals(await readText(response), "abc");
    assertEquals(await within(response.completion, "the completion"), {
      traceRecords: "trace-records",
    });
    assertEquals(worker.hasPendingRequests, false);
    assertEquals(worker.status, "idle");
  });

  it("ends a body that sends nothing for the idle limit and replaces the worker", async () => {
    const worker = createWorker({ streamIdleTimeoutMs: 60 });
    const response = await openStream(worker, [
      { do: "head" },
      { do: "frame", text: "a" },
      { do: "sleep", ms: 60_000 },
    ]);
    assertStringIncludes(await bodyFailure(response) ?? "", "idle limit");
    await within(response.completion, "the completion");
    assertEquals(worker.status, "terminated");
  });

  it("ends a body that lasts longer than the total limit", async () => {
    const worker = createWorker({ streamTotalTimeoutMs: 150, streamIdleTimeoutMs: 5_000 });
    const response = await openStream(worker, [
      { do: "head" },
      { do: "drip", count: 1_000, everyMs: 10 },
    ]);
    assertStringIncludes(await bodyFailure(response) ?? "", "total limit");
    assertEquals(worker.status, "terminated");
  });

  it("ends a body that carries more bytes than the cap", async () => {
    const worker = createWorker({ maxStreamedResponseBytes: 10 });
    const response = await openStream(worker, [
      { do: "head" },
      { do: "bytes", size: 8 },
      { do: "bytes", size: 8 },
      { do: "end" },
    ]);
    assertStringIncludes(await bodyFailure(response) ?? "", "bytes limit");
    assertEquals(worker.status, "terminated");
  });

  it("keeps the request deadline for the response head only", async () => {
    const slowHead = createWorker({}, 80);
    const failure = await within(
      slowHead.execute(routeRequest([{ do: "sleep", ms: 60_000 }])).then(() => null, (e) => e),
      "the head deadline",
    );
    assertStringIncludes(String(failure?.message), "timed out after 80ms");
    assertEquals(slowHead.status, "terminated");

    // The head has two seconds, so a slow start cannot fail it; the body takes longer.
    const longBody = createWorker({}, 2_000);
    const response = await openStream(longBody, [
      { do: "head" },
      { do: "drip", count: 8, everyMs: 300 },
      { do: "end" },
    ]);
    assertEquals(await readText(response), "........", "a body may outlast the head deadline");
    assertEquals(longBody.status, "idle");
  });

  it("cancels one request in the worker and leaves the others running", async () => {
    const worker = createWorker();
    const response = await openStream(worker, [
      { do: "head" },
      { do: "frame", text: "a" },
      { do: "await-cancel", acknowledge: true },
    ]);
    const sibling = worker.execute(routeRequest([{ do: "sleep", ms: 100 }, { do: "result" }]));

    // Once the frame has arrived, the worker is past it and can be cancelled.
    const reader = response.response.body.getReader();
    assertEquals((await within(reader.read(), "the first frame")).done, false);
    await within(reader.cancel(new Error("client went away")), "the cancel");
    // Only the worker's answer to the cancellation ends the request.
    await within(response.completion, "the cancelled request");
    assertEquals((await within(sibling, "the sibling request")).type, "result");
    assertEquals(worker.status, "idle");
    assertEquals((await worker.execute(routeRequest([{ do: "result" }]))).type, "result");
  });

  it("cancels a request whose client goes away before the head", async () => {
    const worker = createWorker();
    const client = new AbortController();
    const pending = worker.execute(
      routeRequest([{ do: "await-cancel", acknowledge: true }]),
      { signal: client.signal },
    );
    const reason = new Error("client went away");
    client.abort(reason);
    assertEquals(await within(pending.then(() => null, (e) => e), "the cancelled call"), reason);
    assertEquals(worker.hasPendingRequests, false);
    assertEquals(worker.status, "idle");
  });

  it("replaces a worker that does not stop a cancelled request in time", async () => {
    const worker = createWorker({ streamCancelGraceMs: 60 });
    const response = await openStream(worker, [
      { do: "head" },
      { do: "await-cancel", acknowledge: false },
      { do: "sleep", ms: 60_000 },
    ]);
    await response.response.body.cancel();
    await within(response.completion, "the cancelled request");
    assertEquals(worker.status, "terminated");
  });

  it("keeps host services for the body and ends them with it", async () => {
    const worker = createWorker();
    const signals: AbortSignal[] = [];
    let abortedDuringCall: boolean | undefined;
    const response = await openStream(worker, [
      { do: "head" },
      { do: "sleep", ms: 50 },
      { do: "host-call", service: "echo", payload: { asked: "after the head" } },
      { do: "end" },
    ], {
      hostServices: {
        echo: (payload, { signal }) => {
          signals.push(signal);
          abortedDuringCall = signal.aborted;
          return Promise.resolve(payload);
        },
      },
    });
    assertEquals(signals.length, 0, "the service is called after the head resolved");

    assertEquals(JSON.parse(await readText(response)), {
      ok: true,
      value: { asked: "after the head" },
    });
    assertEquals(abortedDuringCall, false);
    assertEquals(signals[0]?.aborted, true, "the end of the body ends the request's services");
  });

  const violations: Array<[string, Step[]]> = [
    ["a frame with the wrong sequence", [{ do: "head" }, { do: "raw-frame", sequence: 5 }]],
    ["a second frame for one credit", [
      { do: "head" },
      { do: "raw-frame", sequence: 0 },
      { do: "raw-frame", sequence: 1 },
    ]],
    // The frames arrive after the body is open, as they can on a loaded host.
    ["a second frame for one credit sent after a pause", [
      { do: "head" },
      { do: "sleep", ms: 50 },
      { do: "raw-frame", sequence: 0 },
      { do: "raw-frame", sequence: 1 },
    ]],
    ["a frame that is not bytes", [{ do: "head" }, {
      do: "raw",
      message: { type: "route-stream-frame", sequence: 0, chunk: "text" },
    }]],
    ["a frame larger than the frame limit", [
      { do: "head" },
      { do: "bytes", size: MAX_WORKER_ROUTE_STREAM_FRAME_BYTES + 1 },
    ]],
    ["a whole result after the head", [{ do: "head" }, { do: "result" }]],
    ["a second head", [{ do: "head" }, { do: "head" }]],
    ["an unrequested cancellation answer", [{ do: "head" }, {
      do: "raw",
      message: { type: "route-cancelled" },
    }]],
  ];
  for (const [name, plan] of violations) {
    it(`fails the worker and the body on ${name}`, async () => {
      const worker = createWorker();
      const response = await openStream(worker, plan);
      // The body is read only after the worker has failed. A reader that is
      // already waiting takes each frame at once, so the host grants the next
      // credit and a frame sent without waiting for it would be in order.
      await until(() => worker.status === "crashed", "the violation must fail the worker");
      assertEquals(typeof await bodyFailure(response), "string", "the body must fail");
      await within(response.completion, "the completion");
      assertEquals(worker.status, "crashed");
    });
  }

  it("fails the worker on a head that is not a response head", async () => {
    const worker = createWorker();
    const call = worker.execute(routeRequest([{
      do: "raw",
      message: { type: "route-stream-head", response: { status: "200" } },
    }]));
    assert(await within(call.then(() => null, (e) => e), "the call") instanceof Error);
    assertEquals(worker.status, "crashed");
  });

  it("fails the worker on a stream message after the body ended", async () => {
    const worker = createWorker();
    const response = await openStream(worker, [
      { do: "head" },
      { do: "end" },
      { do: "raw-frame", sequence: 0 },
    ]);
    assertEquals(await readText(response), "");
    await until(() => worker.status === "crashed", "the late frame must fail the worker");
  });
});

testSuite("streamed route responses in the worker pool", () => {
  let pool: WorkerPool | undefined;

  function createPool(limits: Partial<RouteStreamLimits>): WorkerPool {
    pool = new WorkerPool(limits, {
      createWorker: (options) =>
        new ProjectWorker({
          ...options,
          permissions: PERMISSIONS,
          runner: "worker",
          workerScriptUrl: SCRIPTED_WORKER_URL,
        }),
    });
    return pool;
  }

  function execute(plan: Step[]): Promise<WorkerResponse> {
    return within(pool!.execute("project-a", ["/tmp"], routeRequest(plan)), "the pool request");
  }

  const activeRequests = () => pool!.getStats().workers["project-a"]?.activeRequests;

  afterEach(async () => {
    await pool?.shutdown();
    pool = undefined;
  });

  it("counts a request as in flight until its body ends", async () => {
    createPool({});
    const response = streamed(
      await execute([{ do: "head" }, { do: "frame", text: "a" }, { do: "end" }]),
    );
    assertEquals(activeRequests(), 1, "the head does not complete the request");

    assertEquals(await readText(response), "a");
    await until(() => activeRequests() === 0, "the end of the body completes the request");
  });

  it("replaces the worker on a stream limit and tells its other requests to retry", async () => {
    createPool({ streamIdleTimeoutMs: 60 });
    const response = streamed(
      await execute([{ do: "head" }, { do: "sleep", ms: 60_000 }]),
    );
    const sibling = execute([{ do: "sleep", ms: 60_000 }]).then(() => null, (error) => error);

    const reader = response.response.body.getReader();
    const failure = await within(reader.read().then(() => null, (error) => error), "the body");
    assertEquals(failure?.reason, "response_stream_limit");
    assertEquals(failure?.budgetOutcome, "overran");
    const restarted = await sibling;
    assertEquals(restarted?.reason, "response_stream_limit");
    assertEquals(restarted?.budgetOutcome, "worker-restarted");
    assertEquals(typeof restarted?.retryAfterSeconds, "number");
    await until(() => pool!.getStats().poolSize === 0, "the worker must be replaced");
  });

  it("releases a cancelled request at once and stops it inside its worker", async () => {
    createPool({});
    const client = new AbortController();
    const cancelled = pool!.execute(
      "project-a",
      ["/tmp"],
      routeRequest([{ do: "await-cancel", acknowledge: true }]),
      { signal: client.signal },
    );
    await until(() => activeRequests() === 1, "the request must be running");
    await new Promise((resolve) => setTimeout(resolve, 50));

    const reason = new Error("client went away");
    client.abort(reason);
    assertEquals(await within(cancelled.then(() => null, (error) => error), "the caller"), reason);
    await until(() => activeRequests() === 0, "the worker must stop the cancelled request");
    assertEquals(pool!.getStats().poolSize, 1, "the worker is kept");
    assertEquals((await execute([{ do: "result" }])).type, "result");
  });

  it("ends an open body when the pool shuts down", async () => {
    const draining = createPool({});
    const response = streamed(await execute([{ do: "head" }, { do: "sleep", ms: 60_000 }]));
    await within(draining.shutdown(), "the shutdown");
    assertEquals(typeof await bodyFailure(response), "string");
    await within(response.completion, "the completion");
  });
});
