/**
 * Worker Pool Manager
 *
 * Manages a bounded pool of per-project Deno Workers for tenant-isolated code
 * execution. Idle workers may be evicted using LRU ordering; active workers are
 * never terminated to admit different work. When every slot is active, new
 * admissions fail explicitly with SERVICE_OVERLOADED.
 *
 * Per-project fairness: one project may hold at most `maxWorkersPerProject`
 * slots (busy or warm), have at most `maxActiveRequestsPerProject` requests in
 * flight per kind of work, and queue at most `maxQueuedRequestsPerProject`
 * requests. Excess
 * requests are rejected at once with `WorkerPoolLimitError`
 * (`service-overloaded`, 503 + Retry-After). When capacity frees, waiters from the project with the fewest
 * requests in flight are served first (then the project holding the fewest
 * slots, then arrival order), so admissions rotate across projects and one
 * project's backlog cannot delay another project's first request. An idle
 * worker of the project holding the most slots is the one retired. A project
 * is the caller's `projectKey` (the host-resolved project id) or, without
 * one, the request's read roots.
 *
 * CPU: a worker is one thread with one event loop. API, data and page render
 * workers multiplex their requests: a request awaiting I/O (a stream, an
 * upstream call, a call back into the same project) yields the thread to the
 * others. Only a streamed page render has its worker to itself, because
 * cancelling it stops the worker. What the CPU budget caps
 * is the number of busy worker threads: by default a project may keep
 * `max(1, floor(cpus / 2))` threads busy per kind of work (API, data, page
 * render), where `cpus` is the CPU budget the process may actually use (the
 * cgroup CFS quota in a container, see `cpu-budget.ts`), capped by
 * `maxWorkersPerProject`. Further requests share a busy thread or wait. Both
 * limits are per kind because those kinds call each other (during a handover,
 * described next, one more thread per kind may be busy): a page's data
 * function may call the project's own API, and a request must never wait for
 * a thread or an in-flight slot its own caller holds.
 *
 * Handover: near its request or age limit, an API, data or page render worker
 * gets a successor. The successor takes one request, and all new ones once it
 * has finished that, or once the old worker stops taking any. The old worker
 * finishes what it runs. Until then the two hold one slot between them, so that
 * a handover never costs other work its worker. A project has at most one
 * handover per kind at a time, and the pool one for every five of
 * `maxPoolSize`, or one if that is less. Budgets of one worker apply to both. A
 * runner process gets a successor only while the total memory has clear room
 * for one, and other runners are retired for the total as without it. A
 * successor that fails before it took a request is tried again after a pause, a
 * few times. Meanwhile the old worker may pass its request and age limits by a
 * tenth, but none of the other limits.
 *
 * Middleware keeps its worker while the handlers behind it run, and those may
 * need workers of their own. Its workers therefore have their own slots:
 * `maxWorkersPerProject`, `maxPoolSize` and the queue limits apply to
 * middleware and, separately, to all other work, so neither side waits for a
 * slot the other holds. The middleware of agents is a third group: it waits for
 * the whole turn of its agent, whose tools need workers. It shares the slots of
 * the other middleware, so the pool gets no larger. At most half of them, rounded
 * up, are for agents. One slot is always left to the other middleware, and one to
 * agents. From a `maxPoolSize` of 3, one project never gets all shared slots, nor
 * all of a group that has more than one. Each group has its own
 * slot even with `maxPoolSize` 1. The limit of busy threads does not apply to this
 * group, because such a worker mostly waits. Its counters and caches live in its
 * worker, so one with a process of its own has no request or age limit. The memory
 * that process reports bounds it instead. A worker of this group that computes
 * while all its turns wait for the host is stopped (see `host-wait-guard.ts`).
 *
 * Cold API routes can occupy every slot while waiting for agent metadata.
 * All projects share one extra slot for module descriptions requested during
 * route admission. The usual memory, timeout and queue limits still apply.
 *
 * Runaway work: each request has a wall-time budget (`requestWallTimeMs`).
 * When it is exceeded the pool terminates that project's worker, rejects the
 * request with `WorkerPoolLimitError` (`project-execution-limit-exceeded`,
 * 504), and the next admission starts a fresh worker. The project's other
 * requests on that worker, and every request on a worker replaced for its
 * memory or CPU budget, are rejected with `project-worker-restarted` (503 +
 * Retry-After). Other workers are not touched.
 *
 * Streamed responses: an API route that streams its body answers its caller
 * at the response head, which must arrive within the wall-time budget. The
 * request then stays in flight, counted against every limit above, until the
 * body ends. The body has its own limits (`streamIdleTimeoutMs`,
 * `streamTotalTimeoutMs`, `maxStreamedResponseBytes`); passing one replaces
 * the worker the same way. A cancelled route request is stopped inside its
 * worker, which is replaced only if it has not stopped within
 * `streamCancelGraceMs`.
 *
 * Memory: Deno web Workers (the only worker type that accepts scoped
 * `deno.permissions`) take no per-worker heap limit, and a worker that reaches
 * the V8 heap limit aborts the whole process. The pool therefore samples
 * process RSS (minus the host isolate's own heap growth) and attributes each
 * interval's growth to the workers that were busy, in proportion to busy time.
 * A worker whose attributed growth exceeds `workerMemoryBudgetBytes` is
 * terminated. This is a heuristic guard, not a hard boundary: a worker that
 * allocates faster than one sampling interval can still exhaust the process.
 * Hard limits require a separate process or container with an enforced limit.
 * A worker that runs in a runner process is measured directly instead: the
 * host reads its resident memory every `runnerMemorySampleIntervalMs`, or uses
 * the runner's own report from the last second where it cannot, and the same
 * budget bounds how far that figure has grown since the runner connected. This
 * too is a guard with a delay: a runner can pass its budget by what it takes on
 * between two samples, and a host that is busy samples late. A runtime decides how it
 * accounts resident memory, so the absolute figure is not comparable across
 * runtimes, while the growth over the runner's own start is.
 * `runnerMemoryTotalBudgetBytes` adds a total over all runners: past it, idle
 * runners are retired, least recently used first. A runner counts for the
 * figure it reports, of which the part from before it connected counts up to
 * `RUNNER_START_MEMORY_LIMIT_BYTES`. `runnerCpuBudgetMs` bounds the CPU time
 * one runner uses within a window.
 *
 * Start-up: a runner process takes longer to start than a worker.
 * `runnerSpareCount` keeps that many runners started ahead of time, so a
 * project's first request does not wait for one. A spare serves one project
 * and ends with that project's worker. Spares hold no pool slot and report no
 * memory, so they are outside `maxPoolSize` and the memory total.
 *
 * @module security/sandbox/worker-pool
 */

import { serverLogger } from "#veryfront/utils";
import {
  captureRequestContext,
  runOutsideRequests,
} from "#veryfront/utils/logger/request-context.ts";
import { getHeapStats } from "#veryfront/utils/memory/index.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { runWithoutRequestScopedFileCache } from "#veryfront/platform/request-context-access.ts";
import { getHostEnv, memoryUsage, unrefTimer } from "#veryfront/platform/compat/process.ts";
import { isNotFoundError } from "#veryfront/platform/compat/fs.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import {
  PROJECT_EXECUTION_LIMIT_EXCEEDED,
  PROJECT_WORKER_RESTARTED,
  SECURITY_VIOLATION,
  SERVICE_OVERLOADED,
  VeryfrontError,
} from "#veryfront/errors";
import { basename, dirname, resolve as resolvePath } from "#veryfront/compat/path";
import { fromFileUrl, toFileUrl } from "#veryfront/compat/path";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";
import { isHostProjectExecutionOverrideEnabled } from "#veryfront/security/host-execution-policy.ts";
import { resolve as resolveExtensionContract } from "#veryfront/extensions/contracts.ts";
import {
  IsolatedSsrRendererProviderName,
  snapshotIsolatedSsrRendererProvider,
} from "#veryfront/extensions/rendering/index.ts";
import { MAX_TIMER_DELAY_MS } from "#veryfront/utils/timer.ts";
import { fnv1aHash } from "#veryfront/utils/hash-utils.ts";
import { ProjectWorker, type ProjectWorkerOptions } from "./project-worker.ts";
import type { ProvisionalRender } from "./provisional-render.ts";
import { ProjectRunnerSpares } from "./project-runner-spares.ts";
import { HOST_WAIT_WINDOW_MS, type HostWaitClock, HostWaitGuard } from "./host-wait-guard.ts";
import { RUNNER_USAGE_REPORT_INTERVAL_MS } from "./runner-frame-codec.ts";
import {
  isInternalEgressOverrideEnabled,
  WORKER_INTERNAL_EGRESS_OVERRIDE_ENV,
} from "./worker-egress-guard.ts";
import { isWorkerGenerationInScope } from "./worker-generation.ts";
import { buildWorkerPermissions, getSourceRunnerReadPaths } from "./worker-permissions.ts";
import { type CpuBudget, projectConcurrencyForCpuBudget, resolveCpuBudget } from "./cpu-budget.ts";
import {
  isIsolatedApiPreparationSupported,
  ISOLATED_API_PREPARATION_UNSUPPORTED_REASON,
} from "./isolation-capability.ts";
import type {
  NameToolCall,
  PreparedReactRenderer,
  PreparedWorkerModule,
  ProjectWorkKind,
  RenderSSRRequest,
  RouteStreamBreach,
  RouteStreamLimits,
  WorkerHostServices,
  WorkerPoolConfig,
  WorkerRequest,
  WorkerResponse,
} from "./worker-types.ts";
import {
  DEFAULT_ROUTE_STREAM_LIMITS,
  DEFAULT_WORKER_POOL_CONFIG,
  PROJECT_WORK_KINDS,
} from "./worker-types.ts";

const logger = serverLogger.component("worker-pool");
const immediateAdmission = new AsyncLocalStorage<boolean>();
const routeAgentDiscovery = new AsyncLocalStorage<boolean>();

/** The API worker has authorized its request and waits for agent metadata. */
export function runWithRouteAgentDiscovery<T>(fn: () => T): T {
  return routeAgentDiscovery.run(true, fn);
}

/** Work requested by an admitted caller must not queue for a slot that caller holds. */
export function runWithImmediateWorkerAdmission<T>(fn: () => T): T {
  return immediateAdmission.run(true, fn);
}

export function requiresImmediateWorkerAdmission(): boolean {
  return immediateAdmission.getStore() === true;
}

const apply = Reflect.apply;
const stringToLowerCase = String.prototype.toLowerCase;
const stringTrim = String.prototype.trim;
const numberFromString = Number;
const numberIsSafeInteger = Number.isSafeInteger;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const HOST_HEAP_EVICTION_THRESHOLD_PERCENT = 70;
const HOST_HEAP_EVICTION_FRACTION = 0.25;
const WORKER_POOL_CONFIG_KEYS = new Set([
  "maxPoolSize",
  "idleTimeoutMs",
  "requestTimeoutMs",
  "healthCheckIntervalMs",
  "maxRequestsPerWorker",
  "maxWorkerAgeMs",
  "allowInternalEgress",
  "maxWorkersPerProject",
  "maxActiveRequestsPerProject",
  "maxWorkerThreadsPerProject",
  "maxConcurrentRequestsPerWorker",
  "maxQueuedRequestsPerProject",
  "maxQueuedRequests",
  "queueTimeoutMs",
  "requestWallTimeMs",
  "workerMemoryBudgetBytes",
  "memorySampleIntervalMs",
  "runnerMemorySampleIntervalMs",
  "runnerMemoryTotalBudgetBytes",
  "runnerCpuBudgetMs",
  "runnerCpuWindowMs",
  "runnerSpareCount",
  "streamIdleTimeoutMs",
  "streamTotalTimeoutMs",
  "maxStreamedResponseBytes",
  "streamCancelGraceMs",
]);
const ROUTE_STREAM_LIMIT_KEYS = Object.keys(DEFAULT_ROUTE_STREAM_LIMITS) as Array<
  keyof RouteStreamLimits
>;
/** What a request did to have its worker replaced, by stream breach. */
const STREAM_BREACH_DETAIL: Readonly<Record<RouteStreamBreach, string>> = Object.freeze({
  idle: "sent no response data within the stream idle limit",
  total: "streamed its response for longer than the stream time limit",
  bytes: "streamed a response larger than the stream size limit",
  cancel: "did not stop in time after it was cancelled",
});
/** Most runner processes the pool keeps started ahead of time. */
export const MAX_RUNNER_SPARE_COUNT = 16;
const MIB = 1024 * 1024;

/**
 * How much of the figure a runner reported when it connected counts towards
 * `runnerMemoryTotalBudgetBytes`. A runner's start costs the host about 49 MiB
 * (its first report under runc), so under a runtime that accounts memory as
 * the host does the whole figure counts. A sandboxed runtime can report far
 * more than the host has handed out: under gVisor's runsc one fresh runner
 * reports 675 MiB while the host counts 386 MiB for its whole container, the
 * server included. What a runner takes on after it connected counts in full
 * under every runtime.
 */
const RUNNER_START_MEMORY_LIMIT_BYTES = 128 * MIB;
/**
 * Shortest window a runner's CPU time is counted over. A runner reports once
 * per interval, so the reading at a window's edge may hold up to one interval
 * of the neighbouring window's work; five intervals keep that share small.
 */
export const MIN_RUNNER_CPU_WINDOW_MS = 5 * RUNNER_USAGE_REPORT_INTERVAL_MS;

/**
 * Per-project fairness and runaway limits. Kept beside the pool because they
 * are pool policy; `WorkerPoolConfig` carries the worker lifecycle settings.
 */
export interface WorkerPoolLimitConfig extends RouteStreamLimits {
  /** Most worker slots one project may hold at once, busy or idle (default: 4). */
  maxWorkersPerProject: number;
  /**
   * Most requests one project may have in flight at once per kind of work
   * (API, data, page render) (default: 8).
   */
  maxActiveRequestsPerProject: number;
  /**
   * Most busy worker threads one project may hold per kind of work (API,
   * data, page render). Defaults to `max(1, floor(cpus / 2))` of the process
   * CPU budget, capped by `maxWorkersPerProject`, which it must not exceed.
   * During a handover to a successor, one more may be busy.
   */
  maxWorkerThreadsPerProject: number;
  /**
   * Most requests one API, data or page render worker runs at once on its thread
   * (default: 8). A streamed page render has its worker to itself.
   */
  maxConcurrentRequestsPerWorker: number;
  /** Most requests one project may have queued; 0 disables queueing (default: 8). */
  maxQueuedRequestsPerProject: number;
  /** Most requests queued across all projects (default: 64). */
  maxQueuedRequests: number;
  /** Admission timeout (default: 10_000). Disposable work shares its own deadline with the queue. */
  queueTimeoutMs: number;
  /**
   * Wall-time budget of one admitted request; on expiry the project's worker
   * is terminated and replaced (default: `requestTimeoutMs`).
   */
  requestWallTimeMs: number;
  /**
   * Attributed process memory growth after which a worker is terminated
   * (default: 512 MiB). For a worker in a runner process of its own, the
   * growth is measured over the runner's first report, so the runtime's own
   * start-up cost is outside the budget and the runner's reported figure may
   * pass it by that much.
   */
  workerMemoryBudgetBytes: number;
  /** Interval between process memory samples (default: 250). */
  memorySampleIntervalMs: number;
  /**
   * Interval between checks of each runner process against
   * `workerMemoryBudgetBytes` (default: 50). Shorter than
   * `memorySampleIntervalMs`, because a runner can take on more than a
   * gigabyte in a second.
   */
  runnerMemorySampleIntervalMs: number;
  /**
   * Memory all runner processes together may hold before the pool retires
   * idle runners, least recently used first; 0 sets no total (default: 0).
   * This total is about the memory the host has handed out, so a runner
   * counts for the figure it reports, not only for the growth
   * `workerMemoryBudgetBytes` bounds. The part of that figure from before the
   * runner connected counts up to `RUNNER_START_MEMORY_LIMIT_BYTES`, because
   * a sandboxed runtime can report more there than the host has handed out.
   * `workerMemoryBudgetBytes` still bounds each runner on its own.
   */
  runnerMemoryTotalBudgetBytes: number;
  /**
   * CPU time one runner process may use within `runnerCpuWindowMs`, over all
   * its threads; a runner that uses more is terminated and replaced. 0 sets
   * no CPU budget (default: 0).
   */
  runnerCpuBudgetMs: number;
  /**
   * Length of the window `runnerCpuBudgetMs` is counted over (default:
   * 10_000, at least 5_000). A runner reports once a second, so a reading may
   * count up to a second of the window before.
   */
  runnerCpuWindowMs: number;
  /**
   * Runner processes kept started ahead of time, so a project's first request
   * does not wait for one to start; 0 keeps none (default: 0, at most 16).
   * Only a compiled host can start a runner before its project is known.
   */
  runnerSpareCount: number;
}

/** The per-project limits reported by {@link WorkerPool.getLimits}. */
export type WorkerPoolProjectLimitKey =
  | "maxWorkersPerProject"
  | "maxActiveRequestsPerProject"
  | "maxWorkerThreadsPerProject"
  | "maxConcurrentRequestsPerWorker";

/** The per-project limits a pool enforces. */
export type WorkerPoolProjectLimits = Pick<WorkerPoolLimitConfig, WorkerPoolProjectLimitKey>;

export const DEFAULT_WORKER_POOL_LIMITS: Readonly<
  Omit<WorkerPoolLimitConfig, "requestWallTimeMs" | "maxWorkerThreadsPerProject">
> = Object.freeze({
  maxWorkersPerProject: 4,
  maxActiveRequestsPerProject: 8,
  maxConcurrentRequestsPerWorker: 8,
  maxQueuedRequestsPerProject: 8,
  maxQueuedRequests: 64,
  queueTimeoutMs: 10_000,
  workerMemoryBudgetBytes: 512 * MIB,
  memorySampleIntervalMs: 250,
  runnerMemorySampleIntervalMs: 50,
  runnerMemoryTotalBudgetBytes: 0,
  runnerCpuBudgetMs: 0,
  runnerCpuWindowMs: 10_000,
  runnerSpareCount: 0,
  ...DEFAULT_ROUTE_STREAM_LIMITS,
});

/** Why the pool refused or stopped a request. */
export type WorkerPoolLimitReason =
  | "worker_busy"
  | "project_worker_limit"
  | "project_concurrency_limit"
  | "project_thread_limit"
  | "pool_capacity"
  | "project_queue_full"
  | "pool_queue_full"
  | "queue_timeout"
  | "wall_time_budget"
  | "memory_budget"
  | "cpu_budget"
  | "response_stream_limit"
  | "shutting_down";

/** Admission conditions that a queued request may wait out. */
const WAITABLE_LIMIT_REASONS: ReadonlySet<WorkerPoolLimitReason> = new Set([
  "worker_busy",
  "project_worker_limit",
  "project_concurrency_limit",
  "project_thread_limit",
  "pool_capacity",
]);

const RETRY_AFTER_SECONDS: Readonly<Record<WorkerPoolLimitReason, number>> = Object.freeze({
  worker_busy: 1,
  project_worker_limit: 1,
  project_concurrency_limit: 1,
  project_thread_limit: 1,
  pool_capacity: 1,
  project_queue_full: 1,
  pool_queue_full: 1,
  queue_timeout: 1,
  wall_time_budget: 5,
  memory_budget: 5,
  cpu_budget: 5,
  response_stream_limit: 5,
  shutting_down: 5,
});

/** Limits a worker is replaced for: the project's own code went past them. */
const BUDGET_LIMIT_REASONS: ReadonlySet<WorkerPoolLimitReason> = new Set([
  "wall_time_budget",
  "memory_budget",
  "cpu_budget",
  "response_stream_limit",
]);

/**
 * How a budget breach reached the request: `overran` when the request itself
 * ran past its wall-time budget, `worker-restarted` when its worker was
 * replaced under it. Admission refusals have no outcome.
 */
export type WorkerPoolBudgetOutcome = "overran" | "worker-restarted";

/** The registry definition a limit error answers with. */
function limitErrorDefinition(outcome: WorkerPoolBudgetOutcome | undefined) {
  if (outcome === undefined) return SERVICE_OVERLOADED;
  if (outcome === "overran") return PROJECT_EXECUTION_LIMIT_EXCEEDED;
  return PROJECT_WORKER_RESTARTED;
}

/** There is no started worker for a provisional render yet. One is on its way. */
export class WorkerStartingError extends Error {
  override name = "WorkerStartingError";

  /** `started` tells whether the worker could start. */
  constructor(readonly started: Promise<boolean>) {
    super("The worker for the provisional render is still starting");
  }
}

/**
 * A request refused or stopped by the pool's per-project limits.
 *
 * An admission refusal is `service-overloaded`: a 503 with
 * `Retry-After: retryAfterSeconds`, like `ProjectBuildLimitError`. A budget
 * breach names the project's code instead. The request that ran past its own
 * wall-time budget gets `project-execution-limit-exceeded` (504, no retry
 * delay). Every other request on the replaced worker gets
 * `project-worker-restarted` (503 with `Retry-After`).
 */
export class WorkerPoolLimitError extends VeryfrontError {
  readonly reason: WorkerPoolLimitReason;
  /** Seconds to send as `Retry-After`, or undefined when a retry is not advised. */
  readonly retryAfterSeconds: number | undefined;
  /** Set for budget breaches only. */
  readonly budgetOutcome: WorkerPoolBudgetOutcome | undefined;

  constructor(
    reason: WorkerPoolLimitReason,
    detail: string,
    budgetOutcome: WorkerPoolBudgetOutcome = "worker-restarted",
  ) {
    const outcome = BUDGET_LIMIT_REASONS.has(reason) ? budgetOutcome : undefined;
    const definition = limitErrorDefinition(outcome);
    super(detail, {
      slug: definition.slug,
      category: definition.category,
      status: definition.status,
      title: definition.title,
      suggestion: outcome === undefined
        ? "Retry later; the project exceeded its share of the shared worker pool"
        : definition.suggestion,
      detail,
    });
    this.name = "WorkerPoolLimitError";
    this.reason = reason;
    this.budgetOutcome = outcome;
    this.retryAfterSeconds = outcome === "overran" ? undefined : RETRY_AFTER_SECONDS[reason];
  }
}

/** Process memory reading used by the per-worker memory guard. */
export interface WorkerPoolMemorySample {
  /** Resident set size of the whole process, in bytes. */
  rss: number;
  /** Committed heap of the host isolate only, in bytes. */
  hostHeapTotal: number;
}
const nativeRealPathSync = typeof Deno !== "undefined" &&
    typeof Deno.realPathSync === "function"
  ? Deno.realPathSync.bind(Deno)
  : undefined;

/** Why a worker that starts ends by itself. Everything else ends it for others. */
const START_FAILURES: ReadonlySet<string | undefined> = new Set([
  "terminal",
  "not_ready",
  "memory_budget",
  "cpu_budget",
]);

/** Separates a worker key from the number of the worker that succeeds it. */
const SUCCESSOR_KEY_SEPARATOR = "#successor=";

/**
 * The share of its request and age limits after which a worker's successor
 * starts. The worker keeps serving until the successor has answered once.
 */
const HANDOVER_SHARE = 0.9;

/** How far a worker may pass those limits once a successor was started, as a share of them. */
const HANDOVER_MARGIN = 0.1;
/** Handovers at a time in the whole pool, as a share of its size. At least one. */
const HANDOVER_POOL_SHARE = 0.2;
/** The share of the runners' memory total a successor has to leave free. */
const HANDOVER_MEMORY_RESERVE = 0.1;

/** Successors tried for one worker, and the pause after the first failure, which then doubles. */
const MAX_SUCCESSOR_ATTEMPTS = 3;
const SUCCESSOR_RETRY_MS = 2_000;

/** Keeps provisional renders in workers of their own: throwing one away can end the worker. */
const PROVISIONAL_KEY_SUFFIX = "#provisional";
const DESCRIPTION_KEY_SUFFIX = "#agent-description";

/** The key callers use for a worker, whatever the pool added to it. */
function callerWorkerKey(workerKey: string): string {
  const index = workerKey.lastIndexOf(SUCCESSOR_KEY_SEPARATOR);
  const key = index === -1 ? workerKey : workerKey.slice(0, index);
  if (key.endsWith(DESCRIPTION_KEY_SUFFIX)) return key.slice(0, -DESCRIPTION_KEY_SUFFIX.length);
  return key.endsWith(PROVISIONAL_KEY_SUFFIX) ? key.slice(0, -PROVISIONAL_KEY_SUFFIX.length) : key;
}

/** The kind of work a worker does; thread limits are counted per kind. */
type WorkerWorkKind = "agent-description" | "api" | "data" | "render" | ProjectWorkKind;

/** Which slots a worker takes: middleware must not use up those of the code behind it. */
function slotsOf(
  kind: WorkerWorkKind,
): "middleware" | "agent-middleware" | "agent-description" | "other" {
  return kind === "middleware" || kind === "agent-middleware" || kind === "agent-description"
    ? kind
    : "other";
}

type WorkerSlots = ReturnType<typeof slotsOf>;

/** Both groups of middleware, which have `maxPoolSize` slots between them. */
const SHARED_SLOTS: readonly WorkerSlots[] = ["middleware", "agent-middleware"];

/** Whether the worker was already told to end, so its place is as good as free. */
function isEnding(entry: PoolEntry): boolean {
  return entry.limitBreach !== null || entry.shutdown !== null;
}

function isHeapUnderPressure(heapUsedPercent: number): boolean {
  return Number.isFinite(heapUsedPercent) &&
    heapUsedPercent >= HOST_HEAP_EVICTION_THRESHOLD_PERCENT;
}

function gaveWay(): WorkerPoolLimitError {
  return new WorkerPoolLimitError(
    "pool_capacity",
    "The worker made room for requests that need one",
  );
}

function isProjectWorkKind(kind: WorkerWorkKind): kind is ProjectWorkKind | "agent-description" {
  if (kind === "agent-description") return true;
  return (PROJECT_WORK_KINDS as readonly WorkerWorkKind[]).includes(kind);
}

function workKindOf(request: WorkerRequest): WorkerWorkKind {
  if (request.type === "render-ssr") return "render";
  if (request.type === "fetch-data") return "data";
  if (request.type === "run-work") return request.kind;
  return "api";
}

/** A runner process within its own budget, with what it counts for in the total. */
interface MeasuredRunner {
  projectId: string;
  entry: PoolEntry;
  bytes: number;
}

type RunInContext = ReturnType<typeof captureRequestContext>;

interface PoolEntry {
  /** A streamed render runs, which shares its worker with no other request. */
  streamsRender: boolean;
  /** It has only had provisional renders, so every other request goes before it. */
  givesWay: boolean;
  /** The key this worker is pooled under, including any successor suffix. */
  workerKey: string;
  worker: ProjectWorker;
  lastAccessedAt: number;
  createdAt: number;
  readPaths: string[];
  rendererModuleUrl: string | null;
  /** Runs work in the context of the request the worker was started for. */
  runInContext: RunInContext;
  /** Whether the worker is a process of its own that cannot import remote code. */
  isProjectProcess: boolean;
  activeRequests: number;
  /** Active requests that were cancelled and whose project code did not stop in time. */
  overdueRequests: number;
  /** A failed import stays cached until this multiplexed worker becomes idle. */
  retireOnIdle: boolean;
  /** Set while this worker prepares to take over from `from`. */
  warmUp: { readonly from: PoolEntry; ready: boolean } | undefined;
  /** A provisional render was thrown away: only what runs here finishes. */
  drains: boolean;
  /** Runs while accepted renders of a draining worker may still send requests. */
  lingerTimer: ReturnType<typeof setInterval> | undefined;
  /** Successors started for this worker so far. */
  successorAttempts: number;
  /** No other one starts before this time. */
  nextSuccessorAt: number;
  /** A successor serves this worker's key; it only finishes what it runs. */
  handedOver: boolean;
  retirementRequested: boolean;
  retirementReason?: string;
  releaseIdleListener: () => void;
  /** While it starts for later provisional renders: whether it did. */
  starting: Promise<boolean> | undefined;
  /** The shorter idle time the latest request asked for, if any. */
  idleTimeoutMs: number | undefined;
  /** Runs while the worker is idle and has such an idle time. */
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  shutdown: Promise<void> | null;
  healthCheckInFlight: boolean;
  preparedModuleCapacityReached: boolean;
  retired: Promise<void>;
  resolveRetired: () => void;
  retirementSettled: boolean;
  /** Fairness key: the logical project this worker serves. */
  projectKey: string;
  /** Kind of work this worker was created for. */
  kind: WorkerWorkKind;
  /** When the current request began, or null while idle. */
  busySince: number | null;
  /** Busy milliseconds already closed within the current memory interval. */
  busyMsInInterval: number;
  /** Process memory growth attributed to this worker so far. */
  attributedMemoryBytes: number;
  /** When the current CPU window of this worker's runner began, or null before the first reading. */
  cpuWindowStartedAt: number | null;
  /** What its runner counted for in the memory total at the last sample. */
  runnerBytes: number | undefined;
  /** CPU milliseconds the runner had reported when that window began. */
  cpuMsAtWindowStart: number;
  /** Set once the worker had a request that tells when it waits for the host. */
  waitGuard: HostWaitGuard | undefined;
  /** The limit this worker breached; set once, before termination. */
  limitBreach: WorkerPoolLimitError | null;
  /** Rejected on breach so in-flight callers observe the typed error. */
  breached: PromiseWithResolvers<never>;
}

interface QueuedAdmission {
  /** Runs work in the context of the request that waits. */
  runInContext: RunInContext;
  readonly sequence: number;
  readonly workerKey: string;
  readonly projectKey: string;
  readonly kind: WorkerWorkKind;
  readonly readPaths: string[];
  readonly renderer: IsolatedSsrRendererAdmission | undefined;
  readonly resolve: (entry: PoolEntry) => void;
  readonly reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
  /** Set when the key's scope is evicted while this request waits. */
  retireAfterAdmission: boolean;
  /** Detaches the caller's cancellation listener once settled. */
  detachAbort?: () => void;
}

type ResolvedWorkerPoolConfig = Required<WorkerPoolConfig> & WorkerPoolLimitConfig;

/** The error a cancelled request rejects with. */
function ignoreSettlement(): void {
  // Only that the promise settled matters, not how.
}

/** A promise that fulfils once `promise` settles, either way. */
function settlementOf(promise: Promise<unknown>): Promise<void> {
  return promise.then(ignoreSettlement, ignoreSettlement);
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error(String(reason));
}

/** Per-call options for {@link WorkerPool.execute}. */
export interface WorkerExecuteOptions {
  /**
   * Cancels the request. A queued request leaves the queue and is never
   * admitted. An admitted API route request is stopped inside its worker,
   * also while its response body streams; any other admitted request has its
   * worker terminated. The call rejects with the signal's reason unless it
   * has already resolved.
   */
  signal?: AbortSignal;
  /**
   * Host-owned identity of the project the request belongs to, such as its
   * project id. Per-project limits count every request with the same key
   * together, whatever its worker key or read roots. Pass it whenever several
   * projects share read roots (a hosted runtime serving many projects from
   * one base directory); without it, the read roots identify the project.
   */
  projectKey?: string;
  /**
   * Host-owned services this request's project code may call while it runs.
   * Each service must act only on what the request's project owns.
   */
  hostServices?: WorkerHostServices;
  /** Set by the host only for a module description, never an invocation. */
  describesModule?: boolean;
  /**
   * Time that work has once a worker takes it. The request's `timeoutMs` then only bounds the
   * wait for that worker, so a wait that is too long always ends as an overload.
   */
  runTimeoutMs?: number;
  /** Names the tool call this request runs. Only used in a worker that runs nothing else. */
  nameToolCall?: NameToolCall;
  /**
   * Makes a page render provisional: the caller decides later whether its
   * result counts, and may repeat it elsewhere. It never waits for a worker,
   * and only a worker process takes it. These renders have workers of their own,
   * as throwing one away can stop the worker. The caller must accept or discard
   * each one, also when it fails. Not together with `hostServices`, which the
   * worker calls without the gateway.
   */
  provisional?: ProvisionalRender;
  /**
   * Takes a free place, or an idle one of its own project, and nothing from
   * another project. Its worker ends first when a place is needed.
   */
  givesWay?: boolean;
  /** The React a page render needs instead of the one of the registered renderer. */
  renderer?: PreparedReactRenderer;
  /**
   * Rejects a cancelled request only once its project code has ended or its
   * worker stopped, for a caller that reports the code as stopped.
   */
  waitForStop?: boolean;
  /**
   * Retires the worker once it has been idle for this long after the request,
   * when that is sooner than the pool's `idleTimeoutMs`. The worker's latest
   * request decides.
   */
  idleTimeoutMs?: number;
  /**
   * Tells when the request has nothing to do until the host answers. A worker that
   * computes while all of its requests wait is stopped.
   */
  hostWait?: HostWaitClock;
}

/** The part of {@link ProjectRunnerSpares} the pool uses. */
export type RunnerSpares = Pick<ProjectRunnerSpares, "take" | "dispose">;

/** @internal Construction seam for deterministic lifecycle tests. */
export interface WorkerPoolDependencies {
  /**
   * Test/integration seam for constructing the managed worker. Production uses
   * ProjectWorker directly.
   */
  createWorker?: (options: ProjectWorkerOptions) => ProjectWorker;
  /** Test seam for the runners the pool keeps started ahead of time. */
  createRunnerSpares?: (count: number) => RunnerSpares;
  /** Test seam for deterministic host-memory pressure behavior. */
  getHeapUsedPercent?: () => number;
  /** Test seam for the extension contract resolved only on SSR admission. */
  resolveIsolatedSsrRendererProvider?: () => unknown;
  /** Test seam for process memory samples used by the per-worker memory guard. */
  readMemoryUsage?: () => WorkerPoolMemorySample;
  /** Test seam for the process CPU budget that sizes per-project concurrency. */
  resolveCpuBudget?: () => CpuBudget;
}

/** How soon to look again at a worker that was busy when its idle time ended. */
const BUSY_IDLE_RETRY_MS = 1_000;

/** How long requests that an accepted page left behind can go out of a draining worker. */
const RENDER_LINGER_MS = 30_000;

const FRAMED_SCOPE_PATTERN =
  /^veryfront-worker:v1:kind=\d+:[a-z]+:scope=(\d+:[A-Za-z0-9_=-]*):generation=/;

const WORKER_KEY_PARTS_PATTERN =
  /^veryfront-worker:v1:kind=\d+:([a-z]+):scope=\d+:([A-Za-z0-9_=-]*):generation=\d+:([0-9a-f]+)$/;
const EPHEMERAL_WORKER_KEY_PATTERN = /^([a-z]+)-ephemeral-/;

/**
 * Short digests of a worker key's parts, for logs. Requests that should share
 * a worker log the same digests, so the part whose digest differs between two
 * `Worker created` lines is the part that changed. The digests are 32-bit
 * one-way hashes: the generation part is already a SHA-256 of the env and
 * source policy, and no env value or credential reaches the log.
 */
function describeWorkerKey(workerKey: string, projectKey: string): Record<string, string> {
  const projectDigest = fnv1aHash(projectKey);
  const framed = WORKER_KEY_PARTS_PATTERN.exec(workerKey);
  if (framed) {
    return {
      keyKind: framed[1]!,
      scopeDigest: fnv1aHash(framed[2]!),
      generationDigest: fnv1aHash(framed[3]!),
      projectDigest,
    };
  }
  const ephemeral = EPHEMERAL_WORKER_KEY_PATTERN.exec(workerKey);
  return {
    keyKind: ephemeral ? `${ephemeral[1]}-ephemeral` : "unframed",
    keyDigest: fnv1aHash(workerKey),
    projectDigest,
  };
}

/** Fairness key from a caller-supplied project identity. */
function explicitProjectKey(projectKey: string | undefined): string | undefined {
  if (projectKey === undefined) return undefined;
  if (typeof projectKey !== "string" || projectKey.length === 0) {
    throw new TypeError("Worker pool projectKey must be a non-empty string");
  }
  return `project:${projectKey}`;
}

/**
 * The logical project a request belongs to, for fairness accounting, when the
 * caller supplied no `projectKey`.
 *
 * The caller's host-owned read roots (the project directory) identify the
 * project independently of the worker's lifecycle key, so API, data and
 * single-use workers of one project share one budget even though their
 * execution scopes differ. Without read roots, framed generation keys group
 * by scope, and any other key is its own project.
 */
function projectKeyOf(workerKey: string, normalizedCallerReadPaths: readonly string[]): string {
  if (normalizedCallerReadPaths.length > 0) {
    return `roots:${JSON.stringify(normalizedCallerReadPaths)}`;
  }
  const match = FRAMED_SCOPE_PATTERN.exec(workerKey);
  return match ? `scope:${match[1]}` : `key:${workerKey}`;
}

function readProcessMemory(): WorkerPoolMemorySample {
  const usage = memoryUsage();
  return { rss: usage.rss, hostHeapTotal: usage.heapTotal };
}

interface IsolatedSsrRendererAdmission {
  /** What a worker with this renderer is known by. */
  readonly moduleUrl: string;
  readonly readPaths: readonly string[];
  readonly reactRenderer?: PreparedReactRenderer;
}

/** A worker gets such a renderer when it starts, and no folder to read it from. */
function admitReactRenderer(reactRenderer: PreparedReactRenderer): IsolatedSsrRendererAdmission {
  const { version, sha256 } = reactRenderer;
  return { moduleUrl: `react:${version}:${sha256}`, readPaths: [], reactRenderer };
}

function canonicalizePath(path: string): string {
  const resolved = resolvePath(path);
  if (!nativeRealPathSync) return resolved;

  const unresolvedSegments: string[] = [];
  let candidate = resolved;

  while (true) {
    try {
      const physicalAncestor = nativeRealPathSync(candidate);
      return resolvePath(physicalAncestor, ...unresolvedSegments);
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }

    const rawParent = dirname(candidate);
    const parent = /^[A-Za-z]:$/.test(rawParent) && /^[A-Za-z]:\//.test(candidate)
      ? `${rawParent}/`
      : rawParent;
    if (parent === candidate) return resolved;

    const segment = basename(candidate);
    if (!segment || segment === "." || segment === "..") return resolved;
    unresolvedSegments.unshift(segment);
    candidate = parent;
  }
}

/**
 * Host flag: run each project's worker script in a runner process of its own
 * instead of a Worker in the host process. It changes where isolated code
 * runs, not which surfaces are isolated.
 */
export const WORKER_ISOLATION_PROCESS_ENV = "WORKER_ISOLATION_PROCESS";

/** @internal A host-owned switch. Read with captured intrinsics, so project code cannot change it. */
export function getHostEnvBoolean(key: string, fallback = false): boolean {
  const value = getHostEnv(key);
  if (value === undefined) return fallback;

  const trimmed = apply(stringTrim, value, []);
  const normalized = apply(stringToLowerCase, trimmed, []);
  switch (normalized) {
    case "1":
    case "true":
    case "yes":
      return true;
    case "0":
    case "false":
    case "no":
      return false;
    default:
      throw new TypeError(
        `${key} must be one of 1, 0, true, false, yes, or no`,
      );
  }
}

function getHostEnvInteger(
  key: string,
  fallback: number,
  maximum = MAX_SAFE_INTEGER,
): number {
  const value = getHostEnv(key);
  if (value === undefined) return fallback;

  const parsed = numberFromString(value);
  if (
    !numberIsSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > maximum
  ) {
    throw new RangeError(
      `${key} must be a positive safe integer no greater than ${maximum}`,
    );
  }
  return parsed;
}

function requirePositivePoolInteger(
  name: string,
  value: unknown,
  maximum = MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !numberIsSafeInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    throw new TypeError(
      `Worker pool ${name} must be a positive safe integer no greater than ${maximum}`,
    );
  }
  return value;
}

function requireNonNegativePoolInteger(
  name: string,
  value: unknown,
  maximum = MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !numberIsSafeInteger(value) ||
    value < 0 ||
    value > maximum
  ) {
    throw new TypeError(
      `Worker pool ${name} must be a non-negative safe integer no greater than ${maximum}`,
    );
  }
  return value;
}

function requireRunnerCpuWindow(value: unknown): number {
  const window = requirePositivePoolInteger("runnerCpuWindowMs", value, MAX_TIMER_DELAY_MS);
  if (window < MIN_RUNNER_CPU_WINDOW_MS) {
    throw new TypeError(
      `Worker pool runnerCpuWindowMs must be at least ${MIN_RUNNER_CPU_WINDOW_MS}`,
    );
  }
  return window;
}

function valueOrDefault<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

function snapshotWorkerPoolConfig(
  value: unknown,
): Readonly<Partial<WorkerPoolConfig & WorkerPoolLimitConfig>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Worker pool config must be a plain object");
  }

  let prototype: object | null;
  let keys: Array<string | symbol>;
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
  } catch {
    throw new TypeError("Worker pool config could not be inspected safely");
  }
  if (prototype !== null && prototype !== Object.prototype) {
    throw new TypeError("Worker pool config must be a plain object");
  }

  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== "string" || !WORKER_POOL_CONFIG_KEYS.has(key)) {
      throw new TypeError(
        `Worker pool config contains an unsupported ${
          typeof key === "string" ? `option: ${key}` : "symbol"
        }`,
      );
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new TypeError(`Worker pool config.${key} could not be inspected safely`);
    }
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError(`Worker pool config.${key} must be an own data property`);
    }
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot) as Readonly<Partial<WorkerPoolConfig & WorkerPoolLimitConfig>>;
}

function requirePoolBoolean(name: string, value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`Worker pool ${name} must be a boolean`);
  }
  return value;
}

function normalizeReadPaths(paths: Iterable<string | undefined>): string[] {
  const unique = new Set<string>();
  for (const path of paths) {
    if (!path) continue;
    const trimmed = path.trim();
    if (!trimmed) continue;
    unique.add(canonicalizePath(trimmed));
  }

  const canonicalRoots = [...unique].sort((left, right) => {
    if (left.length !== right.length) return left.length - right.length;
    return left < right ? -1 : left > right ? 1 : 0;
  });

  return canonicalRoots.filter((candidate, index) => {
    for (let rootIndex = 0; rootIndex < index; rootIndex++) {
      const root = canonicalRoots[rootIndex];
      if (root && isWithinDirectory(root, candidate)) return false;
    }
    return true;
  });
}

function sameOrderedPaths(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((path, index) => path === right[index]);
}

function captureIsolatedSsrRendererAdmission(value: unknown): IsolatedSsrRendererAdmission {
  const provider = snapshotIsolatedSsrRendererProvider(value);
  let modulePath: string;
  let readPaths: string[];
  try {
    modulePath = canonicalizePath(fromFileUrl(provider.moduleUrl));
    readPaths = normalizeReadPaths(
      provider.readRootUrls.map((rootUrl) => fromFileUrl(rootUrl)),
    );
  } catch (cause) {
    throw new TypeError("Isolated SSR renderer provider contains an invalid local path", {
      cause,
    });
  }

  for (const readPath of readPaths) {
    if (dirname(readPath) === readPath) {
      throw new TypeError("Isolated SSR renderer read roots must not grant filesystem-root access");
    }
    let metadata: Deno.FileInfo;
    try {
      metadata = Deno.statSync(readPath);
    } catch (cause) {
      throw new TypeError("Isolated SSR renderer read root is unavailable", { cause });
    }
    if (!metadata.isDirectory) {
      throw new TypeError("Isolated SSR renderer read roots must be directories");
    }
  }

  let moduleMetadata: Deno.FileInfo;
  try {
    moduleMetadata = Deno.statSync(modulePath);
  } catch (cause) {
    throw new TypeError("Isolated SSR renderer module is unavailable", { cause });
  }
  if (!moduleMetadata.isFile) {
    throw new TypeError("Isolated SSR renderer moduleUrl must identify a file");
  }
  if (!readPaths.some((readPath) => isWithinDirectory(readPath, modulePath))) {
    throw new TypeError("Isolated SSR renderer moduleUrl is outside its declared read roots");
  }

  return Object.freeze({
    moduleUrl: toFileUrl(modulePath).href,
    readPaths: Object.freeze(readPaths),
  });
}

/** Requests a worker can stop on their own, without being replaced. */
function isCancellableRequest(request: WorkerRequest): boolean {
  return request.type === "execute-app-route" || request.type === "execute-pages-route" ||
    request.type === "run-work";
}

/** The module as a worker takes it, or an error when it may not run on that worker. */
function admitModule(
  { runsIn, ...module }: PreparedWorkerModule,
  isProjectProcess: boolean,
): PreparedWorkerModule {
  if (runsIn !== undefined && !(runsIn === "project-process" && isProjectProcess)) {
    throw SECURITY_VIOLATION.create({
      detail: "This module runs only in a process of its project, and this worker is not one",
    });
  }
  return module;
}

/** The request with every module admitted to the worker of `entry`. */
function admitModules<T extends WorkerRequest>(request: T, entry: PoolEntry): T {
  const admit = (module: PreparedWorkerModule) => admitModule(module, entry.isProjectProcess);
  const { module, pageModule, layoutModules } = request as {
    module?: PreparedWorkerModule;
    pageModule?: PreparedWorkerModule;
    layoutModules?: PreparedWorkerModule[];
  };
  return {
    ...request,
    ...(module ? { module: admit(module) } : {}),
    ...(pageModule ? { pageModule: admit(pageModule) } : {}),
    ...(layoutModules ? { layoutModules: layoutModules.map(admit) } : {}),
  };
}

function hasPreparedModule(request: WorkerRequest): boolean {
  return request.type === "execute-app-route" ||
    request.type === "execute-pages-route" ||
    request.type === "inspect-api-route-methods" ||
    request.type === "run-work" ||
    (request.type === "fetch-data" && request.module !== undefined);
}

export class WorkerPool {
  private pool = new Map<string, PoolEntry>();
  private workerShutdowns = new Set<Promise<void>>();
  private readonly config: ResolvedWorkerPoolConfig;
  private readonly createWorker: (options: ProjectWorkerOptions) => ProjectWorker;
  private readonly createRunnerSpares: (count: number) => RunnerSpares;
  /** Started with the first runner process, so an unused pool starts none. */
  private runnerSpares: RunnerSpares | null = null;
  private readonly getHeapUsedPercent: () => number;
  private readonly resolveIsolatedSsrRendererProvider: () => unknown;
  private readonly readMemoryUsage: () => WorkerPoolMemorySample;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private readonly queue: QueuedAdmission[] = [];
  private readonly disposableEntries = new Map<
    string,
    { entries: Set<PoolEntry>; offline: boolean }
  >();
  private queueSequence = 0;
  private pumping = false;
  private pumpAgain = false;
  private lastMemorySample: WorkerPoolMemorySample | null = null;
  private lastMemorySampleAt = 0;

  private cleanupInterval: ReturnType<typeof setInterval> | undefined;
  private healthCheckInterval: ReturnType<typeof setInterval> | undefined;
  private memoryInterval: ReturnType<typeof setInterval> | undefined;
  private runnerMemoryInterval: ReturnType<typeof setInterval> | undefined;

  constructor(
    config: Partial<WorkerPoolConfig & WorkerPoolLimitConfig> = {},
    dependencies: WorkerPoolDependencies = {},
  ) {
    const input = snapshotWorkerPoolConfig(config);
    const maxPoolSize = requirePositivePoolInteger(
      "maxPoolSize",
      valueOrDefault(input.maxPoolSize, DEFAULT_WORKER_POOL_CONFIG.maxPoolSize),
    );
    const requestTimeoutMs = requirePositivePoolInteger(
      "requestTimeoutMs",
      valueOrDefault(input.requestTimeoutMs, DEFAULT_WORKER_POOL_CONFIG.requestTimeoutMs),
      MAX_TIMER_DELAY_MS,
    );
    const maxWorkersPerProject = requirePositivePoolInteger(
      "maxWorkersPerProject",
      valueOrDefault(
        input.maxWorkersPerProject,
        Math.min(DEFAULT_WORKER_POOL_LIMITS.maxWorkersPerProject, maxPoolSize),
      ),
      maxPoolSize,
    );
    let cpuBudget: CpuBudget | undefined;
    if (input.maxWorkerThreadsPerProject === undefined) {
      cpuBudget = (dependencies.resolveCpuBudget ?? resolveCpuBudget)();
    }
    const streamLimits = {} as RouteStreamLimits;
    for (const key of ROUTE_STREAM_LIMIT_KEYS) {
      streamLimits[key] = requirePositivePoolInteger(
        key,
        valueOrDefault(input[key], DEFAULT_ROUTE_STREAM_LIMITS[key]),
        key === "maxStreamedResponseBytes" ? undefined : MAX_TIMER_DELAY_MS,
      );
    }
    this.config = {
      ...streamLimits,
      maxWorkersPerProject,
      maxActiveRequestsPerProject: requirePositivePoolInteger(
        "maxActiveRequestsPerProject",
        valueOrDefault(
          input.maxActiveRequestsPerProject,
          DEFAULT_WORKER_POOL_LIMITS.maxActiveRequestsPerProject,
        ),
      ),
      maxConcurrentRequestsPerWorker: requirePositivePoolInteger(
        "maxConcurrentRequestsPerWorker",
        valueOrDefault(
          input.maxConcurrentRequestsPerWorker,
          DEFAULT_WORKER_POOL_LIMITS.maxConcurrentRequestsPerWorker,
        ),
      ),
      maxWorkerThreadsPerProject: requirePositivePoolInteger(
        "maxWorkerThreadsPerProject",
        valueOrDefault(
          input.maxWorkerThreadsPerProject,
          Math.min(projectConcurrencyForCpuBudget(cpuBudget?.cpus ?? 1), maxWorkersPerProject),
        ),
        maxWorkersPerProject,
      ),
      maxQueuedRequestsPerProject: requireNonNegativePoolInteger(
        "maxQueuedRequestsPerProject",
        valueOrDefault(
          input.maxQueuedRequestsPerProject,
          DEFAULT_WORKER_POOL_LIMITS.maxQueuedRequestsPerProject,
        ),
      ),
      maxQueuedRequests: requireNonNegativePoolInteger(
        "maxQueuedRequests",
        valueOrDefault(input.maxQueuedRequests, DEFAULT_WORKER_POOL_LIMITS.maxQueuedRequests),
      ),
      queueTimeoutMs: requirePositivePoolInteger(
        "queueTimeoutMs",
        valueOrDefault(input.queueTimeoutMs, DEFAULT_WORKER_POOL_LIMITS.queueTimeoutMs),
        MAX_TIMER_DELAY_MS,
      ),
      requestWallTimeMs: requirePositivePoolInteger(
        "requestWallTimeMs",
        valueOrDefault(input.requestWallTimeMs, requestTimeoutMs),
        MAX_TIMER_DELAY_MS,
      ),
      workerMemoryBudgetBytes: requirePositivePoolInteger(
        "workerMemoryBudgetBytes",
        valueOrDefault(
          input.workerMemoryBudgetBytes,
          DEFAULT_WORKER_POOL_LIMITS.workerMemoryBudgetBytes,
        ),
      ),
      memorySampleIntervalMs: requirePositivePoolInteger(
        "memorySampleIntervalMs",
        valueOrDefault(
          input.memorySampleIntervalMs,
          DEFAULT_WORKER_POOL_LIMITS.memorySampleIntervalMs,
        ),
        MAX_TIMER_DELAY_MS,
      ),
      runnerMemorySampleIntervalMs: requirePositivePoolInteger(
        "runnerMemorySampleIntervalMs",
        valueOrDefault(
          input.runnerMemorySampleIntervalMs,
          DEFAULT_WORKER_POOL_LIMITS.runnerMemorySampleIntervalMs,
        ),
        MAX_TIMER_DELAY_MS,
      ),
      runnerMemoryTotalBudgetBytes: requireNonNegativePoolInteger(
        "runnerMemoryTotalBudgetBytes",
        valueOrDefault(
          input.runnerMemoryTotalBudgetBytes,
          DEFAULT_WORKER_POOL_LIMITS.runnerMemoryTotalBudgetBytes,
        ),
      ),
      runnerCpuBudgetMs: requireNonNegativePoolInteger(
        "runnerCpuBudgetMs",
        valueOrDefault(input.runnerCpuBudgetMs, DEFAULT_WORKER_POOL_LIMITS.runnerCpuBudgetMs),
      ),
      runnerCpuWindowMs: requireRunnerCpuWindow(
        valueOrDefault(input.runnerCpuWindowMs, DEFAULT_WORKER_POOL_LIMITS.runnerCpuWindowMs),
      ),
      runnerSpareCount: requireNonNegativePoolInteger(
        "runnerSpareCount",
        valueOrDefault(input.runnerSpareCount, DEFAULT_WORKER_POOL_LIMITS.runnerSpareCount),
        MAX_RUNNER_SPARE_COUNT,
      ),
      maxPoolSize,
      idleTimeoutMs: requireNonNegativePoolInteger(
        "idleTimeoutMs",
        valueOrDefault(
          input.idleTimeoutMs,
          DEFAULT_WORKER_POOL_CONFIG.idleTimeoutMs,
        ),
        MAX_TIMER_DELAY_MS,
      ),
      requestTimeoutMs,
      healthCheckIntervalMs: requirePositivePoolInteger(
        "healthCheckIntervalMs",
        valueOrDefault(
          input.healthCheckIntervalMs,
          DEFAULT_WORKER_POOL_CONFIG.healthCheckIntervalMs,
        ),
        MAX_TIMER_DELAY_MS,
      ),
      maxRequestsPerWorker: requirePositivePoolInteger(
        "maxRequestsPerWorker",
        valueOrDefault(
          input.maxRequestsPerWorker,
          DEFAULT_WORKER_POOL_CONFIG.maxRequestsPerWorker,
        ),
      ),
      maxWorkerAgeMs: requireNonNegativePoolInteger(
        "maxWorkerAgeMs",
        valueOrDefault(
          input.maxWorkerAgeMs,
          DEFAULT_WORKER_POOL_CONFIG.maxWorkerAgeMs,
        ),
        MAX_TIMER_DELAY_MS,
      ),
      allowInternalEgress: requirePoolBoolean(
        "allowInternalEgress",
        valueOrDefault(
          input.allowInternalEgress,
          DEFAULT_WORKER_POOL_CONFIG.allowInternalEgress,
        ),
      ),
    };
    this.createWorker = dependencies.createWorker ?? ((options) => new ProjectWorker(options));
    this.createRunnerSpares = dependencies.createRunnerSpares ??
      ((count) => new ProjectRunnerSpares(count));
    this.getHeapUsedPercent = dependencies.getHeapUsedPercent ??
      (() => getHeapStats().heapUsedPercent);
    this.resolveIsolatedSsrRendererProvider = dependencies.resolveIsolatedSsrRendererProvider ??
      (() => resolveExtensionContract(IsolatedSsrRendererProviderName));
    this.readMemoryUsage = dependencies.readMemoryUsage ?? readProcessMemory;
    runOutsideRequests(() =>
      logger.debug("Worker pool sized", {
        maxPoolSize: this.config.maxPoolSize,
        maxWorkersPerProject: this.config.maxWorkersPerProject,
        maxActiveRequestsPerProject: this.config.maxActiveRequestsPerProject,
        maxWorkerThreadsPerProject: this.config.maxWorkerThreadsPerProject,
        maxConcurrentRequestsPerWorker: this.config.maxConcurrentRequestsPerWorker,
        cpuBudget: cpuBudget?.cpus,
        cpuBudgetSource: cpuBudget?.source ?? "configured",
      })
    );
    this.startCleanup();
    this.startHealthChecks();
    this.startMemorySampling();
  }

  /**
   * Get or create a worker for the given project.
   *
   * This is a low-level lookup without an admission lease. Production request
   * paths should use `execute` or `executeStream` so acquisition and work
   * registration are atomic with respect to eviction.
   */
  getOrCreateWorker(
    projectId: string,
    readPaths: string[],
  ): ProjectWorker {
    return this.getOrCreateWorkerForAdmission(projectId, readPaths);
  }

  private getOrCreateWorkerForAdmission(
    projectId: string,
    readPaths: string[],
    renderer?: IsolatedSsrRendererAdmission,
    callerProjectKey?: string,
    kind: WorkerWorkKind = renderer ? "render" : "api",
    successorOf?: PoolEntry,
    provisional = false,
  ): ProjectWorker {
    if (this.shuttingDown) {
      throw this.createOverloadError("Worker pool is shutting down");
    }

    const normalizedReadPaths = normalizeReadPaths(readPaths);
    const rendererModuleUrl = renderer?.moduleUrl ?? null;
    const existing = this.pool.get(projectId);
    if (existing) {
      const readPathsChanged = !sameOrderedPaths(existing.readPaths, normalizedReadPaths);
      const rendererChanged = existing.rendererModuleUrl !== rendererModuleUrl;

      if (this.isTerminal(existing)) {
        this.requestRetirement(projectId, existing, "terminal");
      } else if (readPathsChanged || rendererChanged) {
        this.requestRetirement(projectId, existing, "read_paths_changed");
        if (this.pool.get(projectId) === existing) {
          throw this.createOverloadError(
            "Worker is finishing active requests before applying changed permissions",
          );
        }
      } else if (existing.retirementRequested) {
        this.tryFinalizeRetirement(projectId, existing);
        if (this.pool.get(projectId) === existing) {
          throw this.createOverloadError(
            "Worker is retiring and cannot accept new requests",
          );
        }
      } else if (this.shouldRecycle(existing)) {
        this.requestRetirement(projectId, existing, this.recycleReason(existing));
        if (this.pool.get(projectId) === existing) {
          throw this.createOverloadError(
            "Worker reached its lifecycle limit and is finishing active requests",
          );
        }
      } else {
        existing.lastAccessedAt = Date.now();
        return existing.worker;
      }
    }

    const projectKey = callerProjectKey ?? projectKeyOf(projectId, normalizedReadPaths);
    const disposable = this.disposableEntries.get(callerWorkerKey(projectId));
    if (kind === "eval" && disposable?.offline) this.ensureRoomForEvalTool(projectKey);
    if (!successorOf) this.ensureCapacityForAdmission(projectKey, kind, provisional);

    const runner = getHostEnvBoolean(WORKER_ISOLATION_PROCESS_ENV, false) ? "process" : "worker";
    const permissions = buildWorkerPermissions(
      runner === "process"
        ? [...normalizedReadPaths, ...getSourceRunnerReadPaths()]
        : normalizedReadPaths,
    );
    if (runner === "process") this.startRunnerMemorySampling();
    if (runner === "process" && this.config.runnerSpareCount > 0) {
      this.runnerSpares ??= this.createRunnerSpares(this.config.runnerSpareCount);
    }
    // With no network permission ProjectWorker starts neither the HTTP nor the socket broker.
    if (disposable?.offline) permissions.net = false;
    const worker = this.createWorker({
      projectId,
      permissions,
      requestTimeoutMs: this.config.requestTimeoutMs,
      routeStreamLimits: this.routeStreamLimits(),
      allowInternalEgress: disposable?.offline ? false : this.config.allowInternalEgress,
      ...(renderer?.reactRenderer
        ? { reactRenderer: renderer.reactRenderer }
        : { isolatedSsrRendererModuleUrl: rendererModuleUrl ?? undefined }),
      rendersPagesOnly: kind === "render",
      runner,
      ...(runner === "process" && this.runnerSpares ? { runnerSpares: this.runnerSpares } : {}),
      ...(kind === "render" && runner === "process"
        ? {
          onProvisionalClose: (lingers: boolean) => {
            const entry = this.pool.get(projectId);
            if (entry?.worker === worker) this.drainWorker(projectId, entry, lingers);
          },
        }
        : {}),
    });

    worker.start();

    const now = Date.now();
    let resolveRetired!: () => void;
    const retired = new Promise<void>((resolve) => {
      resolveRetired = resolve;
    });
    const entry: PoolEntry = {
      workerKey: projectId,
      worker,
      lastAccessedAt: now,
      createdAt: now,
      readPaths: normalizedReadPaths,
      rendererModuleUrl,
      runInContext: captureRequestContext(),
      isProjectProcess: runner === "process" && permissions.import === false,
      activeRequests: 0,
      streamsRender: false,
      givesWay: provisional,
      overdueRequests: 0,
      retireOnIdle: false,
      warmUp: successorOf && { from: successorOf, ready: false },
      drains: false,
      lingerTimer: undefined,
      successorAttempts: 0,
      nextSuccessorAt: 0,
      handedOver: false,
      retirementRequested: false,
      releaseIdleListener: () => {},
      idleTimeoutMs: undefined,
      idleTimer: undefined,
      shutdown: null,
      healthCheckInFlight: false,
      starting: undefined,
      preparedModuleCapacityReached: false,
      retired,
      resolveRetired,
      retirementSettled: false,
      projectKey,
      kind,
      busySince: null,
      busyMsInInterval: 0,
      attributedMemoryBytes: 0,
      cpuWindowStartedAt: null,
      runnerBytes: undefined,
      cpuMsAtWindowStart: 0,
      waitGuard: undefined,
      limitBreach: null,
      breached: Promise.withResolvers<never>(),
    };
    // The breach promise is only raced by in-flight requests.
    entry.breached.promise.catch(() => {});
    entry.releaseIdleListener = worker.onIdle(() => {
      this.handleWorkerIdle(projectId, entry);
    });
    this.pool.set(projectId, entry);
    disposable?.entries.add(entry);

    logger.debug("Worker created", {
      ...describeWorkerKey(projectId, projectKey),
      workKind: kind,
      projectWorkers: this.countWorkers([slotsOf(kind)], projectKey),
      poolSize: this.pool.size,
    });

    return worker;
  }

  /**
   * Execute a request in a project worker. Convenience method that
   * combines getOrCreateWorker + execute.
   */
  execute(
    projectId: string,
    readPaths: string[],
    request: WorkerRequest,
    options: WorkerExecuteOptions = {},
  ): Promise<WorkerResponse> {
    return this.executeOnWorker(projectId, readPaths, request, options);
  }

  private executeOnWorker(
    callerId: string,
    readPaths: string[],
    request: WorkerRequest,
    options: WorkerExecuteOptions,
    callerKey = callerId,
  ): Promise<WorkerResponse> {
    const { provisional } = options;
    if (provisional && options.hostServices) {
      return Promise.reject(
        new TypeError("A provisional render cannot use host services"),
      );
    }
    const projectId = provisional ? `${callerId}${PROVISIONAL_KEY_SUFFIX}` : callerId;
    const signal = provisional
      ? AbortSignal.any([provisional.signal, ...(options.signal ? [options.signal] : [])])
      : options.signal;
    let callerProjectKey: string | undefined;
    try {
      this.validateRequestModulePaths(readPaths, request);
      callerProjectKey = explicitProjectKey(options.projectKey);
      signal?.throwIfAborted();
    } catch (error) {
      return Promise.reject(error);
    }

    return withSpan(
      "workerPool.execute",
      async () => {
        const renderer = request.type === "render-ssr"
          ? this.admitRenderer(options.renderer)
          : undefined;
        const admittedReadPaths = renderer ? [...readPaths, ...renderer.readPaths] : readPaths;
        const projectKey = callerProjectKey ??
          projectKeyOf(callerKey, normalizeReadPaths(readPaths));
        const kind = workKindOf(request);
        const canRetryCapacity = hasPreparedModule(request);
        let capacityRolloverConsumed = false;
        if (provisional?.options.needsStartedWorker) {
          this.requireStartedWorker(projectId, admittedReadPaths, renderer, projectKey, kind);
        }

        const isWork = request.type === "run-work";
        while (true) {
          // Work never waits for a worker to retire; admission picks a successor.
          // Nor does a request that a started successor can take.
          if (!isWork) this.handOverIfDue(projectId);
          const retiringEntry = isWork
            ? undefined
            : this.pool.get(this.requestWorkerKey(projectId, kind));
          if (
            canRetryCapacity &&
            retiringEntry?.preparedModuleCapacityReached
          ) {
            if (capacityRolloverConsumed) {
              throw this.createOverloadError(
                "Prepared API module capacity was reached again after worker rollover",
              );
            }
            capacityRolloverConsumed = true;
            await retiringEntry.retired;
          }

          let entry: PoolEntry;
          let queuedAt: number | undefined;
          try {
            // A private worker cannot multiplex slow calls. Let them queue within
            // the call budget, subject to the same queue, CPU and worker limits.
            // An eval's deadline covers the entire dataset. Its worker keeps the pool queue limit.
            const callBudget =
              isWork && request.kind !== "eval" && this.disposableEntries.has(projectId)
                ? request.timeoutMs
                : undefined;
            const admitted = this.acquire(
              projectId,
              admittedReadPaths,
              renderer,
              projectKey,
              kind,
              signal,
              callBudget,
              provisional !== undefined || options.givesWay === true,
              options.describesModule,
            );
            if (callBudget !== undefined && admitted instanceof Promise) queuedAt = Date.now();
            // Immediate admission stays synchronous so the worker receives the
            // request in the caller's turn; only queued admissions await.
            entry = admitted instanceof Promise ? await admitted : admitted;
            entry.idleTimeoutMs = options.idleTimeoutMs;
          } catch (error) {
            const current = this.pool.get(this.requestWorkerKey(projectId, kind));
            if (
              canRetryCapacity &&
              !isWork &&
              !capacityRolloverConsumed &&
              current?.preparedModuleCapacityReached
            ) {
              capacityRolloverConsumed = true;
              await current.retired;
              continue;
            }
            throw error;
          }

          const response = await this.runForCaller(
            entry.workerKey,
            entry,
            request,
            signal,
            options,
            options.waitForStop,
            queuedAt,
            provisional,
          );

          if (response.type !== "prepared-module-capacity") return response;

          if (!canRetryCapacity) {
            throw this.createOverloadError(
              "Worker returned an invalid prepared-module capacity signal",
            );
          }
          if (capacityRolloverConsumed) {
            throw this.createOverloadError(
              "Prepared API module capacity was reached again after worker rollover",
            );
          }

          capacityRolloverConsumed = true;
          if (!isWork) {
            this.handOverIfDue(projectId);
            if (!entry.handedOver) await entry.retired;
          }
        }
      },
      { "workerPool.requestType": request.type },
    );
  }

  /**
   * The host can render the page of a provisional render while its worker
   * starts. Throws while there is no started one, and starts one for later.
   */
  private requireStartedWorker(
    callerKey: string,
    readPaths: string[],
    renderer: IsolatedSsrRendererAdmission | undefined,
    projectKey: string,
    kind: WorkerWorkKind,
  ): void {
    const workerKey = this.requestWorkerKey(callerKey, kind);
    let entry = this.pool.get(workerKey);
    if (!entry || !this.canReuseFor(entry, readPaths, renderer)) {
      const threadLimit = this.config.maxWorkerThreadsPerProject;
      if (this.countProjectBusyThreads(projectKey, kind) >= threadLimit) {
        throw new WorkerPoolLimitError(
          "project_thread_limit",
          `Project busy worker thread limit reached (${threadLimit})`,
        );
      }
      // The visitor who came first may be gone before it answers.
      entry = runWithoutRequestScopedFileCache(() => {
        this.getOrCreateWorkerForAdmission(
          workerKey,
          readPaths,
          renderer,
          projectKey,
          kind,
          undefined,
          true,
        );
        const created = this.pool.get(workerKey);
        if (created) created.starting = this.finishStart(created);
        return created;
      });
    }
    if (entry?.starting !== undefined) throw new WorkerStartingError(entry.starting);
  }

  /**
   * Whether a provisional render finds its worker started. Only a forecast:
   * the worker can end before the render asks for it.
   */
  hasStartedWorkerForProvisional(callerId: string): boolean {
    const key = this.requestWorkerKey(`${callerId}${PROVISIONAL_KEY_SUFFIX}`, "render");
    const entry = this.pool.get(key);
    return entry !== undefined && entry.starting === undefined && !entry.retirementRequested &&
      !this.isTerminal(entry) && !this.shouldRecycle(entry);
  }

  /** Whether the worker answers. One that does not is retired, unless something else ended it. */
  private async finishStart(entry: PoolEntry): Promise<boolean> {
    const answers = await this.waitForAnswer(entry);
    entry.starting = undefined;
    if (entry.retirementRequested) this.tryFinalizeRetirement(entry.workerKey, entry);
    else if (!answers) this.requestRetirement(entry.workerKey, entry, "not_ready");
    this.pumpQueue();
    return answers || !START_FAILURES.has(entry.retirementReason);
  }

  /** Whether a new worker answers. A process can start slowly on a busy server. */
  private async waitForAnswer(entry: PoolEntry): Promise<boolean> {
    entry.healthCheckInFlight = true;
    try {
      return await entry.worker.isHealthy(this.config.requestTimeoutMs);
    } catch {
      return false; // expected: the caller retires a worker that cannot answer
    } finally {
      entry.healthCheckInFlight = false;
    }
  }

  /**
   * The current worker, a spare key, the least busy worker with a cached
   * failure, and a successor that has not taken over yet.
   */
  private requestWorkerCandidates(callerKey: string) {
    let free: string | undefined;
    let current: PoolEntry | undefined;
    let draining: PoolEntry | undefined;
    let warming: PoolEntry | undefined;
    let settled = false;
    // One more than the slots, for a successor beside them.
    for (let number = 1; number <= this.config.maxWorkersPerProject + 1; number++) {
      const key = number === 1 ? callerKey : `${callerKey}${SUCCESSOR_KEY_SEPARATOR}${number}`;
      const entry = this.pool.get(key);
      if (!entry) {
        free ??= key;
      } else if (entry.warmUp) {
        if (!entry.retirementRequested) warming = entry;
      } else if (entry.handedOver || entry.drains || settled) {
        continue;
      } else if (entry.retirementRequested || !entry.retireOnIdle) {
        current = entry;
        settled = entry.activeRequests > 0 || entry.retirementRequested;
      } else if (!draining || entry.activeRequests < draining.activeRequests) {
        draining = entry;
      }
    }
    return { current, free, draining, warming };
  }

  /**
   * Prefer a fresh worker after a failed import. A busy API or data worker
   * still costs a thread, even while its stream waits for I/O. If there is
   * no spare thread or slot, multiplex on that worker until it goes idle.
   * Request-count and age limits bound admission even under continuous traffic;
   * a successor started before those limits takes over once it has answered.
   * Normal admission still checks permissions, lifecycle and request limits.
   */
  private requestWorkerKey(callerKey: string, kind: WorkerWorkKind): string {
    if (kind !== "api" && kind !== "data" && kind !== "render") return callerKey;
    const { current, free, draining, warming } = this.requestWorkerCandidates(callerKey);
    if (warming) {
      const serving = current ?? draining;
      if (!serving || this.isTerminal(serving)) return warming.workerKey;
      // Its first request loads the module, so the others stay where they are.
      if (warming.warmUp?.ready && warming.activeRequests === 0) return warming.workerKey;
    }
    if (!draining || current?.retirementRequested || current?.activeRequests) {
      if (current) return current.workerKey;
      // A worker that has handed over takes nothing, even without its successor.
      const first = this.pool.get(callerKey);
      return first?.handedOver || first?.drains ? free ?? callerKey : callerKey;
    }
    const project = draining.projectKey;
    const givesWay = callerKey.endsWith(PROVISIONAL_KEY_SUFFIX);
    if (
      this.countProjectBusyThreads(project, kind, givesWay) >=
        this.config.maxWorkerThreadsPerProject
    ) {
      return draining.workerKey;
    }
    if (current) return current.workerKey;
    const hasSlot = (limit: number, ofProject?: string) =>
      this.countWorkers(["other"], ofProject) < limit ||
      this.findSlotHolder(["other"], givesWay, ofProject, project) !== undefined;
    if (
      free && hasSlot(this.config.maxWorkersPerProject, project) &&
      hasSlot(this.config.maxPoolSize)
    ) return free;
    return draining.workerKey;
  }

  /**
   * The key of the worker that takes a new work request. A worker that has to
   * be replaced first finishes what it runs, which can take minutes for work.
   * New work then starts on a successor.
   */
  private workerKeyForWork(workerKey: string): string {
    let free: string | undefined;
    for (let number = 1; number <= this.config.maxWorkersPerProject; number++) {
      const key = number === 1 ? workerKey : `${workerKey}${SUCCESSOR_KEY_SEPARATOR}${number}`;
      const entry = this.pool.get(key);
      if (entry && !entry.retirementRequested && !this.isTerminal(entry)) {
        if (!this.shouldRecycle(entry)) return key;
        if (this.isBusy(entry)) this.requestRetirement(key, entry, this.recycleReason(entry));
      }
      // Admission replaces a worker that is idle and due.
      if (!entry || !this.isBusy(entry)) free ??= key;
    }
    return free ?? workerKey;
  }

  /**
   * Atomically admit and execute a streaming request.
   *
   * The pool admission is held until the worker protocol completes, or until
   * the consumer cancels or encounters an error. Already-buffered chunks remain
   * readable independently after protocol completion releases the admission.
   * This closes the get-or-create/execute gap for streaming callers.
   */
  executeStream(
    projectId: string,
    readPaths: string[],
    request: RenderSSRRequest,
  ): ReadableStream<Uint8Array> {
    this.validateRequestModulePaths(readPaths, request);
    const renderer = captureIsolatedSsrRendererAdmission(
      this.resolveIsolatedSsrRendererProvider(),
    );
    const entry = this.admitRequest(
      projectId,
      [...readPaths, ...renderer.readPaths],
      renderer,
      projectKeyOf(projectId, normalizeReadPaths(readPaths)),
      "render",
      true,
    );

    // Armed before the worker starts its own stream timeout, so with equal
    // durations the pool's budget fires first and the caller gets the typed
    // error.
    let overrun: WorkerPoolLimitError | undefined;
    const wallTimeBudget = this.startWallTimeBudget(entry.workerKey, entry, (error) => {
      overrun = error;
    });

    let source: ReadableStream<Uint8Array>;
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      // Streams are admitted at once or refused; they never queue, because
      // callers receive the stream synchronously.
      source = entry.worker.executeStream(admitModules(request, entry));
      reader = source.getReader();
    } catch (error) {
      clearTimeout(wallTimeBudget);
      this.completeRequest(entry.workerKey, entry);
      throw error;
    }

    let admissionReleased = false;
    let readerReleased = false;
    let releaseIdleListener = () => {};

    const releaseAdmission = () => {
      if (admissionReleased) return;
      admissionReleased = true;
      clearTimeout(wallTimeBudget);
      releaseIdleListener();
      this.completeRequest(entry.workerKey, entry);
    };
    const releaseReader = () => {
      if (readerReleased) return;
      readerReleased = true;
      try {
        reader.releaseLock();
      } catch {
        // A pending read holds the lock until it settles. Admission release is
        // independent and still occurs from the worker-idle signal.
      }
    };

    try {
      const unsubscribe = entry.worker.onIdle(releaseAdmission);
      releaseIdleListener = unsubscribe;

      // A custom source may finish synchronously before listener registration.
      // Also clean up correctly if an onIdle implementation invokes the
      // callback synchronously while it is being registered.
      if (admissionReleased) {
        unsubscribe();
      } else if (!entry.worker.hasPendingRequests) {
        releaseAdmission();
      }
    } catch (error) {
      void reader.cancel(error).catch(() => {});
      releaseAdmission();
      releaseReader();
      throw error;
    }

    try {
      return new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          try {
            const result = await reader.read();
            if (result.done) {
              releaseAdmission();
              releaseReader();
              controller.close();
              return;
            }
            controller.enqueue(result.value);
          } catch (error) {
            releaseAdmission();
            releaseReader();
            controller.error(overrun ?? entry.limitBreach ?? error);
          }
        },
        cancel: async (reason) => {
          try {
            await reader.cancel(reason);
          } finally {
            releaseAdmission();
            releaseReader();
          }
        },
      });
    } catch (error) {
      void reader.cancel(error).catch(() => {});
      releaseAdmission();
      releaseReader();
      throw error;
    }
  }

  /** Runs one request in a fresh worker and stops it before returning to the caller. */
  async executeDisposable(
    projectId: string,
    readPaths: string[],
    request: Extract<WorkerRequest, { type: "run-work" }>,
    options: WorkerExecuteOptions & { offline?: boolean } = {},
  ): Promise<WorkerResponse> {
    const workerId = `work-ephemeral-${crypto.randomUUID()}`;
    const entries = new Set<PoolEntry>();
    this.disposableEntries.set(workerId, { entries, offline: options.offline === true });
    try {
      return await this.executeOnWorker(workerId, readPaths, request, {
        ...options,
        waitForStop: true,
      }, projectId);
    } finally {
      try {
        for (const entry of entries) {
          this.requestRetirement(entry.workerKey, entry, "explicit");
          await this.terminateEntry(entry);
        }
      } finally {
        this.disposableEntries.delete(workerId);
      }
    }
  }

  /**
   * Evict a specific project's worker.
   */
  evictWorker(projectId: string): void {
    this.markQueuedForRetirement((workerKey) => callerWorkerKey(workerKey) === projectId);
    for (const [workerKey, entry] of this.pool) {
      if (callerWorkerKey(workerKey) !== projectId) continue;
      if (this.pool.get(workerKey) === entry) this.requestRetirement(workerKey, entry, "explicit");
    }
  }

  /**
   * Retire every worker belonging to one logical execution scope.
   *
   * Generation ownership is matched using the complete versioned, framed
   * identity, never a raw scope prefix. Busy generations finish their current
   * requests before eviction.
   */
  evictWorkerScope(scopeId: string): void {
    if (!scopeId) return;

    this.markQueuedForRetirement((workerKey) =>
      callerWorkerKey(workerKey) === scopeId ||
      isWorkerGenerationInScope(callerWorkerKey(workerKey), scopeId)
    );
    for (const [projectId, entry] of [...this.pool.entries()]) {
      if (
        callerWorkerKey(projectId) !== scopeId &&
        !isWorkerGenerationInScope(callerWorkerKey(projectId), scopeId)
      ) {
        continue;
      }
      if (this.pool.get(projectId) !== entry) continue;
      this.requestRetirement(projectId, entry, "scope_eviction");
    }
  }

  private routeStreamLimits(): RouteStreamLimits {
    const limits = {} as RouteStreamLimits;
    for (const key of ROUTE_STREAM_LIMIT_KEYS) limits[key] = this.config[key];
    return limits;
  }

  /** Queued requests for evicted keys still run, on a worker retired afterwards. */
  private markQueuedForRetirement(matches: (workerKey: string) => boolean): void {
    for (const queued of this.queue) {
      if (matches(queued.workerKey)) queued.retireAfterAdmission = true;
    }
  }

  /** The per-project limits in force, after defaults and clamping. */
  getLimits(): Readonly<WorkerPoolProjectLimits> {
    return Object.freeze({
      maxWorkersPerProject: this.config.maxWorkersPerProject,
      maxActiveRequestsPerProject: this.config.maxActiveRequestsPerProject,
      maxWorkerThreadsPerProject: this.config.maxWorkerThreadsPerProject,
      maxConcurrentRequestsPerWorker: this.config.maxConcurrentRequestsPerWorker,
    });
  }

  /** Get pool statistics for monitoring. */
  getStats(): {
    poolSize: number;
    maxPoolSize: number;
    workers: Record<string, {
      status: string;
      requestCount: number;
      hasPending: boolean;
      activeRequests: number;
      retiring: boolean;
      idleMs: number;
      ageMs: number;
    }>;
  } {
    const workers: Record<string, {
      status: string;
      requestCount: number;
      hasPending: boolean;
      activeRequests: number;
      retiring: boolean;
      idleMs: number;
      ageMs: number;
    }> = {};
    const now = Date.now();

    for (const [id, entry] of this.pool) {
      workers[id] = {
        status: entry.worker.status,
        requestCount: entry.worker.requestCount,
        hasPending: entry.worker.hasPendingRequests,
        activeRequests: entry.activeRequests,
        retiring: entry.retirementRequested || entry.retireOnIdle,
        idleMs: now - entry.lastAccessedAt,
        ageMs: now - entry.createdAt,
      };
    }

    return {
      poolSize: this.pool.size,
      maxPoolSize: this.config.maxPoolSize,
      workers,
    };
  }

  /**
   * Get aggregate metrics suitable for Prometheus exposition.
   */
  getMetrics(): {
    /** Current number of active workers, of all groups of work together */
    workerPoolSize: number;
    /** Configured maximum worker count, for all middleware and, separately, for all other work */
    workerPoolCapacity: number;
    /** Total requests processed across all workers */
    totalRequestsProcessed: number;
    /** Number of workers with pending requests (busy) */
    busyWorkers: number;
    /** Number of crashed workers (cleaned up at next health check) */
    crashedWorkers: number;
    /** Requests waiting for admission across all projects */
    queuedRequests: number;
  } {
    let totalRequests = 0;
    let busy = 0;
    let crashed = 0;

    for (const [, entry] of this.pool) {
      totalRequests += entry.worker.requestCount;
      if (entry.worker.hasPendingRequests) busy++;
      if (entry.worker.status === "crashed") crashed++;
    }

    return {
      workerPoolSize: this.pool.size,
      workerPoolCapacity: this.config.maxPoolSize,
      totalRequestsProcessed: totalRequests,
      busyWorkers: busy,
      crashedWorkers: crashed,
      queuedRequests: this.queue.length,
    };
  }

  /**
   * Shutdown the pool and wait for every managed worker to become quiescent.
   * Concurrent calls share one completion promise.
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;

    const completion = Promise.withResolvers<void>();
    this.shutdownPromise = completion.promise;
    this.shuttingDown = true;

    if (this.cleanupInterval) clearInterval(this.cleanupInterval);
    if (this.healthCheckInterval) clearInterval(this.healthCheckInterval);
    if (this.memoryInterval) clearInterval(this.memoryInterval);
    this.cleanupInterval = undefined;
    this.healthCheckInterval = undefined;
    this.memoryInterval = undefined;
    if (this.runnerMemoryInterval) clearInterval(this.runnerMemoryInterval);
    this.runnerMemoryInterval = undefined;

    for (const queued of this.queue.splice(0)) {
      this.settleQueued(queued);
      queued.reject(
        new WorkerPoolLimitError("shutting_down", "Worker pool is shutting down"),
      );
    }

    const entries = [...this.pool.values()];
    this.pool.clear();
    for (const entry of entries) {
      entry.releaseIdleListener();
      const shutdown = this.terminateEntry(entry);
      void shutdown.then(() => this.settleRetirement(entry));
    }

    const spares = this.runnerSpares;
    this.runnerSpares = null;
    const sparesStopped = spares ? spares.dispose() : Promise.resolve();
    void Promise.all([this.drainWorkerShutdowns(), sparesStopped]).then(() => {
      for (const entry of entries) this.settleRetirement(entry);
      runOutsideRequests(() => logger.debug("Worker pool shut down"));
      completion.resolve();
    });
    return completion.promise;
  }

  // -----------------------------------------------------------------------
  // Private — Cleanup & Eviction
  // -----------------------------------------------------------------------

  private startCleanup(): void {
    // Run idle eviction every 30 seconds
    this.cleanupInterval = runOutsideRequests(() =>
      setInterval(() => {
        this.evictIdleWorkers();
      }, 30_000)
    );

    unrefTimer(this.cleanupInterval);
  }

  private startMemorySampling(): void {
    // Baseline before any admission, so growth in the first interval is charged.
    this.sampleMemory();
    this.memoryInterval = runOutsideRequests(() =>
      setInterval(() => {
        this.sampleMemory();
      }, this.config.memorySampleIntervalMs)
    );

    unrefTimer(this.memoryInterval);
  }

  /** Runs once the pool has had a runner process; there is nothing to check before. */
  private startRunnerMemorySampling(): void {
    if (this.runnerMemoryInterval !== undefined) return;
    this.runnerMemoryInterval = runOutsideRequests(() =>
      setInterval(() => {
        this.enforceRunnerMemoryBudgets();
      }, this.config.runnerMemorySampleIntervalMs)
    );

    unrefTimer(this.runnerMemoryInterval);
  }

  /**
   * Attribute process memory growth since the last sample to the workers that
   * were busy in that interval, in proportion to busy time, and terminate a
   * worker whose attributed growth exceeds the budget.
   *
   * Deno web Workers expose no per-isolate heap statistics to the host and
   * accept no heap limit, so this is the closest available per-worker signal.
   * Growth of the host isolate's own heap is excluded. Idle workers accrue
   * nothing, so a quiet project is never charged for another's allocation.
   */
  private sampleMemory(): void {
    // Runners have measures of their own, so their limits do not depend on the
    // host's figures being available.
    const measured: MeasuredRunner[] = [];
    this.enforceRunnerMemoryBudgets(measured);
    this.enforceRunnerMemoryTotal(measured);
    this.enforceRunnerCpuBudgets();
    this.enforceHostWaits();
    let sample: WorkerPoolMemorySample;
    try {
      sample = this.readMemoryUsage();
    } catch (error) {
      logger.debug("Process memory statistics unavailable for worker guard", { error });
      return;
    }
    const now = Date.now();
    const previous = this.lastMemorySample;
    const intervalStart = this.lastMemorySampleAt;
    this.lastMemorySample = sample;
    this.lastMemorySampleAt = now;

    const busyMs = new Map<PoolEntry, number>();
    let totalBusyMs = 0;
    for (const entry of this.pool.values()) {
      let ms = entry.busyMsInInterval;
      if (entry.busySince !== null) ms += now - Math.max(entry.busySince, intervalStart);
      entry.busyMsInInterval = 0;
      if (ms > 0) {
        busyMs.set(entry, ms);
        totalBusyMs += ms;
      }
    }
    if (!previous || totalBusyMs === 0) return;
    if (!Number.isFinite(sample.rss) || !Number.isFinite(sample.hostHeapTotal)) return;

    const growth = (sample.rss - previous.rss) -
      Math.max(0, sample.hostHeapTotal - previous.hostHeapTotal);
    // Map iteration tolerates the deletions a breach makes.
    for (const [projectId, entry] of this.pool) {
      const ms = busyMs.get(entry);
      // A charge ends with its worker, so a worker that stays gets none.
      if (ms === undefined || this.keepsMiddlewareState(entry)) continue;
      entry.attributedMemoryBytes = Math.max(
        0,
        entry.attributedMemoryBytes + growth * (ms / totalBusyMs),
      );
      if (entry.attributedMemoryBytes > this.config.workerMemoryBudgetBytes) {
        this.breachWorker(
          projectId,
          entry,
          new WorkerPoolLimitError(
            "memory_budget",
            `Worker exceeded its ${
              Math.round(this.config.workerMemoryBudgetBytes / MIB)
            } MiB memory budget; the worker was replaced`,
          ),
        );
      }
    }
  }

  /**
   * A worker that runs in a process of its own keeps its allocations out of
   * this process, so the budget is applied to the memory its runner reports.
   * A runtime decides how it accounts a process's resident memory, and a
   * sandboxed one charges the runner for its own start-up cost, so only the
   * growth over the figure the runner started from is comparable across
   * runtimes; that is what the budget bounds. A runner that has stopped
   * reporting is replaced as well: an unmeasured runner would have no budget
   * at all.
   *
   * The total over all runners is about the memory the host has handed out,
   * not about one project's use, so it counts the reported figure. The part
   * of it from before the runner connected is the part a sandboxed runtime
   * inflates, so that part counts up to `RUNNER_START_MEMORY_LIMIT_BYTES`.
   * Runners within their budget are added to `measured` for that total.
   */
  private enforceRunnerMemoryBudgets(measured?: MeasuredRunner[]): void {
    // Map iteration tolerates the deletions a breach makes.
    for (const [projectId, entry] of this.pool) {
      let bytes: number | undefined;
      let growth: number | undefined;
      try {
        growth = entry.worker.readRunnerMemoryGrowthBytes?.();
        // Only the total needs this figure, and reading it is not free.
        bytes = measured && entry.worker.readRunnerMemoryBytes?.();
      } catch (error) {
        entry.runInContext(() =>
          logger.debug("Runner memory statistics unavailable for worker guard", { error })
        );
        bytes = Number.POSITIVE_INFINITY;
        growth = Number.POSITIVE_INFINITY;
      }
      if (growth === undefined) continue;
      if (growth <= this.config.workerMemoryBudgetBytes) {
        if (measured && bytes !== undefined) {
          entry.runnerBytes = Math.min(bytes, growth + RUNNER_START_MEMORY_LIMIT_BYTES);
          measured.push({ projectId, entry, bytes: entry.runnerBytes });
        }
        continue;
      }
      this.breachWorker(
        projectId,
        entry,
        new WorkerPoolLimitError(
          "memory_budget",
          `Worker exceeded its ${
            Math.round(this.config.workerMemoryBudgetBytes / MIB)
          } MiB memory budget; the worker was replaced`,
        ),
      );
    }
  }

  /**
   * A runner reports the CPU time of its whole process, so work on any of its
   * threads counts, with or without a request in flight. The time is counted
   * over consecutive windows, and a runner is stopped as soon as it has used
   * more than the budget within one. A runner whose usage cannot be read is
   * left to the memory guard, which replaces it.
   */
  private enforceRunnerCpuBudgets(): void {
    const budget = this.config.runnerCpuBudgetMs;
    if (budget === 0) return;
    const window = this.config.runnerCpuWindowMs;
    const now = Date.now();
    // Map iteration tolerates the deletions a breach makes.
    for (const [projectId, entry] of this.pool) {
      let cpuMs: number | undefined;
      try {
        cpuMs = entry.worker.readRunnerCpuMs?.();
      } catch {
        continue;
      }
      if (cpuMs === undefined) continue;
      if (entry.cpuWindowStartedAt === null) {
        entry.cpuWindowStartedAt = now;
        entry.cpuMsAtWindowStart = cpuMs;
        continue;
      }
      // A sample can come later than the window ends: the pool samples on its
      // own interval, and a busy host delays timers. The span then covers more
      // than one window, so the allowance grows with it.
      const windows = Math.max(1, (now - entry.cpuWindowStartedAt) / window);
      if (cpuMs - entry.cpuMsAtWindowStart > budget * windows) {
        this.breachWorker(
          projectId,
          entry,
          new WorkerPoolLimitError(
            "cpu_budget",
            `Worker used more than ${budget} ms of CPU time within ${window} ms; the worker was replaced`,
          ),
        );
        continue;
      }
      if (now - entry.cpuWindowStartedAt >= window) {
        entry.cpuWindowStartedAt = now;
        entry.cpuMsAtWindowStart = cpuMs;
      }
    }
  }

  /**
   * Stop a worker that computes although all its requests wait for the host. A
   * cancelled request that did not stop in time has no work to do either.
   * Without a process of its own, a worker reports no CPU time. It then has to
   * answer a ping, so only code that never yields is found.
   */
  private enforceHostWaits(): void {
    // The time of day can be set back, which would make a window look short.
    const now = performance.now();
    // Map iteration tolerates the deletions a breach makes.
    for (const [workerKey, entry] of this.pool) {
      const guard = entry.waitGuard;
      if (!guard || isEnding(entry)) continue;
      if (!entry.isProjectProcess) {
        if (guard.countWaiting() + entry.overdueRequests >= entry.activeRequests) {
          void this.pingWaitingWorker(workerKey, entry, guard);
        }
        continue;
      }
      let cpuMs: number | undefined;
      try {
        cpuMs = entry.worker.readRunnerCpuMs?.();
      } catch {
        continue;
      }
      const works = guard.size + entry.overdueRequests < entry.activeRequests;
      if (cpuMs !== undefined && guard.overran(now, cpuMs, works)) {
        this.stopBusyWaiter(workerKey, entry);
      }
    }
  }

  private async pingWaitingWorker(
    workerKey: string,
    entry: PoolEntry,
    guard: HostWaitGuard,
  ): Promise<void> {
    if (entry.activeRequests === 0 || entry.healthCheckInFlight || !guard.startPing()) return;
    entry.healthCheckInFlight = true;
    let answers: boolean;
    try {
      answers = await entry.worker.isHealthy(HOST_WAIT_WINDOW_MS);
    } catch {
      answers = false;
    } finally {
      entry.healthCheckInFlight = false;
      this.pumpQueue();
    }
    const waits = guard.countWaiting() + entry.overdueRequests >= entry.activeRequests;
    if (!answers && waits && entry.activeRequests > 0 && !isEnding(entry)) {
      this.stopBusyWaiter(workerKey, entry);
    }
  }

  private stopBusyWaiter(workerKey: string, entry: PoolEntry): void {
    this.breachWorker(
      workerKey,
      entry,
      new WorkerPoolLimitError(
        "cpu_budget",
        "The worker kept computing while it only had to wait for the server; it was replaced",
      ),
    );
  }

  /** Whether the worker only has provisional renders and so ends to free memory. */
  private giveWayForMemory(workerKey: string, entry: PoolEntry, reason: string): boolean {
    if (!entry.givesWay || this.pool.get(workerKey) !== entry) return false;
    if (this.isBusy(entry)) this.breachWorker(workerKey, entry, gaveWay());
    else {
      this.stopLingering(entry);
      this.requestRetirement(workerKey, entry, reason);
    }
    return true;
  }

  /**
   * Each runner may be within its own budget while all of them together are
   * more than the host has. Past the configured total, idle runners are
   * retired, least recently used first, until the rest fit. A busy runner is
   * never stopped for the total: its own budget is the limit on it. Only one
   * that gives way is, and before any idle one.
   */
  private enforceRunnerMemoryTotal(measured: MeasuredRunner[]): void {
    const budget = this.config.runnerMemoryTotalBudgetBytes;
    if (budget === 0) return;
    // The second worker of a handover must not cost any other its place.
    const counted = measured.filter(({ entry }) => !this.isBesideSlots(entry));
    let total = 0;
    for (const { bytes } of counted) total += bytes;
    if (total <= budget) return;

    // Workers that give way go first, even busy ones.
    let retired = 0;
    for (const { projectId, entry, bytes } of counted) {
      if (total <= budget) break;
      if (!this.giveWayForMemory(projectId, entry, "runner_memory_total")) continue;
      total -= bytes;
      retired++;
    }

    const idle = counted
      .filter(({ projectId, entry }) =>
        this.pool.get(projectId) === entry && !this.isBusy(entry) &&
        (!entry.retirementRequested || entry.lingerTimer !== undefined)
      )
      .sort((a, b) => a.entry.lastAccessedAt - b.entry.lastAccessedAt);
    for (const { projectId, entry, bytes } of idle) {
      if (total <= budget) break;
      this.stopLingering(entry);
      this.requestRetirement(projectId, entry, "runner_memory_total");
      total -= bytes;
      retired++;
    }
    const detail = {
      retired,
      runners: counted.length,
      budgetMiB: Math.round(budget / MIB),
      remainingMiB: Math.round(total / MIB),
    };
    if (total > budget) {
      logger.warn("Runner processes exceed their total memory budget with none idle", detail);
    } else {
      logger.debug("Retired idle runners over the total memory budget", detail);
    }
  }

  private startHealthChecks(): void {
    this.healthCheckInterval = runOutsideRequests(() =>
      setInterval(() => {
        void this.checkHealth();
      }, this.config.healthCheckIntervalMs)
    );

    unrefTimer(this.healthCheckInterval);
  }

  private evictIdleWorkers(): void {
    const now = Date.now();

    for (const [projectId, entry] of [...this.pool.entries()]) {
      if (this.pool.get(projectId) !== entry) continue;

      if (entry.retirementRequested) {
        this.tryFinalizeRetirement(projectId, entry);
        continue;
      }

      const idleTime = now - entry.lastAccessedAt;

      if (idleTime > this.config.idleTimeoutMs && !this.isBusy(entry)) {
        this.requestRetirement(projectId, entry, "idle_timeout");
      }
    }
  }

  /** Each grading worker waits on a separate tool worker. Keep room for one to make progress. */
  private ensureRoomForEvalTool(projectKey: string): void {
    let total = 0;
    let project = 0;
    for (const entry of this.pool.values()) {
      if (
        entry.kind !== "eval" ||
        !this.disposableEntries.get(callerWorkerKey(entry.workerKey))?.offline
      ) continue;
      total++;
      if (entry.projectKey === projectKey) project++;
    }
    // Project work also leaves a worker for serving requests.
    if (project >= this.config.maxWorkersPerProject - 2) {
      throw new WorkerPoolLimitError(
        "project_worker_limit",
        "A tool eval needs a worker for its tool",
      );
    }
    if (total >= this.config.maxPoolSize - 1) {
      throw new WorkerPoolLimitError("pool_capacity", "Tool evals need a worker for their tools");
    }
  }

  /** Work can take minutes, so it leaves one of the project's workers to its requests. */
  private ensureWorkLeavesWorker(projectKey: string): void {
    const limit = Math.max(1, this.config.maxWorkersPerProject - 1);
    const isWork = (entry: PoolEntry) =>
      entry.projectKey === projectKey && isProjectWorkKind(entry.kind) &&
      slotsOf(entry.kind) === "other";
    const countWork = () => [...this.pool.values()].filter(isWork).length;
    if (countWork() < limit) return;
    const victim = this.findIdleVictim(isWork);
    if (victim) this.retireVictim(...victim, "project_worker_limit");
    if (countWork() < limit) return;
    throw new WorkerPoolLimitError(
      "project_worker_limit",
      `Project worker limit for work reached (${limit}); all of these workers are busy`,
    );
  }

  private ensureCapacityForAdmission(
    projectKey: string,
    kind: WorkerWorkKind,
    provisional: boolean,
  ): void {
    const slots = slotsOf(kind);
    if (isProjectWorkKind(kind) && slots === "other") this.ensureWorkLeavesWorker(projectKey);
    this.ensureSlot([slots], this.projectSlots(slots), provisional, projectKey, projectKey);
    const sharedLimit = Math.max(SHARED_SLOTS.length, this.config.maxPoolSize);
    const shares = SHARED_SLOTS.includes(slots);
    // So that one project cannot take all slots with both groups together.
    const ofProject = Math.max(SHARED_SLOTS.length, sharedLimit - 1);
    if (shares) this.ensureSlot(SHARED_SLOTS, ofProject, provisional, projectKey, projectKey);

    if (provisional) this.requireMemoryForProvisional();
    this.ensureSlot([slots], this.poolSlots(slots), provisional, projectKey);
    if (shares) this.ensureSlot(SHARED_SLOTS, sharedLimit, provisional, projectKey);
  }

  /** Make room in these slots below `limit`, for the whole pool or `ofProject`, or refuse. */
  private ensureSlot(
    slots: readonly WorkerSlots[],
    limit: number,
    provisional: boolean,
    projectKey: string,
    ofProject?: string,
  ): void {
    this.freeSlot(slots, limit, provisional, ofProject, projectKey);
    const size = this.countWorkers(slots, ofProject);
    if (size < limit) return;
    throw ofProject === undefined
      ? new WorkerPoolLimitError(
        "pool_capacity",
        `Worker pool capacity reached (${size}/${limit}); all workers are busy or retiring`,
      )
      : new WorkerPoolLimitError(
        "project_worker_limit",
        `Project worker limit reached (${limit}); all of the project's workers are busy`,
      );
  }

  /** The most workers one group can have. */
  private poolSlots(slots: WorkerSlots): number {
    const { maxPoolSize } = this.config;
    if (slots === "agent-description") return 1;
    if (slots === "agent-middleware") return Math.ceil(maxPoolSize / 2);
    // One is for agents: a route behind this middleware may wait for an agent that needs it.
    return slots === "middleware" ? Math.max(1, maxPoolSize - 1) : maxPoolSize;
  }

  /** The most workers of one group that one project can have. It never gets all middleware slots. */
  private projectSlots(slots: WorkerSlots): number {
    const limit = this.config.maxWorkersPerProject;
    if (!SHARED_SLOTS.includes(slots)) return limit;
    return Math.min(limit, Math.max(1, this.poolSlots(slots) - 1));
  }

  private admitRenderer(reactRenderer?: PreparedReactRenderer): IsolatedSsrRendererAdmission {
    return reactRenderer
      ? admitReactRenderer(reactRenderer)
      : captureIsolatedSsrRendererAdmission(this.resolveIsolatedSsrRendererProvider());
  }

  /**
   * Make room for one more worker of the pool, or of the project. A worker that
   * gives way ends for any other request, even while it is busy, and then an idle
   * one is replaced. A provisional render only replaces what its project has idle.
   */
  private freeSlot(
    slots: readonly WorkerSlots[],
    limit: number,
    provisional: boolean,
    ofProject: string | undefined,
    projectKey = ofProject,
  ): void {
    if (this.countWorkers(slots, ofProject) < limit) return;
    const holder = this.findSlotHolder(slots, provisional, ofProject, projectKey);
    if (!holder) return;
    if (!provisional && holder[1].givesWay) {
      this.breachWorker(...holder, gaveWay());
      return;
    }
    this.retireVictim(
      ...holder,
      ofProject === undefined ? "capacity_lru" : "project_worker_limit",
    );
  }

  /** The worker that ends for a slot: one that gives way, or else an idle one. */
  private findSlotHolder(
    slots: readonly WorkerSlots[],
    provisional: boolean,
    ofProject: string | undefined,
    projectKey: string | undefined,
  ): [string, PoolEntry] | undefined {
    const eligible = (entry: PoolEntry) =>
      slots.includes(slotsOf(entry.kind)) &&
      (ofProject === undefined || entry.projectKey === ofProject);
    if (provisional) {
      return this.findIdleVictim((entry) => eligible(entry) && entry.projectKey === projectKey);
    }
    return [...this.pool].find(([, entry]) =>
      entry.givesWay && !isEnding(entry) && !this.isBesideSlots(entry) && eligible(entry)
    ) ?? this.findIdleVictim(eligible);
  }

  /** End the project's provisional renders of this kind, so that they count for no limit. */
  private giveWayInProject(projectKey: string, kind: WorkerWorkKind): void {
    // A copy, as the loop ends workers.
    for (const [workerKey, entry] of Array.from(this.pool)) {
      if (
        entry.givesWay && !isEnding(entry) &&
        (entry.activeRequests > 0 || entry.starting !== undefined) &&
        entry.projectKey === projectKey && entry.kind === kind
      ) this.breachWorker(workerKey, entry, gaveWay());
    }
  }

  /** A provisional render starts no worker that the runners' memory total may have no room for. */
  private requireMemoryForProvisional(): void {
    // Each one that ended would otherwise be replaced, and no idle worker would ever retire.
    let heapUsedPercent = 0;
    try {
      heapUsedPercent = this.getHeapUsedPercent();
    } catch {
      // The periodic check reports missing statistics.
    }
    if (isHeapUnderPressure(heapUsedPercent)) {
      throw new WorkerPoolLimitError(
        "pool_capacity",
        "The server has no memory for a provisional render",
      );
    }
    const budget = this.config.runnerMemoryTotalBudgetBytes;
    if (budget === 0) return;
    let total = RUNNER_START_MEMORY_LIMIT_BYTES;
    for (const entry of this.pool.values()) {
      if (!entry.isProjectProcess) continue;
      total += entry.runnerBytes ?? RUNNER_START_MEMORY_LIMIT_BYTES;
    }
    if (total <= budget * (1 - HANDOVER_MEMORY_RESERVE)) return;
    throw new WorkerPoolLimitError(
      "pool_capacity",
      "The runners' memory total has no room for a provisional render",
    );
  }

  /** Free a worker's slot. An unused successor goes too, or it would take the slot over. */
  private retireVictim(workerKey: string, entry: PoolEntry, reason: string): void {
    for (const [key, other] of this.pool) {
      if (other.warmUp?.from === entry) this.requestRetirement(key, other, reason);
    }
    this.stopLingering(entry);
    this.requestRetirement(workerKey, entry, reason);
  }

  /** Requests a project has in flight across its workers of one kind. */
  private countProjectActive(
    projectKey: string,
    kind: WorkerWorkKind,
    withGivingWay = true,
  ): number {
    let count = 0;
    for (const entry of this.pool.values()) {
      if (entry.givesWay && (!withGivingWay || isEnding(entry))) continue;
      if (entry.projectKey === projectKey && entry.kind === kind) count += entry.activeRequests;
    }
    return count;
  }

  /**
   * Busy worker threads a project holds for one kind of work. A worker that
   * only finishes work its successor no longer takes is left out, or the
   * successor could not start. So is a successor while the old worker serves.
   * One that starts for later provisional renders is busy with that.
   */
  private countProjectBusyThreads(
    projectKey: string,
    kind: WorkerWorkKind,
    withGivingWay = true,
  ): number {
    let count = 0;
    for (const entry of this.pool.values()) {
      if (entry.givesWay && (!withGivingWay || isEnding(entry))) continue;
      if (isProjectWorkKind(entry.kind) && entry.retirementRequested) continue;
      if (this.isBesideSlots(entry)) continue;
      if (entry.projectKey !== projectKey || entry.kind !== kind) continue;
      if (entry.activeRequests > 0 || entry.starting !== undefined) {
        count++;
      }
    }
    return count;
  }

  /** Whether a request with these permissions would run on this worker. */
  private canReuseFor(
    entry: PoolEntry,
    readPaths: string[],
    renderer: IsolatedSsrRendererAdmission | undefined,
  ): boolean {
    return !entry.retirementRequested &&
      !this.isTerminal(entry) &&
      !this.shouldRecycle(entry) &&
      entry.rendererModuleUrl === (renderer?.moduleUrl ?? null) &&
      sameOrderedPaths(entry.readPaths, normalizeReadPaths(readPaths));
  }

  /** In-flight request capacity of one worker. */
  private workerRequestCapacity(entry: PoolEntry): number {
    return entry.streamsRender ? 1 : this.config.maxConcurrentRequestsPerWorker;
  }

  /** During a handover one of the two workers holds no slot. */
  private isBesideSlots(entry: PoolEntry): boolean {
    const from = entry.warmUp?.from;
    return entry.handedOver || from !== undefined && this.pool.get(from.workerKey) === from;
  }

  /** Whether a request that this worker would have runs on its successor. */
  private successorServes(entry: PoolEntry): boolean {
    for (const other of this.pool.values()) {
      if (other.warmUp?.from === entry && other.activeRequests > 0) return true;
    }
    return false;
  }

  /** Workers that hold these slots, of one project or of all. One that gave way holds none. */
  private countWorkers(slots: readonly WorkerSlots[], projectKey?: string): number {
    let count = 0;
    for (const entry of this.pool.values()) {
      if (!slots.includes(slotsOf(entry.kind)) || this.isBesideSlots(entry)) continue;
      if (entry.givesWay && isEnding(entry)) continue;
      if (projectKey === undefined || entry.projectKey === projectKey) count++;
    }
    return count;
  }

  /**
   * Choose an idle (or terminal) worker to retire for a new admission. One
   * that gives way goes first. Among the others, the
   * project holding the most slots gives one up first, then least recently
   * used, so a project over its share cannot keep idle workers warm while
   * others wait.
   */
  private findIdleVictim(
    eligible: (entry: PoolEntry) => boolean,
  ): [string, PoolEntry] | undefined {
    const slots = new Map<string, number>();
    for (const entry of this.pool.values()) {
      if (this.isBesideSlots(entry)) continue;
      slots.set(entry.projectKey, (slots.get(entry.projectKey) ?? 0) + 1);
    }
    let best: [string, PoolEntry] | undefined;
    for (const [projectId, entry] of this.pool) {
      if (!eligible(entry) || this.isBesideSlots(entry)) continue;
      if (!this.isTerminal(entry) && (this.isBusy(entry) || this.successorServes(entry))) continue;
      if (!best) {
        best = [projectId, entry];
        continue;
      }
      if (entry.givesWay !== best[1].givesWay) {
        if (entry.givesWay) best = [projectId, entry];
        continue;
      }
      const bestSlots = slots.get(best[1].projectKey) ?? 0;
      const entrySlots = slots.get(entry.projectKey) ?? 0;
      if (
        entrySlots > bestSlots ||
        (entrySlots === bestSlots && entry.lastAccessedAt < best[1].lastAccessedAt)
      ) {
        best = [projectId, entry];
      }
    }
    return best;
  }

  private validateRequestModulePaths(readPaths: string[], request: WorkerRequest): void {
    const modulePaths: string[] = [];
    if ("modulePath" in request && request.modulePath) {
      modulePaths.push(request.modulePath);
    }
    if (request.type === "render-ssr") {
      modulePaths.push(request.pageModulePath, ...request.layoutModulePaths);
    }
    if (modulePaths.length === 0) return;

    let normalizedReadPaths: string[] = [];
    try {
      normalizedReadPaths = normalizeReadPaths(readPaths);
    } catch {
      // Every module fails closed if its permission roots cannot be resolved.
    }

    for (const requestedPath of modulePaths) {
      let modulePath = requestedPath;
      let isAllowed = false;
      try {
        modulePath = canonicalizePath(requestedPath);
        isAllowed = requestedPath.length > 0 &&
          normalizedReadPaths.some((readPath) => isWithinDirectory(readPath, modulePath));
      } catch {
        // Canonicalization failures fail closed through the same public error.
      }

      if (isAllowed) continue;

      logger.warn("Worker module path rejected by read boundary", {
        requestType: request.type,
      });
      throw SECURITY_VIOLATION.create({
        detail: "Worker module path is outside the allowed project boundary",
      });
    }
  }

  private admitRequest(
    callerKey: string,
    readPaths: string[],
    renderer: IsolatedSsrRendererAdmission | undefined,
    projectKey: string,
    kind: WorkerWorkKind,
    needsWholeWorker = false,
    provisional = false,
  ): PoolEntry {
    this.handOverIfDue(callerKey);
    // Chosen at admission, so queued work follows a worker that retires meanwhile.
    const projectId = isProjectWorkKind(kind)
      ? this.workerKeyForWork(callerKey)
      : this.requestWorkerKey(callerKey, kind);
    const existing = this.pool.get(projectId);
    const reusable = existing !== undefined &&
      this.canReuseFor(existing, readPaths, renderer);
    if (reusable) {
      const capacity = needsWholeWorker ? 1 : this.workerRequestCapacity(existing);
      if (existing.activeRequests >= capacity) {
        throw new WorkerPoolLimitError(
          "worker_busy",
          `Worker active request capacity reached (${existing.activeRequests}/${capacity})`,
        );
      }
    }
    const activeLimit = this.config.maxActiveRequestsPerProject;
    if (this.countProjectActive(projectKey, kind, provisional) >= activeLimit) {
      throw new WorkerPoolLimitError(
        "project_concurrency_limit",
        `Project in-flight request limit reached (${activeLimit})`,
      );
    }
    // A request joining a worker that is already busy adds no thread; one
    // that wakes an idle worker or starts a new one does.
    const joinsBusyWorker = reusable && existing.activeRequests > 0;
    const threadLimit = kind === "agent-middleware"
      ? this.projectSlots(kind)
      : this.config.maxWorkerThreadsPerProject;
    const addsThread = !joinsBusyWorker && !(reusable && existing.warmUp);
    if (
      addsThread && this.countProjectBusyThreads(projectKey, kind, provisional) >= threadLimit
    ) {
      throw new WorkerPoolLimitError(
        "project_thread_limit",
        `Project busy worker thread limit reached (${threadLimit})`,
      );
    }
    if (
      !provisional &&
      (this.countProjectActive(projectKey, kind) >= activeLimit ||
        addsThread && this.countProjectBusyThreads(projectKey, kind) >= threadLimit)
    ) this.giveWayInProject(projectKey, kind);
    const worker = this.getOrCreateWorkerForAdmission(
      projectId,
      readPaths,
      renderer,
      projectKey,
      kind,
      undefined,
      provisional,
    );
    const entry = this.pool.get(projectId);
    if (!entry || entry.worker !== worker || entry.retirementRequested) {
      throw this.createOverloadError(
        "Worker changed while the request was being admitted",
      );
    }
    const capacity = needsWholeWorker ? 1 : this.workerRequestCapacity(entry);
    if (entry.activeRequests >= capacity) {
      throw new WorkerPoolLimitError(
        "worker_busy",
        `Worker active request capacity reached (${entry.activeRequests}/${capacity})`,
      );
    }

    entry.activeRequests++;
    if (!provisional) entry.givesWay = false;
    if (needsWholeWorker) entry.streamsRender = true;
    clearTimeout(entry.idleTimer);
    const now = Date.now();
    entry.lastAccessedAt = now;
    entry.busySince ??= now;
    if (this.needsSuccessor(entry, callerKey)) this.startSuccessor(entry, callerKey, renderer);
    return entry;
  }

  /** Whether to start this worker's successor now. */
  private needsSuccessor(entry: PoolEntry, callerKey: string): boolean {
    if (
      isProjectWorkKind(entry.kind) || entry.givesWay || entry.warmUp || entry.retireOnIdle ||
      entry.successorAttempts >= MAX_SUCCESSOR_ATTEMPTS || Date.now() < entry.nextSuccessorAt ||
      this.disposableEntries.has(callerKey)
    ) return false;
    let handovers = 0;
    for (const other of this.pool.values()) {
      if (!this.isBesideSlots(other)) continue;
      // One handover at a time, so a project never has more than one extra busy thread.
      if (other.projectKey === entry.projectKey && other.kind === entry.kind) return false;
      handovers++;
    }
    const requests = Math.floor(this.config.maxRequestsPerWorker * HANDOVER_SHARE);
    const age = this.config.maxWorkerAgeMs * HANDOVER_SHARE;
    const isDue = requests > 0 && entry.worker.requestCount >= requests ||
      age > 0 && Date.now() - entry.createdAt >= age;
    const maximum = Math.max(1, Math.floor(this.config.maxPoolSize * HANDOVER_POOL_SHARE));
    return isDue && handovers < maximum && this.hasMemoryForSuccessor(entry);
  }

  /**
   * Whether the runners' memory total has clear room for a successor that grows
   * to the size of this worker. A runner not measured yet counts as much.
   */
  private hasMemoryForSuccessor(entry: PoolEntry): boolean {
    const budget = this.config.runnerMemoryTotalBudgetBytes;
    if (budget === 0) return true;
    const size = entry.runnerBytes;
    // Without a runner process of its own a worker is not part of that total.
    if (size === undefined) return !entry.isProjectProcess;
    let total = size;
    for (const other of this.pool.values()) {
      if (other.givesWay) continue;
      const expected = other.warmUp?.from.runnerBytes ?? 0;
      total += Math.max(other.runnerBytes ?? size, expected);
    }
    return total <= budget * (1 - HANDOVER_MEMORY_RESERVE);
  }

  /**
   * Start the worker that takes over from this one. Until it has answered its
   * first request, this one serves on, a little past its request and age limits
   * if need be. After the last failed attempt it is replaced at that point.
   */
  private startSuccessor(
    from: PoolEntry,
    callerKey: string,
    renderer: IsolatedSsrRendererAdmission | undefined,
  ): void {
    const { free } = this.requestWorkerCandidates(callerKey);
    if (!free) return;
    from.successorAttempts++;
    let successor: PoolEntry | undefined;
    try {
      this.getOrCreateWorkerForAdmission(
        free,
        from.readPaths,
        renderer,
        from.projectKey,
        from.kind,
        from,
      );
      successor = this.pool.get(free);
    } catch (error) {
      this.successorFailed(from, false);
      from.runInContext(() => logger.debug("Worker successor could not start", { error }));
    }
    if (successor) void this.warmUpSuccessor(successor);
  }

  /**
   * Pause before the next successor, so that code which cannot start does not
   * keep a CPU busy. One that failed with a request was the last: its error
   * went to a visitor, and the next one's would too.
   */
  private successorFailed(from: PoolEntry, tookRequest: boolean): void {
    from.nextSuccessorAt = tookRequest
      ? Infinity
      : Date.now() + SUCCESSOR_RETRY_MS * 2 ** (from.successorAttempts - 1);
  }

  private async warmUpSuccessor(successor: PoolEntry): Promise<void> {
    const { warmUp } = successor;
    if (!warmUp) return;
    warmUp.ready = await this.waitForAnswer(successor);
    if (this.pool.get(successor.workerKey) !== successor) return;
    if (!warmUp.ready && successor.warmUp === warmUp) {
      this.requestRetirement(successor.workerKey, successor, "not_ready");
    } else if (successor.retirementRequested) {
      this.tryFinalizeRetirement(successor.workerKey, successor);
    }
    this.pumpQueue();
  }

  /**
   * Once the old worker takes no more requests, its successor takes over
   * without an answer of its own, as a replacement always did.
   */
  private handOverIfDue(callerKey: string): void {
    const { warming } = this.requestWorkerCandidates(callerKey);
    const from = warming?.warmUp?.from;
    if (!warming || !from) return;
    if (this.isTerminal(warming)) {
      this.requestRetirement(warming.workerKey, warming, "terminal");
    } else if (from.retirementRequested || this.isTerminal(from) || this.shouldRecycle(from)) {
      this.handOver(warming);
    }
  }

  private handOver(successor: PoolEntry): void {
    const from = successor.warmUp?.from;
    // One that stopped, or that retires after a failed import, takes over nothing.
    if (
      !from || successor.retirementRequested || successor.retireOnIdle ||
      this.isTerminal(successor)
    ) return;
    successor.warmUp = undefined;
    if (this.pool.get(from.workerKey) !== from) return;
    from.handedOver = true;
    if (!from.retirementRequested) {
      const reason = this.shouldRecycle(from) ? this.recycleReason(from) : "handed_over";
      this.requestRetirement(from.workerKey, from, reason);
    }
  }

  /**
   * Admit now, or queue within the project's bounds until a slot or the
   * worker frees. Requests for one worker key are admitted in arrival order.
   */
  private acquire(
    workerKey: string,
    readPaths: string[],
    renderer: IsolatedSsrRendererAdmission | undefined,
    projectKey: string,
    kind: WorkerWorkKind,
    signal?: AbortSignal,
    queueTimeoutMs = this.config.queueTimeoutMs,
    /** For a render that can also run elsewhere: it neither waits nor costs others a worker. */
    provisional = false,
    describesModule = false,
  ): PoolEntry | Promise<PoolEntry> {
    let waitReason: Error;
    try {
      if (this.queue.some((queued) => queued.workerKey === workerKey)) {
        throw new WorkerPoolLimitError(
          "worker_busy",
          "Earlier requests for this worker are queued",
        );
      }
      return this.admitRequest(
        workerKey,
        readPaths,
        renderer,
        projectKey,
        kind,
        false,
        provisional,
      );
    } catch (error) {
      // A cold route holds its worker until its hook finishes. Use the shared
      // description slot only when regular worker slots are exhausted. No
      // module ran yet, and calls to tools or agents never take this path.
      if (
        kind === "agent" && describesModule && routeAgentDiscovery.getStore() &&
        error instanceof WorkerPoolLimitError &&
        (error.reason === "project_worker_limit" || error.reason === "pool_capacity")
      ) {
        return this.acquire(
          workerKey + DESCRIPTION_KEY_SUFFIX,
          readPaths,
          renderer,
          projectKey,
          "agent-description",
          signal,
          queueTimeoutMs,
          provisional,
        );
      }
      if (
        provisional || requiresImmediateWorkerAdmission() ||
        !this.canWaitOut(error, workerKey, kind)
      ) throw error;
      waitReason = error as Error;
    }

    // Queued middleware must not turn away the code behind other middleware.
    const slots = slotsOf(kind);
    let totalQueued = 0;
    let projectQueued = 0;
    for (const queued of this.queue) {
      if (slotsOf(queued.kind) !== slots) continue;
      totalQueued++;
      if (queued.projectKey === projectKey) projectQueued++;
    }
    if (projectQueued >= this.config.maxQueuedRequestsPerProject) {
      throw new WorkerPoolLimitError(
        "project_queue_full",
        `Project request queue is full (${projectQueued}/${this.config.maxQueuedRequestsPerProject}): ${waitReason.message}`,
      );
    }
    if (totalQueued >= this.config.maxQueuedRequests) {
      throw new WorkerPoolLimitError(
        "pool_queue_full",
        `Worker pool request queue is full (${totalQueued}/${this.config.maxQueuedRequests}): ${waitReason.message}`,
      );
    }

    return new Promise<PoolEntry>((resolve, reject) => {
      const queued: QueuedAdmission = {
        runInContext: captureRequestContext(),
        sequence: this.queueSequence++,
        workerKey,
        projectKey,
        kind,
        readPaths,
        renderer,
        resolve,
        reject,
        timer: undefined,
        settled: false,
        retireAfterAdmission: false,
      };
      queued.timer = runOutsideRequests(() =>
        setTimeout(() => {
          this.settleQueued(queued);
          reject(
            new WorkerPoolLimitError(
              "queue_timeout",
              `Request waited ${queueTimeoutMs}ms for a worker without admission`,
            ),
          );
        }, queueTimeoutMs)
      );
      // A cancelled request leaves the queue and is never admitted.
      if (signal) {
        const onAbort = () => {
          if (queued.settled) return;
          this.settleQueued(queued);
          reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        queued.detachAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.queue.push(queued);
    });
  }

  /**
   * Whether a refused admission clears by itself: the worker or a slot is
   * busy, or the key's worker is retiring and will be replaced once idle.
   */
  private canWaitOut(error: unknown, workerKey: string, kind: WorkerWorkKind): boolean {
    if (error instanceof WorkerPoolLimitError) return WAITABLE_LIMIT_REASONS.has(error.reason);
    return error instanceof Error &&
      this.pool.get(this.requestWorkerKey(workerKey, kind))?.retirementRequested === true;
  }

  private settleQueued(queued: QueuedAdmission): void {
    if (queued.settled) return;
    queued.settled = true;
    queued.detachAbort?.();
    if (queued.timer !== undefined) clearTimeout(queued.timer);
    const index = this.queue.indexOf(queued);
    if (index !== -1) this.queue.splice(index, 1);
  }

  /**
   * Admit queued requests whenever capacity may have changed. Projects running
   * fewer requests go first, then projects holding fewer slots; within a
   * worker key, arrival order is kept.
   */
  private pumpQueue(): void {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        if (this.queue.length === 0 || this.shuttingDown) break;
        // Each admission changes slot counts, so re-rank after every one.
        this.pumpAgain = this.admitNextQueued();
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  /**
   * Admit the best-ranked queued request that can run now; true if one was.
   *
   * Ranking by running requests first makes admission round-robin across
   * projects: each admission raises its project's count, so the next pick
   * goes to another waiting project before the same project gets a second.
   */
  private admitNextQueued(): boolean {
    // A project's running middleware does not count against the code behind it.
    const share = ({ kind, projectKey }: { kind: WorkerWorkKind; projectKey: string }) =>
      `${slotsOf(kind)}:${projectKey}`;
    const slots = new Map<string, number>();
    const active = new Map<string, number>();
    for (const entry of this.pool.values()) {
      const key = share(entry);
      if (!this.isBesideSlots(entry)) slots.set(key, (slots.get(key) ?? 0) + 1);
      if (entry.activeRequests > 0) {
        active.set(key, (active.get(key) ?? 0) + entry.activeRequests);
      }
    }
    const ordered = [...this.queue].sort((left, right) =>
      (active.get(share(left)) ?? 0) - (active.get(share(right)) ?? 0) ||
      (slots.get(share(left)) ?? 0) - (slots.get(share(right)) ?? 0) ||
      left.sequence - right.sequence
    );
    const blockedKeys = new Set<string>();
    for (const queued of ordered) {
      if (queued.settled || blockedKeys.has(queued.workerKey)) continue;
      let entry: PoolEntry;
      try {
        entry = queued.runInContext(() =>
          this.admitRequest(
            queued.workerKey,
            queued.readPaths,
            queued.renderer,
            queued.projectKey,
            queued.kind,
          )
        );
      } catch (error) {
        if (this.canWaitOut(error, queued.workerKey, queued.kind)) {
          blockedKeys.add(queued.workerKey);
        } else {
          this.settleQueued(queued);
          queued.reject(error);
        }
        continue;
      }
      this.settleQueued(queued);
      if (queued.retireAfterAdmission) {
        // Its scope was evicted while it waited: serve it, then retire the
        // worker so the obsolete generation does not stay resident.
        this.requestRetirement(entry.workerKey, entry, "scope_eviction");
      }
      queued.resolve(entry);
      return true;
    }
    return false;
  }

  /**
   * Stop one worker that breached a per-request limit. Only this entry is
   * terminated; its in-flight request observes `error`, and the next
   * admission for the key starts a fresh worker.
   */
  private breachWorker(projectId: string, entry: PoolEntry, error: WorkerPoolLimitError): void {
    if (entry.limitBreach) return;
    entry.limitBreach = error;
    entry.runInContext(() =>
      logger.warn(
        error.reason === "pool_capacity"
          ? "Worker terminated to make room for other requests"
          : "Worker terminated for exceeding a per-request limit",
        { reason: error.reason },
      )
    );
    entry.breached.reject(error);
    if (this.pool.get(projectId) === entry && !entry.retirementRequested) {
      entry.retirementRequested = true;
      entry.retirementReason = error.reason;
    }
    void this.terminateEntry(entry);
    this.tryFinalizeRetirement(projectId, entry);
  }

  /**
   * Run an admitted request for its caller and complete it. A cancelled API
   * route request releases its caller and is stopped inside its worker; it
   * stays counted until the worker has stopped it. Any other cancelled
   * request alone on its worker stops that worker. One sharing the worker
   * with other requests releases only its caller: stopping the worker would
   * fail the others, and the request stays counted until the worker finishes
   * it. Once only cancelled renders are left on a worker, it stops after a
   * grace period. A request whose response body is streamed stays counted until that
   * body ends.
   */
  private async runForCaller(
    projectId: string,
    entry: PoolEntry,
    request: WorkerRequest,
    signal: AbortSignal | undefined,
    { hostServices, nameToolCall, runTimeoutMs, hostWait }: WorkerExecuteOptions = {},
    waitForStop = false,
    queuedAt?: number,
    provisional?: ProvisionalRender,
  ): Promise<WorkerResponse> {
    const release = Promise.withResolvers<never>();
    release.promise.catch(ignoreSettlement);
    const workerCancels = isCancellableRequest(request);
    let bodyEnded: Promise<unknown> | undefined;
    let workerSettled: Promise<void> | undefined;
    let lingers: Promise<void> | undefined;
    let released = false;
    if (hostWait) entry.waitGuard ??= new HostWaitGuard();
    const unwatch = hostWait && entry.waitGuard?.add(hostWait);
    /** The worker stays only to send what its accepted renders left behind. */
    let abandoned = false;
    const onAbort = () => {
      if (!signal) return;
      abandoned = provisional?.signal.aborted === true && entry.lingerTimer !== undefined;
      if (workerCancels || abandoned || entry.activeRequests > 1) {
        released = true;
        release.reject(abortReason(signal));
        // A render that never ends must not hold the worker once it is alone.
        if (entry.kind === "render" && workerSettled && !abandoned) {
          this.watchLingeringWork(projectId, entry, workerSettled, false);
        }
      } else {
        this.abortAdmitted(projectId, entry, abortReason(signal));
      }
    };
    const run = () => {
      const pending = entry.worker.execute(admitModules(request, entry), {
        hostServices,
        nameToolCall,
        ...(provisional ? { provisional } : {}),
        ...(workerCancels
          ? {
            signal,
            onStreamBreach: (kind) => this.breachStream(projectId, entry, kind),
            onWorkLingers: (settled) => {
              lingers = settled;
              this.watchLingeringWork(projectId, entry, settled);
            },
          }
          : {}),
      });
      workerSettled = settlementOf(pending);
      return pending;
    };
    try {
      signal?.throwIfAborted();
      if (runTimeoutMs !== undefined && request.type === "run-work") {
        request = { ...request, timeoutMs: runTimeoutMs };
      } else if (queuedAt !== undefined && request.type === "run-work") {
        const timeoutMs = request.timeoutMs - Math.max(0, Date.now() - queuedAt);
        if (timeoutMs <= 0) {
          throw new WorkerPoolLimitError("queue_timeout", "Tool deadline expired during admission");
        }
        request = { ...request, timeoutMs };
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      const response = await this.runAdmitted(
        projectId,
        entry,
        run,
        release.promise,
        this.workWallTimeMs(request),
      );
      if (response.type === "prepared-module-capacity") {
        this.markPreparedModuleCapacityReached(projectId, entry);
      }
      if (response.type === "error" && response.moduleFailed) {
        if (entry.kind === "api" || entry.kind === "data" || entry.kind === "render") {
          entry.retireOnIdle = true;
        } else this.requestRetirement(projectId, entry, "module_failed");
      }
      if (response.type === "route-stream") bodyEnded = response.completion;
      return response;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      unwatch?.();
      const stopped = released ? workerSettled?.then(() => lingers) : lingers;
      const settled = abandoned ? lingers : stopped;
      // A disposable call keeps its admission until the private worker has stopped.
      if (this.disposableEntries.get(callerWorkerKey(projectId))?.entries.has(entry)) {
        if (settled !== undefined) await this.waitForCleanup(settled);
        await this.terminateEntry(entry);
        this.disposableEntries.get(callerWorkerKey(projectId))?.entries.delete(entry);
      }
      this.completeAfter(projectId, entry, bodyEnded ?? settled);
      if (waitForStop) await stopped;
    }
  }

  /** Let the abort handler finish, even if the worker has yet to acknowledge cancellation. */
  private async waitForCleanup(settled: Promise<void>): Promise<void> {
    const grace = Promise.withResolvers<void>();
    const timer = runOutsideRequests(() =>
      setTimeout(grace.resolve, this.config.streamCancelGraceMs)
    );
    try {
      await Promise.race([settled, grace.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Bound cancelled work whose project code keeps running. After the grace
   * period its worker takes no new work, and it stops as soon as only such
   * code is left. Other requests on the worker finish first. A page render may
   * only be waiting, so its worker goes on taking renders (`retire` is false).
   */
  private watchLingeringWork(
    projectId: string,
    entry: PoolEntry,
    settled: Promise<void>,
    retire = true,
  ): void {
    let overdue = false;
    const timer = setTimeout(() => {
      overdue = true;
      entry.overdueRequests++;
      if (retire) this.requestRetirement(projectId, entry, "cancelled_work_running");
      this.stopOverdueWorker(entry);
    }, this.config.streamCancelGraceMs);
    void settled.then(() => {
      clearTimeout(timer);
      if (overdue) entry.overdueRequests--;
    });
  }

  private stopOverdueWorker(entry: PoolEntry): void {
    if (entry.overdueRequests === 0 || entry.activeRequests > entry.overdueRequests) return;
    if (this.isTerminal(entry)) return;
    entry.runInContext(() => logger.warn("Worker terminated because cancelled work did not stop"));
    void this.terminateEntry(entry);
  }

  /**
   * The wall-time budget of a work request, which brings its own deadline. Its
   * worker stops it at that deadline; the budget covers a worker that does not.
   */
  private workWallTimeMs(request: WorkerRequest): number | undefined {
    if (request.type !== "run-work") return undefined;
    return Math.min(
      request.timeoutMs + 2 * this.config.streamCancelGraceMs,
      MAX_TIMER_DELAY_MS,
    );
  }

  /**
   * Replace a worker whose streamed response passed a limit, or whose
   * cancelled request did not stop. Returns the error for that request; the
   * worker's other requests observe `entry.limitBreach`.
   */
  private breachStream(projectId: string, entry: PoolEntry, kind: RouteStreamBreach): Error {
    if (entry.limitBreach) return entry.limitBreach;
    const detail = STREAM_BREACH_DETAIL[kind];
    this.breachWorker(
      projectId,
      entry,
      new WorkerPoolLimitError(
        "response_stream_limit",
        `Another request of this project ${detail}; the worker was replaced`,
      ),
    );
    return new WorkerPoolLimitError(
      "response_stream_limit",
      `The request ${detail}; the worker was replaced`,
      "overran",
    );
  }

  /** Complete a request now, or once its worker settles it. */
  private completeAfter(
    projectId: string,
    entry: PoolEntry,
    workerSettled: Promise<unknown> | undefined,
  ): void {
    if (workerSettled === undefined) {
      this.completeRequest(projectId, entry);
      return;
    }
    void workerSettled.then(() => this.completeRequest(projectId, entry));
  }

  /** Stop the worker running an admitted request whose caller cancelled it. */
  private abortAdmitted(projectId: string, entry: PoolEntry, reason: Error): void {
    if (entry.limitBreach || this.isTerminal(entry)) return;
    entry.runInContext(() => logger.warn("Worker terminated because its request was cancelled"));
    entry.breached.reject(reason);
    if (this.pool.get(projectId) === entry && !entry.retirementRequested) {
      entry.retirementRequested = true;
      entry.retirementReason = "request_cancelled";
    }
    void this.terminateEntry(entry);
    this.tryFinalizeRetirement(projectId, entry);
  }

  /**
   * Start one request's wall-time budget. `onOverrun` runs when this request
   * is the one whose budget replaced the worker; the worker's other requests
   * observe `entry.limitBreach`.
   */
  private startWallTimeBudget(
    projectId: string,
    entry: PoolEntry,
    onOverrun: (error: WorkerPoolLimitError) => void,
    budgetMs: number = this.config.requestWallTimeMs,
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (entry.limitBreach) return;
      onOverrun(
        new WorkerPoolLimitError(
          "wall_time_budget",
          `Request exceeded its ${budgetMs}ms wall-time budget; the worker was replaced`,
          "overran",
        ),
      );
      this.breachWorker(
        projectId,
        entry,
        new WorkerPoolLimitError(
          "wall_time_budget",
          `Another request of this project exceeded its ${budgetMs}ms wall-time budget; the worker was replaced`,
        ),
      );
    }, budgetMs);
  }

  /**
   * Run one admitted request under the wall-time budget and breach signal.
   * `released` settles when the caller is let go without stopping the worker.
   */
  private async runAdmitted<T>(
    projectId: string,
    entry: PoolEntry,
    work: () => Promise<T>,
    released?: Promise<never>,
    budgetMs?: number,
  ): Promise<T> {
    let overrun: WorkerPoolLimitError | undefined;
    const timer = this.startWallTimeBudget(projectId, entry, (error) => {
      overrun = error;
    }, budgetMs);
    let pending: Promise<T> | undefined;
    let callerReleased = false;
    try {
      pending = work();
      pending.catch(() => {});
      if (!released) return await Promise.race([pending, entry.breached.promise]);
      const release = released.catch((reason) => {
        callerReleased = true;
        throw reason;
      });
      return await Promise.race([pending, entry.breached.promise, release]);
    } catch (error) {
      throw overrun ?? entry.limitBreach ?? error;
    } finally {
      // A released caller leaves its request running on the worker; the
      // wall-time budget keeps bounding it until the worker settles it.
      if (callerReleased && pending) {
        const clear = () => clearTimeout(timer);
        pending.then(clear, clear);
      } else {
        clearTimeout(timer);
      }
    }
  }

  /** Whether the worker stays for the state of agent middleware. */
  private keepsMiddlewareState(entry: PoolEntry): boolean {
    return entry.kind === "agent-middleware" && entry.isProjectProcess;
  }

  private shouldRecycle(entry: PoolEntry): boolean {
    if (this.keepsMiddlewareState(entry)) return false;
    const share = entry.successorAttempts > 0 ? HANDOVER_MARGIN : 0;
    const withMargin = (limit: number) => limit + Math.floor(limit * share);
    return entry.worker.requestCount >= withMargin(this.config.maxRequestsPerWorker) ||
      Date.now() - entry.createdAt >= withMargin(this.config.maxWorkerAgeMs);
  }

  private recycleReason(entry: PoolEntry): string {
    return entry.worker.requestCount >= this.config.maxRequestsPerWorker
      ? "request_count_limit"
      : "worker_age_limit";
  }

  private isTerminal(entry: PoolEntry): boolean {
    return entry.worker.status === "crashed" || entry.worker.status === "terminated";
  }

  private isBusy(entry: PoolEntry): boolean {
    if (entry.activeRequests > 0) return true;
    // Nobody waits for what else runs in a draining worker.
    if (entry.lingerTimer !== undefined) return false;
    // Nothing is lost with a successor that still starts. It must not keep a
    // slot from a request once the old worker is gone, nor outlive its own.
    if (
      entry.warmUp && !entry.warmUp.ready &&
      (entry.retirementRequested || !this.isBesideSlots(entry))
    ) return false;
    return entry.worker.hasPendingRequests || entry.healthCheckInFlight;
  }

  private completeRequest(projectId: string, entry: PoolEntry): void {
    if (entry.activeRequests > 0) entry.activeRequests--;
    // A turn can take longer than a worker may be idle.
    if (entry.kind === "agent-middleware") entry.lastAccessedAt = Date.now();
    // A streamed render does not tell whether its modules loaded.
    const answered = !entry.streamsRender;
    if (entry.activeRequests === 0) entry.streamsRender = false;
    if (entry.activeRequests === 0 && entry.busySince !== null) {
      entry.busyMsInInterval += Date.now() - Math.max(entry.busySince, this.lastMemorySampleAt);
      entry.busySince = null;
    }
    try {
      if (answered) this.handOver(entry);
      this.stopOverdueWorker(entry);
      this.settleCompletedRequest(projectId, entry);
    } finally {
      this.pumpQueue();
    }
  }

  private settleCompletedRequest(projectId: string, entry: PoolEntry): void {
    if (this.pool.get(projectId) !== entry) return;

    if (this.isTerminal(entry)) {
      this.requestRetirement(projectId, entry, "terminal");
      return;
    }

    if (entry.retirementRequested) {
      this.tryFinalizeRetirement(projectId, entry);
      return;
    }

    if (entry.retireOnIdle && entry.activeRequests === 0) {
      this.requestRetirement(projectId, entry, "module_failed");
      return;
    }
    this.startIdleTimer(projectId, entry);
  }

  /** Retires the worker after its shorter idle time, or once a health check at that time is over. */
  private startIdleTimer(
    projectId: string,
    entry: PoolEntry,
    delayMs = entry.idleTimeoutMs,
  ): void {
    if (delayMs === undefined || entry.activeRequests > 0) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = runOutsideRequests(() =>
      setTimeout(() => {
        // Retiring a busy worker would keep its slot while new requests wait for another.
        if (this.isBusy(entry)) this.startIdleTimer(projectId, entry, BUSY_IDLE_RETRY_MS);
        else this.requestRetirement(projectId, entry, "idle_timeout");
      }, delayMs)
    );
    unrefTimer(entry.idleTimer);
  }

  private markPreparedModuleCapacityReached(
    projectId: string,
    entry: PoolEntry,
  ): void {
    entry.preparedModuleCapacityReached = true;
    this.requestRetirement(
      projectId,
      entry,
      "prepared_module_capacity",
    );
  }

  private requestRetirement(projectId: string, entry: PoolEntry, reason: string): void {
    if (this.pool.get(projectId) !== entry) return;

    if (!entry.retirementRequested) {
      entry.retirementRequested = true;
      entry.retirementReason = reason;
      entry.runInContext(() =>
        logger.debug("Worker retirement requested", {
          ...describeWorkerKey(projectId, entry.projectKey),
          reason,
          pending: this.isBusy(entry),
        })
      );
      // Work that waited for this worker can start on a successor now.
      if (this.queue.length > 0) queueMicrotask(() => this.pumpQueue());
    }

    this.tryFinalizeRetirement(projectId, entry);
  }

  /**
   * Give a worker no other request. Requests that its accepted renders left
   * behind can go out for a while, unless another worker needs the slot.
   */
  private drainWorker(workerKey: string, entry: PoolEntry, lingers: boolean): void {
    entry.drains = true;
    if (lingers && !this.shuttingDown && entry.lingerTimer === undefined) {
      entry.lingerTimer = runOutsideRequests(() =>
        setInterval(() => {
          // A page that someone still waits for could be accepted and send, too.
          if (entry.activeRequests > 0) return;
          void this.terminateEntry(entry);
          this.tryFinalizeRetirement(workerKey, entry);
        }, RENDER_LINGER_MS)
      );
      unrefTimer(entry.lingerTimer);
    }
    this.requestRetirement(workerKey, entry, "render_discarded");
    if (lingers) return;
    // Every render still here was thrown away. Their callers hear of it first.
    queueMicrotask(() => {
      if (entry.lingerTimer !== undefined || this.isBusy(entry)) void this.terminateEntry(entry);
    });
  }

  /** Stop a draining worker early, unless a caller still waits for a render there. */
  private stopLingering(entry: PoolEntry): void {
    if (entry.lingerTimer !== undefined && entry.activeRequests === 0) {
      void this.terminateEntry(entry);
    }
  }

  private tryFinalizeRetirement(projectId: string, entry: PoolEntry): boolean {
    // Hold disposable admission until the runner's asynchronous shutdown has finished.
    if (this.disposableEntries.get(callerWorkerKey(projectId))?.entries.has(entry)) return false;
    if (this.pool.get(projectId) !== entry) return true;
    if (!this.isTerminal(entry) && (this.isBusy(entry) || entry.lingerTimer !== undefined)) {
      return false;
    }

    if (this.pool.get(projectId) !== entry) return true;

    this.pool.delete(projectId);
    if (entry.warmUp) this.successorFailed(entry.warmUp.from, entry.worker.requestCount > 0);
    entry.releaseIdleListener();
    this.pumpQueue();
    const shutdown = this.terminateEntry(entry);
    void shutdown.then(() => {
      this.settleRetirement(entry);
      entry.runInContext(() =>
        logger.debug("Worker retired", {
          reason: entry.retirementReason ?? "unspecified",
          poolSize: this.pool.size,
        })
      );
    });
    return true;
  }

  private settleRetirement(entry: PoolEntry): void {
    if (entry.retirementSettled) return;
    entry.retirementSettled = true;
    entry.resolveRetired();
  }

  private handleWorkerIdle(projectId: string, entry: PoolEntry): void {
    if (this.pool.get(projectId) !== entry) return;
    if (this.queue.length > 0) queueMicrotask(() => this.pumpQueue());
    if (this.isTerminal(entry)) {
      this.requestRetirement(projectId, entry, "terminal");
      return;
    }
    if (entry.retirementRequested) {
      this.tryFinalizeRetirement(projectId, entry);
    }
  }

  private terminateEntry(entry: PoolEntry): Promise<void> {
    if (entry.shutdown) return entry.shutdown;
    clearTimeout(entry.idleTimer);
    clearInterval(entry.lingerTimer);
    entry.lingerTimer = undefined;

    let workerShutdown: Promise<void>;
    try {
      workerShutdown = Promise.resolve(entry.worker.shutdown());
    } catch (error) {
      entry.runInContext(() => logger.debug("Worker termination failed", { error }));
      workerShutdown = Promise.resolve();
    }

    const normalized = workerShutdown.catch((error) => {
      entry.runInContext(() => logger.debug("Worker termination failed", { error }));
    });
    const tracked = normalized.finally(() => this.workerShutdowns.delete(tracked));
    entry.shutdown = tracked;
    this.workerShutdowns.add(tracked);
    return tracked;
  }

  private async drainWorkerShutdowns(): Promise<void> {
    while (this.workerShutdowns.size > 0) {
      await Promise.all([...this.workerShutdowns]);
    }
  }

  private createOverloadError(detail: string) {
    return SERVICE_OVERLOADED.create({ detail });
  }

  private async checkHealth(): Promise<void> {
    for (const [projectId, entry] of [...this.pool.entries()]) {
      if (this.pool.get(projectId) !== entry) continue;

      if (this.isTerminal(entry)) {
        this.requestRetirement(projectId, entry, "terminal");
        continue;
      }

      if (entry.retirementRequested) {
        this.tryFinalizeRetirement(projectId, entry);
        continue;
      }

      // A ping shares the worker protocol and pending-request map. Do not add a
      // health request while application work is already in flight.
      if (this.isBusy(entry) || entry.healthCheckInFlight) continue;

      entry.healthCheckInFlight = true;
      let healthy = false;
      try {
        healthy = await entry.worker.isHealthy();
      } catch {
        healthy = false;
      } finally {
        entry.healthCheckInFlight = false;
        // The ping kept this worker busy; a queued admission may now evict it.
        this.pumpQueue();
      }

      // The await above may span eviction and re-creation of this project key.
      // Never let an old health result act on a newer worker generation.
      if (this.pool.get(projectId) !== entry) continue;

      if (entry.retirementRequested) {
        this.tryFinalizeRetirement(projectId, entry);
        continue;
      }

      if (!healthy) {
        entry.runInContext(() => logger.warn("Worker failed health check"));
        this.requestRetirement(projectId, entry, "health_check_failed");
      }
    }

    // Evict oldest workers when under memory pressure
    this.evictUnderMemoryPressure();
  }

  /**
   * Best-effort idle-worker retirement under host-process heap pressure.
   *
   * This can drop pool references but cannot guarantee that retained ESM state
   * or top-level allocations are reclaimed. It is operational pressure relief,
   * not a per-worker memory limit.
   */
  private evictUnderMemoryPressure(): void {
    try {
      const heapUsedPercent = this.getHeapUsedPercent();
      if (!isHeapUnderPressure(heapUsedPercent)) return;

      let gave = false;
      // A copy, as the loop ends workers.
      for (const [workerKey, entry] of Array.from(this.pool)) {
        if (isEnding(entry)) continue;
        gave = this.giveWayForMemory(workerKey, entry, "host_memory_pressure") || gave;
      }
      // The next check tells whether that was enough.
      if (gave) return;

      // Sort workers by last access time (oldest first)
      const entries = [...this.pool.entries()]
        .filter(([, entry]) => !this.isBusy(entry))
        .sort(([, a], [, b]) => a.lastAccessedAt - b.lastAccessedAt);

      const toEvict = Math.max(
        1,
        Math.ceil(entries.length * HOST_HEAP_EVICTION_FRACTION),
      );
      for (let i = 0; i < toEvict && i < entries.length; i++) {
        const [projectId, entry] = entries[i]!;
        if (this.pool.get(projectId) !== entry) continue;

        this.stopLingering(entry);
        this.requestRetirement(projectId, entry, "host_memory_pressure");
        entry.runInContext(() =>
          logger.debug("Retired worker due to host memory pressure", {
            heapUsedPercent,
            poolSize: this.pool.size,
          })
        );
      }
    } catch (error) {
      logger.debug("Host heap statistics unavailable for worker eviction", {
        error,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton & Feature Flag
// ---------------------------------------------------------------------------

// Cache feature flag results to avoid env lookups on every request
let _flagsResolved = false;
let _apiIsolation = false;
let _dataIsolation = false;
let _ssrIsolation = false;
let _agentIsolation = false;
let _middlewareIsolation = false;
let _workflowIsolation = false;
let _posture: IsolationPosture | null = null;

/** What one isolation surface was asked for versus what it resolved to. */
export interface IsolationSurfacePosture {
  /** The operator set both the master switch and this surface's flag. */
  requested: boolean;
  /** The resolved gate this surface's callers actually consult. */
  effective: boolean;
}

/**
 * The resolved isolation configuration, as an operator would need to read it.
 *
 * `requested` and `effective` are separate fields so posture remains explicit
 * if a runtime capability changes. A host-execution grant never makes requested
 * API isolation ineffective: unsupported runtimes keep the gate enabled and
 * fail closed. `inForce` answers whether any surface is isolated at all.
 */
export interface IsolationPosture {
  /** WORKER_ISOLATION_ENABLED. On its own it enables no surface. */
  master: boolean;
  api: IsolationSurfacePosture;
  data: IsolationSurfacePosture;
  ssr: IsolationSurfacePosture;
  agents: IsolationSurfacePosture;
  middleware: IsolationSurfacePosture;
  /** Needs the agents surface too: a workflow's steps use the project's agents and tools. */
  workflows: IsolationSurfacePosture;
  /**
   * Whether this runtime can prepare isolated API route source at all
   * (security/sandbox/isolation-capability.ts). When false with
   * `api.effective` true, API routes fail closed rather than execute.
   */
  apiPreparationSupported: boolean;
  /** VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION. */
  hostExecutionGranted: boolean;
  /** True when at least one surface actually resolved to isolated execution. */
  inForce: boolean;
}

/**
 * Resolve the host-owned isolation flags once per process.
 *
 * A build that cannot honour `WORKER_ISOLATION_API` must fail closed. A broad
 * host-execution grant does not override an API-specific isolation posture.
 */
function resolveFlags(): void {
  if (_flagsResolved) return;
  // Isolation is host-owned security policy. Project env overlays must never
  // enable or disable it for the framework process.
  const master = getHostEnvBoolean("WORKER_ISOLATION_ENABLED", false);
  const apiFlag = getHostEnvBoolean("WORKER_ISOLATION_API", false);
  const dataFlag = getHostEnvBoolean("WORKER_ISOLATION_DATA", false);
  const ssrFlag = getHostEnvBoolean("WORKER_ISOLATION_SSR", false);
  const agentsFlag = getHostEnvBoolean("WORKER_ISOLATION_AGENTS", false);
  const middlewareFlag = getHostEnvBoolean("WORKER_ISOLATION_MIDDLEWARE", false);
  const workflowsFlag = getHostEnvBoolean("WORKER_ISOLATION_WORKFLOWS", false);
  const apiRequested = master && apiFlag;
  _dataIsolation = master && dataFlag;
  _ssrIsolation = master && ssrFlag;
  _agentIsolation = master && agentsFlag;
  _middlewareIsolation = master && middlewareFlag;
  _workflowIsolation = _agentIsolation && workflowsFlag;

  const preparationSupported = isIsolatedApiPreparationSupported();
  const hostExecutionGranted = isHostProjectExecutionOverrideEnabled();
  _apiIsolation = apiRequested;
  _flagsResolved = true;

  const effectiveSurfaces = [
    _apiIsolation,
    _dataIsolation,
    _ssrIsolation,
    _agentIsolation,
    _middlewareIsolation,
    _workflowIsolation,
  ].filter(Boolean).length;
  _posture = {
    master,
    api: { requested: apiRequested, effective: _apiIsolation },
    data: { requested: _dataIsolation, effective: _dataIsolation },
    ssr: { requested: _ssrIsolation, effective: _ssrIsolation },
    agents: { requested: _agentIsolation, effective: _agentIsolation },
    middleware: { requested: _middlewareIsolation, effective: _middlewareIsolation },
    workflows: { requested: master && workflowsFlag, effective: _workflowIsolation },
    apiPreparationSupported: preparationSupported,
    hostExecutionGranted,
    inForce: effectiveSurfaces > 0,
  };

  // A capability configured on that quietly resolves to off reads as safe to
  // anyone auditing the environment, so say so once at resolution. The master
  // switch is a gate, not a surface: on its own it isolates nothing, and a
  // surface flag without it is inert in the other direction.
  // Projects listed on their own have a startup log line each (`logProjectRenderStages`).
  const listsProjects = [
    "WORKER_ISOLATION_SSR_PROJECTS",
    "WORKER_ISOLATION_SSR_PREVIEW_PROJECTS",
  ].some((name) => getHostEnv(name)?.trim());
  if (master && effectiveSurfaces === 0 && !listsProjects) {
    logger.warn(
      "WORKER_ISOLATION_ENABLED is set but no isolation surface is in force; the master switch enables nothing on its own",
      {
        effectiveSurfaces,
        requiredFlags: [
          "WORKER_ISOLATION_API",
          "WORKER_ISOLATION_DATA",
          "WORKER_ISOLATION_SSR",
          "WORKER_ISOLATION_AGENTS",
          "WORKER_ISOLATION_MIDDLEWARE",
          "WORKER_ISOLATION_WORKFLOWS",
        ],
        workerIsolationApi: apiFlag,
        workerIsolationData: dataFlag,
        workerIsolationSsr: ssrFlag,
        workerIsolationAgents: agentsFlag,
        workerIsolationMiddleware: middlewareFlag,
        workerIsolationWorkflows: workflowsFlag,
      },
    );
  } else if (
    !master &&
    (apiFlag || dataFlag || ssrFlag || agentsFlag || middlewareFlag || workflowsFlag)
  ) {
    logger.warn(
      "Worker isolation surface flags are set but WORKER_ISOLATION_ENABLED is not; every surface resolves to off",
      {
        effectiveSurfaces,
        workerIsolationApi: apiFlag,
        workerIsolationData: dataFlag,
        workerIsolationSsr: ssrFlag,
        workerIsolationAgents: agentsFlag,
        workerIsolationMiddleware: middlewareFlag,
        workerIsolationWorkflows: workflowsFlag,
      },
    );
  } else {
    // Resolution is operator-relevant only once something is actually
    // configured. A project that asked for no isolation has nothing to act on,
    // and this line would otherwise be the only output a successful dev request
    // produces, so keep the default posture at DEBUG.
    const report = effectiveSurfaces > 0 ? logger.info : logger.debug;
    report.call(logger, "Worker isolation posture resolved", {
      master,
      effectiveSurfaces,
      workerIsolationApi: _apiIsolation,
      workerIsolationData: _dataIsolation,
      workerIsolationSsr: _ssrIsolation,
      workerIsolationAgents: _agentIsolation,
      workerIsolationMiddleware: _middlewareIsolation,
      workerIsolationWorkflows: _workflowIsolation,
      apiPreparationSupported: preparationSupported,
    });
  }

  if (_ssrIsolation) {
    // Say at startup what the flag covers today: pages it cannot render in a
    // worker yet are refused with a 503 naming the missing feature.
    logger.warn(
      "WORKER_ISOLATION_SSR is set: page data, pages, layouts and custom 404/error pages render in project workers; a page with a feature the worker cannot render fails closed with a 503 naming it",
      { flag: "WORKER_ISOLATION_SSR", requested: true, effective: true },
    );
  }

  if (apiRequested && !preparationSupported) {
    logger.error(
      "WORKER_ISOLATION_API cannot be honoured by this runtime; project API routes will fail closed",
      {
        flag: "WORKER_ISOLATION_API",
        requested: true,
        effective: true,
        reason: ISOLATED_API_PREPARATION_UNSUPPORTED_REASON,
      },
    );
  }
}

/**
 * The resolved isolation configuration, for the startup log.
 *
 * The boolean accessors below each answer for one surface and cannot tell an
 * operator that the configuration as a whole resolved to nothing. Resolves the
 * flags on first call, exactly as those accessors do.
 *
 * Do not publish this snapshot on an unauthenticated response such as
 * `/_health`: it tells an anonymous caller which realm tenant code runs in.
 */
export function getIsolationPosture(): IsolationPosture {
  resolveFlags();
  // resolveFlags always assigns _posture; the fallback keeps the type honest.
  return _posture ?? {
    master: false,
    api: { requested: false, effective: false },
    data: { requested: false, effective: false },
    ssr: { requested: false, effective: false },
    agents: { requested: false, effective: false },
    middleware: { requested: false, effective: false },
    workflows: { requested: false, effective: false },
    apiPreparationSupported: isIsolatedApiPreparationSupported(),
    hostExecutionGranted: false,
    inForce: false,
  };
}

/**
 * Whether worker isolation is enabled for API routes.
 *
 * Requires both WORKER_ISOLATION_ENABLED=1 and WORKER_ISOLATION_API=1. The
 * master switch alone enables no surface; see `getIsolationPosture`.
 */
export function isWorkerIsolationEnabled(): boolean {
  resolveFlags();
  return _apiIsolation;
}

/** The API handler and route executor must agree on the execution realm for each route. */
export function isHostRealmApiExecution(allowHostProjectCodeExecution: boolean): boolean {
  return allowHostProjectCodeExecution === true && !isWorkerIsolationEnabled();
}

/**
 * Whether worker isolation is enabled for data fetchers (getServerData).
 * Controlled by WORKER_ISOLATION_DATA=1 (requires WORKER_ISOLATION_ENABLED=1).
 */
export function isDataIsolationEnabled(): boolean {
  resolveFlags();
  return _dataIsolation;
}

/**
 * Whether worker isolation is enabled for SSR rendering.
 * Controlled by WORKER_ISOLATION_SSR=1 (requires WORKER_ISOLATION_ENABLED=1).
 */
export function isSSRIsolationEnabled(): boolean {
  resolveFlags();
  return _ssrIsolation;
}

/**
 * Whether agent and tool modules are evaluated in the project worker only.
 * Controlled by WORKER_ISOLATION_AGENTS=1 (requires WORKER_ISOLATION_ENABLED=1).
 */
export function isAgentIsolationEnabled(): boolean {
  resolveFlags();
  return _agentIsolation;
}

/**
 * Whether a server that may not run project code sends root middleware to the
 * project worker instead of refusing the request.
 * Controlled by WORKER_ISOLATION_MIDDLEWARE=1 (requires WORKER_ISOLATION_ENABLED=1).
 */
export function isMiddlewareIsolationEnabled(): boolean {
  resolveFlags();
  return _middlewareIsolation;
}

/**
 * Whether workflow runs call the project's functions in the project worker. Without it they are
 * refused wherever agents run in the worker.
 * Controlled by WORKER_ISOLATION_WORKFLOWS=1 (requires WORKER_ISOLATION_AGENTS=1).
 */
export function isWorkflowIsolationEnabled(): boolean {
  resolveFlags();
  return _workflowIsolation;
}

function getHostNonNegativeInteger(key: string): number | undefined {
  const value = getHostEnv(key);
  if (value === undefined) return undefined;
  const parsed = numberFromString(value);
  if (!numberIsSafeInteger(parsed) || parsed < 0) {
    throw new RangeError(`${key} must be a non-negative safe integer`);
  }
  return parsed;
}

/**
 * Read a host concurrency limit leniently. An unparsable value is ignored and
 * one above `maximum` is clamped, each with a warning, so a bad value narrows
 * nothing and never stops the server from starting.
 */
function getHostClampedLimit(key: string, maximum: number): number | undefined {
  const value = getHostEnv(key);
  if (value === undefined) return undefined;
  const parsed = numberFromString(value);
  if (!numberIsSafeInteger(parsed) || parsed < 1) {
    logger.warn(`${key} must be a positive integer; using the default`, { key });
    return undefined;
  }
  if (parsed > maximum) {
    logger.warn(`${key} exceeds its maximum; clamping`, { key, value: parsed, maximum });
    return maximum;
  }
  return parsed;
}

/** Host-owned per-project limits; unset variables keep the pool defaults. */
function getHostPoolLimits(maxPoolSize: number): Partial<WorkerPoolLimitConfig> {
  const limits: Partial<WorkerPoolLimitConfig> = {};
  const positive: Array<[keyof WorkerPoolLimitConfig, string, number?]> = [
    ["maxWorkersPerProject", "WORKER_MAX_PER_PROJECT"],
    ["queueTimeoutMs", "WORKER_QUEUE_TIMEOUT_MS", MAX_TIMER_DELAY_MS],
    ["requestWallTimeMs", "WORKER_REQUEST_WALL_TIME_MS", MAX_TIMER_DELAY_MS],
    ["workerMemoryBudgetBytes", "WORKER_MEMORY_BUDGET_BYTES"],
    ["memorySampleIntervalMs", "WORKER_MEMORY_SAMPLE_INTERVAL_MS", MAX_TIMER_DELAY_MS],
    ["runnerMemorySampleIntervalMs", "WORKER_RUNNER_MEMORY_SAMPLE_INTERVAL_MS", MAX_TIMER_DELAY_MS],
    ["runnerCpuWindowMs", "WORKER_RUNNER_CPU_WINDOW_MS", MAX_TIMER_DELAY_MS],
    ["streamIdleTimeoutMs", "WORKER_STREAM_IDLE_TIMEOUT_MS", MAX_TIMER_DELAY_MS],
    ["streamTotalTimeoutMs", "WORKER_STREAM_TOTAL_TIMEOUT_MS", MAX_TIMER_DELAY_MS],
    ["maxStreamedResponseBytes", "WORKER_STREAM_MAX_BYTES"],
    ["streamCancelGraceMs", "WORKER_STREAM_CANCEL_GRACE_MS", MAX_TIMER_DELAY_MS],
  ];
  const spares = getHostNonNegativeInteger("WORKER_RUNNER_SPARE_COUNT");
  if (spares !== undefined) limits.runnerSpareCount = spares;
  const runnerCpu = getHostNonNegativeInteger("WORKER_RUNNER_CPU_BUDGET_MS");
  if (runnerCpu !== undefined) limits.runnerCpuBudgetMs = runnerCpu;
  const runnerTotal = getHostNonNegativeInteger("WORKER_RUNNER_MEMORY_TOTAL_BYTES");
  if (runnerTotal !== undefined) limits.runnerMemoryTotalBudgetBytes = runnerTotal;
  for (const [option, key, maximum] of positive) {
    if (getHostEnv(key) === undefined) continue;
    limits[option] = getHostEnvInteger(key, 0, maximum);
  }
  const queuedPerProject = getHostNonNegativeInteger("WORKER_MAX_QUEUED_PER_PROJECT");
  if (queuedPerProject !== undefined) limits.maxQueuedRequestsPerProject = queuedPerProject;
  const queued = getHostNonNegativeInteger("WORKER_MAX_QUEUED");
  if (queued !== undefined) limits.maxQueuedRequests = queued;
  const active = getHostClampedLimit("WORKER_MAX_ACTIVE_PER_PROJECT", MAX_SAFE_INTEGER);
  if (active !== undefined) limits.maxActiveRequestsPerProject = active;
  const slots = limits.maxWorkersPerProject ??
    Math.min(DEFAULT_WORKER_POOL_LIMITS.maxWorkersPerProject, maxPoolSize);
  const threads = getHostClampedLimit("WORKER_MAX_THREADS_PER_PROJECT", slots);
  if (threads !== undefined) limits.maxWorkerThreadsPerProject = threads;
  return limits;
}

/** Lazy singleton — created on first use when isolation is enabled */
let _pool: WorkerPool | null = null;

/**
 * Whether a provisional render will probably find its worker started. Asking
 * creates no pool, whose timers would keep running.
 */
export function isProvisionalWorkerStarted(callerId: string): boolean {
  return _pool?.hasStartedWorkerForProvisional(callerId) === true;
}

export function getWorkerPool(): WorkerPool {
  if (!_pool) {
    const maxPoolSize = getHostEnvInteger(
      "WORKER_MAX_POOL_SIZE",
      DEFAULT_WORKER_POOL_CONFIG.maxPoolSize,
    );
    _pool = new WorkerPool({
      // Pool limits are framework-owned configuration, not tenant input.
      maxPoolSize,
      idleTimeoutMs: getHostEnvInteger(
        "WORKER_IDLE_TIMEOUT_MS",
        DEFAULT_WORKER_POOL_CONFIG.idleTimeoutMs,
        MAX_TIMER_DELAY_MS,
      ),
      requestTimeoutMs: getHostEnvInteger(
        "WORKER_REQUEST_TIMEOUT_MS",
        DEFAULT_WORKER_POOL_CONFIG.requestTimeoutMs,
        MAX_TIMER_DELAY_MS,
      ),
      maxRequestsPerWorker: getHostEnvInteger(
        "WORKER_MAX_REQUESTS_PER_WORKER",
        DEFAULT_WORKER_POOL_CONFIG.maxRequestsPerWorker,
      ),
      maxWorkerAgeMs: getHostEnvInteger(
        "WORKER_MAX_AGE_MS",
        DEFAULT_WORKER_POOL_CONFIG.maxWorkerAgeMs,
        MAX_TIMER_DELAY_MS,
      ),
      allowInternalEgress: isInternalEgressOverrideEnabled(
        getHostEnv(WORKER_INTERNAL_EGRESS_OVERRIDE_ENV),
      ),
      ...getHostPoolLimits(maxPoolSize),
    });
  }
  return _pool;
}

/**
 * Retire an existing worker scope without constructing the lazy singleton.
 *
 * Rendering/data owners call this when their source-generation cache is
 * invalidated or disposed. Active requests finish before retirement.
 */
export function evictWorkerScopeIfPresent(scopeId: string): void {
  _pool?.evictWorkerScope(scopeId);
}

/**
 * Install the pool `getWorkerPool()` returns — for testing only. Call after
 * `__resetPoolForTests()`; the next reset shuts this pool down.
 */
export function __setWorkerPoolForTests(pool: WorkerPool): void {
  if (_pool) throw new Error("Reset the worker pool before installing a test pool");
  _pool = pool;
}

/**
 * Reset the singleton and cached flags — for testing only.
 *
 * Callers must await the returned promise before changing worker-related host
 * configuration or starting another test so the detached pool is quiescent.
 */
export function __resetPoolForTests(): Promise<void> {
  const pool = _pool;
  _pool = null;
  _flagsResolved = false;
  _apiIsolation = false;
  _dataIsolation = false;
  _agentIsolation = false;
  _ssrIsolation = false;
  _posture = null;
  return pool?.shutdown() ?? Promise.resolve();
}
