/**
 * End-to-end per-project limits of the shared worker pool, on real Deno
 * workers: one project floods, spins past its wall-time budget, and allocates
 * memory while another project keeps being served; and, on a one-CPU host, a
 * project's own calls back into itself and its long requests do not block it.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv, withTempDir } from "#veryfront/testing/deno-compat.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import {
  WorkerPool,
  type WorkerPoolLimitConfig,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import type { WorkerPoolConfig, WorkerRequest } from "#veryfront/security/sandbox/worker-types.ts";
import { join, toFileUrl } from "#veryfront/compat/path";
import { computeHash } from "#veryfront/utils";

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
  let harness: Harness | undefined;

  afterEach(async () => {
    await harness?.pool.shutdown();
    harness = undefined;
  });

  it("keeps serving project B while project A floods, spins, and allocates", async () => {
    await withTempDir((dirA) => withTempDir((dirB) => runScenario(dirA, dirB)));
  });

  it("replaces a worker under constant load without a pause", async () => {
    await withTempDir(async (dir) => {
      // Without a queue, a moment without a worker would refuse a request.
      const { pool, created } = createPool({
        maxConcurrentRequestsPerWorker: 8,
        maxQueuedRequestsPerProject: 0,
        maxWorkersPerProject: 3,
        maxWorkerThreadsPerProject: 1,
        maxRequestsPerWorker: 50,
      });
      try {
        let left = 200;
        const visitor = async () => {
          while (left-- > 0) {
            const path = left % 3 === 0 ? "/slow" : "/ok";
            const response = await pool.execute("project-a", [dir], request(dir, path));
            assertEquals(response.type, "result");
          }
        };
        await Promise.all([visitor(), visitor(), visitor(), visitor()]);
        const starts = [...created.values()].reduce((sum, count) => sum + count, 0);
        assert(starts >= 4, `expected at least four workers, got ${starts}`);
      } finally {
        await pool.shutdown();
      }
    }, { prefix: "vf-pool-handover-" });
  });

  async function runScenario(dirA: string, dirB: string): Promise<void> {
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

    // Flood: one key, 30 concurrent requests. Beyond the project's in-flight
    // bound (8 by default) and its queue (4), requests fail fast and typed.
    const flood = await Promise.allSettled(
      Array.from({ length: 30 }, () => pool.execute("project-a", [dirA], request(dirA, "/slow"))),
    );
    const refused = flood.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    assert(
      refused.length >= 30 - 8 - 4,
      `expected most of the flood refused, got ${refused.length}`,
    );
    for (const reason of refused) {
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
  }
});

/** A pool of real project workers on a host whose CPU budget is one CPU. */
function createOneCpuPool(): WorkerPool {
  return new WorkerPool(
    {
      maxPoolSize: 4,
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 20_000,
      healthCheckIntervalMs: 60_000,
      maxRequestsPerWorker: 10_000,
      maxWorkerAgeMs: 600_000,
      maxQueuedRequestsPerProject: 4,
      // A request that cannot be admitted fails fast instead of hanging.
      queueTimeoutMs: 3_000,
      // Self-calls arrive on loopback, as they do behind a local proxy.
      allowInternalEgress: true,
    },
    { resolveCpuBudget: () => ({ cpus: 1, source: "cgroup_v2" }) },
  );
}

async function writeModule(dir: string, name: string, source: string) {
  const modulePath = join(dir, name);
  await Deno.writeTextFile(modulePath, source);
  return { modulePath, module: { source, sha256: await computeHash(source) } };
}

async function apiRequest(
  dir: string,
  name: string,
  source: string,
  url: string,
): Promise<WorkerRequest> {
  const { modulePath, module } = await writeModule(dir, name, source);
  return {
    type: "execute-app-route",
    id: `request-${++requestCounter}`,
    module,
    modulePath,
    method: "GET",
    request: { url, method: "GET", headers: [], body: null },
    params: {},
    projectDir: dir,
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    applicationIdentity: null,
  };
}

function responseJson(response: Awaited<ReturnType<WorkerPool["execute"]>>): unknown {
  if (response.type !== "result") throw new Error(`expected a result, got ${response.type}`);
  return JSON.parse(new TextDecoder().decode(response.response.body ?? new Uint8Array()));
}

const API_SCOPE = "project-a-api";
const DATA_SCOPE = "project-a-data";
const PROJECT = { projectKey: "project-a" };

/**
 * Serve the project's `/api/inner` route through the pool, the way the server
 * routes a request the project's own code sends back to itself.
 */
function serveOwnApi(pool: WorkerPool, dir: string): Deno.HttpServer<Deno.NetAddr> {
  return Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async (req) => {
    const inner = await apiRequest(
      dir,
      "inner.mjs",
      `export function GET() { return Response.json({ inner: true }); }`,
      req.url,
    );
    const response = await pool.execute(API_SCOPE, [dir], inner, PROJECT);
    return Response.json(responseJson(response));
  });
}

testSuite("WorkerPool on a one-CPU host with real workers", () => {
  let pool: WorkerPool | undefined;
  let server: Deno.HttpServer<Deno.NetAddr> | undefined;

  afterEach(async () => {
    await server?.shutdown();
    server = undefined;
    await pool?.shutdown();
    pool = undefined;
  });

  it("completes a page data function that fetches the project's own API", async () => {
    await withTempDir(async (tempDir) => {
      // Workers are granted the resolved path; a symlinked temp dir is not it.
      const dir = await Deno.realPath(tempDir);
      pool = createOneCpuPool();
      server = serveOwnApi(pool, dir);
      const innerUrl = `http://127.0.0.1:${server.addr.port}/api/inner`;
      const { modulePath } = await writeModule(
        dir,
        "page.mjs",
        `export async function getServerData() {
          const response = await fetch(${JSON.stringify(innerUrl)});
          return { props: await response.json() };
        }`,
      );

      const response = await pool.execute(DATA_SCOPE, [dir], {
        type: "fetch-data",
        id: `request-${++requestCounter}`,
        modulePath,
        context: {
          params: {},
          query: "",
          request: { url: "http://localhost/page", method: "GET", headers: [], body: null },
          url: "http://localhost/page",
        },
        sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      }, PROJECT);

      assertEquals(response.type, "data-result", JSON.stringify(response));
      if (response.type !== "data-result") throw new Error("expected a data result");
      assertEquals(response.result, { props: { inner: true } });
    });
  });

  it("retires the render worker after a prepared page import fails", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await Deno.realPath(tempDir);
      pool = new WorkerPool({}, {
        resolveIsolatedSsrRendererProvider: () => ({
          moduleUrl:
            new URL("../../../../extensions/ext-react-ssr/src/worker-renderer.ts", import.meta.url)
              .href,
          readRootUrls: [
            new URL("../../../../extensions/ext-react-ssr/src/", import.meta.url).href,
          ],
        }),
      });
      const page = await writeModule(dir, "page.mjs", 'throw new Error("broken page");');
      const result = await pool.execute("render", [dir], {
        type: "render-ssr",
        id: "broken-page",
        pageModulePath: page.modulePath,
        pageModule: page.module,
        layoutModulePaths: [],
        layoutModules: [],
        layoutProps: [],
        pageProps: {},
        pageRender: {
          router: {
            domain: "http://localhost",
            path: "/",
            pathname: "/",
            params: {},
            query: {},
            isPreview: false,
          },
          pageContext: {},
        },
        delivery: "string",
        sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      });
      assert(result.type === "error", JSON.stringify(result));
      assert(result.error.message.includes("broken page"), result.error.message);
      assertEquals(result.moduleFailed, true);
      assertEquals(pool.getStats().poolSize, 0);
    });
  });

  for (const runner of ["worker", "process"]) {
    it(`answers a healthy API call before a stream ends after a failed import in a ${runner}`, async () => {
      await withEnv({ WORKER_ISOLATION_PROCESS: runner === "process" ? "1" : "0" }, async () => {
        await withTempDir(async (tempDir) => {
          const dir = await Deno.realPath(tempDir);
          const running = createOneCpuPool();
          pool = running;
          const finish = Promise.withResolvers<void>();
          server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async () => {
            await finish.promise;
            return new Response("end");
          });
          const url = `http://127.0.0.1:${server.addr.port}/`;
          const run = async (name: string, source: string) =>
            running.execute(API_SCOPE, [dir], await apiRequest(dir, name, source, url), PROJECT);
          try {
            const stream = await run(
              "stream.mjs",
              `export function GET() {
              return new Response(new ReadableStream({
                async start(controller) {
                  controller.enqueue(new TextEncoder().encode("start-"));
                  const response = await fetch(${JSON.stringify(url)});
                  controller.enqueue(new Uint8Array(await response.arrayBuffer()));
                  controller.close();
                }
              }));
            }`,
            );
            assert(stream.type === "route-stream", JSON.stringify(stream));
            const broken = await run("broken.mjs", 'throw new Error("broken route");');
            assert(broken.type === "error" && broken.moduleFailed);
            const healthy = await run(
              "healthy.mjs",
              "export function GET() { return Response.json({ ok: true }); }",
            );
            assertEquals(responseJson(healthy), { ok: true });
            assertEquals(running.getStats().poolSize, 1);
            assertEquals(running.getStats().workers[API_SCOPE]?.activeRequests, 1);
            finish.resolve();
            assertEquals(await new Response(stream.response.body).text(), "start-end");
            await stream.completion;
            assertEquals(running.getStats().poolSize, 0);
          } finally {
            finish.resolve();
          }
        });
      });
    });

    it(`keeps an active data request when another page cannot load in a ${runner}`, async () => {
      await withEnv({
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_DATA: "1",
        WORKER_ISOLATION_PROCESS: runner === "process" ? "1" : "0",
      }, async () => {
        await withTempDir(async (tempDir) => {
          const root = await Deno.realPath(tempDir);
          const dir = join(root, "project");
          await Deno.mkdir(dir);
          const outside = await writeModule(root, "outside.mjs", "export default 1;");
          const running = createOneCpuPool();
          pool = running;
          const dataRequest = async (name: string, source: string): Promise<WorkerRequest> => {
            const url = "http://localhost/" + name;
            return {
              type: "fetch-data",
              id: name,
              ...await writeModule(dir, name, source),
              context: {
                params: {},
                query: "",
                request: { url, method: "GET", headers: [], body: null },
                url,
              },
              sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
            };
          };
          const run = (request: WorkerRequest) =>
            running.execute(DATA_SCOPE, [dir], request, PROJECT);
          const broken = await dataRequest(
            "broken.mjs",
            `await import(${JSON.stringify(toFileUrl(outside.modulePath).href)});`,
          );
          const next = await dataRequest(
            "later.mjs",
            "export function getServerData() { return { props: { later: true } }; }",
          );

          // The first page awaits this response until the second import has failed.
          let failure: string | undefined;
          let queued: number | undefined;
          let retiring: boolean | undefined;
          let later: ReturnType<typeof run> | undefined;
          server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, async () => {
            const denied = await run(broken);
            if (denied.type === "error") failure = denied.error.message;
            // The first page cannot finish until this request answers.
            later = run(next);
            queued = running.getMetrics().queuedRequests;
            retiring = running.getStats().workers[DATA_SCOPE]?.retiring;
            await later.catch(() => {}); // The test observes the rejection below.
            return Response.json({ finished: true });
          });
          const url = `http://127.0.0.1:${server.addr.port}/`;
          const healthy = await dataRequest(
            "healthy.mjs",
            `export async function getServerData() {
              const res = await fetch(${JSON.stringify(url)});
              return { props: await res.json() };
            }`,
          );
          const response = await run(healthy);
          assert(
            failure?.includes("Requires read access"),
            `expected a denied import, got ${failure}`,
          );
          assert(response.type === "data-result", JSON.stringify(response));
          assertEquals(response.result, { props: { finished: true } });
          const duringDrain = await later;
          assert(duringDrain?.type === "data-result", JSON.stringify(duringDrain));
          assertEquals(duringDrain.result, { props: { later: true } });
          assertEquals({ queued, retiring }, { queued: 0, retiring: true });
          assertEquals(running.getStats().poolSize, 0);
          const fresh = await run(next);
          assert(fresh.type === "data-result");
          assertEquals(fresh.result, { props: { later: true } });
          assertEquals(running.getStats().workers[DATA_SCOPE]?.requestCount, 1);
        });
      });
    });
  }

  it("completes an API route that fetches the project's own API", async () => {
    await withTempDir(async (tempDir) => {
      // Workers are granted the resolved path; a symlinked temp dir is not it.
      const dir = await Deno.realPath(tempDir);
      pool = createOneCpuPool();
      server = serveOwnApi(pool, dir);
      const innerUrl = `http://127.0.0.1:${server.addr.port}/api/inner`;
      const outer = await apiRequest(
        dir,
        "outer.mjs",
        `export async function GET() {
          const response = await fetch(${JSON.stringify(innerUrl)});
          return Response.json({ outer: await response.json() });
        }`,
        "http://localhost/api/outer",
      );

      const response = await pool.execute(API_SCOPE, [dir], outer, PROJECT);

      assertEquals(responseJson(response), { outer: { inner: true } });
    });
  });

  it("answers a second API call while a long one of the same project runs", async () => {
    await withTempDir(async (tempDir) => {
      // Workers are granted the resolved path; a symlinked temp dir is not it.
      const dir = await Deno.realPath(tempDir);
      pool = createOneCpuPool();
      const slow = await apiRequest(
        dir,
        "slow.mjs",
        `export async function GET() {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return Response.json({ slow: true });
        }`,
        "http://localhost/api/slow",
      );
      const fast = await apiRequest(
        dir,
        "fast.mjs",
        `export function GET() { return Response.json({ fast: true }); }`,
        "http://localhost/api/fast",
      );

      const slowResponse = pool.execute(API_SCOPE, [dir], slow, PROJECT);
      const order: string[] = [];
      const slowDone = slowResponse.then((response) => {
        order.push("slow");
        return response;
      });
      const fastResponse = await pool.execute(API_SCOPE, [dir], fast, PROJECT);
      order.push("fast");

      assertEquals(responseJson(fastResponse), { fast: true });
      assertEquals(responseJson(await slowDone), { slow: true });
      assertEquals(order, ["fast", "slow"]);
      // Both ran on the one worker thread the CPU budget allows.
      assertEquals(pool.getStats().poolSize, 1);
    });
  });
});
