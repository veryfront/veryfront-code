import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { computeHash } from "#veryfront/utils";
import { VeryfrontError } from "#veryfront/errors";
import type { WorkerAgentWorkInput } from "#veryfront/agent/hosted/worker-agent-work-protocol.ts";
import {
  ProjectWorker,
  type ProjectWorkerExecuteOptions,
} from "#veryfront/security/sandbox/project-worker.ts";
import { WorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import type { RunWorkRequest } from "#veryfront/security/sandbox/worker-types.ts";

// Project workers are Deno Workers.
const workerSuite = isDeno ? describe : describe.skip;

/** Tools a project module could export. Plain objects keep the module free of imports. */
const PROJECT_SOURCE = `
  let calls = 0;
  const tool = (execute) => ({
    id: "lookup",
    description: "Looks something up",
    inputSchemaJson: { type: "object", properties: {} },
    execute,
  });
  export const echo = tool(async (input, context) => ({
    input,
    calls: ++calls,
    context: Object.keys(context).sort(),
    runId: context.runId,
  }));
  export const forgets = tool(async () => {
    Promise.reject(new Error("nobody awaited this"));
    setTimeout(() => { throw new Error("nor this"); }, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return "finished";
  });
  export const slow = tool(async (_input, context) => {
    await context.publishDataEvent({ type: "started" });
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  });
  let regionAtCancel = "not cancelled";
  export const cleansUp = tool(async (_input, context) => {
    context.abortSignal.addEventListener("abort", () => {
      regionAtCancel = globalThis.__vfProjectEnvGetter("REGION");
    });
    await context.publishDataEvent({ type: "started" });
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  });
  export const reportsCleanUp = tool(async () => regionAtCancel);
  export const waits = tool(async (_input, context) => {
    await context.publishDataEvent({ type: "wait" });
    return "finished";
  });
  export const publishes = tool(async (input, context) => {
    for (let index = 0; index < 40; index++) context.publishDataEvent({ type: "step", index });
    if (input.query === "fail") throw new Error("failed after publishing");
    return "finished";
  });
  export const fails = tool(async () => { throw new TypeError("no such record"); });
  export const stops = tool(async () => { self.close(); });
  export const spins = tool(async (_input, context) => {
    await context.publishDataEvent({ type: "started" });
    while (true);
  });
`;
const BROKEN_SOURCE = `throw new Error("cannot load"); export const echo = 1;`;
const BROKEN_MODULE = { source: BROKEN_SOURCE, sha256: await computeHash(BROKEN_SOURCE) };
const PROJECT_MODULE = { source: PROJECT_SOURCE, sha256: await computeHash(PROJECT_SOURCE) };

let nextId = 0;

function callRequest(exportName: string, overrides: Partial<RunWorkRequest> = {}): RunWorkRequest {
  const input: WorkerAgentWorkInput = {
    op: "call-tool",
    exportName,
    input: { query: "a" },
    approved: false,
    context: { runId: "run-1", toolCallId: "call-1" },
  };
  return {
    type: "run-work",
    id: `work-${nextId++}`,
    kind: "agent",
    module: PROJECT_MODULE,
    input: JSON.stringify(input),
    timeoutMs: 30_000,
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    projectEnv: { REGION: "north" },
    ...overrides,
  };
}

workerSuite("project work in a project worker", () => {
  let worker: ProjectWorker | undefined;
  let pool: WorkerPool | undefined;

  /** Runs work through a pool, as the server does. */
  function startPool(): { pool: WorkerPool; workers: ProjectWorker[] } {
    const workers: ProjectWorker[] = [];
    pool = new WorkerPool({ streamCancelGraceMs: 100, maxConcurrentRequestsPerWorker: 4 }, {
      createWorker: (options) => {
        const created = new ProjectWorker({
          ...options,
          permissions: { ...options.permissions, read: true },
        });
        workers.push(created);
        return created;
      },
    });
    return { pool, workers };
  }

  function startWorker(streamCancelGraceMs = 5_000): ProjectWorker {
    worker = new ProjectWorker({
      projectId: "project-work-test",
      permissions: {
        read: true,
        write: false,
        net: false,
        env: false,
        run: false,
        ffi: false,
        sys: false,
        import: false,
      },
      requestTimeoutMs: 30_000,
      routeStreamLimits: { streamCancelGraceMs },
      allowInternalEgress: false,
    });
    worker.start();
    return worker;
  }

  afterEach(async () => {
    await worker?.shutdown();
    worker = undefined;
    await pool?.shutdown();
    pool = undefined;
  });

  async function resultOf(
    running: ProjectWorker,
    request: RunWorkRequest,
    options?: ProjectWorkerExecuteOptions,
  ): Promise<unknown> {
    const response = await running.execute(request, options);
    if (response.type === "error") throw new Error(response.error.message);
    assert(response.type === "work-result", `unexpected ${response.type}`);
    return JSON.parse(response.output).result;
  }

  it("disposes each tool invocation before returning and leaves another worker alive", async () => {
    const { pool, workers } = startPool();
    const sibling = await pool.execute("sibling", ["/test/project-work"], callRequest("echo"));
    assertEquals(sibling.type, "work-result");
    const execute = pool.executeDisposable.bind(pool);
    for (let index = 0; index < 2; index++) {
      const answer = await execute("tool", ["/test/project-work"], callRequest("echo"));
      assert(answer.type === "work-result");
      assertEquals(JSON.parse(answer.output).result.calls, 1);
      assertEquals(workers.at(-1)!.status, "terminated");
      assertEquals(workers[0]!.status, "idle");
    }
  });

  it("disposes a tool that reports an error", async () => {
    const { pool, workers } = startPool();
    const answer = await pool.executeDisposable(
      "tool",
      ["/test/project-work"],
      callRequest("fails"),
    );
    assertEquals(answer.type, "error");
    assertEquals(workers[0]!.status, "terminated");
  });

  it("stops a cancelled disposable tool before rejecting without stopping another worker", async () => {
    const { pool, workers } = startPool();
    await pool.execute("sibling", ["/test/project-work"], callRequest("echo"));
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const pending = pool.executeDisposable("tool", ["/test/project-work"], callRequest("slow"), {
      signal: controller.signal,
      hostServices: { "agent-tool-data-event": () => Promise.resolve(started.resolve()) },
    });
    pending.catch(() => {});
    await started.promise;
    controller.abort(new Error("cancelled"));
    await assertRejects(() => pending);
    assertEquals(workers.at(-1)!.status, "terminated");
    assertEquals(workers[0]!.status, "idle");
  });

  /** Runs a tool that never ends, and settles once its code has started. */
  async function startEndless(
    running: Pick<ProjectWorker, "execute">,
    request: RunWorkRequest,
    signal?: AbortSignal,
  ) {
    const started = Promise.withResolvers<void>();
    const outcome = running.execute(request, {
      signal,
      hostServices: { "agent-tool-data-event": () => Promise.resolve(started.resolve()) },
    });
    outcome.catch(() => {});
    // A call that ends first must fail the test instead of leaving it waiting.
    await Promise.race([
      started.promise,
      outcome.then((response) => assert(false, `ended early: ${JSON.stringify(response)}`)),
    ]);
    return { outcome };
  }

  /** Options for the `waits` tool, which returns once the test lets it. */
  function holdCall() {
    const gate = Promise.withResolvers<void>();
    return {
      options: { hostServices: { "agent-tool-data-event": () => gate.promise } },
      release: () => gate.resolve(),
    };
  }

  it("runs a tool with its call's identity and no credential", async () => {
    const running = startWorker();
    const first = await resultOf(running, callRequest("echo")) as Record<string, unknown>;
    assertEquals(first.input, { query: "a" });
    assertEquals(first.runId, "run-1");
    assertEquals(first.context, [
      "abortSignal",
      "executePlatformTool",
      "publishDataEvent",
      "requestToolApproval",
      "runId",
      "signal",
      "toolCallId",
    ]);
    // A run's calls share the module, so state a tool keeps lasts between them.
    const second = await resultOf(running, callRequest("echo")) as Record<string, unknown>;
    assertEquals([first.calls, second.calls], [1, 2]);
  });

  it("reports a tool's own error and keeps the worker", async () => {
    const running = startWorker();
    const response = await running.execute(callRequest("fails"));
    assert(response.type === "error");
    assertEquals(response.error.message, "no such record");
    assertEquals(running.status, "idle");
  });

  it("survives a promise a tool forgot, and an error thrown from a timer", async () => {
    const running = startWorker();
    // The deadline covers the start of the worker too, so start it before.
    await resultOf(running, callRequest("echo"));
    const { outcome } = await startEndless(running, callRequest("slow", { timeoutMs: 3_000 }));
    assertEquals(await resultOf(running, callRequest("forgets")), "finished");
    // The other call was not disturbed: it ends at its own deadline.
    await assertRejects(() => outcome, VeryfrontError, "timed out after 3000ms");
    assertEquals(await resultOf(running, callRequest("forgets")), "finished");
  });

  it("stops one cancelled call without its tool's help and keeps the others", async () => {
    const running = startWorker();
    const controller = new AbortController();
    const { outcome } = await startEndless(running, callRequest("slow"), controller.signal);
    const other = resultOf(running, callRequest("forgets"));
    controller.abort(new Error("the user stopped the run"));
    await assertRejects(() => outcome, Error, "the user stopped the run");
    assertEquals(await other, "finished");
    assertEquals(running.status, "idle");
  });

  it("runs a tool's abort listener in the project's environment", async () => {
    const running = startWorker();
    const controller = new AbortController();
    const { outcome } = await startEndless(running, callRequest("cleansUp"), controller.signal);
    controller.abort(new Error("the user stopped the run"));
    await assertRejects(() => outcome, Error, "the user stopped the run");
    assertEquals(await resultOf(running, callRequest("reportsCleanUp")), "north");
  });

  it("delivers the events a tool published without waiting for them", async () => {
    const running = startWorker();
    let delivered = 0;
    const result = await resultOf(running, callRequest("publishes"), {
      hostServices: {
        "agent-tool-data-event": () => Promise.resolve(void delivered++),
      },
    });
    assertEquals([result, delivered], ["finished", 40]);
    const failing = callRequest("publishes");
    failing.input = failing.input.replace('"query":"a"', '"query":"fail"');
    const response = await running.execute(failing, {
      hostServices: {
        "agent-tool-data-event": () => Promise.resolve(void delivered++),
      },
    });
    assertEquals([response.type, delivered], ["error", 80]);
  });

  it("keeps other calls when a module fails to load", async () => {
    const running = startWorker();
    const held = holdCall();
    const other = resultOf(running, callRequest("waits"), held.options);
    const response = await running.execute(callRequest("echo", { module: BROKEN_MODULE }));
    assert(response.type === "error");
    assertEquals([response.error.message, response.moduleFailed], ["cannot load", true]);
    held.release();
    assertEquals(await other, "finished");
  });

  it("loads a failed module afresh while the worker's other calls go on", async () => {
    const { pool, workers } = startPool();
    const run = (request: RunWorkRequest, options?: ProjectWorkerExecuteOptions) =>
      pool.execute("scope-a", ["/tmp"], request, options);
    const held = holdCall();
    const other = run(callRequest("waits"), held.options);
    const broken = await run(callRequest("echo", { module: BROKEN_MODULE }));
    assertEquals([broken.type, workers[0]!.status], ["error", "busy"]);
    assertEquals((await run(callRequest("echo"))).type, "work-result");
    assertEquals([workers.length, workers[0]!.status], [2, "busy"]);
    held.release();
    assertEquals((await other).type, "work-result");
    assertEquals(workers[0]!.status, "terminated");
  });

  it("replaces a worker whose cancelled code goes on, once its other calls are done", async () => {
    const { pool, workers } = startPool();
    const run = (request: RunWorkRequest, options?: ProjectWorkerExecuteOptions) =>
      pool.execute("scope-a", ["/tmp"], request, options);
    const controller = new AbortController();
    const { outcome } = await startEndless(
      { execute: run },
      callRequest("slow"),
      controller.signal,
    );
    const held = holdCall();
    const other = run(callRequest("waits"), held.options);
    controller.abort(new Error("the user stopped the run"));
    await assertRejects(() => outcome, Error, "the user stopped the run");

    // After the grace period new work starts on another worker while the first one finishes.
    while (workers.length === 1) {
      assertEquals((await run(callRequest("echo"))).type, "work-result");
    }
    assertEquals(workers[0]!.status, "busy");
    held.release();
    assertEquals((await other).type, "work-result");
    assertEquals(workers[0]!.status, "terminated");
    assertEquals(pool.getStats().poolSize, 1);
  });

  it("tells a stopped worker apart from a cancelled call", async () => {
    const running = startWorker();
    const error = await assertRejects(() => running.execute(callRequest("stops")));
    assertEquals((error as VeryfrontError).slug, "project-worker-restarted");
  });

  it("replaces a worker whose code blocks past a call's deadline", async () => {
    const running = startWorker(100);
    // The deadline covers the start of the worker too, so start it before.
    await resultOf(running, callRequest("echo"));
    const { outcome } = await startEndless(running, callRequest("spins", { timeoutMs: 3_000 }));
    await assertRejects(() => outcome, VeryfrontError, "timed out after 3000ms");
    assertEquals(running.status, "terminated");
  });
});
