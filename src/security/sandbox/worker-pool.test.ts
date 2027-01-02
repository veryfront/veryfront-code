import "#veryfront/schemas/_test-setup.ts";
import {
  getCurrentRequestContext,
  runWithRequestContext as runWithProject,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { HOST_PROJECT_EXECUTION_OVERRIDE_ENV } from "#veryfront/security/host-execution-policy.ts";
import {
  __setCompiledBinaryForTests,
  __setFrameworkResolverForTests,
} from "./isolation-capability.ts";
import type {
  ProjectWorker,
  ProjectWorkerExecuteOptions,
  ProjectWorkerOptions,
} from "./project-worker.ts";
import {
  ProvisionalRender,
  ProvisionalRenderGate,
  ProvisionalWriteError,
} from "./provisional-render.ts";
import {
  __resetPoolForTests,
  getWorkerPool,
  isDataIsolationEnabled,
  isProvisionalWorkerStarted,
  isSSRIsolationEnabled,
  isWorkerIsolationEnabled,
  runWithImmediateWorkerAdmission,
  runWithRouteAgentDiscovery,
  WorkerPool,
  type WorkerPoolDependencies,
  type WorkerPoolLimitConfig,
  WorkerPoolLimitError,
  WorkerStartingError,
} from "./worker-pool.ts";
import type {
  ExecuteAppRouteRequest,
  RenderSSRRequest,
  RunWorkRequest,
  WorkerPoolConfig,
  WorkerRequest,
  WorkerResponse,
} from "./worker-types.ts";
import { DEFAULT_WORKER_POOL_CONFIG, MAX_WORKER_BODY_BYTES } from "./worker-types.ts";
import { WORKER_INTERNAL_EGRESS_OVERRIDE_ENV } from "./worker-egress-guard.ts";
import { resolveWorkerGeneration, snapshotWorkerGenerationIdentity } from "./worker-generation.ts";
import { fromFileUrl, join } from "#veryfront/compat/path";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import { serverLogger } from "#veryfront/utils";
import {
  getRequestContext,
  runWithRequestContext,
} from "#veryfront/utils/logger/request-context.ts";
import {
  __registerLogRecordEmitter,
  __resetLoggerConfigForTests,
  __resetLogRecordEmitterForTests,
  type LogEntry,
} from "#veryfront/utils/logger/logger.ts";

/** A compiled runtime whose framework imports cannot link from a worker. */
const unlinkableFramework = (specifier: string): string => {
  throw new TypeError(`Unknown export for ${specifier}`);
};

// Worker isolation only works in Deno (requires Deno Worker permissions API)
const testSuite = isDeno ? describe : describe.skip;
const TEST_SOURCE_INTEGRATION_POLICY = { schemaVersion: 1, mode: "unrestricted" } as const;
const TEST_PREPARED_MODULE = {
  source: "export function GET() { return new Response('ok'); }",
  sha256: "0".repeat(64),
} as const;
const TEST_ISOLATED_SSR_RENDERER_PROVIDER = Object.freeze({
  moduleUrl: new URL(
    "../../../extensions/ext-react-ssr/src/worker-renderer.ts",
    import.meta.url,
  ).href,
  readRootUrls: Object.freeze([
    new URL("../../../extensions/ext-react-ssr/src/", import.meta.url).href,
  ]),
});

interface ControlledWorkerBehavior {
  completeStreamsSynchronously?: boolean;
  notifyIdleOnSubscription?: boolean;
  shutdownCompletion?: Promise<void>;
  /** What workers answer to a health check. */
  healthy?: Promise<boolean>;
  /** Mirror ProjectWorker: fail a stream with a plain error after requestTimeoutMs. */
  streamTimeout?: boolean;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function makeRequest(
  id: string,
  projectEnv?: Record<string, string>,
  modulePath = "/tmp/module.ts",
): WorkerRequest {
  return {
    type: "execute-app-route",
    id,
    module: TEST_PREPARED_MODULE,
    modulePath,
    method: "GET",
    request: {
      url: "http://localhost/test",
      method: "GET",
      headers: [],
      body: null,
    },
    params: {},
    projectDir: "/tmp",
    sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
    projectEnv,
    applicationIdentity: null,
  };
}

function makeWorkRequest(id: string, timeoutMs = 60_000): RunWorkRequest {
  return {
    type: "run-work",
    id,
    kind: "agent",
    module: TEST_PREPARED_MODULE,
    input: "{}",
    timeoutMs,
    sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
  };
}

function makeMiddlewareRequest(id: string): WorkerRequest {
  return { ...makeWorkRequest(id), kind: "middleware" } as WorkerRequest;
}

function makeDataRequest(id: string): WorkerRequest {
  return {
    type: "fetch-data",
    id,
    modulePath: "/tmp/page.ts",
    context: {
      params: {},
      query: "",
      request: { url: "http://localhost/page", method: "GET", headers: [], body: null },
      url: "http://localhost/page",
    },
    sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
  };
}

/**
 * Narrow a request the pool forwarded to its app-route member.
 *
 * `ControlledWorker.requests` is typed as the whole `WorkerRequest` union, so
 * `projectDir` / `projectEnv` are only reachable once the discriminant is
 * pinned. Failing here is itself part of the contract: the pool must hand the
 * worker the exact request shape it was given.
 */
function appRouteRequest(request: WorkerRequest | undefined): ExecuteAppRouteRequest {
  if (request?.type !== "execute-app-route") {
    throw new Error(
      `the pool must forward the execute-app-route request it was given; received ${
        request?.type ?? "no request"
      }`,
    );
  }
  return request;
}

function makeSSRRequest(
  id: string,
  overrides: Partial<RenderSSRRequest> = {},
): RenderSSRRequest {
  return {
    type: "render-ssr",
    id,
    pageModulePath: "/tmp/page.tsx",
    layoutModulePaths: [],
    pageProps: {},
    layoutProps: [],
    delivery: "stream",
    sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
    ...overrides,
  };
}

/** Lets the pool admit what it can and hand over what has settled. */
async function settleTurns(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

class ControlledWorker {
  readonly projectId: string;
  readonly allowInternalEgress: boolean | undefined;
  readonly permissions: ProjectWorkerOptions["permissions"];
  readonly isolatedSsrRendererModuleUrl: string | undefined;
  readonly reactRenderer: ProjectWorkerOptions["reactRenderer"];
  readonly rendersPagesOnly: boolean | undefined;
  readonly requestTimeoutMs: number;
  readonly runner: ProjectWorkerOptions["runner"];
  readonly runnerSpares: ProjectWorkerOptions["runnerSpares"];
  /** What the runner process reports; a function may throw. */
  runnerMemoryBytes: number | undefined | (() => number) = undefined;
  /**
   * What the runner process took on since it connected. Unset stands for a
   * runner whose whole report is growth, which is what a test that only sets
   * `runnerMemoryBytes` means.
   */
  runnerMemoryGrowthBytes: number | undefined = undefined;
  /** CPU milliseconds the runner process reports. */
  runnerCpuMs: number | undefined = undefined;
  readonly streamTimers: ReturnType<typeof setTimeout>[] = [];
  status: "idle" | "busy" | "crashed" | "terminated" = "idle";
  readonly requests: WorkerRequest[] = [];
  readonly renderGate: ProvisionalRenderGate | undefined;
  requestCount = 0;
  terminateCalls = 0;
  healthCheckCalls = 0;
  healthCheckTimeoutMs?: number;
  healthCheckResult: boolean | Promise<boolean> = true;
  private pending = new Map<string, {
    resolve: (response: WorkerResponse) => void;
    reject: (error: Error) => void;
  }>();
  private streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  private idleListeners = new Set<() => void>();
  private readonly behavior: ControlledWorkerBehavior;
  private shutdownPromise: Promise<void> | null = null;

  constructor(
    options: ProjectWorkerOptions,
    behavior: ControlledWorkerBehavior = {},
  ) {
    this.projectId = options.projectId;
    this.runnerSpares = options.runnerSpares;
    this.allowInternalEgress = options.allowInternalEgress;
    this.permissions = options.permissions;
    this.isolatedSsrRendererModuleUrl = options.isolatedSsrRendererModuleUrl;
    this.reactRenderer = options.reactRenderer;
    this.rendersPagesOnly = options.rendersPagesOnly;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.runner = options.runner;
    this.behavior = behavior;
    this.renderGate = options.onProvisionalClose &&
      new ProvisionalRenderGate({ onClose: options.onProvisionalClose, onRefused: () => {} });
  }

  private pings = 0;

  get hasPendingRequests(): boolean {
    return this.pending.size > 0 || this.streams.size > 0 || this.pings > 0;
  }

  get idleListenerCount(): number {
    return this.idleListeners.size;
  }

  start(): void {}

  onIdle(listener: () => void): () => void {
    this.idleListeners.add(listener);
    if (this.behavior.notifyIdleOnSubscription && !this.hasPendingRequests) {
      listener();
    }
    return () => {
      this.idleListeners.delete(listener);
    };
  }

  execute(
    request: WorkerRequest,
    options?: ProjectWorkerExecuteOptions,
  ): Promise<WorkerResponse> {
    if (options?.provisional) this.renderGate?.add(options.provisional, () => true);
    this.requests.push(request);
    this.requestCount++;
    this.status = "busy";
    return new Promise((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
    });
  }

  executeStream(request: WorkerRequest): ReadableStream<Uint8Array> {
    this.requests.push(request);
    this.requestCount++;
    this.status = "busy";
    if (this.behavior.streamTimeout) {
      const timer = setTimeout(() => {
        const controller = this.streams.get(request.id);
        if (!controller) return;
        this.streams.delete(request.id);
        controller.error(new Error("worker stream timed out"));
        this.terminate();
      }, this.requestTimeoutMs);
      this.streamTimers.push(timer);
    }
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (this.behavior.completeStreamsSynchronously) {
          controller.enqueue(new Uint8Array([9]));
          controller.close();
          this.status = "idle";
          return;
        }
        this.streams.set(request.id, controller);
      },
      cancel: () => {
        this.streams.delete(request.id);
        this.updateIdle();
      },
    });
  }

  complete(id: string, response?: WorkerResponse): void {
    const pending = this.pending.get(id);
    assertExists(pending, `request "${id}" must be pending`);
    this.pending.delete(id);
    this.updateIdle();
    pending.resolve(
      response ?? {
        type: "result",
        id,
        response: {
          status: 200,
          statusText: "OK",
          headers: [],
          body: null,
        },
      },
    );
  }

  reject(id: string, error: Error): void {
    const pending = this.pending.get(id);
    assertExists(pending, `request "${id}" must be pending`);
    this.pending.delete(id);
    this.updateIdle();
    pending.reject(error);
  }

  failModule(id: string): void {
    const pending = this.pending.get(id);
    assertExists(pending);
    this.pending.delete(id);
    this.updateIdle();
    pending.resolve({
      type: "error",
      id,
      moduleFailed: true,
      error: { name: "Error", message: "import failed" },
    });
  }

  reachPreparedModuleCapacity(id: string): void {
    const pending = this.pending.get(id);
    assertExists(pending, `request "${id}" must be pending`);
    this.pending.delete(id);
    this.updateIdle();
    pending.resolve({
      type: "prepared-module-capacity",
      id,
    });
  }

  completeStream(id: string, chunks: Uint8Array[] = []): void {
    const controller = this.streams.get(id);
    assertExists(controller, `stream "${id}" must be pending`);
    for (const chunk of chunks) controller.enqueue(chunk);
    this.streams.delete(id);
    controller.close();
    this.updateIdle();
  }

  becomeTerminal(status: "crashed" | "terminated"): void {
    this.status = status;
    for (const [, pending] of this.pending) {
      pending.reject(new Error(`worker ${status}`));
    }
    this.pending.clear();
    for (const [, controller] of this.streams) {
      controller.error(new Error(`worker ${status}`));
    }
    this.streams.clear();
    this.notifyIdle();
  }

  readRunnerMemoryBytes(): number | undefined {
    const bytes = this.runnerMemoryBytes;
    return typeof bytes === "function" ? bytes() : bytes;
  }

  readRunnerMemoryGrowthBytes(): number | undefined {
    return this.runnerMemoryGrowthBytes ?? this.readRunnerMemoryBytes();
  }

  readRunnerCpuMs(): number | undefined {
    return this.runnerCpuMs;
  }

  async isHealthy(timeoutMs?: number): Promise<boolean> {
    this.healthCheckCalls++;
    this.healthCheckTimeoutMs = timeoutMs;
    this.pings++;
    try {
      return await (this.behavior.healthy ?? this.healthCheckResult);
    } finally {
      this.pings--;
    }
  }

  terminate(): void {
    void this.shutdown();
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.behavior.shutdownCompletion ?? Promise.resolve();
    this.terminateCalls++;
    this.status = "terminated";
    for (const [, pending] of this.pending) {
      pending.reject(new Error("worker terminated"));
    }
    this.pending.clear();
    for (const [, controller] of this.streams) {
      controller.error(new Error("worker terminated"));
    }
    this.streams.clear();
    this.notifyIdle();
    return this.shutdownPromise;
  }

  private updateIdle(): void {
    if (this.pending.size !== 0 || this.streams.size !== 0) return;
    if (this.status === "busy") this.status = "idle";
    this.notifyIdle();
  }

  private notifyIdle(): void {
    if (this.pending.size !== 0 || this.streams.size !== 0) return;
    for (const listener of [...this.idleListeners]) listener();
  }
}

function createControlledPool(
  config: Partial<WorkerPoolConfig & WorkerPoolLimitConfig> = {},
  behavior: ControlledWorkerBehavior = {},
  dependencies: Pick<
    WorkerPoolDependencies,
    | "getHeapUsedPercent"
    | "resolveIsolatedSsrRendererProvider"
    | "readMemoryUsage"
    | "resolveCpuBudget"
    | "createRunnerSpares"
  > = {},
): {
  pool: WorkerPool;
  workers: Map<string, ControlledWorker[]>;
} {
  const workers = new Map<string, ControlledWorker[]>();
  const pool = new WorkerPool(
    {
      maxPoolSize: 3,
      idleTimeoutMs: 60_000,
      requestTimeoutMs: 5_000,
      healthCheckIntervalMs: 60_000,
      maxRequestsPerWorker: 100,
      maxWorkerAgeMs: 600_000,
      // Legacy admission tests assert immediate refusal; queueing is opt-in here.
      maxQueuedRequestsPerProject: 0,
      // They also assume one request per worker; multiplexing is opt-in here.
      maxConcurrentRequestsPerWorker: 1,
      ...config,
    },
    {
      resolveIsolatedSsrRendererProvider: () => TEST_ISOLATED_SSR_RENDERER_PROVIDER,
      // A large budget keeps slot-limit tests independent of the host's CPUs.
      resolveCpuBudget: () => ({ cpus: 64, source: "default" }),
      ...dependencies,
      createWorker(options) {
        const worker = new ControlledWorker(options, behavior);
        const generations = workers.get(options.projectId) ?? [];
        generations.push(worker);
        workers.set(options.projectId, generations);
        return worker as unknown as ProjectWorker;
      },
    },
  );
  return { pool, workers };
}

function latestWorker(
  workers: Map<string, ControlledWorker[]>,
  projectId: string,
): ControlledWorker {
  const generations = workers.get(projectId);
  assertExists(generations);
  const worker = generations.at(-1);
  assertExists(worker);
  return worker;
}

async function waitForWorkerGeneration(
  workers: Map<string, ControlledWorker[]>,
  projectId: string,
  count: number,
): Promise<void> {
  for (let turn = 0; turn < 20; turn++) {
    if ((workers.get(projectId)?.length ?? 0) >= count) return;
    await Promise.resolve();
  }
  throw new Error(`worker generation ${count} was not created`);
}

async function runHealthCheck(pool: WorkerPool): Promise<void> {
  await (pool as unknown as { checkHealth(): Promise<void> }).checkHealth();
}

testSuite("WorkerPool", () => {
  let pool: WorkerPool;

  beforeEach(() => {
    pool = createControlledPool({
      maxPoolSize: 3,
      idleTimeoutMs: 1_000,
      requestTimeoutMs: 5_000,
      healthCheckIntervalMs: 60_000,
      maxRequestsPerWorker: 100,
    }).pool;
  });

  afterEach(async () => {
    await pool.shutdown();
  });

  it("creates a worker for a new project", () => {
    const worker = pool.getOrCreateWorker("project-a", []);
    assertExists(worker);
    assertEquals(worker.projectId, "project-a");

    const stats = pool.getStats();
    assertEquals(stats.poolSize, 1);
    assertInstanceOf(worker, ControlledWorker);
  });

  it("passes the resolved internal-egress decision to every worker", async () => {
    const controlled = createControlledPool(
      { allowInternalEgress: true } as Partial<WorkerPoolConfig>,
    );
    await pool.shutdown();
    pool = controlled.pool;

    const worker = pool.getOrCreateWorker("internal-egress-project", []);
    assertEquals(
      (worker as unknown as ControlledWorker).allowInternalEgress,
      true,
    );
  });

  it("blocks internal egress for workers when the host decision is off", async () => {
    const blocked = createControlledPool(
      { allowInternalEgress: false } as Partial<WorkerPoolConfig>,
    );
    await pool.shutdown();
    pool = blocked.pool;

    const blockedWorker = pool.getOrCreateWorker("blocked-egress-project", []);
    assertEquals(
      (blockedWorker as unknown as ControlledWorker).allowInternalEgress,
      false,
      "a worker must inherit a blocked internal-egress decision from the pool config",
    );

    const defaulted = createControlledPool();
    await pool.shutdown();
    pool = defaulted.pool;

    const defaultedWorker = pool.getOrCreateWorker("default-egress-project", []);
    assertEquals(
      (defaultedWorker as unknown as ControlledWorker).allowInternalEgress,
      false,
      "an omitted internal-egress decision must normalize to blocked",
    );
  });

  it("does not resolve the isolated SSR provider for API admission", async () => {
    let resolverCalls = 0;
    const controlled = createControlledPool({}, {}, {
      resolveIsolatedSsrRendererProvider: () => {
        resolverCalls++;
        throw new Error("API admission must not resolve the SSR extension");
      },
    });
    await pool.shutdown();
    pool = controlled.pool;

    const pending = pool.execute("api-only", ["/tmp"], makeRequest("api-request"));
    const worker = latestWorker(controlled.workers, "api-only");
    worker.complete("api-request");
    assertEquals((await pending).type, "result");
    assertEquals(resolverCalls, 0);
    assertEquals(worker.isolatedSsrRendererModuleUrl, undefined);
    assertEquals(worker.rendersPagesOnly, false);
  });

  it("rejects malformed isolated SSR provider accessors without executing them", async () => {
    let getterCalls = 0;
    const malformedProvider = Object.defineProperties({}, {
      moduleUrl: {
        enumerable: true,
        get() {
          getterCalls++;
          return TEST_ISOLATED_SSR_RENDERER_PROVIDER.moduleUrl;
        },
      },
      readRootUrls: {
        enumerable: true,
        value: TEST_ISOLATED_SSR_RENDERER_PROVIDER.readRootUrls,
      },
    });
    const controlled = createControlledPool({}, {}, {
      resolveIsolatedSsrRendererProvider: () => malformedProvider,
    });
    await pool.shutdown();
    pool = controlled.pool;

    assertThrows(
      () => pool.executeStream("ssr-malformed", ["/tmp"], makeSSRRequest("ssr-request")),
      TypeError,
      "moduleUrl must be a data property",
    );
    assertEquals(getterCalls, 0);
    assertEquals(pool.getStats().poolSize, 0);
  });

  it("gives a worker another React without any folder to read it from", async () => {
    const controlled = createControlledPool();
    await pool.shutdown();
    pool = controlled.pool;
    const react = (version: string) => ({
      version,
      sha256: version,
      moduleUrl: `data:text/javascript;base64,${btoa(version)}`,
    });
    const render = (id: string, renderer?: ReturnType<typeof react>) => {
      const response = pool.execute("own-react", ["/tmp"], makeSSRRequest(id), { renderer });
      const worker = latestWorker(controlled.workers, "own-react");
      worker.complete(id);
      return response.then(() => worker);
    };
    const first = await render("first", react("19.9.1"));
    assertEquals(first.reactRenderer, react("19.9.1"));
    assertEquals(first.isolatedSsrRendererModuleUrl, undefined);
    const plain = pool.getOrCreateWorker("no-renderer", ["/tmp"]) as unknown as ControlledWorker;
    assertEquals(first.permissions.read, plain.permissions.read);
    // A worker keeps its React. Another version gets another worker.
    assert(await render("second", react("19.9.1")) === first);
    const other = await render("third", react("19.9.2"));
    assert(other !== first);
    assertEquals(other.reactRenderer?.version, "19.9.2");
    const builtIn = await render("fourth");
    assertEquals(builtIn.reactRenderer, undefined);
    assertExists(builtIn.isolatedSsrRendererModuleUrl);
  });

  it("takes no place from another project for a request that gives way", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    await pool.shutdown();
    pool = controlled.pool;
    const render = (project: string, id: string, givesWay: boolean) => {
      const response = pool.execute(project, ["/tmp"], makeSSRRequest(id), {
        givesWay,
        projectKey: project,
      });
      controlled.workers.get(project)?.at(-1)?.complete(id);
      return response;
    };
    await render("first", "a", false);
    await assertRejects(() => render("other", "b", true), WorkerPoolLimitError);
    assertEquals(latestWorker(controlled.workers, "first").terminateCalls, 0);
    // Without it, an idle worker is replaced.
    await render("other", "c", false);
    assertEquals(pool.getStats().poolSize, 1);
  });

  it("adds canonical extension read roots and module URL only to SSR workers", async () => {
    const controlled = createControlledPool();
    await pool.shutdown();
    pool = controlled.pool;
    const projectRoot = Deno.makeTempDirSync({
      prefix: "vf-worker-permissions-project-",
    });

    try {
      const stream = pool.executeStream(
        "ssr-permissions",
        [projectRoot],
        makeSSRRequest("ssr-permissions-request", {
          pageModulePath: join(projectRoot, "page.tsx"),
        }),
      );
      const worker = latestWorker(controlled.workers, "ssr-permissions");
      const readPermissions = worker.permissions.read;
      assert(Array.isArray(readPermissions));
      assert(
        TEST_ISOLATED_SSR_RENDERER_PROVIDER.readRootUrls.every((rootUrl) =>
          readPermissions.includes(Deno.realPathSync(fromFileUrl(rootUrl)))
        ),
      );
      assertEquals(
        worker.isolatedSsrRendererModuleUrl,
        TEST_ISOLATED_SSR_RENDERER_PROVIDER.moduleUrl,
      );
      assertEquals(worker.rendersPagesOnly, true);

      worker.completeStream("ssr-permissions-request");
      await new Response(stream).arrayBuffer();
    } finally {
      Deno.removeSync(projectRoot, { recursive: true });
    }
  });

  it("returns the same worker for the same project", () => {
    const w1 = pool.getOrCreateWorker("project-a", []);
    const w2 = pool.getOrCreateWorker("project-a", []);
    assertEquals(w1, w2);

    const stats = pool.getStats();
    assertEquals(stats.poolSize, 1);
  });

  it("creates separate workers for different projects", () => {
    pool.getOrCreateWorker("project-a", []);
    pool.getOrCreateWorker("project-b", []);

    const stats = pool.getStats();
    assertEquals(stats.poolSize, 2);
  });

  it("evicts LRU worker when pool is full", () => {
    pool.getOrCreateWorker("project-a", []);
    pool.getOrCreateWorker("project-b", []);
    pool.getOrCreateWorker("project-c", []);

    // Pool is full (maxPoolSize=3), creating a 4th should evict the LRU
    pool.getOrCreateWorker("project-d", []);

    const stats = pool.getStats();
    assertEquals(stats.poolSize, 3);
    // project-a was least recently used, should be evicted
    assertEquals(stats.workers["project-a"], undefined);
    assertExists(stats.workers["project-d"]);
  });

  it("evicts a specific worker", () => {
    pool.getOrCreateWorker("project-a", []);
    pool.getOrCreateWorker("project-b", []);

    pool.evictWorker("project-a");

    const stats = pool.getStats();
    assertEquals(stats.poolSize, 1);
    assertEquals(stats.workers["project-a"], undefined);
    assertExists(stats.workers["project-b"]);
  });

  it("getStats returns correct structure", () => {
    pool.getOrCreateWorker("project-a", []);

    const stats = pool.getStats();
    assertEquals(stats.maxPoolSize, 3);
    assertEquals(stats.poolSize, 1);
    assertExists(stats.workers["project-a"]);
    assertEquals(stats.workers["project-a"].status, "idle");
    assertEquals(stats.workers["project-a"].requestCount, 0);
    assertEquals(stats.workers["project-a"].hasPending, false);
  });

  it("shutdown is single-flight and waits for every worker to quiesce", async () => {
    const gate = deferred<void>();
    const controlled = createControlledPool({}, { shutdownCompletion: gate.promise });
    await pool.shutdown();
    pool = controlled.pool;
    pool.getOrCreateWorker("project-a", []);
    pool.getOrCreateWorker("project-b", []);

    const first = pool.shutdown();
    const second = pool.shutdown();
    assert(first === second);
    assertEquals(pool.getStats().poolSize, 0);
    assertEquals(latestWorker(controlled.workers, "project-a").terminateCalls, 1);
    assertEquals(latestWorker(controlled.workers, "project-b").terminateCalls, 1);

    let settled = false;
    void first.then(() => {
      settled = true;
    });
    await Promise.resolve();
    assertEquals(settled, false);

    gate.resolve();
    await first;
    assertEquals(settled, true);
  });

  it("rejects execute when modulePath is outside allowed read paths", async () => {
    const error = await assertRejects(
      () =>
        pool.execute("project-a", ["/allowed/path"], {
          type: "execute-app-route",
          id: "test-id",
          module: TEST_PREPARED_MODULE,
          modulePath: "/etc/passwd",
          method: "GET",
          request: { url: "http://localhost/api/test", method: "GET", headers: [], body: null },
          params: {},
          projectDir: "/allowed/path",
          sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
          applicationIdentity: null,
        }),
      VeryfrontError,
      "outside the allowed project boundary",
    ) as VeryfrontError;
    assert(!error.message.includes("/etc/passwd"));
    assert(!error.message.includes("project-a"));
  });

  it("allows execute when modulePath is within allowed read paths", () => {
    // Should not throw — just verifies the validation passes
    // (actual execution will fail since the module doesn't exist, but that's after validation)
    pool.getOrCreateWorker("project-a", ["/allowed/path"]);
    const stats = pool.getStats();
    assertEquals(stats.poolSize, 1);
  });

  it("getMetrics returns correct aggregate structure", () => {
    pool.getOrCreateWorker("project-a", []);
    pool.getOrCreateWorker("project-b", []);

    const metrics = pool.getMetrics();
    assertEquals(metrics.workerPoolSize, 2);
    assertEquals(metrics.workerPoolCapacity, 3);
    assertEquals(metrics.totalRequestsProcessed, 0);
    assertEquals(metrics.busyWorkers, 0);
    assertEquals(metrics.crashedWorkers, 0);
  });

  it("evictWorker is no-op for non-existent project", () => {
    pool.evictWorker("nonexistent");
    assertEquals(pool.getStats().poolSize, 0);
  });

  it("re-creates worker after eviction", () => {
    pool.getOrCreateWorker("project-a", []);
    pool.evictWorker("project-a");
    assertEquals(pool.getStats().poolSize, 0);

    pool.getOrCreateWorker("project-a", []);
    assertEquals(pool.getStats().poolSize, 1);
  });
});

testSuite("WorkerPool - worker request forwarding", () => {
  let pool: WorkerPool;

  afterEach(async () => {
    await pool?.shutdown();
  });

  it("execute-app-route request includes projectDir", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const pending = pool.execute("test-proj", ["/tmp"], makeRequest("dir-1"));
    const worker = latestWorker(controlled.workers, "test-proj");
    worker.complete("dir-1");
    await pending;

    assertEquals(
      appRouteRequest(worker.requests[0]).projectDir,
      "/tmp",
      "the pool must forward projectDir to the worker request",
    );
  });

  it("execute-app-route request accepts projectEnv", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const pending = pool.execute(
      "test-proj",
      ["/tmp"],
      makeRequest("env-1", { TENANT: "a" }),
    );
    const worker = latestWorker(controlled.workers, "test-proj");
    worker.complete("env-1");
    await pending;

    assertEquals(
      appRouteRequest(worker.requests[0]).projectEnv,
      { TENANT: "a" },
      "the pool must forward projectEnv to the worker request",
    );
  });
});

testSuite("WorkerPool - bounded admission and retirement", () => {
  let pool: WorkerPool;

  afterEach(async () => {
    await pool?.shutdown();
  });

  it("rejects same-worker requests at the active ceiling and admits after settlement", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const first = pool.execute("scope-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "scope-a");

    const overload = await assertRejects(
      () => pool.execute("scope-a", ["/tmp"], makeRequest("a-2")),
      VeryfrontError,
      "active request capacity reached",
    );
    assert(overload instanceof VeryfrontError);
    assertEquals(overload.slug, "service-overloaded");
    assertEquals(workerA.requestCount, 1);
    assertEquals(pool.getStats().workers["scope-a"]?.activeRequests, 1);

    workerA.complete("a-1");
    await first;

    const second = pool.execute("scope-a", ["/tmp"], makeRequest("a-2"));
    assertEquals(workerA.requestCount, 2);
    assertEquals(pool.getStats().workers["scope-a"]?.activeRequests, 1);

    workerA.complete("a-2");
    await second;
    assertEquals(pool.getStats().workers["scope-a"]?.activeRequests, 0);
  });

  it("releases same-worker capacity after the worker request rejects", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const failed = pool.execute("scope-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "scope-a");
    await assertRejects(
      () => pool.execute("scope-a", ["/tmp"], makeRequest("a-2")),
      VeryfrontError,
      "active request capacity reached",
    );

    workerA.reject("a-1", new Error("worker request failed"));
    await assertRejects(() => failed, Error, "worker request failed");

    const retry = pool.execute("scope-a", ["/tmp"], makeRequest("a-2"));
    workerA.complete("a-2");
    assertEquals((await retry).type, "result");
    assertEquals(pool.getStats().workers["scope-a"]?.activeRequests, 0);
  });

  it("holds the active ceiling for streams until worker protocol settlement", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const stream = pool.executeStream("scope-a", ["/tmp"], makeSSRRequest("stream-a"));
    const workerA = latestWorker(controlled.workers, "scope-a");

    assertThrows(
      () => pool.executeStream("scope-a", ["/tmp"], makeSSRRequest("stream-b")),
      VeryfrontError,
      "active request capacity reached",
    );

    workerA.completeStream("stream-a", [new Uint8Array([4, 2])]);
    assertEquals(pool.getStats().workers["scope-a"]?.activeRequests, 0);

    const admitted = pool.executeStream(
      "scope-a",
      ["/tmp"],
      makeSSRRequest("stream-b"),
    );
    assertEquals(latestWorker(controlled.workers, "scope-a"), workerA);
    workerA.completeStream("stream-b");
    await new Response(admitted).arrayBuffer();
    assertEquals(
      new Uint8Array(await new Response(stream).arrayBuffer()),
      new Uint8Array([4, 2]),
    );
  });

  it("replaces an idle SSR-capable generation before API admission", async () => {
    let rendererResolverCalls = 0;
    const controlled = createControlledPool({}, {}, {
      resolveIsolatedSsrRendererProvider: () => {
        rendererResolverCalls++;
        return TEST_ISOLATED_SSR_RENDERER_PROVIDER;
      },
    });
    pool = controlled.pool;

    const stream = pool.executeStream("scope-a", ["/tmp"], makeSSRRequest("stream-a"));
    const rendererWorker = latestWorker(controlled.workers, "scope-a");
    rendererWorker.completeStream("stream-a");
    await new Response(stream).arrayBuffer();

    const api = pool.execute("scope-a", ["/tmp"], makeRequest("api-a"));
    const apiWorker = latestWorker(controlled.workers, "scope-a");
    assert(apiWorker !== rendererWorker);
    assertEquals(rendererWorker.terminateCalls, 1);
    assertEquals(apiWorker.isolatedSsrRendererModuleUrl, undefined);
    assertEquals(rendererResolverCalls, 1);
    apiWorker.complete("api-a");
    await api;
  });

  it("validates every direct pool resource and timer boundary", () => {
    const invalidConfigs: Array<Partial<WorkerPoolConfig>> = [
      { maxPoolSize: 0 },
      { idleTimeoutMs: -1 },
      { requestTimeoutMs: 0 },
      { healthCheckIntervalMs: 0 },
      { maxRequestsPerWorker: 0 },
      { maxWorkerAgeMs: -1 },
    ];

    for (const config of invalidConfigs) {
      assertThrows(
        () => new WorkerPool(config),
        TypeError,
        "Worker pool",
      );
    }
  });

  it("rejects unknown, inherited, and accessor-backed pool options", () => {
    let getterCalls = 0;
    const accessorConfig = {} as Record<string, unknown>;
    Object.defineProperty(accessorConfig, "maxPoolSize", {
      enumerable: true,
      get() {
        getterCalls++;
        return 1;
      },
    });

    assertThrows(
      () => new WorkerPool({ unknown: true } as never),
      TypeError,
      "unsupported option",
    );
    assertThrows(
      () => new WorkerPool(Object.create({ maxPoolSize: 1 })),
      TypeError,
      "plain object",
    );
    assertThrows(
      () => new WorkerPool(accessorConfig as Partial<WorkerPoolConfig>),
      TypeError,
      "own data property",
    );
    assertEquals(getterCalls, 0);
  });

  it("rejects a new scope at capacity without interrupting the active scope", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    pool = controlled.pool;

    const active = pool.execute("scope-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "scope-a");

    await assertRejects(
      () => pool.execute("scope-b", ["/var"], makeRequest("b-1", undefined, "/var/module.ts")),
      VeryfrontError,
      "capacity reached",
    );
    assertEquals(workerA.terminateCalls, 0);
    assertEquals(workerA.hasPendingRequests, true);

    workerA.complete("a-1");
    const response = await active;
    assertEquals(response.type, "result");
    assertEquals(workerA.terminateCalls, 0);

    const workerB = pool.getOrCreateWorker("scope-b", ["/var"]);
    assert(workerB !== (workerA as unknown as ProjectWorker));
    assertEquals(workerA.terminateCalls, 1);
  });

  it("holds one atomic admission until the worker protocol settles", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    pool = controlled.pool;

    const stream = pool.executeStream("scope-a", ["/tmp"], makeSSRRequest("stream-a"));
    const workerA = latestWorker(controlled.workers, "scope-a");
    assertEquals(workerA.hasPendingRequests, true);

    await assertRejects(
      () => pool.execute("scope-b", ["/var"], makeRequest("b-1", undefined, "/var/module.ts")),
      VeryfrontError,
      "capacity reached",
    );

    pool.evictWorker("scope-a");
    workerA.completeStream("stream-a", [new Uint8Array([1, 2, 3])]);
    // Actual worker completion releases pool admission even though the
    // consumer has not drained its already-buffered bytes.
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(pool.getStats().workers["scope-a"], undefined);

    const reader = stream.getReader();
    assertEquals(await reader.read(), {
      done: false,
      value: new Uint8Array([1, 2, 3]),
    });
    assertEquals(await reader.read(), { done: true, value: undefined });

    assertEquals(workerA.terminateCalls, 1);
  });

  it("releases admission on worker completion before an unread stream drains", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    pool = controlled.pool;

    const stream = pool.executeStream("scope-a", ["/tmp"], makeSSRRequest("stream-a"));
    const workerA = latestWorker(controlled.workers, "scope-a");
    workerA.completeStream("stream-a", [new Uint8Array([7, 8])]);

    const workerB = pool.getOrCreateWorker("scope-b", ["/var"]);
    assert(workerB !== (workerA as unknown as ProjectWorker));
    assertEquals(workerA.terminateCalls, 1);

    const buffered = await new Response(stream).arrayBuffer();
    assertEquals(new Uint8Array(buffered), new Uint8Array([7, 8]));
  });

  it("releases admission when a stream completes before idle subscription", async () => {
    const controlled = createControlledPool(
      { maxPoolSize: 1 },
      { completeStreamsSynchronously: true },
    );
    pool = controlled.pool;

    const stream = pool.executeStream("scope-a", ["/tmp"], makeSSRRequest("stream-a"));
    const workerA = latestWorker(controlled.workers, "scope-a");
    assertEquals(workerA.hasPendingRequests, false);

    const workerB = pool.getOrCreateWorker("scope-b", ["/var"]);
    assert(workerB !== (workerA as unknown as ProjectWorker));
    assertEquals(workerA.terminateCalls, 1);

    const buffered = await new Response(stream).arrayBuffer();
    assertEquals(new Uint8Array(buffered), new Uint8Array([9]));
  });

  it("unsubscribes an idle listener that fires synchronously during registration", async () => {
    const controlled = createControlledPool(
      { maxPoolSize: 1 },
      {
        completeStreamsSynchronously: true,
        notifyIdleOnSubscription: true,
      },
    );
    pool = controlled.pool;

    const stream = pool.executeStream("scope-a", ["/tmp"], makeSSRRequest("stream-a"));
    const workerA = latestWorker(controlled.workers, "scope-a");

    // Only the pool entry's long-lived lifecycle listener remains. The
    // per-stream listener returned its unsubscribe after firing synchronously.
    assertEquals(workerA.idleListenerCount, 1);
    assertEquals(new Uint8Array(await new Response(stream).arrayBuffer()), new Uint8Array([9]));
  });

  it("keeps project env changes request-owned without replacing the worker", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    pool = controlled.pool;

    const active = pool.execute(
      "scope-a",
      ["/tmp"],
      makeRequest("a-1", { PROJECT_SECRET_A: "one" }),
    );
    const workerA = latestWorker(controlled.workers, "scope-a");

    workerA.complete("a-1");
    await active;

    const second = pool.execute(
      "scope-a",
      ["/tmp"],
      makeRequest("a-2", { PROJECT_SECRET_B: "two" }),
    );
    assertEquals(latestWorker(controlled.workers, "scope-a"), workerA);
    assertEquals(pool.getStats().workers["scope-a"]?.retiring, false);
    workerA.complete("a-2");
    await second;
    assertEquals(workerA.terminateCalls, 0);
  });

  it("defers changed read permissions until the busy worker settles", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    pool = controlled.pool;

    const active = pool.execute(
      "scope-a",
      ["/tmp/project-a"],
      makeRequest("a-1", undefined, "/tmp/project-a/module.ts"),
    );
    const workerA = latestWorker(controlled.workers, "scope-a");

    await assertRejects(
      () =>
        pool.execute(
          "scope-a",
          ["/tmp/project-b"],
          makeRequest("a-2", undefined, "/tmp/project-b/module.ts"),
        ),
      VeryfrontError,
      "changed permissions",
    );
    assertEquals(workerA.terminateCalls, 0);
    assertEquals(pool.getStats().workers["scope-a"]?.retiring, true);

    workerA.complete("a-1");
    await active;
    assertEquals(workerA.terminateCalls, 1);

    const workerB = pool.getOrCreateWorker("scope-a", ["/tmp/project-b"]);
    assert(workerB !== (workerA as unknown as ProjectWorker));
  });

  it("reuses a worker for canonically equivalent read roots", () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const workerA = pool.getOrCreateWorker("scope-a", [
      "/tmp/project",
      "/tmp/project/nested",
    ]);
    const samePermissions = pool.getOrCreateWorker("scope-a", [
      "/tmp/project/other/..",
    ]);

    assertEquals(samePermissions, workerA);
    assertEquals(controlled.workers.get("scope-a")?.length, 1);
  });

  it("rejects sibling path prefixes outside the allowed read root", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    await assertRejects(
      () =>
        pool.execute(
          "scope-a",
          ["/tmp/project"],
          makeRequest("a-1", undefined, "/tmp/project-evil/module.ts"),
        ),
      VeryfrontError,
      "outside the allowed project boundary",
    );
    assertEquals(pool.getStats().poolSize, 0);
  });

  it("does not include tenant identifiers or module paths in boundary logs", async () => {
    const projectId = "tenant-private-identifier-97";
    const modulePath = "/tmp/private-module-name-53/route.ts";
    const originalWarn = console.warn;
    let output = "";
    console.warn = (...args: unknown[]) => {
      output += args.map(String).join(" ");
    };

    try {
      const controlled = createControlledPool();
      pool = controlled.pool;
      await assertRejects(
        () =>
          pool.execute(
            projectId,
            ["/tmp/allowed-project"],
            makeRequest("redacted-log", undefined, modulePath),
          ),
        VeryfrontError,
        "outside the allowed project boundary",
      );
    } finally {
      console.warn = originalWarn;
    }

    assertEquals(output.includes(projectId), false);
    assertEquals(output.includes(modulePath), false);
  });

  it("rejects an existing module path that escapes through a symlink", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;
    const testRoot = await Deno.makeTempDir({ prefix: "vf-worker-pool-path-" });
    const allowedRoot = `${testRoot}/allowed`;
    const outsideRoot = `${testRoot}/outside`;
    const linkPath = `${allowedRoot}/outside-link`;
    const escapedModule = `${linkPath}/module.ts`;

    try {
      await Deno.mkdir(allowedRoot);
      await Deno.mkdir(outsideRoot);
      await Deno.writeTextFile(`${outsideRoot}/module.ts`, "export {};");
      await Deno.symlink(outsideRoot, linkPath, { type: "dir" });

      await assertRejects(
        () =>
          pool.execute(
            "scope-a",
            [allowedRoot],
            makeRequest("a-1", undefined, escapedModule),
          ),
        VeryfrontError,
        "outside the allowed project boundary",
      );
      assertEquals(pool.getStats().poolSize, 0);
    } finally {
      await Deno.remove(testRoot, { recursive: true });
    }
  });

  it("validates every SSR page and layout module path", () => {
    const controlled = createControlledPool();
    pool = controlled.pool;
    const escapedLayout = "/tmp/project/../project-evil/layout.tsx";

    const error = assertThrows(
      () =>
        pool.executeStream(
          "scope-a",
          ["/tmp/project"],
          makeSSRRequest("ssr-1", {
            pageModulePath: "/tmp/project/page.tsx",
            layoutModulePaths: [escapedLayout],
          }),
        ),
      VeryfrontError,
      "outside the allowed project boundary",
    );

    assertInstanceOf(error, VeryfrontError);
    assert(!error.message.includes(escapedLayout));
    assert(!error.message.includes("scope-a"));
    assertEquals(pool.getStats().poolSize, 0);
  });

  it("rejects an SSR page module that escapes through a symlink", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;
    const testRoot = await Deno.makeTempDir({ prefix: "vf-worker-pool-ssr-path-" });
    const allowedRoot = `${testRoot}/allowed`;
    const outsideRoot = `${testRoot}/outside`;
    const linkPath = `${allowedRoot}/outside-link`;

    try {
      await Deno.mkdir(allowedRoot);
      await Deno.mkdir(outsideRoot);
      await Deno.writeTextFile(`${outsideRoot}/page.tsx`, "export default null;");
      await Deno.symlink(outsideRoot, linkPath, { type: "dir" });

      assertThrows(
        () =>
          pool.executeStream(
            "scope-a",
            [allowedRoot],
            makeSSRRequest("ssr-1", {
              pageModulePath: `${linkPath}/page.tsx`,
            }),
          ),
        VeryfrontError,
        "outside the allowed project boundary",
      );
      assertEquals(pool.getStats().poolSize, 0);
    } finally {
      await Deno.remove(testRoot, { recursive: true });
    }
  });

  it("defers SSR read-root changes until the active stream settles", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    pool = controlled.pool;
    const firstStream = pool.executeStream(
      "scope-a",
      ["/tmp/project-a"],
      makeSSRRequest("ssr-a", {
        pageModulePath: "/tmp/project-a/page.tsx",
      }),
    );
    const workerA = latestWorker(controlled.workers, "scope-a");

    assertThrows(
      () =>
        pool.executeStream(
          "scope-a",
          ["/tmp/project-b"],
          makeSSRRequest("ssr-b", {
            pageModulePath: "/tmp/project-b/page.tsx",
          }),
        ),
      VeryfrontError,
      "changed permissions",
    );
    assertEquals(workerA.terminateCalls, 0);

    workerA.completeStream("ssr-a");
    await new Response(firstStream).arrayBuffer();
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(pool.getStats().workers["scope-a"], undefined);
  });

  it("retires once when overlapping admission reaches the request limit", async () => {
    const controlled = createControlledPool({
      maxRequestsPerWorker: 1,
      maxWorkerAgeMs: 0,
    });
    pool = controlled.pool;

    const first = pool.execute("scope-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "scope-a");

    await Promise.all([
      assertRejects(
        () => pool.execute("scope-a", ["/tmp"], makeRequest("a-2")),
        VeryfrontError,
        "lifecycle limit",
      ),
      assertRejects(
        () => pool.execute("scope-a", ["/tmp"], makeRequest("a-3")),
        VeryfrontError,
        "retiring",
      ),
    ]);
    assertEquals(workerA.terminateCalls, 0);

    workerA.complete("a-1");
    await first;
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(pool.getStats().poolSize, 0);

    const replacement = pool.getOrCreateWorker("scope-a", ["/tmp"]);
    assert(replacement !== (workerA as unknown as ProjectWorker));
    assertEquals(controlled.workers.get("scope-a")?.length, 2);
  });

  for (const kind of ["api", "data"]) {
    it(`admits queued ${kind} calls on a successor while counting the failed worker`, async () => {
      const controlled = createControlledPool({
        maxConcurrentRequestsPerWorker: 2,
        maxQueuedRequestsPerProject: 2,
        maxWorkerThreadsPerProject: 2,
      });
      pool = controlled.pool;
      const run = (id: string, key = "scope-a") =>
        pool.execute(key, ["/tmp"], kind === "api" ? makeRequest(id) : makeDataRequest(id));
      const first = run("long");
      const broken = run("broken");
      const queued = run("healthy");
      assertEquals(pool.getMetrics().queuedRequests, 1);
      const original = latestWorker(controlled.workers, "scope-a");
      original.failModule("broken");
      assertEquals((await broken).type, "error");
      assertEquals(controlled.workers.size, 2);
      const successor = [...controlled.workers.values()][1]![0]!;
      assertEquals(successor.requests.map(({ id }) => id), ["healthy"]);
      const other = run("other", "scope-b");
      assertEquals(pool.getMetrics().queuedRequests, 1);
      original.complete("long");
      await first;
      assertEquals(original.terminateCalls, 1);
      latestWorker(controlled.workers, "scope-b").complete("other");
      await other;
      const later = run("later");
      successor.complete("healthy");
      successor.complete("later");
      await Promise.all([queued, later]);
      pool.evictWorker("scope-a");
      assertEquals(successor.terminateCalls, 1);
    });
  }

  for (const kind of ["api", "data"]) {
    it(`evicts an idle worker for a healthy ${kind} successor in a full pool`, async () => {
      const controlled = createControlledPool({
        maxPoolSize: 2,
        maxConcurrentRequestsPerWorker: 2,
        maxWorkerThreadsPerProject: 2,
      });
      pool = controlled.pool;
      const idle = pool.getOrCreateWorker("scope-b", ["/tmp"]);
      const run = (id: string) =>
        pool.execute("scope-a", ["/tmp"], kind === "api" ? makeRequest(id) : makeDataRequest(id));
      const long = run("long");
      const broken = run("broken");
      const original = latestWorker(controlled.workers, "scope-a");
      original.failModule("broken");
      await broken;
      const healthy = run("healthy");
      assertEquals((idle as unknown as ControlledWorker).terminateCalls, 1);
      const successor = [...controlled.workers.values()][2]![0]!;
      assertEquals(successor.requests.map(({ id }) => id), ["healthy"]);
      successor.complete("healthy");
      await healthy;
      assertEquals(original.terminateCalls, 0);
      original.complete("long");
      await long;
      assertEquals(original.terminateCalls, 1);
    });

    it(`bounds overlapping ${kind} traffic on a failed worker by its request limit`, async () => {
      const controlled = createControlledPool({
        maxConcurrentRequestsPerWorker: 3,
        maxWorkerThreadsPerProject: 1,
        maxRequestsPerWorker: 4,
        maxQueuedRequestsPerProject: 2,
      });
      pool = controlled.pool;
      const run = (id: string) =>
        pool.execute("scope-a", ["/tmp"], kind === "api" ? makeRequest(id) : makeDataRequest(id));
      const long = run("long");
      const broken = run("broken");
      const original = latestWorker(controlled.workers, "scope-a");
      original.failModule("broken");
      await broken;
      const first = run("first");
      const second = run("second");
      original.complete("first");
      await first;
      const fresh = run("fresh");
      assertEquals(pool.getMetrics().queuedRequests, 1);
      assertEquals(original.requests.length, 4);
      original.complete("long");
      await long;
      assertEquals(original.terminateCalls, 0);
      original.complete("second");
      await second;
      await waitForWorkerGeneration(controlled.workers, "scope-a", 2);
      const replacement = latestWorker(controlled.workers, "scope-a");
      assertEquals(original.terminateCalls, 1);
      assertEquals(replacement.requests.map(({ id }) => id), ["fresh"]);
      replacement.complete("fresh");
      await fresh;
    });
  }

  it("shares the draining thread if another generation takes the idle successor's budget", async () => {
    const controlled = createControlledPool({
      maxConcurrentRequestsPerWorker: 2,
      maxWorkerThreadsPerProject: 2,
      maxQueuedRequestsPerProject: 2,
    });
    pool = controlled.pool;
    const run = (id: string, key = "scope-a") => pool.execute(key, ["/tmp"], makeRequest(id));
    const first = run("long");
    const broken = run("broken");
    const original = latestWorker(controlled.workers, "scope-a");
    original.failModule("broken");
    await broken;
    const fresh = run("fresh");
    const successor = [...controlled.workers.values()][1]![0]!;
    successor.complete("fresh");
    await fresh;

    const other = run("other", "scope-b");
    const healthy = run("healthy");
    assertEquals(pool.getMetrics().queuedRequests, 0);
    original.complete("healthy");
    await healthy;
    latestWorker(controlled.workers, "scope-b").complete("other");
    await other;
    original.complete("long");
    await first;
    assertEquals(original.terminateCalls, 1);
  });

  it("starts new work on a successor while a worker due for replacement finishes", async () => {
    const controlled = createControlledPool({ maxRequestsPerWorker: 1 });
    pool = controlled.pool;

    const first = pool.execute("scope-a", ["/tmp"], makeWorkRequest("a-1"));
    const second = pool.execute("scope-a", ["/tmp"], makeWorkRequest("a-2"));
    assertEquals(controlled.workers.size, 2);
    const [workerA, successor] = [...controlled.workers.values()].map((entry) => entry[0]!);
    assertEquals(workerA!.terminateCalls, 0);

    // Evicting the scope reaches the successor too, once it is done.
    pool.evictWorkerScope("scope-a");
    successor!.complete("a-2");
    await second;
    assertEquals(successor!.terminateCalls, 1);

    workerA!.complete("a-1");
    await first;
    assertEquals(workerA!.terminateCalls, 1);
    assertEquals(pool.getStats().poolSize, 0);
  });

  it("keeps using a successor after the worker it replaced is gone", async () => {
    const controlled = createControlledPool({
      maxRequestsPerWorker: 2,
      maxConcurrentRequestsPerWorker: 2,
      maxWorkerThreadsPerProject: 1,
    });
    pool = controlled.pool;
    const run = (id: string) => pool.execute("scope-a", ["/tmp"], makeWorkRequest(id));

    const first = [run("a-1"), run("a-2")];
    const third = run("a-3");
    const [workerA, successor] = [...controlled.workers.values()].map((entry) => entry[0]!);
    workerA!.complete("a-1");
    workerA!.complete("a-2");
    await Promise.all(first);
    const fourth = run("a-4");
    assertEquals(successor!.requests.map((request) => request.id), ["a-3", "a-4"]);
    successor!.complete("a-3");
    successor!.complete("a-4");
    await Promise.all([third, fourth]);
  });

  it("starts queued work on a successor when its worker is retired meanwhile", async () => {
    const controlled = createControlledPool({ maxQueuedRequestsPerProject: 1 });
    pool = controlled.pool;
    const running = pool.execute("scope-a", ["/tmp"], makeWorkRequest("a-1"));
    const queued = pool.execute("scope-a", ["/tmp"], makeWorkRequest("a-2"));
    assertEquals(controlled.workers.size, 1);

    pool.evictWorker("scope-a");
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    const successor = [...controlled.workers.values()][1]![0]!;
    assertEquals(successor.requests.map((request) => request.id), ["a-2"]);
    successor.complete("a-2");
    await queued;
    latestWorker(controlled.workers, "scope-a").complete("a-1");
    await running;
  });

  it("moves work to a successor when its worker is full of modules", async () => {
    const controlled = createControlledPool({ maxConcurrentRequestsPerWorker: 2 });
    pool = controlled.pool;

    const long = pool.execute("scope-a", ["/tmp"], makeWorkRequest("a-1"));
    const moved = pool.execute("scope-a", ["/tmp"], makeWorkRequest("a-2"));
    const workerA = latestWorker(controlled.workers, "scope-a");
    workerA.reachPreparedModuleCapacity("a-2");
    for (let turn = 0; turn < 20 && controlled.workers.size < 2; turn++) await Promise.resolve();
    const successor = [...controlled.workers.values()][1]![0]!;
    successor.complete("a-2");
    await moved;
    assertEquals(workerA.terminateCalls, 0);

    workerA.complete("a-1");
    await long;
    assertEquals(workerA.terminateCalls, 1);
  });

  it("counts work apart from the project's requests", async () => {
    const controlled = createControlledPool({
      maxActiveRequestsPerProject: 1,
      maxWorkerThreadsPerProject: 1,
    });
    pool = controlled.pool;
    const options = { projectKey: "project-a" };

    const work = pool.execute("work-a", ["/tmp"], makeWorkRequest("w-1"), options);
    const route = pool.execute("api-a", ["/tmp"], makeRequest("r-1"), options);
    await assertRejects(
      () => pool.execute("work-b", ["/tmp"], makeWorkRequest("w-2"), options),
      VeryfrontError,
      "in-flight request limit",
    );
    latestWorker(controlled.workers, "work-a").complete("w-1");
    latestWorker(controlled.workers, "api-a").complete("r-1");
    await Promise.all([work, route]);
  });

  it("leaves a worker to the project's requests while work runs", async () => {
    const controlled = createControlledPool({ maxWorkersPerProject: 2 });
    pool = controlled.pool;
    const options = { projectKey: "project-a" };

    const work = pool.execute("work-a", ["/tmp"], makeWorkRequest("w-1"), options);
    await assertRejects(
      () => pool.execute("work-b", ["/tmp"], makeWorkRequest("w-2"), options),
      VeryfrontError,
      "Project worker limit for work reached (1)",
    );
    const route = pool.execute("api-a", ["/tmp"], makeRequest("r-1"), options);
    latestWorker(controlled.workers, "api-a").complete("r-1");
    await route;
    latestWorker(controlled.workers, "work-a").complete("w-1");
    await work;
    // An idle worker gives way to other work.
    const next = pool.execute("work-b", ["/tmp"], makeWorkRequest("w-3"), options);
    latestWorker(controlled.workers, "work-b").complete("w-3");
    await next;
  });

  it("shares only one description slot across single-slot API callers", async () => {
    const controlled = createControlledPool({ maxPoolSize: 2, maxWorkersPerProject: 1 });
    pool = controlled.pool;
    const roots = ["/tmp"];
    const api = (projectKey: string) =>
      controlled.pool.execute(projectKey, roots, makeRequest(projectKey), { projectKey });
    const first = api("a");
    const second = api("b");
    const generation = (await resolveWorkerGeneration(
      "work",
      snapshotWorkerGenerationIdentity("scope-a", "release"),
    )).workerId;
    const describe = (projectKey: string) =>
      controlled.pool.execute(projectKey === "a" ? generation : "work-b", roots, {
        ...makeWorkRequest("describe"),
        input: JSON.stringify({ op: "describe-module" }),
      }, { projectKey, describesModule: true });
    await assertRejects(() => describe("a"), WorkerPoolLimitError);
    await runWithRouteAgentDiscovery(async () => {
      await assertRejects(
        () =>
          controlled.pool.execute("invoke", roots, makeWorkRequest("invoke"), { projectKey: "a" }),
        WorkerPoolLimitError,
      );
      const pending = describe("a");
      await assertRejects(
        () => describe("b"),
        WorkerPoolLimitError,
        "Worker pool capacity reached (1/1)",
      );
      const key = generation + "#agent-description";
      latestWorker(controlled.workers, key).complete("describe");
      await pending;
      assertExists(controlled.pool.getStats().workers[key]);
      controlled.pool.evictWorkerScope("scope-a");
      assertEquals(controlled.pool.getStats().workers[key], undefined);
    });
    latestWorker(controlled.workers, "a").complete("a");
    latestWorker(controlled.workers, "b").complete("b");
    await Promise.all([first, second]);
  });

  it("serves queued descriptions while concurrent routes occupy all regular slots", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 2,
      maxWorkersPerProject: 2,
      maxQueuedRequestsPerProject: 2,
      queueTimeoutMs: 1000,
    });
    pool = controlled.pool;
    const roots = ["/tmp"];
    const api = (projectKey: string) =>
      controlled.pool.execute(projectKey, roots, makeRequest(projectKey), { projectKey });
    const first = api("a");
    const second = api("b");
    const describe = (projectKey: string) =>
      runWithRouteAgentDiscovery(() =>
        controlled.pool.execute("work-" + projectKey, roots, {
          ...makeWorkRequest(projectKey),
          input: JSON.stringify({ op: "describe-module" }),
        }, { projectKey, describesModule: true })
      );
    const firstDescription = describe("a");
    const secondDescription = describe("b");
    assertEquals(controlled.pool.getMetrics().queuedRequests, 1);
    latestWorker(controlled.workers, "work-a#agent-description").complete("a");
    await firstDescription;
    await waitForWorkerGeneration(controlled.workers, "work-b#agent-description", 1);
    latestWorker(controlled.workers, "work-b#agent-description").complete("b");
    await secondDescription;
    latestWorker(controlled.workers, "a").complete("a");
    latestWorker(controlled.workers, "b").complete("b");
    await Promise.all([first, second]);
  });

  it("uses free regular workers for concurrent route discovery", async () => {
    const controlled = createControlledPool({ maxPoolSize: 4, maxWorkersPerProject: 2 });
    pool = controlled.pool;
    const describe = (projectKey: string) =>
      runWithRouteAgentDiscovery(() =>
        controlled.pool.execute(projectKey, ["/tmp"], {
          ...makeWorkRequest(projectKey),
          input: JSON.stringify({ op: "describe-module" }),
        }, { projectKey, describesModule: true })
      );
    const first = describe("a");
    const second = describe("b");
    latestWorker(controlled.workers, "a").complete("a");
    latestWorker(controlled.workers, "b").complete("b");
    await Promise.all([first, second]);
  });

  it("keeps slots for the code behind middleware", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1, maxWorkersPerProject: 1 });
    pool = controlled.pool;
    const options = { projectKey: "project-a" };

    const waiting = pool.execute("middleware-a", ["/tmp"], makeMiddlewareRequest("m-1"), options);
    const task = pool.execute("work-a", ["/tmp"], makeWorkRequest("w-1"), options);
    // Middleware workers have limits of their own.
    await assertRejects(
      () =>
        pool!.execute("middleware-b", ["/tmp"], makeMiddlewareRequest("m-2"), {
          projectKey: "project-b",
        }),
      VeryfrontError,
      "Worker pool capacity reached (1/1)",
    );
    latestWorker(controlled.workers, "work-a").complete("w-1");
    await task;
    latestWorker(controlled.workers, "middleware-a").complete("m-1");
    await waiting;
  });

  it("keeps slots for the tools of a turn whose agent middleware waits", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 1,
      maxWorkersPerProject: 1,
      maxWorkerThreadsPerProject: 1,
      maxActiveRequestsPerProject: 2,
      maxConcurrentRequestsPerWorker: 3,
    });
    pool = controlled.pool;
    const options = { projectKey: "project-a" };
    const run = (key: string, request: WorkerRequest) =>
      pool!.execute(key, ["/tmp"], request, options);
    const turn = (id: string) => ({ ...makeWorkRequest(id), kind: "agent-middleware" as const });

    const root = run("middleware-a", makeMiddlewareRequest("m-1"));
    // Turns share the worker that has the state of their middleware.
    const turns = [run("turns-a", turn("t-1")), run("turns-a", turn("t-2"))];
    const tool = run("work-a", makeWorkRequest("w-1"));
    assertEquals(controlled.workers.size, 3);
    await assertRejects(
      () => run("turns-a", turn("t-3")),
      VeryfrontError,
      "Project in-flight request limit reached (2)",
    );
    latestWorker(controlled.workers, "work-a").complete("w-1");
    await tool;
    for (const id of ["t-1", "t-2"]) latestWorker(controlled.workers, "turns-a").complete(id);
    await Promise.all(turns);
    latestWorker(controlled.workers, "middleware-a").complete("m-1");
    await root;
  });

  for (
    const { size, ofProject, agents, rootOfProject } of [
      { size: 1, ofProject: 1, agents: 1, rootOfProject: 1 },
      { size: 5, ofProject: 2, agents: 3, rootOfProject: 2 },
      { size: 20, ofProject: 4, agents: 10, rootOfProject: 4 },
    ]
  ) {
    it(`shares ${size} slots between both groups of middleware and all projects`, async () => {
      const controlled = createControlledPool({
        maxPoolSize: size,
        maxWorkerThreadsPerProject: Math.min(4, size),
        maxQueuedRequests: 0,
      });
      pool = controlled.pool;
      const running: Promise<unknown>[] = [];
      let started = 0;
      /** Starts busy workers of a project until it gets no more, and counts them. */
      const fill = async (projectKey: string, request: (id: string) => WorkerRequest) => {
        for (let count = 0;; count++) {
          const id = `r-${++started}`;
          const work = pool!.execute(`worker-${id}`, ["/tmp"], request(id), { projectKey });
          const refused = work.then(() => false, () => true);
          if (await Promise.race([refused, new Promise((resolve) => setTimeout(resolve, 5))])) {
            return count;
          }
          running.push(refused);
        }
      };
      const turn = (id: string) => ({ ...makeWorkRequest(id), kind: "agent-middleware" as const });
      const fillAll = async (request: (id: string) => WorkerRequest) => {
        let total = 0;
        for (let project = 0; project < size; project++) {
          total += await fill(`other-${project}`, request);
        }
        return total;
      };

      assertEquals(await fill("project-a", turn), ofProject);
      // One project cannot take every slot, also not with both kinds of middleware.
      assertEquals(await fill("project-a", makeMiddlewareRequest), rootOfProject);
      const moreTurns = await fillAll(turn);
      assertEquals(ofProject + moreTurns <= agents, true);
      if (size > 1) assertEquals(moreTurns > 0, true);
      const moreRoots = await fillAll(makeMiddlewareRequest);
      assertEquals(
        ofProject + rootOfProject + moreTurns + moreRoots,
        size === 1 ? 2 : size,
        "all middleware",
      );
      // The tools of the turns keep all their slots.
      assertEquals(await fillAll(makeRequest), size);
      await pool.shutdown();
      await Promise.all(running);

      // Busy root middleware always leaves a slot to the agents behind it.
      const second = createControlledPool({ maxPoolSize: size, maxQueuedRequests: 0 });
      pool = second.pool;
      running.length = 0;
      assertEquals(await fillAll(makeMiddlewareRequest), Math.max(1, size - 1));
      assertEquals(await fill("project-a", turn), 1);
      await pool.shutdown();
      await Promise.all(running);
    });
  }

  for (const isProcess of [true, false]) {
    it(`stops ${isProcess ? "a process" : "a thread"} that computes while its turns wait`, async () => {
      const name = "WORKER_ISOLATION_PROCESS";
      if (isProcess) setEnv(name, "1");
      const readClock = performance.now;
      try {
        using time = new FakeTime();
        const controlled = createControlledPool({
          memorySampleIntervalMs: 60_000,
          maxConcurrentRequestsPerWorker: 2,
        });
        pool = controlled.pool;
        const turnClock = () => ({
          waits: true,
          workedMs: 0,
        });
        const [first, second] = [turnClock(), turnClock()];
        const turns = [first, second].map((hostWait, index) => {
          const request = makeWorkRequest(`t-${index}`, 600_000);
          return pool!.execute("turns-a", ["/tmp"], { ...request, kind: "agent-middleware" }, {
            hostWait,
          });
        });
        const ended = Promise.allSettled(turns);
        const worker = latestWorker(controlled.workers, "turns-a");
        let usedMs = 0;
        let passedMs = 0;
        let setBackMs = 0;
        // The fake time does not cover this clock.
        performance.now = () => passedMs;
        if (isProcess) worker.runnerCpuMs = 0;
        /** Lets time pass with this much CPU time a second. CPU time is reported once a second. */
        const pass = async (seconds: number, cpuMs: number) => {
          for (let tick = 1; tick <= seconds * 4; tick++) {
            await time.tickAsync(250);
            passedMs += 250;
            usedMs += cpuMs / 4;
            if (!second.waits) second.workedMs += 250;
            if (isProcess && tick % 4 === 0) worker.runnerCpuMs = usedMs;
            // A busy thread answers no ping.
            if (!isProcess) worker.healthCheckResult = cpuMs < 1_000;
            // Only here, as each tick puts the fake time of day in place again.
            const clock = globalThis.Date;
            globalThis.Date = new Proxy(clock, {
              get: (target, key) =>
                key === "now" ? () => target.now() - setBackMs : Reflect.get(target, key),
            });
            sampleMemory(pool!);
            globalThis.Date = clock;
            await time.tickAsync(0);
          }
        };
        // What a process does while it waits, with some garbage collection.
        await pass(60, 40);
        // Setting the time of day back changes nothing: no window gets the CPU time of minutes.
        setBackMs = 170_000;
        await pass(200, 40);
        await pass(30, 40);
        // One turn has work to do, so the worker may be busy.
        second.waits = false;
        await pass(40, 1_800);
        second.waits = true;
        await pass(2, 0);
        assertEquals(worker.terminateCalls, 0);

        // Busy processes can share one core, so neither gets much of it.
        await pass(35, isProcess ? 400 : 1_000);
        assertEquals(worker.terminateCalls, 1);
        for (const result of await ended) {
          const { reason } = result as PromiseRejectedResult;
          assertEquals(reason.slug, "project-worker-restarted");
          assertStringIncludes(reason.message, "kept computing");
        }
      } finally {
        performance.now = readClock;
        if (isProcess) deleteEnv(name);
      }
    });
  }

  it("keeps the process that has the state of agent middleware", async () => {
    const name = "WORKER_ISOLATION_PROCESS";
    setEnv(name, "1");
    try {
      for (const kind of ["agent-middleware", "agent"] as const) {
        let rss = 0;
        const controlled = createControlledPool(
          {
            maxRequestsPerWorker: 100,
            maxWorkerAgeMs: 1,
            idleTimeoutMs: 10,
            workerMemoryBudgetBytes: 100,
          },
          {},
          { readMemoryUsage: () => ({ rss, hostHeapTotal: 0 }) },
        );
        pool = controlled.pool;
        const internals = pool as unknown as { sampleMemory(): void; evictIdleWorkers(): void };
        internals.sampleMemory();
        for (const id of ["t-1", "t-2", "t-3"]) {
          const running = pool.execute("turns-a", ["/tmp"], { ...makeWorkRequest(id), kind });
          // Longer than a worker may be idle.
          await new Promise((resolve) => setTimeout(resolve, 20));
          // The server grew while the turn waited for it.
          rss += 60;
          internals.sampleMemory();
          latestWorker(controlled.workers, "turns-a").complete(id);
          await running;
          internals.evictIdleWorkers();
        }
        const expected = kind === "agent-middleware" ? 1 : 3;
        assertEquals(controlled.workers.get("turns-a")?.length, expected, kind);
        await pool.shutdown();
      }
    } finally {
      deleteEnv(name);
    }
  });

  it("queues the code behind middleware apart from middleware", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 1,
      maxWorkersPerProject: 1,
      maxQueuedRequestsPerProject: 1,
      maxQueuedRequests: 1,
    });
    pool = controlled.pool;
    const run = (key: string, request: WorkerRequest, projectKey: string) =>
      pool!.execute(key, ["/tmp"], request, { projectKey });

    const holdsMiddleware = run("middleware-b", makeMiddlewareRequest("m-1"), "project-b");
    const holdsRoute = run("api-b", makeRequest("r-1"), "project-b");
    const queuedMiddleware = run("middleware-a", makeMiddlewareRequest("m-2"), "project-a");
    const queuedRoute = run("api-a", makeRequest("r-2"), "project-a");
    await assertRejects(
      () => run("api-a", makeRequest("r-3"), "project-a"),
      VeryfrontError,
      "Project request queue is full (1/1)",
    );

    latestWorker(controlled.workers, "api-b").complete("r-1");
    await holdsRoute;
    await waitForWorkerGeneration(controlled.workers, "api-a", 1);
    latestWorker(controlled.workers, "api-a").complete("r-2");
    await queuedRoute;
    latestWorker(controlled.workers, "middleware-b").complete("m-1");
    await holdsMiddleware;
    await waitForWorkerGeneration(controlled.workers, "middleware-a", 1);
    latestWorker(controlled.workers, "middleware-a").complete("m-2");
    await queuedMiddleware;
  });

  it("gives work its own deadline instead of the request budget", async () => {
    const controlled = createControlledPool({ requestWallTimeMs: 20 });
    pool = controlled.pool;
    const work = pool.execute("work-a", ["/tmp"], makeWorkRequest("w-1"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    const worker = latestWorker(controlled.workers, "work-a");
    assertEquals(worker.terminateCalls, 0);
    worker.complete("w-1");
    await work;
  });

  it("retries one serialized prepared request after capacity rollover", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    pool = controlled.pool;

    const execution = pool.execute("scope-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "scope-a");

    workerA.reachPreparedModuleCapacity("a-1");

    await waitForWorkerGeneration(controlled.workers, "scope-a", 2);
    const workerB = latestWorker(controlled.workers, "scope-a");
    assert(workerB !== workerA);
    assertEquals(workerA.terminateCalls, 1);

    workerB.complete("a-1");
    assertEquals((await execution).type, "result");
    assertEquals(controlled.workers.get("scope-a")?.length, 2);
  });

  it("bounds prepared-module capacity rollover to one fresh generation", async () => {
    const controlled = createControlledPool({ maxPoolSize: 1 });
    pool = controlled.pool;

    const execution = pool.execute(
      "scope-a",
      ["/tmp"],
      makeRequest("capacity-twice"),
    );
    const workerA = latestWorker(controlled.workers, "scope-a");
    workerA.reachPreparedModuleCapacity("capacity-twice");

    await waitForWorkerGeneration(controlled.workers, "scope-a", 2);
    const workerB = latestWorker(controlled.workers, "scope-a");
    workerB.reachPreparedModuleCapacity("capacity-twice");

    await assertRejects(
      () => execution,
      VeryfrontError,
      "capacity was reached again",
    );
    assertEquals(controlled.workers.get("scope-a")?.length, 2);
  });

  it("skips health pings while a worker has pending application work", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const active = pool.execute("scope-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "scope-a");

    await runHealthCheck(pool);
    assertEquals(workerA.healthCheckCalls, 0);
    assertEquals(workerA.terminateCalls, 0);

    workerA.complete("a-1");
    await active;
    await runHealthCheck(pool);
    assertEquals(workerA.healthCheckCalls, 1);
  });

  it("ignores a stale asynchronous health result after generation replacement", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const oldGeneration = pool.getOrCreateWorker("scope-a", []);
    const workerA = latestWorker(controlled.workers, "scope-a");
    const healthResult = deferred<boolean>();
    workerA.healthCheckResult = healthResult.promise;

    const checkingHealth = runHealthCheck(pool);
    await Promise.resolve();
    assertEquals(workerA.healthCheckCalls, 1);

    workerA.becomeTerminal("crashed");
    const newGeneration = pool.getOrCreateWorker("scope-a", []);
    assert(newGeneration !== oldGeneration);
    const workerB = latestWorker(controlled.workers, "scope-a");

    healthResult.resolve(false);
    await checkingHealth;

    assertEquals(workerB.terminateCalls, 0);
    assertExists(pool.getStats().workers["scope-a"]);
    assertEquals(controlled.workers.get("scope-a")?.length, 2);
  });

  it("retires a live worker that fails its health ping", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    pool.getOrCreateWorker("scope-a", []);
    const workerA = latestWorker(controlled.workers, "scope-a");
    workerA.healthCheckResult = false;

    await runHealthCheck(pool);

    assertEquals(workerA.healthCheckCalls, 1, "an idle worker must be pinged");
    assertEquals(
      workerA.terminateCalls,
      1,
      "a worker that fails its health ping must be terminated",
    );
    assertEquals(
      pool.getStats().workers["scope-a"],
      undefined,
      "a worker that failed its health ping must not stay in the pool",
    );

    pool.getOrCreateWorker("scope-b", []);
    const workerB = latestWorker(controlled.workers, "scope-b");
    workerB.healthCheckResult = Promise.reject(new Error("health ping transport failed"));
    await runHealthCheck(pool);

    assertEquals(
      workerB.terminateCalls,
      1,
      "a health ping that throws must retire the worker as well",
    );
    assertEquals(
      pool.getStats().workers["scope-b"],
      undefined,
      "a worker whose health ping threw must not stay in the pool",
    );
  });

  it("defers explicit eviction and terminates exactly once after settlement", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const active = pool.execute("scope-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "scope-a");

    pool.evictWorker("scope-a");
    pool.evictWorker("scope-a");
    assertEquals(workerA.terminateCalls, 0);
    assertEquals(pool.getStats().workers["scope-a"]?.retiring, true);

    workerA.complete("a-1");
    await active;
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(pool.getStats().workers["scope-a"], undefined);

    pool.evictWorker("scope-a");
    assertEquals(workerA.terminateCalls, 1);
  });

  it("retires a worker after the shorter idle time its request asks for", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool({ idleTimeoutMs: 300_000 });
    pool = controlled.pool;
    const short = { idleTimeoutMs: 30_000 };
    const execute = (id: string) => pool.execute("scope-a", ["/tmp"], makeWorkRequest(id), short);

    const first = execute("a-1");
    const other = pool.execute("scope-b", ["/tmp"], makeWorkRequest("b-1"));
    const workerA = latestWorker(controlled.workers, "scope-a");
    const workerB = latestWorker(controlled.workers, "scope-b");
    // The idle time starts when the request ends, however long that took.
    await time.tickAsync(50_000);
    workerA.complete("a-1");
    workerB.complete("b-1");
    await Promise.all([first, other]);
    await time.tickAsync(29_000);
    assertEquals(workerA.terminateCalls, 0);

    // A new request stops the clock, and runs longer than the idle time.
    const second = execute("a-2");
    await time.tickAsync(40_000);
    assertEquals(workerA.terminateCalls, 0);
    workerA.complete("a-2");
    await second;
    await time.tickAsync(29_999);
    assertEquals(workerA.terminateCalls, 0);
    await time.tickAsync(1);
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(pool.getStats().workers["scope-a"], undefined);
    assertEquals(workerB.terminateCalls, 0);
  });

  it("keeps a worker with a shorter idle time until its last request ends", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool({
      maxConcurrentRequestsPerWorker: 2,
      // A health check in progress would postpone the retirement.
      healthCheckIntervalMs: 600_000,
    });
    pool = controlled.pool;
    const execute = (id: string) =>
      pool.execute("scope-a", ["/tmp"], makeWorkRequest(id), { idleTimeoutMs: 30_000 });

    const requests = [execute("a-1"), execute("a-2")];
    const worker = latestWorker(controlled.workers, "scope-a");
    worker.complete("a-1");
    await requests[0];
    await time.tickAsync(45_000);
    assertEquals(worker.terminateCalls, 0);
    worker.complete("a-2");
    await requests[1];
    await time.tickAsync(30_000);
    assertEquals(worker.terminateCalls, 1);
  });

  it("takes requests on a worker whose idle time ends during a health check", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool({
      maxWorkersPerProject: 1,
      healthCheckIntervalMs: 20_000,
    });
    pool = controlled.pool;
    const execute = (id: string) =>
      pool.execute("scope-a", ["/tmp"], makeWorkRequest(id), { idleTimeoutMs: 30_000 });

    const first = execute("a-1");
    const worker = latestWorker(controlled.workers, "scope-a");
    const check = deferred<boolean>();
    worker.healthCheckResult = check.promise;
    worker.complete("a-1");
    await first;
    await time.tickAsync(30_000);
    assertEquals(worker.healthCheckCalls, 1);

    // The project may have one worker, so a retiring one would turn this away.
    const second = execute("a-2");
    assertEquals(worker.requests.length, 2);
    worker.healthCheckResult = true;
    check.resolve(true);
    worker.complete("a-2");
    await second;
    await time.tickAsync(29_000);
    assertEquals(worker.terminateCalls, 0);
    await time.tickAsync(60_000);
    assertEquals(worker.terminateCalls, 1);
  });

  it("retires an idle worker soon after a health check at the end of its idle time", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool({ healthCheckIntervalMs: 30_000 });
    pool = controlled.pool;

    const done = pool.execute("scope-a", ["/tmp"], makeWorkRequest("a-1"), {
      idleTimeoutMs: 30_000,
    });
    const worker = latestWorker(controlled.workers, "scope-a");
    // Idle from just after one health check, so the idle time ends during the next.
    await time.tickAsync(30_050);
    worker.complete("a-1");
    await done;
    const check = deferred<boolean>();
    worker.healthCheckResult = check.promise;
    await time.tickAsync(30_000);
    assertEquals([worker.healthCheckCalls, worker.terminateCalls], [1, 0]);
    check.resolve(true);
    await time.tickAsync(1_000);
    assertEquals(worker.terminateCalls, 1);
  });

  it("observes idle settlement for direct worker consumers without polling", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    pool.getOrCreateWorker("scope-a", ["/tmp"]);
    const workerA = latestWorker(controlled.workers, "scope-a");
    const externalRequest = workerA.execute(makeRequest("external-1"));

    pool.evictWorker("scope-a");
    assertEquals(workerA.terminateCalls, 0);
    assertEquals(pool.getStats().workers["scope-a"]?.retiring, true);

    workerA.complete("external-1");
    await externalRequest;
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(pool.getStats().workers["scope-a"], undefined);
  });

  it("evicts an exact API scope and only its framed generation keys", async () => {
    const controlled = createControlledPool({ maxPoolSize: 8 });
    pool = controlled.pool;
    const scope = "scope-a";
    const nestedScope = `${scope}:generation:nested`;
    const busyGeneration = (await resolveWorkerGeneration(
      "api",
      snapshotWorkerGenerationIdentity(scope, "release-busy"),
    )).workerId;
    const idleGeneration = (await resolveWorkerGeneration(
      "api",
      snapshotWorkerGenerationIdentity(scope, "release-idle"),
    )).workerId;
    const nestedGeneration = (await resolveWorkerGeneration(
      "api",
      snapshotWorkerGenerationIdentity(nestedScope, "release-nested"),
    )).workerId;
    const unrelatedGeneration = (await resolveWorkerGeneration(
      "api",
      snapshotWorkerGenerationIdentity("scope-a-other", "release-other"),
    )).workerId;
    const malformedGeneration = `${scope}:generation:${"z".repeat(64)}`;

    pool.getOrCreateWorker(scope, []);
    pool.getOrCreateWorker(idleGeneration, []);
    pool.getOrCreateWorker(nestedGeneration, []);
    pool.getOrCreateWorker(unrelatedGeneration, []);
    pool.getOrCreateWorker(malformedGeneration, []);
    const active = pool.execute(
      busyGeneration,
      ["/tmp"],
      makeRequest("generation-1"),
    );
    const busyWorker = latestWorker(controlled.workers, busyGeneration);

    pool.evictWorkerScope(scope);

    const duringRetirement = pool.getStats();
    assertEquals(duringRetirement.workers[scope], undefined);
    assertEquals(duringRetirement.workers[idleGeneration], undefined);
    assertEquals(duringRetirement.workers[busyGeneration]?.retiring, true);
    assertExists(duringRetirement.workers[nestedGeneration]);
    assertExists(duringRetirement.workers[unrelatedGeneration]);
    assertExists(duringRetirement.workers[malformedGeneration]);
    assertEquals(busyWorker.terminateCalls, 0);

    busyWorker.complete("generation-1");
    await active;
    assertEquals(busyWorker.terminateCalls, 1);
    assertEquals(pool.getStats().workers[busyGeneration], undefined);
  });

  it("does not interpret unframed worker keys as generation identities", () => {
    const controlled = createControlledPool({ maxPoolSize: 4 });
    pool = controlled.pool;
    const scope = "api:scope";
    const nestedScope = `${scope}:generation:nested`;
    const generation = `${scope}:generation:${"a".repeat(64)}`;
    const nestedGeneration = `${nestedScope}:generation:${"b".repeat(64)}`;

    pool.getOrCreateWorker(generation, []);
    pool.getOrCreateWorker(nestedGeneration, []);

    pool.evictWorkerScope(scope);

    assertExists(pool.getStats().workers[generation]);
    assertExists(pool.getStats().workers[nestedGeneration]);
  });

  it("replaces crashed and timed-out terminal generations without stale cleanup", () => {
    const controlled = createControlledPool();
    pool = controlled.pool;

    const crashed = pool.getOrCreateWorker("scope-crash", []);
    const crashedControl = latestWorker(controlled.workers, "scope-crash");
    crashedControl.becomeTerminal("crashed");
    const afterCrash = pool.getOrCreateWorker("scope-crash", []);
    assert(afterCrash !== crashed);
    assertEquals(crashedControl.terminateCalls, 1);

    const timedOut = pool.getOrCreateWorker("scope-timeout", []);
    const timedOutControl = latestWorker(controlled.workers, "scope-timeout");
    timedOutControl.becomeTerminal("terminated");
    const afterTimeout = pool.getOrCreateWorker("scope-timeout", []);
    assert(afterTimeout !== timedOut);
    assertEquals(timedOutControl.terminateCalls, 1);
  });

  it("retires only idle workers when real host heap pressure is high", async () => {
    const controlled = createControlledPool(
      // Every scope shares one project directory here; lift the per-project cap.
      { maxPoolSize: 5, maxWorkersPerProject: 5 },
      {},
      { getHeapUsedPercent: () => 75 },
    );
    pool = controlled.pool;

    // The busy worker is created first so it is also the least recently used,
    // which is exactly the entry the eviction sort would reach for first.
    const active = pool.execute("scope-busy", ["/tmp"], makeRequest("busy-1"));
    const busyWorker = latestWorker(controlled.workers, "scope-busy");
    for (const scope of ["scope-a", "scope-b", "scope-c", "scope-d"]) {
      pool.getOrCreateWorker(scope, ["/tmp"]);
    }

    await runHealthCheck(pool);

    assertEquals(
      busyWorker.terminateCalls,
      0,
      "host heap pressure must never terminate a worker with an in-flight tenant request",
    );
    assertEquals(
      pool.getStats().workers["scope-busy"]?.retiring,
      false,
      "the busy least-recently-used worker must not be marked retiring under heap pressure",
    );
    assertEquals(
      pool.getStats().poolSize,
      4,
      "only one of the four idle workers may be retired",
    );
    const terminated = [...controlled.workers.values()]
      .flat()
      .filter((worker) => worker.terminateCalls === 1);
    assertEquals(terminated.length, 1, "only idle workers may be retired");

    busyWorker.complete("busy-1");
    await active;
  });
});

async function generationKey(scope: string, generation: string): Promise<string> {
  return (await resolveWorkerGeneration(
    "api",
    snapshotWorkerGenerationIdentity(scope, generation),
  )).workerId;
}

async function settled<T>(promise: Promise<T>): Promise<"pending" | "settled"> {
  let state: "pending" | "settled" = "pending";
  void promise.then(() => (state = "settled"), () => (state = "settled"));
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  return state;
}

function item<T>(list: readonly T[], index: number): T {
  const value = list[index];
  assertExists(value, `item ${index} must exist`);
  return value;
}

async function limitRejection(promise: Promise<unknown>): Promise<WorkerPoolLimitError> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  assert(error instanceof WorkerPoolLimitError, `expected WorkerPoolLimitError, got ${error}`);
  return error;
}

function sampleMemory(pool: WorkerPool): void {
  (pool as unknown as { sampleMemory(): void }).sampleMemory();
}

testSuite("WorkerPool - disposable calls", () => {
  let pool: WorkerPool | undefined;

  afterEach(async () => {
    await pool?.shutdown();
    pool = undefined;
  });

  for (
    const { identity, roots, key, options } of [
      { identity: "read roots", roots: ["/tmp"], key: "tool", options: {} },
      { identity: "worker key", roots: [], key: "agent", options: {} },
      {
        identity: "explicit project",
        roots: ["/tmp"],
        key: "tool",
        options: { projectKey: "shared" },
      },
    ]
  ) {
    it(`shares the thread limit with ordinary work by ${identity}`, async () => {
      const controlled = createControlledPool({
        maxWorkerThreadsPerProject: 1,
        maxQueuedRequestsPerProject: 1,
      });
      pool = controlled.pool;
      const active = pool.execute("agent", roots, makeWorkRequest("active"), options);
      const pending = pool.executeDisposable(key, roots, makeWorkRequest("tool"), options);
      const queued = pool.getMetrics().queuedRequests;
      latestWorker(controlled.workers, "agent").complete("active");
      await active;
      latestWorker(controlled.workers, item([...controlled.workers.keys()], 1)).complete("tool");
      await pending;
      assertEquals(queued, 1);
    });
  }

  it("refuses nested disposable work that cannot acquire the caller's slot", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool({
      maxWorkersPerProject: 1,
      maxQueuedRequestsPerProject: 2,
      queueTimeoutMs: 500,
    });
    pool = controlled.pool;
    const roots = ["/tmp"];
    const projectKey = "shared";
    const active = pool.execute("api", roots, makeRequest("active"), { projectKey });
    const nested = limitRejection(
      runWithImmediateWorkerAdmission(() =>
        controlled.pool.executeDisposable("agent", roots, makeWorkRequest("nested"), { projectKey })
      ),
    );
    const queued = pool.getMetrics().queuedRequests;
    await time.tickAsync(500);
    const error = await nested;
    latestWorker(controlled.workers, "api").complete("active");
    await active;
    assertEquals(queued, 0);
    assertEquals(error.reason, "project_worker_limit");
  });

  it("queues parallel disposable calls within one CPU and charges waiting to each call", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool(
      { maxQueuedRequestsPerProject: 6, queueTimeoutMs: 1_500 },
      {},
      { resolveCpuBudget: () => ({ cpus: 1, source: "default" }) },
    );
    pool = controlled.pool;
    const calls = Array.from(
      { length: 6 },
      (_, index) =>
        controlled.pool.executeDisposable("project", ["/tmp"], makeWorkRequest(String(index))),
    );
    const results = Promise.allSettled(calls);
    for (let index = 0; index < calls.length; index++) {
      assertEquals(controlled.workers.size, index + 1);
      const worker = latestWorker(controlled.workers, item([...controlled.workers.keys()], index));
      const request = item(worker.requests, 0);
      assert(request.type === "run-work");
      assertEquals(request.timeoutMs, 60_000 - index * 2_000);
      await time.tickAsync(2_000);
      assertEquals(pool.getMetrics().queuedRequests, calls.length - index - 1);
      worker.complete(String(index));
      await item(calls, index);
      assertEquals(worker.terminateCalls, 1);
    }
    assert((await results).every((result) => result.status === "fulfilled"));
    assertEquals(pool.getStats().poolSize, 0);
  });

  for (
    const [scope, projects, maxPoolSize, maxWorkersPerProject] of [
      ["one project", ["a", "a", "a"], 6, 4],
      ["the whole pool", ["a", "b", "c"], 3, 3],
    ] as const
  ) {
    it(`leaves room for a nested tool call when concurrent evals fill ${scope}`, async () => {
      const controlled = createControlledPool(
        {
          maxPoolSize,
          maxWorkersPerProject,
          maxQueuedRequestsPerProject: 4,
        },
        {},
        { resolveCpuBudget: () => ({ cpus: 8, source: "default" }) },
      );
      pool = controlled.pool;
      const start = (id: string, projectKey: string, kind: "eval" | "agent") =>
        controlled.pool.executeDisposable(projectKey, ["/tmp"], {
          ...makeWorkRequest(id),
          kind,
        }, { projectKey, offline: true });
      const calls = projects.map((project, index) => start(String(index), project, "eval"));
      const nested = start("nested", "a", "agent");
      const workers = () => [...controlled.workers.values()].flat();
      const admitted = workers().map((worker) => item(worker.requests, 0).id);
      for (const worker of workers()) worker.complete(item(worker.requests, 0).id);
      await item(calls, 0);
      await settleTurns();
      const last = item(workers(), 3);
      last.complete(item(last.requests, 0).id);
      await Promise.all([...calls, nested]);
      assertEquals(admitted, ["0", "1", "nested"]);
    });
  }

  it("keeps the pool queue deadline for a private eval with a long run deadline", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool({
      maxWorkerThreadsPerProject: 1,
      maxQueuedRequestsPerProject: 1,
      queueTimeoutMs: 500,
    });
    pool = controlled.pool;
    const active = pool.executeDisposable("project", ["/tmp"], {
      ...makeWorkRequest("active"),
      kind: "eval",
    }, { offline: true });
    const expired = limitRejection(pool.executeDisposable("project", ["/tmp"], {
      ...makeWorkRequest("eval"),
      kind: "eval",
    }, { offline: true }));
    await time.tickAsync(500);
    assertEquals(pool.getMetrics().queuedRequests, 0);
    latestWorker(controlled.workers, item([...controlled.workers.keys()], 0)).complete("active");
    await active;
    assertEquals((await expired).reason, "queue_timeout");
  });

  it("removes expired and cancelled disposable calls before they can start", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool({
      maxWorkerThreadsPerProject: 1,
      maxQueuedRequestsPerProject: 2,
    });
    pool = controlled.pool;
    const active = pool.executeDisposable("project", ["/tmp"], makeWorkRequest("active"));
    const expired = limitRejection(
      pool.executeDisposable("project", ["/tmp"], makeWorkRequest("expired", 500)),
    );
    const controller = new AbortController();
    const cancelled = pool.executeDisposable("project", ["/tmp"], makeWorkRequest("cancelled"), {
      signal: controller.signal,
    });
    controller.abort(new Error("caller stopped"));
    await assertRejects(() => cancelled, Error, "caller stopped");
    await time.tickAsync(500);
    assertEquals(pool.getMetrics().queuedRequests, 0);
    assertEquals((await expired).reason, "queue_timeout");
    latestWorker(controlled.workers, item([...controlled.workers.keys()], 0)).complete("active");
    await active;
    assertEquals(controlled.workers.size, 1);
  });

  it("allows abort cleanup until the disposable worker settles or reaches its grace limit", async () => {
    using time = new FakeTime();
    const controlled = createControlledPool({ streamCancelGraceMs: 100 });
    pool = controlled.pool;
    for (const [index, cooperative] of [true, false].entries()) {
      const controller = new AbortController();
      const pending = pool.executeDisposable("project", ["/tmp"], makeWorkRequest("cleanup"), {
        signal: controller.signal,
      });
      const stopped = assertRejects(() => pending, Error, "caller stopped");
      const worker = latestWorker(controlled.workers, item([...controlled.workers.keys()], index));
      controller.abort(new Error("caller stopped"));
      await time.tickAsync(60);
      assertEquals(worker.terminateCalls, 0);
      if (cooperative) worker.complete("cleanup");
      else await time.tickAsync(40);
      await stopped;
      assertEquals(worker.terminateCalls, 1);
      assertEquals(pool.getStats().poolSize, 0);
    }
  });

  it("keeps disposable admission until a failed module's delayed shutdown completes", async () => {
    const gate = deferred<void>();
    const controlled = createControlledPool({}, { shutdownCompletion: gate.promise });
    pool = controlled.pool;
    const request = makeWorkRequest("disposable");
    const pending = pool.executeDisposable("project-a", ["/tmp"], request);
    for (let turn = 0; turn < 20 && controlled.workers.size === 0; turn++) await Promise.resolve();
    const worker = latestWorker(controlled.workers, item([...controlled.workers.keys()], 0));
    worker.complete("disposable", {
      type: "error",
      id: "disposable",
      moduleFailed: true,
      error: { name: "Error", message: "cannot load" },
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    for (let turn = 0; turn < 20 && worker.terminateCalls === 0; turn++) await Promise.resolve();
    try {
      assertEquals(worker.terminateCalls, 1);
      assertEquals(settled, false);
      assertEquals(pool.getStats().poolSize, 1);
    } finally {
      gate.resolve();
    }
    await pending;
    assertEquals(settled, true);
    assertEquals(pool.getStats().poolSize, 0);
  });
});

testSuite("WorkerPool - per-project limits", () => {
  let pool: WorkerPool | undefined;

  afterEach(async () => {
    await pool?.shutdown();
    pool = undefined;
  });

  it("caps one project's slots so a flooding project cannot take every worker", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 3,
      maxWorkersPerProject: 2,
      maxQueuedRequestsPerProject: 2,
    });
    pool = controlled.pool;
    const keys = await Promise.all(
      ["g1", "g2", "g3", "g4", "g5", "g6"].map((g) => generationKey("project-a", g)),
    );

    const admitted = keys.map((key, index) =>
      pool!.execute(key, ["/tmp"], makeRequest(`a-${index}`))
    );
    for (const promise of admitted) promise.catch(() => {});
    // Two slots run, two requests queue, and the rest are refused at once.
    const refusals = await Promise.allSettled(admitted.slice(4));
    for (const refusal of refusals) {
      assertEquals(refusal.status, "rejected");
      const reason = (refusal as PromiseRejectedResult).reason;
      assert(reason instanceof WorkerPoolLimitError);
      assertEquals(reason.reason, "project_queue_full");
      assertEquals(reason.status, 503);
      assertEquals(reason.retryAfterSeconds, 1);
    }
    assertEquals(pool.getStats().poolSize, 2);
    assertEquals(pool.getMetrics().queuedRequests, 2);

    const served = pool.execute(
      "project-b",
      ["/var"],
      makeRequest("b-1", undefined, "/var/module.ts"),
    );
    latestWorker(controlled.workers, "project-b").complete("b-1");
    assertEquals((await served).type, "result");

    for (const [index, key] of keys.slice(0, 2).entries()) {
      latestWorker(controlled.workers, key).complete(`a-${index}`);
      await admitted[index];
    }
    await waitForWorkerGeneration(controlled.workers, item(keys, 3), 1);
    latestWorker(controlled.workers, item(keys, 2)).complete("a-2");
    latestWorker(controlled.workers, item(keys, 3)).complete("a-3");
    assertEquals((await item(admitted, 2)).type, "result");
    assertEquals((await item(admitted, 3)).type, "result");
  });

  it("counts single-use worker keys against their project's limits", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 4,
      maxWorkersPerProject: 2,
      maxQueuedRequestsPerProject: 1,
    });
    pool = controlled.pool;
    const active = controlled.pool;
    const keys = ["a", "b", "c", "d"].map((suffix) => `data-ephemeral-${suffix}`);
    const requests = keys.map((key, index) =>
      active.execute(key, ["/tmp"], makeRequest(`a-${index}`))
    );
    for (const request of requests) request.catch(() => {});

    // Two single-use workers run and one request queues; the fourth is refused.
    const refused = await limitRejection(item(requests, 3));
    assertEquals(refused.reason, "project_queue_full");
    assertEquals(pool.getStats().poolSize, 2);

    // Another project's single-use key is not counted against the first one.
    const other = pool.execute(
      "data-ephemeral-other",
      ["/var"],
      makeRequest("b-1", undefined, "/var/module.ts"),
    );
    latestWorker(controlled.workers, "data-ephemeral-other").complete("b-1");
    assertEquals((await other).type, "result");

    latestWorker(controlled.workers, item(keys, 0)).complete("a-0");
    latestWorker(controlled.workers, item(keys, 1)).complete("a-1");
    await waitForWorkerGeneration(controlled.workers, item(keys, 2), 1);
    latestWorker(controlled.workers, item(keys, 2)).complete("a-2");
    assertEquals((await item(requests, 2)).type, "result");
  });

  it("shares one budget across a project's API and data worker scopes", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 3,
      maxWorkersPerProject: 1,
      maxQueuedRequestsPerProject: 0,
    });
    pool = controlled.pool;
    // Different execution scopes, same host-owned project directory.
    const apiKey = await generationKey("api-scope-1", "release");
    const dataKey = (await resolveWorkerGeneration(
      "data",
      snapshotWorkerGenerationIdentity("project-a", "release"),
    )).workerId;

    const api = pool.execute(apiKey, ["/tmp"], makeRequest("a-1"));
    const refused = await limitRejection(
      pool.execute(dataKey, ["/tmp"], makeRequest("a-2")),
    );
    assertEquals(refused.reason, "project_queue_full");
    assertEquals(pool.getStats().poolSize, 1);

    latestWorker(controlled.workers, apiKey).complete("a-1");
    await api;
  });

  it("retires a worker created for a queued request after its scope is evicted", async () => {
    const controlled = createControlledPool({ maxQueuedRequestsPerProject: 1 });
    pool = controlled.pool;
    const key = await generationKey("scope-evicted", "release");

    const first = pool.execute(key, ["/tmp"], makeRequest("a-1"));
    const queued = pool.execute(key, ["/tmp"], makeRequest("a-2"));
    pool.evictWorkerScope("scope-evicted");

    latestWorker(controlled.workers, key).complete("a-1");
    await first;
    await waitForWorkerGeneration(controlled.workers, key, 2);
    latestWorker(controlled.workers, key).complete("a-2");
    assertEquals((await queued).type, "result");

    assertEquals(pool.getStats().workers[key], undefined);
    assertEquals(latestWorker(controlled.workers, key).terminateCalls, 1);
  });

  it("gives a freed slot to an idle project before a busy project's queue", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 2,
      maxWorkersPerProject: 2,
      maxQueuedRequestsPerProject: 4,
    });
    pool = controlled.pool;
    const a1 = await generationKey("project-a", "g1");
    const a2 = await generationKey("project-a", "g2");
    const a3 = await generationKey("project-a", "g3");

    const first = pool.execute(a1, ["/tmp"], makeRequest("a-1"));
    const second = pool.execute(a2, ["/tmp"], makeRequest("a-2"));
    const queuedA = pool.execute(a3, ["/tmp"], makeRequest("a-3"));
    const queuedB = pool.execute(
      "project-b",
      ["/var"],
      makeRequest("b-1", undefined, "/var/module.ts"),
    );
    assertEquals(await settled(queuedB), "pending");

    latestWorker(controlled.workers, a1).complete("a-1");
    await first;
    // Project A holds one slot, project B none: B is admitted first even
    // though A's request was queued earlier.
    const workerB = latestWorker(controlled.workers, "project-b");
    assertEquals(controlled.workers.get(a3), undefined);
    workerB.complete("b-1");
    assertEquals((await queuedB).type, "result");

    latestWorker(controlled.workers, a2).complete("a-2");
    await second;
    await waitForWorkerGeneration(controlled.workers, a3, 1);
    latestWorker(controlled.workers, a3).complete("a-3");
    assertEquals((await queuedA).type, "result");
  });

  it("caps one project's busy worker threads at half the CPU budget", async () => {
    const controlled = createControlledPool(
      { maxPoolSize: 4, maxWorkersPerProject: 4, maxQueuedRequestsPerProject: 4 },
      {},
      { resolveCpuBudget: () => ({ cpus: 1, source: "cgroup_v2" }) },
    );
    pool = controlled.pool;
    const keys = await Promise.all(["g1", "g2", "g3"].map((g) => generationKey("project-a", g)));

    const requestsA = keys.map((key, index) =>
      pool!.execute(key, ["/tmp"], makeRequest(`a-${index}`))
    );
    for (const request of requestsA) request.catch(() => {});
    // One CPU: project A keeps one worker thread busy; requests for its other
    // workers wait without starting one.
    assertEquals(await settled(item(requestsA, 1)), "pending");
    assertEquals(controlled.workers.size, 1);
    assertEquals(pool.getMetrics().queuedRequests, 2);

    // Another project's first request runs at once, beside A's.
    const requestB = pool.execute(
      "project-b",
      ["/var"],
      makeRequest("b-1", undefined, "/var/module.ts"),
    );
    const workerB = latestWorker(controlled.workers, "project-b");
    assertEquals(workerB.requests.length, 1);
    workerB.complete("b-1");
    assertEquals((await requestB).type, "result");

    for (const [index, key] of keys.entries()) {
      await waitForWorkerGeneration(controlled.workers, key, 1);
      assertEquals(pool.getStats().poolSize, index + 2);
      latestWorker(controlled.workers, key).complete(`a-${index}`);
      assertEquals((await item(requestsA, index)).type, "result");
    }
  });

  it("counts projects by their caller key, not by read roots they share", async () => {
    const controlled = createControlledPool(
      { maxPoolSize: 4, maxWorkersPerProject: 2, maxQueuedRequestsPerProject: 2 },
      {},
      { resolveCpuBudget: () => ({ cpus: 1, source: "cgroup_v2" }) },
    );
    pool = controlled.pool;
    // Two projects served from one shared base directory.
    const a = pool.execute("a-1", ["/tmp"], makeRequest("a-1"), { projectKey: "project-a" });
    const b = pool.execute("b-1", ["/tmp"], makeRequest("b-1"), { projectKey: "project-b" });
    const a2 = pool.execute("a-2", ["/tmp"], makeRequest("a-2"), { projectKey: "project-a" });
    a2.catch(() => {});
    // B runs beside A; A's second request waits on A's own limit.
    assertEquals(latestWorker(controlled.workers, "b-1").requests.length, 1);
    assertEquals(controlled.workers.get("a-2"), undefined);
    latestWorker(controlled.workers, "b-1").complete("b-1");
    latestWorker(controlled.workers, "a-1").complete("a-1");
    assertEquals((await b).type, "result");
    assertEquals((await a).type, "result");
    await waitForWorkerGeneration(controlled.workers, "a-2", 1);
    latestWorker(controlled.workers, "a-2").complete("a-2");
    assertEquals((await a2).type, "result");
    await assertRejects(
      () => pool!.execute("c-1", ["/tmp"], makeRequest("c-1"), { projectKey: "" }),
      TypeError,
      "projectKey",
    );
  });

  it("lets an explicit per-project thread limit override the CPU budget", () => {
    let budgetReads = 0;
    const controlled = createControlledPool(
      { maxWorkersPerProject: 3, maxWorkerThreadsPerProject: 3 },
      {},
      {
        resolveCpuBudget: () => {
          budgetReads++;
          return { cpus: 1, source: "cgroup_v2" };
        },
      },
    );
    pool = controlled.pool;
    assertEquals(budgetReads, 0);
    for (const key of ["a1", "a2", "a3"]) {
      void pool.execute(key, ["/tmp"], makeRequest(key)).catch(() => {});
    }
    assertEquals(pool.getStats().poolSize, 3);
    assertThrows(
      () => new WorkerPool({ maxWorkersPerProject: 2, maxWorkerThreadsPerProject: 3 }),
      TypeError,
      "maxWorkerThreadsPerProject",
    );
  });

  it("runs a project's requests on one busy thread up to its in-flight bound", async () => {
    const controlled = createControlledPool(
      { maxConcurrentRequestsPerWorker: 8, maxActiveRequestsPerProject: 3 },
      {},
      { resolveCpuBudget: () => ({ cpus: 1, source: "cgroup_v2" }) },
    );
    pool = controlled.pool;
    const running = ["a-1", "a-2", "a-3"].map((id) =>
      pool!.execute("project-a", ["/tmp"], makeRequest(id))
    );
    const worker = latestWorker(controlled.workers, "project-a");
    // All three run at once on the one worker thread the CPU budget allows.
    assertEquals(worker.requests.map((request) => request.id), ["a-1", "a-2", "a-3"]);
    assertEquals(pool.getStats().workers["project-a"]?.activeRequests, 3);

    const over = await limitRejection(pool.execute("project-a", ["/tmp"], makeRequest("a-4")));
    assertEquals(over.reason, "project_queue_full");
    assert(over.message.includes("in-flight request limit reached (3)"), over.message);

    // A later request finishes first: nothing waits on the long one.
    worker.complete("a-3");
    assertEquals((await item(running, 2)).type, "result");
    assertEquals(await settled(item(running, 0)), "pending");
    worker.complete("a-1");
    worker.complete("a-2");
    await Promise.all(running);
    assertEquals(pool.getStats().workers["project-a"]?.activeRequests, 0);
  });

  it("releases a cancelled request without stopping the worker it shares", async () => {
    const controlled = createControlledPool({ maxConcurrentRequestsPerWorker: 2 });
    pool = controlled.pool;
    const cancel = new AbortController();
    const cancelled = pool.execute("project-a", ["/tmp"], makeRequest("a-1"), {
      signal: cancel.signal,
    });
    const sibling = pool.execute("project-a", ["/tmp"], makeRequest("a-2"));
    const worker = latestWorker(controlled.workers, "project-a");

    const reason = new Error("caller deadline");
    cancel.abort(reason);
    assertStrictEquals(await cancelled.catch((error) => error), reason);
    assertEquals(worker.terminateCalls, 0);
    // The worker is still running the cancelled request, so it stays counted.
    assertEquals(pool.getStats().workers["project-a"]?.activeRequests, 2);

    worker.complete("a-2");
    assertEquals((await sibling).type, "result");
    worker.complete("a-1");
    for (let turn = 0; turn < 20; turn++) {
      if (pool.getStats().workers["project-a"]?.activeRequests === 0) break;
      await Promise.resolve();
    }
    assertEquals(pool.getStats().workers["project-a"]?.activeRequests, 0);
  });

  it("admits a project's own API call while its data requests fill their in-flight bound", async () => {
    const controlled = createControlledPool(
      {
        maxConcurrentRequestsPerWorker: 8,
        maxActiveRequestsPerProject: 2,
        maxQueuedRequestsPerProject: 2,
      },
      {},
      { resolveCpuBudget: () => ({ cpus: 1, source: "cgroup_v2" }) },
    );
    pool = controlled.pool;
    const project = { projectKey: "project-a" };
    const data = ["d-1", "d-2"].map((id) =>
      pool!.execute("data-a", ["/tmp"], makeDataRequest(id), project)
    );
    // Each page data function calls the project's own API.
    const api = pool.execute("api-a", ["/tmp"], makeRequest("api-1"), project);
    const apiWorker = latestWorker(controlled.workers, "api-a");
    assertEquals(apiWorker.requests.map((request) => request.id), ["api-1"]);

    apiWorker.complete("api-1");
    assertEquals((await api).type, "result");
    const dataWorker = latestWorker(controlled.workers, "data-a");
    dataWorker.complete("d-1");
    dataWorker.complete("d-2");
    await Promise.all(data);
  });

  it("keeps bounding a released request's wall time until its worker settles it", async () => {
    const controlled = createControlledPool({
      maxConcurrentRequestsPerWorker: 2,
      requestWallTimeMs: 30,
    });
    pool = controlled.pool;
    const cancel = new AbortController();
    const released = pool.execute("project-a", ["/tmp"], makeRequest("a-1"), {
      signal: cancel.signal,
    });
    const sibling = pool.execute("project-a", ["/tmp"], makeRequest("a-2"));
    const worker = latestWorker(controlled.workers, "project-a");
    cancel.abort(new Error("caller deadline"));
    await released.catch(() => {});
    worker.complete("a-2");
    assertEquals((await sibling).type, "result");
    assertEquals(worker.terminateCalls, 0);

    // The released request is still running on the worker past its budget.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assertEquals(worker.terminateCalls, 1);
  });

  it("runs page renders at once on one worker, up to its limit", async () => {
    const controlled = createControlledPool({
      maxConcurrentRequestsPerWorker: 2,
      maxQueuedRequestsPerProject: 1,
    });
    pool = controlled.pool;
    const ids = ["r-1", "r-2", "r-3"];
    const renders = ids.map((id) =>
      pool!.execute("render-a", ["/tmp"], makeSSRRequest(id, { delivery: "string" }))
    );
    await settleTurns();
    const worker = latestWorker(controlled.workers, "render-a");
    assertEquals(worker.requests.map(({ id }) => id), ["r-1", "r-2"]);
    worker.complete("r-2");
    await renders[1];
    await settleTurns();
    assertEquals(worker.requests.map(({ id }) => id), ids);
    worker.complete("r-1");
    worker.complete("r-3");
    await Promise.all(renders);
    assertEquals(controlled.workers.size, 1);
  });

  it("keeps other page renders running after one module fails or is cancelled", async () => {
    const controlled = createControlledPool({ maxConcurrentRequestsPerWorker: 8 });
    pool = controlled.pool;
    const cancel = new AbortController();
    const render = (id: string, signal?: AbortSignal) =>
      pool!.execute("render-a", ["/tmp"], makeSSRRequest(id, { delivery: "string" }), { signal });
    const broken = render("broken");
    const cancelled = render("cancelled", cancel.signal);
    const healthy = render("healthy");
    await settleTurns();
    const worker = latestWorker(controlled.workers, "render-a");
    worker.failModule("broken");
    assertEquals((await broken).type, "error");
    cancel.abort(new Error("visitor left"));
    await assertRejects(() => cancelled, Error, "visitor left");
    assertEquals(worker.terminateCalls, 0);
    worker.complete("healthy");
    await healthy;
    assertEquals(worker.terminateCalls, 0);
    // The failed import goes with the worker once nothing runs on it.
    worker.complete("cancelled");
    await settleTurns();
    assertEquals(worker.terminateCalls, 1);
  });

  describe("a worker close to its request limit", () => {
    const KINDS = {
      api: makeRequest,
      data: makeDataRequest,
      render: (id: string) => makeSSRRequest(id, { delivery: "string" }),
    };

    /** A pool whose only worker has answered 18 of its 20 requests and runs "r19". */
    type Finish = (id: string, running: Promise<unknown>, answer?: WorkerResponse) => Promise<void>;

    async function nearLimit(
      kind: keyof typeof KINDS,
      config: Parameters<typeof createControlledPool>[0] = {},
      behavior: ControlledWorkerBehavior = {},
      before?: (
        created: WorkerPool,
        finish: Finish,
        all: () => ControlledWorker[],
      ) => Promise<void>,
    ) {
      const { pool: created, workers } = createControlledPool({
        maxRequestsPerWorker: 20,
        maxConcurrentRequestsPerWorker: 8,
        maxPoolSize: 5,
        maxWorkersPerProject: 4,
        maxWorkerThreadsPerProject: 1,
        ...config,
      }, behavior);
      await pool?.shutdown();
      pool = created;
      const run = (id: string) =>
        created.execute("scope-a", ["/tmp"], KINDS[kind](id), { projectKey: "project-a" });
      const all = () => [...workers.values()].flat();
      const workerOf = (id: string) =>
        all().findIndex(({ requests }) => requests.some((request) => request.id === id));
      const finish: Finish = async (id, running, answer) => {
        all()[workerOf(id)]!.complete(id, answer);
        await running;
        await settleTurns();
      };
      await before?.(created, finish, all);
      for (let number = 1; number <= 18; number++) {
        await finish(`r${number}`, run(`r${number}`));
      }
      const long = run("r19");
      await settleTurns();
      return { run, all, workerOf, finish, long };
    }

    for (const kind of ["api", "data", "render"] as const) {
      it(`hands ${kind} requests to a successor once that has answered`, async () => {
        const { run, all, workerOf, finish, long } = await nearLimit(kind);
        const first = run("first");
        const meanwhile = run("meanwhile");
        await settleTurns();
        assertEquals([workerOf("first"), workerOf("meanwhile")], [1, 0]);
        await finish("first", first);
        const later = ["a", "b", "c"].map((id) => [id, run(id)] as const);
        await settleTurns();
        assertEquals(later.map(([id]) => workerOf(id)), [1, 1, 1]);
        await finish("meanwhile", meanwhile);
        assertEquals(all()[0]!.terminateCalls, 0);
        await finish("r19", long);
        assertEquals(all()[0]!.terminateCalls, 1);
        for (const [id, running] of later) await finish(id, running);
        // The successor gets one of its own, under the key that is free again.
        for (let number = 1; number <= 15; number++) await finish(`n${number}`, run(`n${number}`));
        const next = run("next");
        await settleTurns();
        const ran = all()[workerOf("next")]!.requests.map(({ id }) => id);
        assertEquals([ran, all().length], [["next"], 3]);
        await finish("next", next);
        assertEquals(pool!.getStats().poolSize, 1);
      });
    }

    it("hands over a tenth past the limit while the successor's first request runs", async () => {
      const { run, workerOf, finish, long } = await nearLimit("api");
      const first = run("first");
      const last = ["r20", "r21", "r22"].map((id) => [id, run(id)] as const);
      const next = run("next");
      await settleTurns();
      assertEquals([workerOf("first"), workerOf("next")], [1, 1]);
      assertEquals(last.map(([id]) => workerOf(id)), [0, 0, 0]);
      await finish("r19", long);
      for (const [id, running] of last) await finish(id, running);
      await finish("first", first);
      await finish("next", next);
      assertEquals(pool!.getStats().poolSize, 1);
    });

    it("serves on when the successor does not start or fails its first request", async () => {
      const sick = await nearLimit("api", {}, { healthy: Promise.resolve(false) });
      assertEquals([sick.all().length, sick.all()[1]!.terminateCalls], [2, 1]);
      const twentieth = sick.run("r20");
      await settleTurns();
      assertEquals([sick.workerOf("r20"), sick.all().length], [0, 2]);
      await sick.finish("r20", twentieth);
      await sick.finish("r19", sick.long);

      const broken = await nearLimit("api");
      const first = broken.run("first");
      broken.all()[1]!.failModule("first");
      await first;
      await settleTurns();
      const other = broken.run("r20");
      await settleTurns();
      assertEquals([broken.workerOf("r20"), broken.all().length], [0, 2]);
      await broken.finish("r20", other);
      await broken.finish("r19", broken.long);
    });

    it("gives a successor as long to start as a request may take", async () => {
      const { all, finish, long } = await nearLimit("api", { requestTimeoutMs: 20_000 });
      assertEquals(all()[1]!.healthCheckTimeoutMs, 20_000);
      await finish("r19", long);
    });

    it("tries a failed successor again while the old worker serves", async () => {
      using time = new FakeTime();
      const behavior: ControlledWorkerBehavior = { healthy: Promise.resolve(false) };
      const { run, all, workerOf, finish, long } = await nearLimit("api", {}, behavior);
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [0, 1]);
      delete behavior.healthy;
      const served = [];
      for (const [pause, id] of [[0, "r20"], [1_999, "r21"], [1, "r22"]] as const) {
        await time.tickAsync(pause);
        served.push([id, run(id)] as const);
        await settleTurns();
        assertEquals([workerOf(id), all().length], [0, id === "r22" ? 3 : 2]);
      }
      const first = run("first");
      await settleTurns();
      assertEquals(workerOf("first"), 2);
      await finish("first", first);
      await finish("next", run("next"));
      for (const [id, running] of served) await finish(id, running);
      await finish("r19", long);
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [1, 1, 0]);
    });

    it("starts no other successor after one failed with a visitor's request", async () => {
      using time = new FakeTime();
      const { run, all, workerOf, finish, long } = await nearLimit("api", {
        requestTimeoutMs: 50_000,
      });
      const first = run("first");
      all()[1]!.failModule("first");
      assertEquals((await first).type, "error");
      await settleTurns();
      const served = [];
      for (const id of ["r20", "r21", "r22"]) {
        await time.tickAsync(4_000);
        served.push([id, run(id)] as const);
        await settleTurns();
        assertEquals([workerOf(id), all().length], [0, 2]);
      }
      for (const [id, running] of served) await finish(id, running);
      await finish("r19", long);
    });

    it("gives up after three successors and serves until a tenth past its age", async () => {
      using time = new FakeTime();
      const { run, all, workerOf, finish, long } = await nearLimit("api", {
        maxRequestsPerWorker: 1_000,
        maxWorkerAgeMs: 100_000,
        requestTimeoutMs: 500_000,
        healthCheckIntervalMs: 500_000,
      }, { healthy: Promise.resolve(false) });
      const started: number[] = [];
      for (const [index, pause] of [90_000, 1_999, 1, 3_999, 1, 8_000, 5_999].entries()) {
        await time.tickAsync(pause);
        const id = `old${index}`;
        const running = run(id);
        await settleTurns();
        assertEquals(workerOf(id), 0);
        await finish(id, running);
        started.push(all().length - 1);
      }
      assertEquals(started, [1, 1, 2, 2, 3, 3, 3]);
      await finish("r19", long);
      await time.tickAsync(1);
      const next = run("next");
      await settleTurns();
      assertEquals([workerOf("next") > 0, all().length, all()[0]!.terminateCalls], [true, 5, 1]);
      await finish("next", next);
    });

    it("hands over a tenth past the limit while the successor still starts", async () => {
      const { run, all, workerOf, finish, long } = await nearLimit("api", {}, {
        healthy: new Promise(() => {}),
      });
      const last = ["r20", "r21", "r22"].map((id) => [id, run(id)] as const);
      const next = run("next");
      await settleTurns();
      assertEquals([workerOf("r22"), workerOf("next"), all().length], [0, 1, 2]);
      await finish("r19", long);
      for (const [id, running] of last) await finish(id, running);
      await finish("next", next);
    });

    it("starts another worker when the successor is gone before the old one ends", async () => {
      const { run, all, workerOf, finish, long } = await nearLimit("data");
      await finish("first", run("first"));
      const cancel = new AbortController();
      const cancelled = pool!.execute("scope-a", ["/tmp"], makeDataRequest("cancelled"), {
        projectKey: "project-a",
        signal: cancel.signal,
      });
      await settleTurns();
      cancel.abort(new Error("visitor left"));
      await assertRejects(() => cancelled, Error, "visitor left");
      await settleTurns();
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [0, 1]);
      const next = run("next");
      await settleTurns();
      assertEquals([workerOf("next") > 0, all().length], [true, 3]);
      await finish("next", next);
      await finish("r19", long);
    });

    it("hands over when the old worker is full of modules, without waiting for it", async () => {
      const { run, all, workerOf, finish, long } = await nearLimit("api", {
        maxRequestsPerWorker: 25,
      }, {
        healthy: new Promise(() => {}),
      });
      for (const id of ["r20", "r21", "r22"]) await finish(id, run(id));
      const full = run("full");
      await settleTurns();
      assertEquals(workerOf("full"), 0);
      all()[0]!.reachPreparedModuleCapacity("full");
      await settleTurns();
      const next = run("next");
      await settleTurns();
      const repeated = all()[1]!.requests.map(({ id }) => id);
      assertEquals(repeated.toSorted(), ["full", "next"]);
      all()[1]!.complete("full");
      await full;
      await finish("next", next);
      await finish("r19", long);
    });

    it("keeps a successor that took over before its health check failed", async () => {
      const healthy = Promise.withResolvers<boolean>();
      const { run, all, workerOf, finish, long } = await nearLimit("api", {}, {
        healthy: healthy.promise,
      });
      const last = ["r20", "r21", "r22"].map((id) => [id, run(id)] as const);
      const next = run("next");
      await settleTurns();
      healthy.resolve(false);
      await settleTurns();
      const later = run("later");
      await settleTurns();
      assertEquals([workerOf("next"), workerOf("later"), all().length], [1, 1, 2]);
      await finish("r19", long);
      for (const [id, running] of last) await finish(id, running);
      await finish("next", next);
      await finish("later", later);
      assertEquals(pool!.getStats().poolSize, 1);
    });

    it("does not hand over after a streamed render", async () => {
      const { run, all, workerOf, finish, long } = await nearLimit("render");
      const stream = pool!.executeStream("scope-a", ["/tmp"], makeSSRRequest("stream"));
      assertEquals(workerOf("stream"), 1);
      all()[1]!.completeStream("stream");
      await new Response(stream).arrayBuffer();
      await settleTurns();
      const first = run("first");
      const meanwhile = run("meanwhile");
      await settleTurns();
      assertEquals([workerOf("first"), workerOf("meanwhile")], [1, 0]);
      await finish("first", first);
      await finish("meanwhile", meanwhile);
      await finish("r19", long);
    });

    it("counts a worker that replaces a waiting successor as a busy thread", async () => {
      const { run, all, finish, long } = await nearLimit("api", { maxQueuedRequestsPerProject: 2 });
      const changed = pool!.execute("scope-a", ["/tmp", "/opt/other"], makeRequest("changed"), {
        projectKey: "project-a",
      });
      await settleTurns();
      assertEquals(all().filter(({ hasPendingRequests }) => hasPendingRequests).length, 1);
      await finish("r19", long);
      await settleTurns();
      await finish("changed", changed);
      await finish("after", run("after"));
    });

    it("serves on when a waiting successor crashed", async () => {
      const { run, all, workerOf, finish, long } = await nearLimit("api");
      all()[1]!.status = "crashed";
      const twentieth = run("r20");
      await settleTurns();
      assertEquals([workerOf("r20"), all().length], [0, 2]);
      await finish("r20", twentieth);
      await finish("r19", long);
    });

    it("prepares one successor at a time", async () => {
      const { run, all, workerOf, finish, long } = await nearLimit("api", {
        maxWorkersPerProject: 5,
      });
      await finish("first", run("first"));
      for (let number = 2; number <= 18; number++) await finish(`n${number}`, run(`n${number}`));
      const busy = run("n19");
      await settleTurns();
      assertEquals([workerOf("n19"), all().length], [1, 2]);
      await finish("n19", busy);
      await finish("r19", long);
    });

    it("leaves every slot to other work during a handover", async () => {
      const start = (created: WorkerPool, id: string, scope: string, projectKey: string) =>
        [
          id,
          created.execute(scope, ["/tmp"], KINDS.api(id), { projectKey }),
        ] as const;
      const { run, all, workerOf, finish, long } = await nearLimit("data", {
        maxPoolSize: 4,
        maxWorkersPerProject: 3,
        maxQueuedRequestsPerProject: 0,
        maxWorkerThreadsPerProject: 3,
      });
      const first = run("first");
      // The rest of the project's slots, then the rest of the pool's.
      const others = [
        start(pool!, "second", "scope-b", "project-a"),
        start(pool!, "third", "scope-c", "project-a"),
        start(pool!, "neighbour", "scope-d", "project-b"),
      ];
      await settleTurns();
      assertEquals([workerOf("r19"), workerOf("first"), all().length], [0, 1, 5]);
      await assertRejects(() => start(pool!, "fourth", "scope-e", "project-a")[1]);
      for (const [id, running] of others) await finish(id, running);
      await finish("first", first);
      await finish("r19", long);
    });

    it("hands over with a single slot", async () => {
      const { run, all, workerOf, finish, long } = await nearLimit("api", {
        maxPoolSize: 1,
        maxWorkersPerProject: 1,
      });
      // The waiting successor holds no slot that others could take.
      await assertRejects(
        () => pool!.execute("scope-b", ["/tmp"], makeRequest("other"), { projectKey: "project-b" }),
        WorkerPoolLimitError,
      );
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [0, 0]);
      await finish("first", run("first"));
      const later = run("later");
      await settleTurns();
      assertEquals([workerOf("later"), all().length], [1, 2]);
      await finish("later", later);
      await finish("r19", long);
      assertEquals(pool!.getStats().poolSize, 1);
    });

    it("hands over one worker for every five of the pool's size, or one", async () => {
      for (const [maxPoolSize, handovers] of [[4, 1], [5, 1], [9, 1], [10, 2]] as const) {
        const others: Array<Promise<unknown>> = [];
        const { run, all, finish, long } = await nearLimit(
          "api",
          { maxPoolSize, maxWorkersPerProject: 4 },
          {},
          async (created, finish) => {
            const run = (id: string) => created.execute("scope-b", ["/tmp"], makeRequest(id));
            for (let number = 1; number <= 18; number++) {
              await finish(`b${number}`, run(`b${number}`));
            }
            others.push(run("b19"));
            await settleTurns();
          },
        );
        assertEquals(all().length, 2 + handovers);
        if (handovers === 1) {
          // Without a successor the limit is the plain one, with no tenth on top.
          await finish("r20", run("r20"));
          await assertRejects(() => run("over"), WorkerPoolLimitError);
        }
        await finish("b19", others[0]!);
        await finish("r19", long);
      }
    });

    it("costs no other project its process near the memory total", async () => {
      const mib = 1024 * 1024;
      for (const [neighbourSize, handsOver] of [[50, true], [51, false]] as const) {
        const { all, finish, long, run } = await nearLimit(
          "api",
          { maxPoolSize: 10, runnerMemoryTotalBudgetBytes: 100 * mib },
          {},
          async (created, finish, all) => {
            await finish(
              "neighbour",
              created.execute("scope-b", ["/tmp"], makeRequest("neighbour")),
            );
            await finish(
              "own",
              created.execute("scope-a", ["/tmp"], KINDS.api("own"), {
                projectKey: "project-a",
              }),
            );
            const [neighbour, own] = all();
            neighbour!.runnerMemoryBytes = neighbourSize * mib;
            own!.runnerMemoryBytes = 20 * mib;
            sampleMemory(created);
          },
        );
        assertEquals(all().length, handsOver ? 3 : 2);
        if (handsOver) {
          // The successor grows past what was expected, and the total is passed.
          all()[2]!.runnerMemoryBytes = 60 * mib;
          sampleMemory(pool!);
        }
        assertEquals(all().map(({ terminateCalls }) => terminateCalls), all().map(() => 0));
        if (handsOver) await finish("after", run("after"));
        await finish("r19", long);
      }
    });

    it("frees the slot of an idle worker together with its unused successor", async () => {
      const { all, finish, long } = await nearLimit("api", {
        maxPoolSize: 1,
        maxWorkersPerProject: 1,
      });
      await finish("r19", long);
      await finish(
        "neighbour",
        pool!.execute("scope-b", ["/tmp"], makeRequest("neighbour"), { projectKey: "project-b" }),
      );
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [1, 1, 0]);
      assertEquals(pool!.getStats().poolSize, 1);
    });

    it("counts one slot for a handover when it ranks projects", async () => {
      const start = (id: string, scope: string, projectKey: string) =>
        pool!.execute(scope, ["/tmp"], KINDS.api(id), { projectKey });
      const { all, workerOf, finish, long } = await nearLimit(
        "api",
        { maxPoolSize: 2, maxWorkersPerProject: 2 },
        {},
        (created, finish) =>
          finish("oldest", created.execute("scope-b", ["/tmp"], makeRequest("oldest"))),
      );
      await finish("r19", long);
      // Both projects hold one slot, so the worker used longest ago goes.
      await finish("other", start("other", "scope-c", "project-c"));
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [1, 0, 0, 0]);

      const queued = await nearLimit("api", {
        maxPoolSize: 3,
        maxWorkersPerProject: 2,
        maxQueuedRequestsPerProject: 2,
        maxWorkerThreadsPerProject: 2,
      });
      const busy = start("busy", "scope-b", "project-b");
      const last = start("last", "scope-c", "project-c");
      const waiting = [
        start("waiting-a", "scope-d", "project-a"),
        start("waiting-b", "scope-e", "project-b"),
      ];
      await settleTurns();
      await queued.finish("last", last);
      assertEquals([queued.workerOf("waiting-a") > 0, queued.workerOf("waiting-b")], [true, -1]);
      await queued.finish("waiting-a", waiting[0]!);
      await queued.finish("waiting-b", waiting[1]!);
      await queued.finish("busy", busy);
      await queued.finish("r19", queued.long);
      assertEquals(workerOf("other"), 3);
    });

    it("keeps an idle worker whose successor runs a request", async () => {
      const { run, all, finish, long } = await nearLimit("api", {
        maxPoolSize: 1,
        maxWorkersPerProject: 1,
      });
      const first = run("first");
      await finish("r19", long);
      await assertRejects(
        () => pool!.execute("scope-b", ["/tmp"], makeRequest("other"), { projectKey: "project-b" }),
        WorkerPoolLimitError,
      );
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [0, 0]);
      await finish("first", first);
    });

    it("treats a successor like any worker once the old one is gone", async () => {
      const starting = await nearLimit("api", { maxPoolSize: 1, maxWorkersPerProject: 1 }, {
        healthy: new Promise(() => {}),
      });
      const other = (id: string) =>
        pool!.execute("scope-b", ["/tmp"], makeRequest(id), { projectKey: "project-b" });
      starting.all()[0]!.becomeTerminal("crashed");
      await assertRejects(() => starting.long);
      await starting.finish("other", other("other"));
      // Its unanswered ping doesn't keep it beside the worker that has its slot.
      assertEquals(starting.all().slice(1).map((worker) => worker.terminateCalls), [1, 0]);

      const { run, all, finish, long } = await nearLimit("api", { maxPoolSize: 10 });
      const first = run("first");
      all()[0]!.becomeTerminal("crashed");
      await assertRejects(() => long);
      // It runs a request, so it is the project's one busy thread.
      await assertRejects(
        () => pool!.execute("scope-c", ["/tmp"], KINDS.api("second"), { projectKey: "project-a" }),
        WorkerPoolLimitError,
      );
      await finish("first", first);
    });

    it("frees the slot of an idle worker while its successor still starts", async () => {
      const { all, finish, long } = await nearLimit("api", {
        maxPoolSize: 1,
        maxWorkersPerProject: 1,
      }, { healthy: new Promise(() => {}) });
      await finish("r19", long);
      await finish(
        "other",
        pool!.execute("scope-b", ["/tmp"], makeRequest("other"), { projectKey: "project-b" }),
      );
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [1, 1, 0]);
    });

    it("hands over a worker that is no part of the runners' memory total", async () => {
      const { all, finish, long } = await nearLimit("api", { runnerMemoryTotalBudgetBytes: 1 });
      assertEquals(all().length, 2);
      await finish("r19", long);
    });

    it("stops both workers when their scope is evicted", async () => {
      const { all, finish, long } = await nearLimit("api");
      pool!.evictWorkerScope("scope-a");
      await finish("r19", long);
      assertEquals(all().map(({ terminateCalls }) => terminateCalls), [1, 1]);
      assertEquals(pool!.getStats().poolSize, 0);
    });
  });

  it("stops a worker once only cancelled page renders are left on it", async () => {
    const controlled = createControlledPool({
      maxConcurrentRequestsPerWorker: 8,
      streamCancelGraceMs: 20,
    });
    pool = controlled.pool;
    const cancel = new AbortController();
    const render = (id: string, signal?: AbortSignal) =>
      pool!.execute("render-a", ["/tmp"], makeSSRRequest(id, { delivery: "string" }), { signal });
    const stuck = ["stuck-1", "stuck-2"].map((id) => render(id, cancel.signal));
    const healthy = render("healthy");
    await settleTurns();
    const worker = latestWorker(controlled.workers, "render-a");
    cancel.abort(new Error("render timed out"));
    for (const call of stuck) await assertRejects(() => call, Error, "render timed out");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const joined = render("joined");
    await settleTurns();
    assertEquals([worker.terminateCalls, worker.requests.length], [0, 4]);
    worker.complete("healthy");
    await healthy;
    worker.complete("joined");
    await joined;
    await settleTurns();
    assertEquals(worker.terminateCalls, 1);
    assertEquals(pool.getStats().poolSize, 0);
  });

  it("removes a retired successor when its streamed render ends", async () => {
    const controlled = createControlledPool({
      maxConcurrentRequestsPerWorker: 8,
      maxWorkersPerProject: 2,
      maxWorkerThreadsPerProject: 2,
    });
    pool = controlled.pool;
    const render = (id: string) =>
      pool!.execute("render-a", ["/tmp"], makeSSRRequest(id, { delivery: "string" }));
    const broken = render("broken");
    const running = render("running");
    await settleTurns();
    const first = latestWorker(controlled.workers, "render-a");
    first.failModule("broken");
    await broken;
    const stream = pool.executeStream("render-a", ["/tmp"], makeSSRRequest("stream-1"));
    assertEquals(pool.getStats().poolSize, 2);
    pool.evictWorker("render-a");
    const successor = [...controlled.workers.values()].flat().find((worker) =>
      worker.requests.some(({ id }) => id === "stream-1")
    );
    assertExists(successor);
    successor.completeStream("stream-1");
    await new Response(stream).arrayBuffer();
    await settleTurns();
    assertEquals(pool.getStats().poolSize, 1);
    first.complete("running");
    await running;
    await settleTurns();
    assertEquals(pool.getStats().poolSize, 0);
  });

  it("gives a streamed page render a worker of its own", async () => {
    const controlled = createControlledPool({
      maxConcurrentRequestsPerWorker: 8,
      maxQueuedRequestsPerProject: 1,
    });
    pool = controlled.pool;
    const text = (id: string) => makeSSRRequest(id, { delivery: "string" });
    const first = pool.execute("render-a", ["/tmp"], text("text-1"));
    await settleTurns();
    const worker = latestWorker(controlled.workers, "render-a");
    const refused = () => pool!.executeStream("render-a", ["/tmp"], makeSSRRequest("stream"));
    assertThrows(refused, VeryfrontError, "active request capacity reached (1/1)");
    worker.complete("text-1");
    await first;

    const stream = pool.executeStream("render-a", ["/tmp"], makeSSRRequest("stream-1"));
    const waiting = pool.execute("render-a", ["/tmp"], text("text-2"));
    await settleTurns();
    assertEquals(worker.requests.map(({ id }) => id), ["text-1", "stream-1"]);
    worker.completeStream("stream-1");
    await new Response(stream).arrayBuffer();
    await settleTurns();
    worker.complete("text-2");
    await waiting;
  });

  it("admits the project running the fewest requests first when several are queued", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 4,
      maxWorkersPerProject: 4,
      maxQueuedRequestsPerProject: 4,
    });
    pool = controlled.pool;
    const [a1, a2, a3] = await Promise.all(
      ["g1", "g2", "g3"].map((g) => generationKey("project-a", g)),
    ) as [string, string, string];
    const [b1, b2, b3] = await Promise.all(
      ["g1", "g2", "g3"].map((g) => generationKey("project-b", g)),
    ) as [string, string, string];

    const runningA = [
      pool.execute(a1, ["/tmp"], makeRequest("a-1")),
      pool.execute(a2, ["/tmp"], makeRequest("a-2")),
    ];
    const runningB = [
      pool.execute(b1, ["/var"], makeRequest("b-1", undefined, "/var/module.ts")),
      pool.execute(b2, ["/var"], makeRequest("b-2", undefined, "/var/module.ts")),
    ];
    // The pool is full of running work; A's request queues before B's.
    const queuedA = pool.execute(a3, ["/tmp"], makeRequest("a-3"));
    const queuedB = pool.execute(b3, ["/var"], makeRequest("b-3", undefined, "/var/module.ts"));
    assertEquals(pool.getMetrics().queuedRequests, 2);

    // B finishes one request: both projects hold two slots, but A runs two
    // requests and B one, so B's waiter is admitted before A's older one.
    latestWorker(controlled.workers, b1).complete("b-1");
    await item(runningB, 0);
    await waitForWorkerGeneration(controlled.workers, b3, 1);
    assertEquals(controlled.workers.get(a3), undefined);

    latestWorker(controlled.workers, b3).complete("b-3");
    assertEquals((await queuedB).type, "result");
    latestWorker(controlled.workers, a1).complete("a-1");
    await item(runningA, 0);
    await waitForWorkerGeneration(controlled.workers, a3, 1);
    latestWorker(controlled.workers, a3).complete("a-3");
    assertEquals((await queuedA).type, "result");
    latestWorker(controlled.workers, a2).complete("a-2");
    latestWorker(controlled.workers, b2).complete("b-2");
    await Promise.all([item(runningA, 1), item(runningB, 1)]);
  });

  it("admits a queued request when a health check releases the only slot", async () => {
    const controlled = createControlledPool({
      maxPoolSize: 1,
      maxQueuedRequestsPerProject: 1,
      queueTimeoutMs: 1_000,
    });
    pool = controlled.pool;
    pool.getOrCreateWorker("project-a", ["/tmp"]);
    const workerA = latestWorker(controlled.workers, "project-a");
    const ping = deferred<boolean>();
    workerA.healthCheckResult = ping.promise;
    const health = runHealthCheck(pool);

    const queued = pool.execute(
      "project-b",
      ["/var"],
      makeRequest("b-1", undefined, "/var/module.ts"),
    );
    assertEquals(await settled(queued), "pending");

    ping.resolve(true);
    await health;
    await waitForWorkerGeneration(controlled.workers, "project-b", 1);
    assertEquals(workerA.terminateCalls, 1);
    latestWorker(controlled.workers, "project-b").complete("b-1");
    assertEquals((await queued).type, "result");
  });

  it("times out a queued request with the typed error", async () => {
    const controlled = createControlledPool({
      maxQueuedRequestsPerProject: 1,
      queueTimeoutMs: 20,
    });
    pool = controlled.pool;
    const active = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const error = await limitRejection(pool.execute("project-a", ["/tmp"], makeRequest("a-2")));
    assertEquals(error.reason, "queue_timeout");
    latestWorker(controlled.workers, "project-a").complete("a-1");
    await active;
    assertEquals(pool.getMetrics().queuedRequests, 0);
  });

  it("drops a cancelled queued request without running it or touching the busy worker", async () => {
    const controlled = createControlledPool({
      maxQueuedRequestsPerProject: 1,
      queueTimeoutMs: 1_000,
    });
    pool = controlled.pool;
    const active = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const cancel = new AbortController();
    const queued = pool.execute("project-a", ["/tmp"], makeRequest("a-2"), {
      signal: cancel.signal,
    });
    assertEquals(await settled(queued), "pending");

    const reason = new Error("caller deadline");
    cancel.abort(reason);
    assertStrictEquals(await queued.catch((error) => error), reason);
    assertEquals(pool.getMetrics().queuedRequests, 0);

    const worker = latestWorker(controlled.workers, "project-a");
    assertEquals(worker.terminateCalls, 0);
    worker.complete("a-1");
    assertEquals((await active).type, "result");
    assertEquals(worker.requests.map((request) => request.id), ["a-1"]);
  });

  it("terminates only the worker running a cancelled page data request", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;
    const cancel = new AbortController();
    // An API route request is stopped inside its worker instead.
    const running = pool.execute("project-a", ["/tmp"], makeDataRequest("a-1"), {
      signal: cancel.signal,
    });
    const other = pool.execute(
      "project-b",
      ["/var"],
      makeRequest("b-1", undefined, "/var/module.ts"),
    );
    const workerA = latestWorker(controlled.workers, "project-a");
    const workerB = latestWorker(controlled.workers, "project-b");

    const reason = new Error("caller deadline");
    cancel.abort(reason);

    assertStrictEquals(await running.catch((error) => error), reason);
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(workerB.terminateCalls, 0);
    workerB.complete("b-1");
    assertEquals((await other).type, "result");
  });

  it("refuses an already-cancelled request before admission", async () => {
    const controlled = createControlledPool();
    pool = controlled.pool;
    const reason = new Error("caller deadline");

    const result = await pool.execute("project-a", ["/tmp"], makeRequest("a-1"), {
      signal: AbortSignal.abort(reason),
    }).catch((error) => error);

    assertStrictEquals(result, reason);
    assertEquals(controlled.workers.get("project-a"), undefined);
  });

  it("replaces only the runaway project's worker after its wall-time budget", async () => {
    const controlled = createControlledPool({ requestWallTimeMs: 30 });
    pool = controlled.pool;

    const runaway = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const steady = pool.execute(
      "project-b",
      ["/var"],
      makeRequest("b-1", undefined, "/var/module.ts"),
    );
    const workerA = latestWorker(controlled.workers, "project-a");
    const workerB = latestWorker(controlled.workers, "project-b");
    workerB.complete("b-1");
    assertEquals((await steady).type, "result");

    const error = await limitRejection(runaway);
    assertEquals(error.reason, "wall_time_budget");
    assertEquals(error.slug, "project-execution-limit-exceeded");
    assertEquals(error.status, 504);
    assertEquals(error.title, "Project code exceeded its execution limit");
    assertEquals(error.budgetOutcome, "overran");
    assertEquals(error.retryAfterSeconds, undefined);
    assertEquals(
      error.detail,
      "Request exceeded its 30ms wall-time budget; the worker was replaced",
    );
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(workerB.terminateCalls, 0);

    const next = pool.execute("project-a", ["/tmp"], makeRequest("a-2"));
    assertEquals(controlled.workers.get("project-a")?.length, 2);
    latestWorker(controlled.workers, "project-a").complete("a-2");
    assertEquals((await next).type, "result");
  });

  it("answers a request that shared the overrunning request's worker with a retryable restart", async () => {
    const controlled = createControlledPool({
      requestWallTimeMs: 60,
      maxConcurrentRequestsPerWorker: 2,
    });
    pool = controlled.pool;

    const runaway = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    runaway.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 25));
    // Admitted later on the same worker, so its own budget has time left.
    const colocated = pool.execute("project-a", ["/tmp"], makeRequest("a-2"));
    colocated.catch(() => {});
    assertEquals(controlled.workers.get("project-a")?.length, 1);

    const overran = await limitRejection(runaway);
    assertEquals(overran.slug, "project-execution-limit-exceeded");
    assertEquals(overran.status, 504);
    assertEquals(overran.retryAfterSeconds, undefined);

    const restarted = await limitRejection(colocated);
    assertEquals(restarted.reason, "wall_time_budget");
    assertEquals(restarted.slug, "project-worker-restarted");
    assertEquals(restarted.status, 503);
    assertEquals(
      restarted.title,
      "Project worker restarted after project code exceeded its execution limit",
    );
    assertEquals(restarted.budgetOutcome, "worker-restarted");
    assertEquals(restarted.retryAfterSeconds, 5);
    assertEquals(
      restarted.detail,
      "Another request of this project exceeded its 60ms wall-time budget; the worker was replaced",
    );
    assertEquals(latestWorker(controlled.workers, "project-a").terminateCalls, 1);
  });

  it("keeps admission refusals as service-overloaded", () => {
    const refusals = [
      "worker_busy",
      "project_worker_limit",
      "project_concurrency_limit",
      "project_thread_limit",
      "pool_capacity",
      "project_queue_full",
      "pool_queue_full",
      "queue_timeout",
      "shutting_down",
    ] as const;
    for (const reason of refusals) {
      // The outcome argument applies to budget breaches only.
      const error = new WorkerPoolLimitError(reason, "refused", "overran");
      assertEquals(error.slug, "service-overloaded", reason);
      assertEquals(error.status, 503, reason);
      assertEquals(error.title, "Service overloaded", reason);
      assertEquals(error.budgetOutcome, undefined, reason);
      assert(error.retryAfterSeconds !== undefined, reason);
    }
  });

  it("charges growth in the first sampling interval against a startup baseline", async () => {
    const memory = { rss: 100 * 1024 * 1024, hostHeapTotal: 50 * 1024 * 1024 };
    const controlled = createControlledPool(
      { workerMemoryBudgetBytes: 64 * 1024 * 1024, memorySampleIntervalMs: 60_000 },
      {},
      { readMemoryUsage: () => ({ ...memory }) },
    );
    pool = controlled.pool;

    const allocating = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    memory.rss += 100 * 1024 * 1024;
    // The first periodic sample must already see the growth since startup.
    sampleMemory(pool);

    const error = await limitRejection(allocating);
    assertEquals(error.reason, "memory_budget");
  });

  it("replaces a worker whose runner process is over the memory budget", async () => {
    const memory = { rss: 100 * 1024 * 1024, hostHeapTotal: 50 * 1024 * 1024 };
    const controlled = createControlledPool(
      { workerMemoryBudgetBytes: 64 * 1024 * 1024, memorySampleIntervalMs: 60_000 },
      {},
      { readMemoryUsage: () => ({ ...memory }) },
    );
    pool = controlled.pool;

    const within = pool.execute("project-b", ["/var"], makeRequest("b-1", undefined, "/var/m.ts"));
    const over = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "project-a");
    const workerB = latestWorker(controlled.workers, "project-b");
    workerA.runnerMemoryBytes = 64 * 1024 * 1024;
    workerB.runnerMemoryBytes = 10 * 1024 * 1024;
    // At the budget is within it, and the host's own memory has not grown.
    sampleMemory(pool);
    assertEquals(workerA.terminateCalls, 0);

    workerA.runnerMemoryBytes = 64 * 1024 * 1024 + 1;
    sampleMemory(pool);

    const error = await limitRejection(over);
    assertEquals(error.reason, "memory_budget");
    assertEquals(error.slug, "project-worker-restarted");
    assertEquals(error.status, 503);
    assertEquals(error.retryAfterSeconds, 5);
    assertEquals(
      error.detail,
      "Worker exceeded its 64 MiB memory budget; the worker was replaced",
    );
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(workerB.terminateCalls, 0);
    workerB.complete("b-1");
    assertEquals((await within).type, "result");
  });

  it("bounds a runner process by what it took on, not by the figure it reports", async () => {
    const memory = { rss: 100 * 1024 * 1024, hostHeapTotal: 50 * 1024 * 1024 };
    const controlled = createControlledPool(
      { workerMemoryBudgetBytes: 64 * 1024 * 1024, memorySampleIntervalMs: 60_000 },
      {},
      { readMemoryUsage: () => ({ ...memory }) },
    );
    pool = controlled.pool;

    const served = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    // A sandboxed runtime charges a runner for its own start-up cost, so a
    // fresh runner reports far more than the budget; what it has taken on since
    // it connected is what the budget bounds.
    worker.runnerMemoryBytes = 700 * 1024 * 1024;
    worker.runnerMemoryGrowthBytes = 1024 * 1024;
    sampleMemory(pool);
    assertEquals(worker.terminateCalls, 0);

    worker.runnerMemoryGrowthBytes = 64 * 1024 * 1024 + 1;
    sampleMemory(pool);

    const error = await limitRejection(served);
    assertEquals(error.reason, "memory_budget");
    assertEquals(
      error.detail,
      "Worker exceeded its 64 MiB memory budget; the worker was replaced",
    );
    assertEquals(worker.terminateCalls, 1);
  });

  it("checks runner processes on an interval of their own", async () => {
    const name = "WORKER_ISOLATION_PROCESS";
    Deno.env.set(name, "1");
    try {
      const controlled = createControlledPool({
        workerMemoryBudgetBytes: 64 * 1024 * 1024,
        memorySampleIntervalMs: 60_000,
        runnerMemorySampleIntervalMs: 5,
      });
      pool = controlled.pool;

      const over = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
      const worker = latestWorker(controlled.workers, "project-a");
      worker.runnerMemoryBytes = 64 * 1024 * 1024 + 1;

      // No sample of the host's memory is due for a minute.
      const error = await limitRejection(over);
      assertEquals(error.reason, "memory_budget");
      assertEquals(worker.terminateCalls, 1);
    } finally {
      Deno.env.delete(name);
    }
  });

  it("bounds runner processes while the host's own memory cannot be read", async () => {
    const controlled = createControlledPool(
      { workerMemoryBudgetBytes: 64 * 1024 * 1024, memorySampleIntervalMs: 60_000 },
      {},
      {
        readMemoryUsage: () => {
          throw new Error("unavailable");
        },
      },
    );
    pool = controlled.pool;

    const over = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    worker.runnerMemoryBytes = 64 * 1024 * 1024 + 1;
    sampleMemory(pool);

    assertEquals((await limitRejection(over)).reason, "memory_budget");
    assertEquals(worker.terminateCalls, 1);
  });

  it("replaces a worker whose runner process memory cannot be read", async () => {
    const controlled = createControlledPool({ memorySampleIntervalMs: 60_000 });
    pool = controlled.pool;

    const unmeasured = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    worker.runnerMemoryBytes = () => {
      throw new Error("unreadable");
    };
    sampleMemory(pool);

    const error = await limitRejection(unmeasured);
    assertEquals(error.reason, "memory_budget");
    assertEquals(worker.terminateCalls, 1);
  });

  it("replaces a runner process that uses more CPU time than its budget in one window", async () => {
    const controlled = createControlledPool({
      runnerCpuBudgetMs: 100,
      runnerCpuWindowMs: 60_000,
      memorySampleIntervalMs: 60_000,
    });
    pool = controlled.pool;

    const within = pool.execute("project-b", ["/var"], makeRequest("b-1", undefined, "/var/m.ts"));
    const over = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "project-a");
    const workerB = latestWorker(controlled.workers, "project-b");
    // A runner is charged from its first reading, not for what it used before.
    workerA.runnerCpuMs = 5_000;
    workerB.runnerCpuMs = 0;
    sampleMemory(pool);
    workerA.runnerCpuMs = 5_100;
    workerB.runnerCpuMs = 100;
    // At the budget is within it.
    sampleMemory(pool);
    assertEquals(workerA.terminateCalls, 0);

    workerA.runnerCpuMs = 5_101;
    sampleMemory(pool);

    const error = await limitRejection(over);
    assertEquals(error.reason, "cpu_budget");
    assertEquals(error.slug, "project-worker-restarted");
    assertEquals(error.status, 503);
    assertEquals(
      error.title,
      "Project worker restarted after project code exceeded its execution limit",
    );
    assertEquals(error.budgetOutcome, "worker-restarted");
    assertEquals(error.retryAfterSeconds, 5);
    assertEquals(
      error.detail,
      "Worker used more than 100 ms of CPU time within 60000 ms; the worker was replaced",
    );
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(workerB.terminateCalls, 0);
    workerB.complete("b-1");
    assertEquals((await within).type, "result");
  });

  it("stops an idle runner process over its CPU budget", async () => {
    const controlled = createControlledPool({
      runnerCpuBudgetMs: 100,
      runnerCpuWindowMs: 60_000,
      memorySampleIntervalMs: 60_000,
    });
    pool = controlled.pool;

    const done = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    worker.runnerCpuMs = 0;
    worker.complete("a-1");
    await done;
    sampleMemory(pool);
    worker.runnerCpuMs = 500;
    sampleMemory(pool);
    assertEquals(worker.terminateCalls, 1);
  });

  it("counts runner CPU time per window, not since the runner started", async () => {
    const controlled = createControlledPool({
      runnerCpuBudgetMs: 100,
      runnerCpuWindowMs: 5_000,
      memorySampleIntervalMs: 60_000,
    });
    pool = controlled.pool;

    const busy = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    const entries = (pool as unknown as {
      pool: Map<string, { cpuWindowStartedAt: number | null }>;
    }).pool;
    worker.runnerCpuMs = 0;
    sampleMemory(pool);
    for (const cpuMs of [80, 160, 240]) {
      // The window that was open has run its length.
      for (const entry of entries.values()) {
        if (entry.cpuWindowStartedAt !== null) entry.cpuWindowStartedAt -= 5_000;
      }
      worker.runnerCpuMs = cpuMs;
      sampleMemory(pool);
    }
    assertEquals(worker.terminateCalls, 0);

    // Within one window the same total is over the budget.
    worker.runnerCpuMs = 240 + 101;
    sampleMemory(pool);
    assertEquals((await limitRejection(busy)).reason, "cpu_budget");
    assertEquals(worker.terminateCalls, 1);
  });

  it("allows a late sample the budget of every window it covers", async () => {
    const controlled = createControlledPool({
      runnerCpuBudgetMs: 100,
      runnerCpuWindowMs: 5_000,
      memorySampleIntervalMs: 60_000,
    });
    pool = controlled.pool;

    const busy = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    const entries = (pool as unknown as {
      pool: Map<string, { cpuWindowStartedAt: number | null }>;
    }).pool;
    const elapse = (ms: number): void => {
      for (const entry of entries.values()) {
        if (entry.cpuWindowStartedAt !== null) entry.cpuWindowStartedAt -= ms;
      }
    };
    worker.runnerCpuMs = 0;
    sampleMemory(pool);

    // Twelve windows passed before the next sample: 50 ms in each is within
    // the budget, though the total is six times one window's budget.
    elapse(60_000);
    worker.runnerCpuMs = 600;
    sampleMemory(pool);
    assertEquals(worker.terminateCalls, 0);

    // More than the budget of every window the sample covers is not.
    elapse(60_000);
    worker.runnerCpuMs = 600 + 1_300;
    sampleMemory(pool);
    assertEquals((await limitRejection(busy)).reason, "cpu_budget");
    assertEquals(worker.terminateCalls, 1);
  });

  it("refuses a CPU window too short for the runner's reports to measure", () => {
    assertThrows(
      () => new WorkerPool({ runnerCpuBudgetMs: 100, runnerCpuWindowMs: 4_999 }),
      TypeError,
      "runnerCpuWindowMs must be at least 5000",
    );
  });

  it("sets no CPU budget on runner processes unless one is configured", async () => {
    const controlled = createControlledPool({ memorySampleIntervalMs: 60_000 });
    pool = controlled.pool;

    const busy = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    worker.runnerCpuMs = 0;
    sampleMemory(pool);
    worker.runnerCpuMs = 3_600_000;
    sampleMemory(pool);
    assertEquals(worker.terminateCalls, 0);

    worker.complete("a-1");
    assertEquals((await busy).type, "result");
  });

  it("retires idle runner processes, least recently used first, over the total budget", async () => {
    const mib = 1024 * 1024;
    const controlled = createControlledPool({
      runnerMemoryTotalBudgetBytes: 100 * mib,
      memorySampleIntervalMs: 60_000,
    });
    pool = controlled.pool;

    const first = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const workerA = latestWorker(controlled.workers, "project-a");
    workerA.complete("a-1");
    await first;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = pool.execute("project-b", ["/var"], makeRequest("b-1", undefined, "/var/m.ts"));
    const workerB = latestWorker(controlled.workers, "project-b");
    workerB.complete("b-1");
    await second;
    const busy = pool.execute("project-c", ["/opt"], makeRequest("c-1", undefined, "/opt/m.ts"));
    const workerC = latestWorker(controlled.workers, "project-c");

    workerA.runnerMemoryBytes = 40 * mib;
    workerB.runnerMemoryBytes = 40 * mib;
    workerC.runnerMemoryBytes = 20 * mib;
    // At the total is within it.
    sampleMemory(pool);
    assertEquals(workerA.terminateCalls + workerB.terminateCalls + workerC.terminateCalls, 0);

    workerC.runnerMemoryBytes = 30 * mib;
    sampleMemory(pool);
    // One retirement is enough, and it is the runner used longest ago.
    assertEquals(workerA.terminateCalls, 1);
    assertEquals(workerB.terminateCalls, 0);
    assertEquals(workerC.terminateCalls, 0);

    workerC.complete("c-1");
    assertEquals((await busy).type, "result");
  });

  it("keeps idle runners whose figures a sandboxed runtime inflates within the total budget", async () => {
    const mib = 1024 * 1024;
    const controlled = createControlledPool({
      maxPoolSize: 4,
      runnerMemoryTotalBudgetBytes: 2048 * mib,
      memorySampleIntervalMs: 60_000,
    });
    pool = controlled.pool;

    const workers: ControlledWorker[] = [];
    for (const id of ["a", "b", "c", "d"]) {
      const done = pool.execute(
        `project-${id}`,
        [`/srv/${id}`],
        makeRequest(`${id}-1`, undefined, `/srv/${id}/m.ts`),
      );
      const worker = latestWorker(controlled.workers, `project-${id}`);
      worker.complete(`${id}-1`);
      await done;
      // A fresh runner under gVisor: it reports 677 MiB, of which it has taken
      // on 77 MiB since it connected.
      worker.runnerMemoryBytes = 677 * mib;
      worker.runnerMemoryGrowthBytes = 77 * mib;
      workers.push(worker);
    }

    sampleMemory(pool);
    assertEquals(workers.map((worker) => worker.terminateCalls), [0, 0, 0, 0]);

    // What the runners took on since they connected still counts.
    for (const worker of workers) {
      worker.runnerMemoryBytes = 1100 * mib;
      worker.runnerMemoryGrowthBytes = 500 * mib;
    }
    sampleMemory(pool);
    assertEquals(workers.map((worker) => worker.terminateCalls), [1, 0, 0, 0]);
  });

  it("counts what a runner reported when it connected towards the total budget", async () => {
    const mib = 1024 * 1024;
    const controlled = createControlledPool({
      runnerMemoryTotalBudgetBytes: 300 * mib,
      memorySampleIntervalMs: 60_000,
    });
    pool = controlled.pool;

    const workers: ControlledWorker[] = [];
    for (const id of ["a", "b", "c"]) {
      const done = pool.execute(
        `project-${id}`,
        [`/srv/${id}`],
        makeRequest(`${id}-1`, undefined, `/srv/${id}/m.ts`),
      );
      const worker = latestWorker(controlled.workers, `project-${id}`);
      worker.complete(`${id}-1`);
      await done;
      // A fresh runner under runc: it reports 123 MiB, 49 MiB of it from
      // before it connected. The host handed out all of it.
      worker.runnerMemoryBytes = 123 * mib;
      worker.runnerMemoryGrowthBytes = 74 * mib;
      workers.push(worker);
    }

    sampleMemory(pool);
    assertEquals(workers.map((worker) => worker.terminateCalls), [1, 0, 0]);
  });

  it("never stops a busy runner process for the total budget", async () => {
    const mib = 1024 * 1024;
    const controlled = createControlledPool({
      runnerMemoryTotalBudgetBytes: 10 * mib,
      memorySampleIntervalMs: 60_000,
    });
    pool = controlled.pool;

    const busy = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    worker.runnerMemoryBytes = 50 * mib;
    sampleMemory(pool);
    assertEquals(worker.terminateCalls, 0);

    worker.complete("a-1");
    assertEquals((await busy).type, "result");
  });

  it("sets no total over runner processes unless one is configured", async () => {
    const mib = 1024 * 1024;
    const controlled = createControlledPool({ memorySampleIntervalMs: 60_000 });
    pool = controlled.pool;

    const done = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    const worker = latestWorker(controlled.workers, "project-a");
    worker.complete("a-1");
    await done;
    worker.runnerMemoryBytes = 400 * mib;
    sampleMemory(pool);
    assertEquals(worker.terminateCalls, 0);
  });

  it("stops a stalled stream with the pool budget before the worker's own timeout", async () => {
    const controlled = createControlledPool(
      { requestTimeoutMs: 40, requestWallTimeMs: 40 },
      { streamTimeout: true },
    );
    pool = controlled.pool;

    const stream = pool.executeStream("project-a", ["/tmp"], makeSSRRequest("stream-a"));
    const error = await limitRejection(new Response(stream).arrayBuffer());
    assertEquals(error.reason, "wall_time_budget");
    assertEquals(error.slug, "project-execution-limit-exceeded");
    assertEquals(error.status, 504);
    assertEquals(error.retryAfterSeconds, undefined);
    const worker = latestWorker(controlled.workers, "project-a");
    assertEquals(worker.terminateCalls, 1);
    for (const timer of worker.streamTimers) clearTimeout(timer);
  });

  it("charges memory growth to the busy worker and never to an idle one", async () => {
    const memory = { rss: 100 * 1024 * 1024, hostHeapTotal: 50 * 1024 * 1024 };
    const controlled = createControlledPool(
      { workerMemoryBudgetBytes: 64 * 1024 * 1024, memorySampleIntervalMs: 60_000 },
      {},
      { readMemoryUsage: () => ({ ...memory }) },
    );
    pool = controlled.pool;

    const idle = pool.execute(
      "project-b",
      ["/var"],
      makeRequest("b-1", undefined, "/var/module.ts"),
    );
    latestWorker(controlled.workers, "project-b").complete("b-1");
    await idle;
    sampleMemory(pool);

    const allocating = pool.execute("project-a", ["/tmp"], makeRequest("a-1"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Host isolate growth is excluded; the remaining 80 MiB is A's.
    memory.rss += 100 * 1024 * 1024;
    memory.hostHeapTotal += 20 * 1024 * 1024;
    sampleMemory(pool);

    const error = await limitRejection(allocating);
    assertEquals(error.reason, "memory_budget");
    assertEquals(latestWorker(controlled.workers, "project-a").terminateCalls, 1);
    assertEquals(latestWorker(controlled.workers, "project-b").terminateCalls, 0);
    assertEquals(pool.getStats().workers["project-b"]?.activeRequests, 0);
  });

  it("validates per-project limit options", () => {
    assertThrows(
      () => new WorkerPool({ maxPoolSize: 2, maxWorkersPerProject: 3 }),
      TypeError,
      "maxWorkersPerProject",
    );
    assertThrows(
      () => new WorkerPool({ maxQueuedRequestsPerProject: -1 }),
      TypeError,
      "maxQueuedRequestsPerProject",
    );
    assertThrows(
      () => new WorkerPool({ requestWallTimeMs: 0 }),
      TypeError,
      "requestWallTimeMs",
    );
  });
});

testSuite("WorkerPool - log context", () => {
  let entries: LogEntry[] = [];

  beforeEach(() => {
    entries = [];
    setEnv("LOG_LEVEL", "DEBUG");
    __resetLoggerConfigForTests();
    __registerLogRecordEmitter((entry) => entries.push(entry));
  });

  afterEach(() => {
    deleteEnv("LOG_LEVEL");
    __resetLoggerConfigForTests();
    __resetLogRecordEmitterForTests();
  });

  function inRequestOf<T>(project: string, run: () => T): T {
    return runWithRequestContext({
      logger: serverLogger.child({ project_id: project }),
      requestId: `request-${project}`,
      projectId: project,
    }, run);
  }

  /** The project each line with this message belongs to. */
  function projectsOf(message: string): (string | undefined)[] {
    return entries.filter((entry) => entry.message === message).map((entry) => entry.project_id);
  }

  it("keeps aggregate lifecycle messages outside the initiating project", async () => {
    const { pool } = inRequestOf("alpha", () => createControlledPool());
    await inRequestOf("beta", () => pool.shutdown());
    assertEquals(projectsOf("Worker pool sized"), [undefined]);
    assertEquals(projectsOf("Worker pool shut down"), [undefined]);
  });

  it("logs a worker's checks and end under the project it was started for", async () => {
    const { pool, workers } = inRequestOf("alpha", () => createControlledPool());
    inRequestOf("alpha", () => pool.getOrCreateWorker("worker-alpha", []));
    inRequestOf("beta", () => pool.getOrCreateWorker("worker-beta", []));
    latestWorker(workers, "worker-beta").healthCheckResult = false;

    await inRequestOf("alpha", () => runHealthCheck(pool));
    await inRequestOf("alpha", () => pool.shutdown());

    assertEquals(projectsOf("Worker failed health check"), ["beta"]);
    assertEquals(projectsOf("Worker retirement requested"), ["beta"]);
    assertEquals(projectsOf("Worker retired"), ["beta"]);
  });

  it("names the handover as the reason a worker near its limit ends", async () => {
    const { pool, workers } = createControlledPool({
      maxRequestsPerWorker: 20,
      maxConcurrentRequestsPerWorker: 8,
      maxPoolSize: 4,
      maxWorkersPerProject: 4,
    });
    const all = () => [...workers.values()].flat();
    const run = (id: string) =>
      pool.execute("scope-a", ["/tmp"], makeRequest(id), { projectKey: "project-a" });
    const finish = async (id: string, running: Promise<unknown>) => {
      all().find(({ requests }) => requests.some((request) => request.id === id))!.complete(id);
      await running;
      await settleTurns();
    };
    try {
      for (let number = 1; number <= 18; number++) await finish(`r${number}`, run(`r${number}`));
      const long = run("long");
      await settleTurns();
      await finish("first", run("first"));
      await finish("long", long);
      const reasons = entries.filter(({ message }) => message === "Worker retired")
        .map(({ context }) => context?.reason);
      assertEquals(reasons, ["handed_over"]);
    } finally {
      await pool.shutdown();
    }
  });

  it("admits a waiting request in its own context", async () => {
    const { pool, workers } = createControlledPool({
      maxPoolSize: 1,
      maxQueuedRequestsPerProject: 1,
    });
    const alpha = inRequestOf(
      "alpha",
      () => pool.execute("worker-alpha", ["/tmp"], makeRequest("alpha-1"), { projectKey: "alpha" }),
    );
    const beta = inRequestOf(
      "beta",
      () => pool.execute("worker-beta", ["/tmp"], makeRequest("beta-1"), { projectKey: "beta" }),
    );
    assertEquals(workers.has("worker-beta"), false);

    inRequestOf("alpha", () => latestWorker(workers, "worker-alpha").complete("alpha-1"));
    await alpha;
    await waitForWorkerGeneration(workers, "worker-beta", 1);
    await Promise.resolve();
    latestWorker(workers, "worker-beta").complete("beta-1");
    await beta;
    await pool.shutdown();

    assertEquals(projectsOf("Worker created"), ["alpha", "beta"]);
  });

  it("logs a cancelled request and an unreadable runner under their own project", async () => {
    const { pool, workers } = createControlledPool({ memorySampleIntervalMs: 60_000 });
    const cancel = new AbortController();
    const cancelled = inRequestOf(
      "alpha",
      () =>
        pool.execute("worker-alpha", ["/tmp"], makeDataRequest("alpha-1"), {
          projectKey: "alpha",
          signal: cancel.signal,
        }),
    );
    const unmeasured = inRequestOf(
      "alpha",
      () => pool.execute("worker-other", ["/tmp"], makeRequest("alpha-2"), { projectKey: "alpha" }),
    );
    latestWorker(workers, "worker-other").runnerMemoryBytes = () => {
      throw new Error("unreadable");
    };

    inRequestOf("beta", () => {
      cancel.abort();
      sampleMemory(pool);
    });
    await assertRejects(() => cancelled);
    await assertRejects(() => unmeasured);
    await pool.shutdown();

    assertEquals(projectsOf("Worker terminated because its request was cancelled"), ["alpha"]);
    const unreadable = projectsOf("Runner memory statistics unavailable for worker guard");
    assertEquals([...new Set(unreadable)], ["alpha"]);
  });

  it("runs its timers outside every request", async () => {
    using time = new FakeTime();
    const contexts: Record<string, unknown[]> = { memory: [], health: [] };
    const health = Promise.withResolvers<void>();
    const memory = Promise.withResolvers<void>();
    const { pool } = inRequestOf("alpha", () => {
      const controlled = createControlledPool(
        { memorySampleIntervalMs: 5, healthCheckIntervalMs: 5 },
        {},
        {
          readMemoryUsage: () => {
            // The first sample is the baseline of the request that creates the pool.
            if (contexts.memory!.push(getRequestContext()?.projectId) === 2) memory.resolve();
            throw new Error("unavailable");
          },
          getHeapUsedPercent: () => {
            contexts.health!.push(getRequestContext()?.projectId);
            health.resolve();
            return 0;
          },
        },
      );
      controlled.pool.getOrCreateWorker("worker-alpha", []);
      return controlled;
    });
    try {
      await time.tickAsync(10);
      await Promise.all([health.promise, memory.promise]);
    } finally {
      await pool.shutdown();
    }

    assertEquals(contexts.memory!.slice(0, 2), ["alpha", undefined]);
    assertEquals(contexts.health![0], undefined);
  });
});

testSuite("WorkerPool - worker creation log", () => {
  afterEach(() => {
    deleteEnv("LOG_LEVEL");
    __resetLoggerConfigForTests();
    __resetLogRecordEmitterForTests();
  });

  it("logs short digests of each worker key part and no key material", async () => {
    const entries: LogEntry[] = [];
    setEnv("LOG_LEVEL", "DEBUG");
    __resetLoggerConfigForTests();
    __registerLogRecordEmitter((entry) => entries.push(entry));
    const { pool } = createControlledPool({ maxPoolSize: 8 });
    const key = async (scope: string, generation: string) =>
      (await resolveWorkerGeneration("api", snapshotWorkerGenerationIdentity(scope, generation)))
        .workerId;
    const base = await key("api-shared:project-a", "env-v1");
    const changedEnv = await key("api-shared:project-a", "env-v2");
    const otherScope = await key("api-shared:project-b", "env-v1");

    try {
      pool.getOrCreateWorker(base, ["/tmp"]);
      pool.getOrCreateWorker(changedEnv, ["/tmp"]);
      pool.getOrCreateWorker(otherScope, ["/tmp"]);
      pool.getOrCreateWorker("api-ephemeral-request-1", ["/tmp"]);
    } finally {
      await pool.shutdown();
    }

    const created = entries
      .filter((entry) => entry.message === "Worker created")
      .map((entry) => entry.context ?? {});
    assertEquals(created.length, 4);
    const [first, second, third, ephemeral] = created;
    assertEquals(first?.keyKind, "api");
    assertEquals(first?.workKind, "api");
    // A changed env keeps the scope and changes only the generation digest.
    assertEquals(second?.scopeDigest, first?.scopeDigest);
    assert(second?.generationDigest !== first?.generationDigest);
    // Another scope keeps the generation and changes only the scope digest.
    assertEquals(third?.generationDigest, first?.generationDigest);
    assert(third?.scopeDigest !== first?.scopeDigest);
    assertEquals(ephemeral?.keyKind, "api-ephemeral");
    assertEquals(typeof ephemeral?.keyDigest, "string");
    for (const context of created) {
      assertEquals(typeof context.projectDigest, "string");
      for (const value of Object.values(context)) {
        if (typeof value !== "string") continue;
        assert(!value.includes("project-a") && !value.includes("veryfront-worker"), value);
        assert(value.length <= 16, value);
      }
    }
  });
});

describe("MAX_WORKER_BODY_BYTES", () => {
  it("is exported as 10 MB", () => {
    assertEquals(MAX_WORKER_BODY_BYTES, 10 * 1024 * 1024);
  });
});

describe("worker pool defaults", () => {
  it("publishes an immutable host policy", () => {
    assertEquals(Object.isFrozen(DEFAULT_WORKER_POOL_CONFIG), true);
    assertThrows(
      () => {
        (DEFAULT_WORKER_POOL_CONFIG as { maxPoolSize: number }).maxPoolSize = 1;
      },
      TypeError,
    );
    assertEquals(DEFAULT_WORKER_POOL_CONFIG.maxPoolSize, 20);
  });
});

describe("worker pool test reset", () => {
  afterEach(async () => {
    await __resetPoolForTests();
  });

  it("creates no pool to say whether a provisional render finds its worker", async () => {
    await __resetPoolForTests();
    const { setInterval } = globalThis;
    let timers = 0;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      timers++;
      return setInterval(...args);
    }) as typeof setInterval;
    try {
      assertEquals([isProvisionalWorkerStarted("project"), timers], [false, 0]);
      getWorkerPool();
      assertEquals([isProvisionalWorkerStarted("project"), timers > 0], [false, true]);
    } finally {
      globalThis.setInterval = setInterval;
    }
  });

  it("does not resolve before the detached singleton is quiescent", async () => {
    await __resetPoolForTests();
    const singleton = getWorkerPool();
    const shutdown = singleton.shutdown.bind(singleton);
    const gate = deferred<void>();
    let shutdownCalls = 0;

    singleton.shutdown = async () => {
      shutdownCalls++;
      await gate.promise;
      await shutdown();
    };

    const reset = __resetPoolForTests();
    let settled = false;
    void reset.then(() => {
      settled = true;
    });

    try {
      await Promise.resolve();
      assertEquals(shutdownCalls, 1);
      assertEquals(settled, false);
    } finally {
      gate.resolve();
      await reset;
    }
    assertEquals(settled, true);
  });
});

describe("host concurrency limits", () => {
  const keys = [
    "WORKER_MAX_PER_PROJECT",
    "WORKER_MAX_ACTIVE_PER_PROJECT",
    "WORKER_MAX_THREADS_PER_PROJECT",
  ];

  afterEach(async () => {
    for (const key of keys) Deno.env.delete(key);
    await __resetPoolForTests();
  });

  it("clamps or ignores invalid values instead of failing pool start-up", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_MAX_PER_PROJECT", "2");
    Deno.env.set("WORKER_MAX_ACTIVE_PER_PROJECT", "lots");
    Deno.env.set("WORKER_MAX_THREADS_PER_PROJECT", "9");

    const limits = getWorkerPool().getLimits();

    assertEquals(limits.maxWorkersPerProject, 2);
    assertEquals(limits.maxActiveRequestsPerProject, 8);
    assertEquals(limits.maxWorkerThreadsPerProject, 2);
  });

  it("applies valid values", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_MAX_PER_PROJECT", "3");
    Deno.env.set("WORKER_MAX_ACTIVE_PER_PROJECT", "12");
    Deno.env.set("WORKER_MAX_THREADS_PER_PROJECT", "2");

    const limits = getWorkerPool().getLimits();

    assertEquals(limits.maxActiveRequestsPerProject, 12);
    assertEquals(limits.maxWorkerThreadsPerProject, 2);
  });
});

describe("Feature flag caching", () => {
  afterEach(async () => {
    try {
      Deno.env.delete("WORKER_ISOLATION_ENABLED");
    } catch { /* ok */ }
    try {
      Deno.env.delete("WORKER_ISOLATION_API");
    } catch { /* ok */ }
    try {
      Deno.env.delete("WORKER_ISOLATION_DATA");
    } catch { /* ok */ }
    try {
      Deno.env.delete("WORKER_ISOLATION_SSR");
    } catch { /* ok */ }
    try {
      Deno.env.delete("WORKER_MAX_POOL_SIZE");
    } catch { /* ok */ }
    try {
      Deno.env.delete("WORKER_REQUEST_TIMEOUT_MS");
    } catch { /* ok */ }
    try {
      Deno.env.delete(HOST_PROJECT_EXECUTION_OVERRIDE_ENV);
    } catch { /* ok */ }
    __setCompiledBinaryForTests(undefined);
    __setFrameworkResolverForTests(undefined);
    await __resetPoolForTests();
  });

  describe("when the runtime cannot prepare an isolated API module", () => {
    it("keeps WORKER_ISOLATION_API set under a broad host-execution grant", async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_API", "1");
      Deno.env.set(HOST_PROJECT_EXECUTION_OVERRIDE_ENV, "1");
      __setCompiledBinaryForTests(true);
      __setFrameworkResolverForTests(unlinkableFramework);
      await __resetPoolForTests();

      assertEquals(isWorkerIsolationEnabled(), true);
    });

    it("keeps WORKER_ISOLATION_API set when host execution is not granted", async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_API", "1");
      __setCompiledBinaryForTests(true);
      __setFrameworkResolverForTests(unlinkableFramework);
      await __resetPoolForTests();

      // Fails closed; must never become host-realm execution.
      assertEquals(isWorkerIsolationEnabled(), true);
    });

    it("does not downgrade when the runtime can prepare an isolated module", async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_API", "1");
      Deno.env.set(HOST_PROJECT_EXECUTION_OVERRIDE_ENV, "1");
      __setCompiledBinaryForTests(false);
      await __resetPoolForTests();

      assertEquals(isWorkerIsolationEnabled(), true);
    });

    it("keeps API and data isolation, which use different transports", async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_API", "1");
      Deno.env.set("WORKER_ISOLATION_DATA", "1");
      Deno.env.set(HOST_PROJECT_EXECUTION_OVERRIDE_ENV, "1");
      __setCompiledBinaryForTests(true);
      __setFrameworkResolverForTests(unlinkableFramework);
      await __resetPoolForTests();

      assertEquals(isWorkerIsolationEnabled(), true);
      assertEquals(isDataIsolationEnabled(), true);
    });

    it("does not enable API isolation that was never requested", async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set(HOST_PROJECT_EXECUTION_OVERRIDE_ENV, "1");
      __setCompiledBinaryForTests(true);
      __setFrameworkResolverForTests(unlinkableFramework);
      await __resetPoolForTests();

      assertEquals(isWorkerIsolationEnabled(), false);
    });
  });

  it("returns false when master switch is off", async () => {
    await __resetPoolForTests();
    assertEquals(isWorkerIsolationEnabled(), false);
    assertEquals(isDataIsolationEnabled(), false);
    assertEquals(isSSRIsolationEnabled(), false);
  });

  it("returns true for API isolation when both flags set", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_API", "1");
    assertEquals(isWorkerIsolationEnabled(), true);
  });

  it("returns true for data isolation when both flags set", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_DATA", "1");
    assertEquals(isDataIsolationEnabled(), true);
  });

  it("returns true for SSR isolation when both flags set", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_SSR", "1");
    assertEquals(isSSRIsolationEnabled(), true);
  });

  it("caches flag results across calls", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_API", "1");
    assertEquals(isWorkerIsolationEnabled(), true);

    // Changing env after first read should not change cached result
    Deno.env.delete("WORKER_ISOLATION_API");
    assertEquals(isWorkerIsolationEnabled(), true);
  });

  it("ignores malicious project overlays for host isolation policy", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_API", "1");
    Deno.env.set("WORKER_ISOLATION_DATA", "1");
    Deno.env.set("WORKER_ISOLATION_SSR", "1");

    runWithProjectEnv(
      {
        WORKER_ISOLATION_ENABLED: "0",
        WORKER_ISOLATION_API: "0",
        WORKER_ISOLATION_DATA: "0",
        WORKER_ISOLATION_SSR: "0",
      },
      () => {
        assertEquals(isWorkerIsolationEnabled(), true);
        assertEquals(isDataIsolationEnabled(), true);
        assertEquals(isSSRIsolationEnabled(), true);
      },
    );

    await __resetPoolForTests();
    Deno.env.set("WORKER_ISOLATION_ENABLED", "0");
    runWithProjectEnv(
      {
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_API: "1",
        WORKER_ISOLATION_DATA: "1",
        WORKER_ISOLATION_SSR: "1",
      },
      () => {
        assertEquals(isWorkerIsolationEnabled(), false);
        assertEquals(isDataIsolationEnabled(), false);
        assertEquals(isSSRIsolationEnabled(), false);
      },
    );
  });

  it("ignores project overlays and applies host pool limits", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_MAX_POOL_SIZE", "2");
    Deno.env.set("WORKER_REQUEST_TIMEOUT_MS", "1234");

    runWithProjectEnv(
      {
        WORKER_MAX_POOL_SIZE: "999",
        WORKER_REQUEST_TIMEOUT_MS: "1",
      },
      () => {
        const singleton = getWorkerPool();
        const config = (singleton as unknown as { config: WorkerPoolConfig }).config;
        assertEquals(singleton.getStats().maxPoolSize, 2);
        assertEquals(config.requestTimeoutMs, 1234);
      },
    );
  });

  it("snapshots the host internal-egress decision when the singleton resolves", async () => {
    await __resetPoolForTests();
    Deno.env.set(WORKER_INTERNAL_EGRESS_OVERRIDE_ENV, "1");
    try {
      const first = getWorkerPool();
      const firstConfig = (first as unknown as {
        config: WorkerPoolConfig & { allowInternalEgress?: boolean };
      }).config;
      assertEquals(firstConfig.allowInternalEgress, true);

      Deno.env.set(WORKER_INTERNAL_EGRESS_OVERRIDE_ENV, "0");
      assertEquals(getWorkerPool(), first);
      assertEquals(firstConfig.allowInternalEgress, true);

      await __resetPoolForTests();
      const second = getWorkerPool();
      const secondConfig = (second as unknown as {
        config: WorkerPoolConfig & { allowInternalEgress?: boolean };
      }).config;
      assertEquals(secondConfig.allowInternalEgress, false);
    } finally {
      await __resetPoolForTests();
      Deno.env.delete(WORKER_INTERNAL_EGRESS_OVERRIDE_ENV);
    }
  });

  it("fails closed for invalid host pool limits", async () => {
    for (
      const [name, value] of [
        ["WORKER_MAX_POOL_SIZE", "0"],
        ["WORKER_REQUEST_TIMEOUT_MS", "Infinity"],
        ["WORKER_RUNNER_MEMORY_SAMPLE_INTERVAL_MS", "0"],
      ] as const
    ) {
      await __resetPoolForTests();
      Deno.env.set(name, value);
      try {
        assertThrows(
          () => getWorkerPool(),
          RangeError,
          `${name} must be a positive safe integer`,
        );
      } finally {
        Deno.env.delete(name);
      }
    }
  });

  it("reads the total runner memory budget from the host and refuses a bad value", async () => {
    const name = "WORKER_RUNNER_MEMORY_TOTAL_BYTES";
    try {
      await __resetPoolForTests();
      Deno.env.set(name, "2147483648");
      const config = (getWorkerPool() as unknown as { config: WorkerPoolLimitConfig }).config;
      assertEquals(config.runnerMemoryTotalBudgetBytes, 2147483648);

      await __resetPoolForTests();
      Deno.env.set(name, "2GiB");
      assertThrows(
        () => getWorkerPool(),
        RangeError,
        `${name} must be a non-negative safe integer`,
      );
    } finally {
      Deno.env.delete(name);
      await __resetPoolForTests();
    }
  });

  it("reads the runner CPU budget and its window from the host", async () => {
    try {
      await __resetPoolForTests();
      Deno.env.set("WORKER_RUNNER_CPU_BUDGET_MS", "8000");
      Deno.env.set("WORKER_RUNNER_CPU_WINDOW_MS", "5000");
      const config = (getWorkerPool() as unknown as { config: WorkerPoolLimitConfig }).config;
      assertEquals(config.runnerCpuBudgetMs, 8000);
      assertEquals(config.runnerCpuWindowMs, 5000);

      await __resetPoolForTests();
      Deno.env.set("WORKER_RUNNER_CPU_BUDGET_MS", "-1");
      assertThrows(() => getWorkerPool(), RangeError, "WORKER_RUNNER_CPU_BUDGET_MS must be");
    } finally {
      Deno.env.delete("WORKER_RUNNER_CPU_BUDGET_MS");
      Deno.env.delete("WORKER_RUNNER_CPU_WINDOW_MS");
      await __resetPoolForTests();
    }
  });

  it("reads the spare runner count from the host and refuses a bad value", async () => {
    const name = "WORKER_RUNNER_SPARE_COUNT";
    try {
      await __resetPoolForTests();
      Deno.env.set(name, "2");
      const config = (getWorkerPool() as unknown as { config: WorkerPoolLimitConfig }).config;
      assertEquals(config.runnerSpareCount, 2);

      await __resetPoolForTests();
      Deno.env.set(name, "two");
      assertThrows(() => getWorkerPool(), RangeError, `${name} must be`);

      await __resetPoolForTests();
      Deno.env.set(name, "17");
      assertThrows(() => getWorkerPool(), TypeError, "runnerSpareCount must be");
    } finally {
      Deno.env.delete(name);
      await __resetPoolForTests();
    }
  });

  it("fails closed for invalid host isolation flags", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_ISOLATION_ENABLED", "treu");

    assertThrows(
      () => isWorkerIsolationEnabled(),
      TypeError,
      "WORKER_ISOLATION_ENABLED must be one of",
    );
  });

  it("__resetPoolForTests clears cached flags", async () => {
    await __resetPoolForTests();
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_API", "1");
    assertEquals(isWorkerIsolationEnabled(), true);

    await __resetPoolForTests();
    try {
      Deno.env.delete("WORKER_ISOLATION_ENABLED");
    } catch { /* ok */ }
    try {
      Deno.env.delete("WORKER_ISOLATION_API");
    } catch { /* ok */ }
    assertEquals(isWorkerIsolationEnabled(), false);
  });
});

describe("WorkerPool runner selection", () => {
  afterEach(() => {
    Deno.env.delete("WORKER_ISOLATION_PROCESS");
  });

  it("starts workers in the host process unless the host flag is set", async () => {
    Deno.env.delete("WORKER_ISOLATION_PROCESS");
    const inProcess = createControlledPool();
    inProcess.pool.getOrCreateWorker("project-a", []);
    assertEquals(latestWorker(inProcess.workers, "project-a").runner, "worker");
    await inProcess.pool.shutdown();

    Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
    const ownProcess = createControlledPool();
    ownProcess.pool.getOrCreateWorker("project-a", []);
    assertEquals(latestWorker(ownProcess.workers, "project-a").runner, "process");
    await ownProcess.pool.shutdown();
  });

  it("runs a marked page or layout only in a worker with a process of its own", async () => {
    const marked = { ...TEST_PREPARED_MODULE, runsIn: "project-process" } as const;
    const renders = {
      page: { pageModule: marked, layoutModules: [TEST_PREPARED_MODULE] },
      layout: { pageModule: TEST_PREPARED_MODULE, layoutModules: [TEST_PREPARED_MODULE, marked] },
    };
    const refused = "runs only in a process of its project";
    for (const [name, modules] of Object.entries(renders)) {
      Deno.env.delete("WORKER_ISOLATION_PROCESS");
      const inProcess = createControlledPool();
      await assertRejects(
        () => inProcess.pool.execute("project-a", ["/tmp"], makeSSRRequest(name, modules)),
        Error,
        refused,
      );
      assertThrows(
        () => inProcess.pool.executeStream("project-a", ["/tmp"], makeSSRRequest(name, modules)),
        Error,
        refused,
      );
      assertEquals(latestWorker(inProcess.workers, "project-a").requests, []);
      assertEquals(inProcess.pool.getStats().workers["project-a"]?.activeRequests, 0);
      await inProcess.pool.shutdown();

      Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
      const ownProcess = createControlledPool();
      const stream = ownProcess.pool.executeStream(
        "project-a",
        ["/tmp"],
        makeSSRRequest(name, modules),
      );
      const worker = latestWorker(ownProcess.workers, "project-a");
      const [sent] = worker.requests as RenderSSRRequest[];
      // The worker gets the modules without the mark.
      assertEquals(sent?.pageModule, TEST_PREPARED_MODULE);
      assertEquals(sent?.layoutModules?.at(-1), TEST_PREPARED_MODULE);
      worker.completeStream(name);
      await stream.cancel();
      await ownProcess.pool.shutdown();
    }
  });

  function recordingSpares(): {
    started: number[];
    disposed: number;
    create: (count: number) => { take: () => null; dispose: () => Promise<void> };
  } {
    const record = {
      started: [] as number[],
      disposed: 0,
      create: (count: number) => {
        record.started.push(count);
        return {
          take: () => null,
          dispose: () => {
            record.disposed++;
            return Promise.resolve();
          },
        };
      },
    };
    return record;
  }

  it("keeps spare runners from the first runner process until shutdown", async () => {
    Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
    const spares = recordingSpares();
    const controlled = createControlledPool({ runnerSpareCount: 2 }, {}, {
      createRunnerSpares: spares.create,
    });
    // A pool that has started no runner keeps no spares.
    assertEquals(spares.started, []);

    controlled.pool.getOrCreateWorker("project-a", []);
    controlled.pool.getOrCreateWorker("project-b", []);
    assertEquals(spares.started, [2]);
    assert(latestWorker(controlled.workers, "project-a").runnerSpares !== undefined);
    assertEquals(
      latestWorker(controlled.workers, "project-a").runnerSpares,
      latestWorker(controlled.workers, "project-b").runnerSpares,
    );

    assertEquals(spares.disposed, 0);
    await controlled.pool.shutdown();
    assertEquals(spares.disposed, 1);
  });

  it("keeps no spare runners unless a count is set and workers run in processes", async () => {
    const spares = recordingSpares();
    Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
    const noCount = createControlledPool({}, {}, { createRunnerSpares: spares.create });
    noCount.pool.getOrCreateWorker("project-a", []);
    assertEquals(latestWorker(noCount.workers, "project-a").runnerSpares, undefined);
    await noCount.pool.shutdown();

    Deno.env.delete("WORKER_ISOLATION_PROCESS");
    const inProcess = createControlledPool({ runnerSpareCount: 2 }, {}, {
      createRunnerSpares: spares.create,
    });
    inProcess.pool.getOrCreateWorker("project-a", []);
    assertEquals(latestWorker(inProcess.workers, "project-a").runnerSpares, undefined);
    await inProcess.pool.shutdown();

    assertEquals(spares.started, []);
    assertEquals(spares.disposed, 0);
  });

  it("refuses more spare runners than the pool supports", () => {
    assertThrows(
      () => new WorkerPool({ runnerSpareCount: 17 }),
      TypeError,
      "runnerSpareCount must be a non-negative safe integer no greater than 16",
    );
  });
});

testSuite("WorkerPool - provisional renders", () => {
  beforeEach(() => Deno.env.set("WORKER_ISOLATION_PROCESS", "1"));
  afterEach(() => Deno.env.delete("WORKER_ISOLATION_PROCESS"));

  /** Runs `count` page renders on one worker. */
  function start(
    count: number,
    config: Partial<WorkerPoolConfig & WorkerPoolLimitConfig> = {},
    dependencies: Parameters<typeof createControlledPool>[2] = {},
  ) {
    const controlled = createControlledPool(
      {
        healthCheckIntervalMs: 600_000,
        maxConcurrentRequestsPerWorker: 8,
        maxQueuedRequestsPerProject: 8,
        requestWallTimeMs: 600_000,
        ...config,
      },
      {},
      dependencies,
    );
    const execute = (id: string, provisional = new ProvisionalRender()) => {
      const request = makeSSRRequest(id, { delivery: "string" });
      const result = controlled.pool.execute("site", ["/tmp"], request, {
        provisional,
        projectKey: "site",
      });
      result.catch(() => {});
      return { provisional, result };
    };
    const renders = Array.from({ length: count }, (_, index) => execute(`page-${index}`));
    const worker = controlled.workers.get("site#provisional")?.at(-1) as ControlledWorker;
    const finish = async (index: number) => {
      worker.complete(`page-${index}`);
      await renders[index]!.result;
    };
    return { ...controlled, execute, renders, worker, finish };
  }

  it("keeps the worker 30 seconds for what accepted pages still send", async () => {
    using time = new FakeTime();
    const { pool, renders, worker, finish, execute, workers } = start(2);
    try {
      await finish(0);
      assert(renders[0]!.provisional.accept());
      assertEquals(worker.renderGate!.admitsRequest("POST", renders[1]!.provisional.mark), false);
      await assertRejects(() => renders[1]!.result, ProvisionalWriteError);

      // The next page does not wait for it.
      execute("next");
      assertEquals(worker.requests.length, 2);
      assertEquals([...workers.values()].flat().length, 2);

      await time.tickAsync(29_000);
      assertEquals(worker.terminateCalls, 0);
      assert(worker.renderGate!.admitsRequest("POST", renders[0]!.provisional.mark));
      // Also when the refused render never ends.
      await time.tickAsync(1_000);
      assertEquals(worker.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  describe("that need a started worker", () => {
    const needsStarted = () => new ProvisionalRender({ needsStartedWorker: true });

    it("start one for later instead of waiting, and never two", async () => {
      using time = new FakeTime();
      const { pool, execute, workers } = start(0, { maxWorkerAgeMs: 60_000 });
      const provisionalWorkers = () => workers.get("site#provisional") ?? [];
      const startsOne = async (count: number) => {
        const errors = await Promise.all(
          [1, 2].map((id) =>
            assertRejects(() => execute(`early-${id}`, needsStarted()).result, WorkerStartingError)
          ),
        );
        assertEquals(provisionalWorkers().length, count);
        const worker = provisionalWorkers().at(-1)!;
        assertEquals([worker.requests.length, worker.healthCheckCalls], [0, 1]);
        assertEquals(
          await Promise.all(errors.map((error) => (error as WorkerStartingError).started)),
          [true, true],
        );
        const { result } = execute(`later-${count}`, needsStarted());
        await time.tickAsync(0);
        assertEquals(worker.requests.length, 1);
        worker.complete(`later-${count}`);
        await result;
      };
      try {
        await startsOne(1);
        // The same goes for the one that replaces it.
        await time.tickAsync(60_000);
        await startsOne(2);
        assertEquals(provisionalWorkers()[0]!.terminateCalls, 1);
      } finally {
        await pool.shutdown();
      }
    });

    it("tell that it crashed while it started", async () => {
      const { pool, execute, workers } = start(0);
      const original = ControlledWorker.prototype.isHealthy;
      try {
        ControlledWorker.prototype.isHealthy = function (this: ControlledWorker) {
          this.becomeTerminal("crashed");
          return Promise.resolve(false);
        };
        const error = await assertRejects(
          () => execute("early", needsStarted()).result,
          WorkerStartingError,
        );
        assertEquals(await (error as WorkerStartingError).started, false);
        assertEquals(workers.get("site#provisional")!.length, 1);
      } finally {
        ControlledWorker.prototype.isHealthy = original;
        await pool.shutdown();
      }
    });

    it("count as a busy thread while one starts, and give it to other requests", async () => {
      const answer = Promise.withResolvers<boolean>();
      const { pool, workers } = start(0, { maxWorkerThreadsPerProject: 1 });
      const original = ControlledWorker.prototype.isHealthy;
      const execute = (id: string, key: string, provisional?: ProvisionalRender) =>
        pool.execute(key, ["/tmp"], makeSSRRequest(id, { delivery: "string" }), {
          provisional,
          projectKey: "site",
        });
      try {
        ControlledWorker.prototype.isHealthy = () => answer.promise;
        await assertRejects(() => execute("a", "one", needsStarted()), WorkerStartingError);
        await assertRejects(() => execute("b", "two", needsStarted()), WorkerPoolLimitError);
        assertEquals(workers.has("two#provisional"), false);

        const visit = execute("visit", "one");
        await settleTurns();
        assertEquals(latestWorker(workers, "one#provisional").terminateCalls, 1);
        latestWorker(workers, "one").complete("visit");
        assertEquals((await visit).type, "result");
      } finally {
        answer.resolve(false);
        ControlledWorker.prototype.isHealthy = original;
        await pool.shutdown();
      }
    });

    it("keep no files of the first visit while one starts", async () => {
      const { pool, execute } = start(0);
      const original = ControlledWorker.prototype.isHealthy;
      const originalStart = ControlledWorker.prototype.start;
      const files: (number | undefined)[] = [];
      const note = () => files.push(getCurrentRequestContext()?.fileCache?.size);
      try {
        ControlledWorker.prototype.start = () => void note();
        ControlledWorker.prototype.isHealthy = () => {
          note();
          return Promise.resolve(true);
        };
        await runWithProject({ projectSlug: "site", token: "token" }, async () => {
          getCurrentRequestContext()?.fileCache?.set("a", "text");
          await assertRejects(() => execute("early", needsStarted()).result, WorkerStartingError);
        });
        assertEquals(files, [0, 0]);
      } finally {
        ControlledWorker.prototype.start = originalStart;
        ControlledWorker.prototype.isHealthy = original;
        await pool.shutdown();
      }
    });

    it("tell when it can't start, but not when it had to end for others", async () => {
      const answer = Promise.withResolvers<boolean>();
      const { pool, execute, workers } = start(0, {}, {});
      const early = async () => {
        const error = await assertRejects(
          () => execute("early", needsStarted()).result,
          WorkerStartingError,
        );
        return (error as WorkerStartingError).started;
      };
      const original = ControlledWorker.prototype.isHealthy;
      try {
        ControlledWorker.prototype.isHealthy = () => answer.promise;
        const ended = early();
        await settleTurns();
        pool.evictWorker("site");
        answer.resolve(false);
        assertEquals(await ended, true);
        assertEquals(await early(), false);
        await settleTurns();
        assertEquals(workers.get("site#provisional")!.at(-1)!.terminateCalls, 1);
      } finally {
        ControlledWorker.prototype.isHealthy = original;
        await pool.shutdown();
      }
    });
  });

  it("waits for the code of a thrown away page to stop when asked to", async () => {
    const { pool, worker, finish, renders } = start(1);
    try {
      await finish(0);
      renders[0]!.provisional.accept();
      const provisional = new ProvisionalRender();
      let hasEnded = false;
      const ended = pool.execute(
        "site",
        ["/tmp"],
        makeSSRRequest("waited", { delivery: "string" }),
        { provisional, projectKey: "site", waitForStop: true },
      ).catch(() => {
        hasEnded = true;
      });
      provisional.discard();
      await settleTurns();
      assertEquals([hasEnded, worker.terminateCalls], [false, 0]);
      worker.complete("waited");
      await ended;
      assertEquals(hasEnded, true);
    } finally {
      await pool.shutdown();
    }
  });

  it("ends the worker at once when no accepted page is left", async () => {
    const { pool, renders, worker, finish } = start(1);
    try {
      await finish(0);
      renders[0]!.provisional.discard();
      await settleTurns();
      assertEquals(worker.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  it("ends the worker at once when a refusal leaves no accepted page", async () => {
    const { pool, renders, worker } = start(1);
    try {
      worker.renderGate!.admitsRequest("POST", renders[0]!.provisional.mark);
      await assertRejects(() => renders[0]!.result, ProvisionalWriteError);
      await settleTurns();
      assertEquals(worker.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  it("gives the slot to other work before the 30 seconds are over", async () => {
    const { pool, renders, worker, finish } = start(2, { maxPoolSize: 1, maxWorkersPerProject: 1 });
    try {
      await finish(0);
      await finish(1);
      renders[0]!.provisional.accept();
      renders[1]!.provisional.discard();
      assertEquals(worker.terminateCalls, 0);
      const route = pool.execute("routes", ["/tmp"], makeRequest("route"));
      route.catch(() => {});
      await settleTurns();
      assertEquals(worker.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  for (const end of ["refused", "discarded"]) {
    it(`gives the slot away although a ${end} page still runs`, async () => {
      const { pool, renders, worker, finish } = start(2, {
        maxPoolSize: 1,
        maxWorkersPerProject: 1,
      });
      try {
        await finish(0);
        renders[0]!.provisional.accept();
        const { provisional, result } = renders[1]!;
        if (end === "discarded") provisional.discard();
        else worker.renderGate!.admitsRequest("POST", provisional.mark);
        await assertRejects(() => result);
        assertEquals(provisional.state, end);
        await settleTurns();
        assertEquals(worker.terminateCalls, 0);
        const route = pool.execute("routes", ["/tmp"], makeRequest("route"));
        route.catch(() => {});
        await settleTurns();
        assertEquals(worker.terminateCalls, 1);
      } finally {
        await pool.shutdown();
      }
    });
  }

  it("ends the worker at once when its only page is thrown away while it runs", async () => {
    const { pool, renders, worker } = start(1);
    try {
      renders[0]!.provisional.discard();
      await settleTurns();
      assertEquals(worker.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  it("frees the worker when the host is short of memory", async () => {
    const mib = 1024 * 1024;
    let used = 0;
    const limits = [
      start(2, {}, { getHeapUsedPercent: () => used }),
      start(2, { runnerMemoryTotalBudgetBytes: 150 * mib }),
    ];
    for (const { pool, renders, worker, finish } of limits) {
      try {
        worker.runnerMemoryBytes = 200 * mib;
        await finish(0);
        await finish(1);
        renders[0]!.provisional.accept();
        renders[1]!.provisional.discard();
        assertEquals(worker.terminateCalls, 0);
        used = 75;
        sampleMemory(pool);
        await runHealthCheck(pool);
        assertEquals(worker.terminateCalls, 1);
      } finally {
        await pool.shutdown();
      }
    }
  });

  it("keeps ordinary renders of the same project in a worker of their own", async () => {
    const { pool, renders, worker, workers } = start(1);
    try {
      const request = makeSSRRequest("ordinary", { delivery: "string" });
      const ordinary = pool.execute("site", ["/tmp"], request);
      renders[0]!.provisional.discard();
      await settleTurns();
      const other = latestWorker(workers, "site");
      assertEquals([worker.terminateCalls, other.terminateCalls], [1, 0]);
      other.complete("ordinary");
      assertEquals((await ordinary).type, "result");

      pool.evictWorker("site");
      assertEquals(other.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  it("retires the workers of both kinds of renders for their caller", async () => {
    const { pool, renders, worker, finish } = start(1);
    try {
      await finish(0);
      renders[0]!.provisional.accept();
      pool.evictWorker("site");
      assertEquals(worker.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  it("does not wait for accepted pages when none was accepted in the end", async () => {
    const { pool, renders, worker, finish } = start(2);
    try {
      await finish(0);
      renders[0]!.provisional.discard();
      await settleTurns();
      assertEquals(worker.terminateCalls, 0);
      await finish(1);
      renders[1]!.provisional.discard();
      await settleTurns();
      assertEquals(worker.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  it("does not end a page that someone still waits for after 30 seconds", async () => {
    using time = new FakeTime();
    const { pool, renders, worker, finish } = start(2, { requestTimeoutMs: 120_000 });
    try {
      await finish(0);
      renders[0]!.provisional.discard();
      await time.tickAsync(45_000);
      assertEquals(worker.terminateCalls, 0);
      await finish(1);
      assert(renders[1]!.provisional.accept());
      await time.tickAsync(30_000);
      assertEquals(worker.terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  it("takes no host services with a provisional render", async () => {
    const { pool } = start(0);
    try {
      await assertRejects(
        () =>
          pool.execute("site", ["/tmp"], makeSSRRequest("page", { delivery: "string" }), {
            provisional: new ProvisionalRender(),
            hostServices: {},
          }),
        TypeError,
        "host services",
      );
    } finally {
      await pool.shutdown();
    }
  });

  const rejection = async (result: Promise<unknown>) =>
    await assertRejects(() => result, WorkerPoolLimitError) as WorkerPoolLimitError;

  const ordinary = (pool: WorkerPool, project: string, id = `${project}-request`) => {
    const result = pool.execute(`${project}-api`, ["/tmp"], makeRequest(id), {
      projectKey: project,
    });
    result.catch(() => {});
    return result;
  };

  it("does not take the place of another project's idle worker", async () => {
    const { pool, workers, execute } = start(0, { maxPoolSize: 1 });
    try {
      const other = ordinary(pool, "other");
      const worker = latestWorker(workers, "other-api");
      worker.complete("other-request");
      await other;
      const { provisional, result } = execute("page");
      const error = await rejection(result);
      assertEquals([error.reason, provisional.dispatched], ["pool_capacity", false]);
      assertEquals(worker.terminateCalls, 0);
    } finally {
      await pool.shutdown();
    }
  });

  it("takes the place of an idle worker of its own project", async () => {
    const { pool, workers, execute } = start(0, { maxPoolSize: 1 });
    try {
      const own = ordinary(pool, "site");
      const worker = latestWorker(workers, "site-api");
      worker.complete("site-request");
      await own;
      const { provisional } = execute("page");
      assertEquals([provisional.dispatched, worker.terminateCalls], [true, 1]);
    } finally {
      await pool.shutdown();
    }
  });

  it("starts no worker that the runners' memory may have no room for", async () => {
    const { pool, workers, execute } = start(0, { runnerMemoryTotalBudgetBytes: 300 * 1024 ** 2 });
    try {
      const other = ordinary(pool, "other");
      const worker = latestWorker(workers, "other-api");
      worker.runnerMemoryBytes = 200 * 1024 ** 2;
      sampleMemory(pool);
      const { provisional, result } = execute("page");
      const error = await rejection(result);
      assertEquals([error.reason, provisional.dispatched], ["pool_capacity", false]);
      worker.complete("other-request");
      await other;
    } finally {
      await pool.shutdown();
    }
  });

  it("gives its place to a request that has no other", async () => {
    const limits = [
      { wanted: "other", limit: { maxPoolSize: 2 } },
      { wanted: "site", limit: { maxPoolSize: 9, maxWorkersPerProject: 1 } },
      { wanted: "other", limit: { maxPoolSize: 2, maxQueuedRequestsPerProject: 0 } },
    ];
    for (const { wanted, limit } of limits) {
      const { pool, renders, worker, workers } = start(1, limit);
      try {
        const busy = ordinary(pool, "busy");
        const request = ordinary(pool, wanted, "wanted");
        const error = await rejection(renders[0]!.result);
        assertEquals([error.reason, worker.terminateCalls], ["pool_capacity", 1]);
        await settleTurns();
        latestWorker(workers, `${wanted}-api`).complete("wanted");
        assertEquals((await request).type, "result");
        assertEquals(latestWorker(workers, "busy-api").terminateCalls, 0);
        latestWorker(workers, "busy-api").complete("busy-request");
        await busy;
      } finally {
        await pool.shutdown();
      }
    }
  });

  it("is replaced before any idle worker, busy or idle", async () => {
    for (const busy of [true, false]) {
      const { pool, workers, worker, renders, finish } = start(1, { maxPoolSize: 2 });
      try {
        const idle = ordinary(pool, "idle");
        latestWorker(workers, "idle-api").complete("idle-request");
        await idle;
        if (!busy) {
          await finish(0);
          renders[0]!.provisional.accept();
        }
        ordinary(pool, "other");
        assertEquals([worker.terminateCalls, latestWorker(workers, "idle-api").terminateCalls], [
          1,
          0,
        ]);
      } finally {
        await pool.shutdown();
      }
    }
  });

  it("ends before any idle worker when the runners need too much memory", async () => {
    const mib = 1024 * 1024;
    const { pool, workers, worker, renders } = start(1, {
      runnerMemoryTotalBudgetBytes: 200 * mib,
    });
    try {
      const idle = ordinary(pool, "idle");
      latestWorker(workers, "idle-api").complete("idle-request");
      await idle;
      latestWorker(workers, "idle-api").runnerMemoryBytes = 150 * mib;
      worker.runnerMemoryBytes = 100 * mib;
      sampleMemory(pool);
      const error = await rejection(renders[0]!.result);
      assertEquals([error.reason, worker.terminateCalls], ["pool_capacity", 1]);
      assertEquals(latestWorker(workers, "idle-api").terminateCalls, 0);
    } finally {
      await pool.shutdown();
    }
  });

  it("ends for an ordinary render that needs its thread or its request", async () => {
    for (const limit of [{ maxWorkerThreadsPerProject: 1 }, { maxActiveRequestsPerProject: 1 }]) {
      const { pool, renders, worker, workers } = start(1, {
        ...limit,
        maxQueuedRequestsPerProject: 0,
      });
      try {
        const request = makeSSRRequest("wanted", { delivery: "string" });
        const wanted = pool.execute("site", ["/tmp"], request, { projectKey: "site" });
        const error = await rejection(renders[0]!.result);
        assertEquals([error.reason, worker.terminateCalls], ["pool_capacity", 1]);
        await settleTurns();
        latestWorker(workers, "site").complete("wanted");
        assertEquals((await wanted).type, "result");
      } finally {
        await pool.shutdown();
      }
    }
  });

  it("ends before any idle worker when the host is short of memory", async () => {
    let used = 0;
    const { pool, workers, worker, renders } = start(1, {}, { getHeapUsedPercent: () => used });
    try {
      const idle = ordinary(pool, "idle");
      latestWorker(workers, "idle-api").complete("idle-request");
      await idle;
      used = 75;
      await runHealthCheck(pool);
      assertEquals((await rejection(renders[0]!.result)).reason, "pool_capacity");
      assertEquals([worker.terminateCalls, latestWorker(workers, "idle-api").terminateCalls], [
        1,
        0,
      ]);
    } finally {
      await pool.shutdown();
    }
  });

  it("is not replaced while the host is short of memory, so idle workers retire", async () => {
    let used = 0;
    const { pool, workers, worker, renders, execute } = start(1, {}, {
      getHeapUsedPercent: () => used,
    });
    try {
      const idle = ordinary(pool, "idle");
      latestWorker(workers, "idle-api").complete("idle-request");
      await idle;
      used = 75;
      await runHealthCheck(pool);
      assertEquals((await rejection(renders[0]!.result)).reason, "pool_capacity");
      const again = execute("again");
      assertEquals((await rejection(again.result)).reason, "pool_capacity");
      assertEquals([again.provisional.dispatched, latestWorker(workers, "site#provisional")], [
        false,
        worker,
      ]);
      await runHealthCheck(pool);
      assertEquals(latestWorker(workers, "idle-api").terminateCalls, 1);
    } finally {
      await pool.shutdown();
    }
  });

  it("leaves its place to a new worker for a project whose import failed", async () => {
    const { pool, workers, worker, renders } = start(1, { maxPoolSize: 2 });
    try {
      const run = (id: string) =>
        pool.execute("other", ["/tmp"], makeRequest(id), { projectKey: "other" });
      const broken = run("broken");
      const long = run("long");
      const original = latestWorker(workers, "other");
      original.failModule("broken");
      await broken;
      const next = run("next");
      assertEquals((await rejection(renders[0]!.result)).reason, "pool_capacity");
      await settleTurns();
      assertEquals(worker.terminateCalls, 1);
      const other = [...workers.values()].flat()
        .find(({ requests }) => requests.some(({ id }) => id === "next"));
      assert(other && other !== original);
      other.complete("next");
      await next;
      original.complete("long");
      await long;
    } finally {
      await pool.shutdown();
    }
  });

  it("refuses instead of waiting for a free worker", async () => {
    const { pool, execute, finish } = start(1, { maxConcurrentRequestsPerWorker: 1 });
    try {
      const second = execute("second");
      await assertRejects(() => second.result, WorkerPoolLimitError);
      assertEquals(second.provisional.begun, false);
      await finish(0);
    } finally {
      await pool.shutdown();
    }
  });
});
