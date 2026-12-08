/**
 * End-to-end per-project limits of the shared worker pool, on real Deno
 * workers: one project floods, spins past its wall-time budget, and allocates
 * memory while another project keeps being served.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  WorkerPool,
  type WorkerPoolLimitConfig,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import type { WorkerPoolConfig, WorkerRequest } from "#veryfront/security/sandbox/worker-types.ts";
import { join } from "#veryfront/compat/path";

const testSuite = isDeno ? describe : describe.skip;
const MIB = 1024 * 1024;

/**
 * A minimal project worker. The request URL path selects the behavior:
 * `/ok` answers at once, `/slow` after 100 ms, `/spin` never yields, and
 * `/alloc` retains 8 MiB every few milliseconds up to 1 GiB.
 */
const WORKER_SCRIPT = `data:application/typescript,${
  encodeURIComponent(`
    const retained = [];
    const reply = (id) => self.postMessage({
      type: "result",
      id,
      response: { status: 200, statusText: "OK", headers: [], body: null },
    });
    self.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === "ping") return self.postMessage({ type: "pong", id: msg.id });
      if (msg.type !== "execute-app-route") return;
      const path = new URL(msg.request.url).pathname;
      if (path === "/spin") { while (true) {} }
      if (path === "/slow") return setTimeout(() => reply(msg.id), 100);
      if (path === "/alloc") {
        const step = () => {
          if (retained.length >= 128) return reply(msg.id);
          const chunk = new Uint8Array(8 * 1024 * 1024);
          chunk.fill(retained.length + 1);
          retained.push(chunk);
          setTimeout(step, 2);
        };
        return step();
      }
      reply(msg.id);
    };
  `)
}`;

let requestCounter = 0;

function request(projectDir: string, path: string): WorkerRequest {
  return {
    type: "execute-app-route",
    id: `request-${++requestCounter}`,
    module: { source: "export {};", sha256: "0".repeat(64) },
    modulePath: join(projectDir, "route.ts"),
    method: "GET",
    request: { url: `http://localhost${path}`, method: "GET", headers: [], body: null },
    params: {},
    projectDir,
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    applicationIdentity: null,
  };
}

interface Harness {
  pool: WorkerPool;
  created: Map<string, number>;
}

function createPool(config: Partial<WorkerPoolConfig & WorkerPoolLimitConfig>): Harness {
  const created = new Map<string, number>();
  const pool = new WorkerPool(
    {
      maxPoolSize: 4,
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 20_000,
      healthCheckIntervalMs: 60_000,
      maxRequestsPerWorker: 10_000,
      maxWorkerAgeMs: 600_000,
      ...config,
    },
    {
      createWorker(options) {
        created.set(options.projectId, (created.get(options.projectId) ?? 0) + 1);
        return new ProjectWorker({
          ...options,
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
          workerScriptUrl: WORKER_SCRIPT,
        });
      },
    },
  );
  return { pool, created };
}

/** Serve project B in a loop and record each request's latency. */
async function serveWhile(
  pool: WorkerPool,
  projectDir: string,
  running: () => boolean,
): Promise<number[]> {
  const latencies: number[] = [];
  while (running()) {
    const started = performance.now();
    const response = await pool.execute("project-b", [projectDir], request(projectDir, "/ok"));
    latencies.push(performance.now() - started);
    assertEquals(response.type, "result");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return latencies;
}

testSuite("WorkerPool per-project limits on real workers", () => {
  let dirA: string;
  let dirB: string;
  let harness: Harness | undefined;

  beforeEach(async () => {
    dirA = await Deno.makeTempDir({ prefix: "vf-pool-a-" });
    dirB = await Deno.makeTempDir({ prefix: "vf-pool-b-" });
  });

  afterEach(async () => {
    await harness?.pool.shutdown();
    harness = undefined;
    await Deno.remove(dirA, { recursive: true });
    await Deno.remove(dirB, { recursive: true });
  });

  it("keeps serving project B while project A floods, spins, and allocates", async () => {
    harness = createPool({
      maxWorkersPerProject: 2,
      maxQueuedRequestsPerProject: 4,
      requestWallTimeMs: 1_000,
      workerMemoryBudgetBytes: 256 * MIB,
      memorySampleIntervalMs: 25,
    });
    const { pool, created } = harness;

    // Warm B so its worker exists before A starts.
    await pool.execute("project-b", [dirB], request(dirB, "/ok"));

    let done = false;
    const latenciesB = serveWhile(pool, dirB, () => !done);

    // Flood: one key, 30 concurrent requests. Excess fails fast and typed.
    const flood = await Promise.allSettled(
      Array.from({ length: 30 }, () => pool.execute("project-a", [dirA], request(dirA, "/slow"))),
    );
    const refused = flood.filter((result) => result.status === "rejected");
    assert(refused.length >= 20, `expected most of the flood refused, got ${refused.length}`);
    for (const result of refused) {
      const reason = (result as PromiseRejectedResult).reason;
      assert(reason instanceof WorkerPoolLimitError, String(reason));
      assertEquals(reason.status, 503);
    }

    // Spin: the busy loop is stopped at the wall-time budget.
    const spinStarted = performance.now();
    const spin = await pool.execute("project-a", [dirA], request(dirA, "/spin")).then(
      () => null,
      (error) => error,
    );
    const spinMs = performance.now() - spinStarted;
    assert(spin instanceof WorkerPoolLimitError, String(spin));
    assertEquals(spin.reason, "wall_time_budget");
    assert(spinMs < 3_000, `spin stopped after ${spinMs.toFixed(0)}ms`);

    // Allocate: the worker is stopped near its memory budget, before 1 GiB.
    const alloc = await pool.execute("project-a", [dirA], request(dirA, "/alloc")).then(
      () => null,
      (error) => error,
    );
    assert(alloc instanceof WorkerPoolLimitError, String(alloc));
    assertEquals(alloc.reason, "memory_budget");

    done = true;
    const latencies = await latenciesB;
    latencies.sort((left, right) => left - right);
    const max = latencies.at(-1) ?? Infinity;
    assert(latencies.length > 10, `project B served ${latencies.length} requests`);
    assert(max < 500, `project B max latency ${max.toFixed(1)}ms`);

    // Only A's workers were stopped: the spinning one and the allocating one.
    assertEquals(created.get("project-b"), 1);
    assertEquals(created.get("project-a"), 2);
    assertEquals(pool.getStats().workers["project-b"]?.status, "idle");

    // A recovers on a fresh worker.
    const recovered = await pool.execute("project-a", [dirA], request(dirA, "/ok"));
    assertEquals(recovered.type, "result");
    assertEquals(created.get("project-a"), 3);
  });
});
