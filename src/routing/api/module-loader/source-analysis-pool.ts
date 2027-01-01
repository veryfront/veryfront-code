/**
 * Per-project limits for API route builds, and the worker pool that runs their
 * source capability analysis off the request event loop.
 *
 * The analysis is synchronous CPU work that grows faster than the source: a
 * few kilobytes can take seconds. On a shared server every project's requests
 * share one event loop, so the analysis runs in workers, and each project gets
 * a bounded share of builds and workers:
 *
 * - A project runs at most `maxConcurrentBuildsPerProject` builds; further
 *   builds queue behind that project's own builds, up to a queue bound.
 * - Each build has a wall-clock budget. When it runs out, the build fails with
 *   a typed overload error and its running analysis is stopped.
 * - Analysis jobs are dispatched round-robin across projects, and one project
 *   holds at most `maxWorkersPerProject` workers at a time.
 * - A worker ends after a large module, which gives back the memory it needed.
 *
 * @module
 */

import { SERVICE_OVERLOADED, VeryfrontError } from "#veryfront/errors";
import { computeHash, serverLogger } from "#veryfront/utils";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { unrefTimer } from "#veryfront/platform/compat/process/lifecycle.ts";
import type { PatternAnalyzer, SourceAnalyzer, SourceCheckReuse } from "./http-validator.ts";
import { analyzeAndFindPatterns, analyzePatterns } from "./pattern-check.ts";
import {
  type ImportMetaLocator,
  type ImportMetaSites,
  locateImportMetaSites,
  type SourceCapabilityAnalysis,
  type SourceParseOptions,
} from "./source-capability-analyzer.ts";

const logger = serverLogger.component("api");

export interface SourceAnalysisWorkerRequest {
  readonly id: number;
  readonly source: string;
  readonly commonJS?: boolean;
  /** Absent runs the capability analysis. */
  readonly task?: "import-meta" | "patterns";
  /** Not zero once the host has given up on this worker. */
  readonly stop?: Int32Array;
}

export type SourceAnalysisWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly analysis: SourceCapabilityAnalysis | null }
  | { readonly id: number; readonly ok: true; readonly importMeta: ImportMetaSites | null }
  | { readonly id: number; readonly ok: false; readonly error: string };

/** Sent once by a worker that cannot limit the memory of its analyses. */
export interface MemoryLimitNotice {
  readonly memoryLimit: "unavailable";
}

/** One analysis worker. It serves one request at a time. */
export interface AnalysisWorker {
  analyze(source: string, options: SourceParseOptions): Promise<SourceCapabilityAnalysis | null>;
  /** The second check of a module that {@linkcode analyze} has analyzed. */
  analyzePatterns(
    source: string,
    options: SourceParseOptions,
  ): Promise<SourceCapabilityAnalysis | null>;
  /** Parse a module and list its `import.meta` reads. */
  locateImportMeta(source: string): Promise<ImportMetaSites | null>;
  terminate(): void;
}

export type AnalysisWorkerFactory = () => AnalysisWorker;

export interface ProjectBuildLimits {
  readonly maxConcurrentBuildsPerProject: number;
  readonly maxQueuedBuildsPerProject: number;
  /** Wall-clock budget for one build, including its time in the queue. */
  readonly buildBudgetMs: number;
  readonly maxWorkers: number;
  readonly maxWorkersPerProject: number;
  readonly idleWorkerTtlMs: number;
  /**
   * Time one second check may run on a worker, and a build may spend on all of
   * them. Without workers, only the limits on its work end a running check.
   */
  readonly patternCheckMs: number;
  readonly patternChecksPerBuildMs: number;
}

export const DEFAULT_PROJECT_BUILD_LIMITS: ProjectBuildLimits = Object.freeze({
  maxConcurrentBuildsPerProject: 2,
  maxQueuedBuildsPerProject: 32,
  buildBudgetMs: 60_000,
  maxWorkers: 2,
  maxWorkersPerProject: 1,
  idleWorkerTtlMs: 30_000,
  patternCheckMs: 2_000,
  patternChecksPerBuildMs: 15_000,
});

/** What a build receives: its analyzer and its budget signal. */
export interface ProjectBuild {
  /** Carries the build's `import.meta` locator as `locateImportMeta`. */
  readonly analyze: SourceAnalyzer;
  readonly signal: AbortSignal;
}

let projectBuildLimitRefusals = 0;

/**
 * How many builds this process has refused or stopped for lack of capacity.
 * Two readings that differ mean one happened in between, which a caller can
 * tell even when a bundler rewrapped the error on its way out.
 */
export function projectBuildLimitRefusalCount(): number {
  return projectBuildLimitRefusals;
}

/** A build refused or stopped by its project's limits. Maps to a 503. */
export class ProjectBuildLimitError extends VeryfrontError {
  constructor(detail: string) {
    super(detail, {
      slug: SERVICE_OVERLOADED.slug,
      category: SERVICE_OVERLOADED.category,
      status: SERVICE_OVERLOADED.status,
      title: SERVICE_OVERLOADED.title,
      suggestion: "Retry later, or reduce the size of the route's module graph",
      detail,
    });
    this.name = "ProjectBuildLimitError";
    projectBuildLimitRefusals += 1;
  }
}

/** There is no finished build of a module, and the request did not want to start or await one. */
export class ModuleNotBuiltError extends Error {
  /** `keepable` is `false` when nothing proves later that a build is still the same source. */
  constructor(readonly keepable = true) {
    super("The module has no finished build");
    this.name = "ModuleNotBuiltError";
  }
}

export class SourceAnalysisWorkerError extends Error {
  constructor(reason: string) {
    super(`[API] handler build failed: source analysis failed (${reason})`);
    this.name = "SourceAnalysisWorkerError";
  }
}

function workerEntryUrl(): URL {
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return new URL(`./source-analysis-worker-entry${extension}`, import.meta.url);
}

let memoryLimitWarned = false;

/** Warn the first time a worker of this process has no memory limit. */
export function warnOnceWithoutMemoryLimit(warn: (message: string) => void): void {
  if (memoryLimitWarned) return;
  memoryLimitWarned = true;
  warn("API route source analysis runs without its memory limit");
}

/** @internal Let the warning appear again in tests. */
export function __resetMemoryLimitWarningForTests(): void {
  memoryLimitWarned = false;
}

/**
 * A Deno worker running the analysis entry. It runs only Veryfront's own
 * analyzer, which reads project source as text and never executes it. The
 * worker takes no `deno.permissions` option: that option needs
 * `--unstable-worker-options`, and without the flag Deno exits the process
 * instead of throwing, which would take the server down on the first build.
 */
export function createDenoAnalysisWorker(): AnalysisWorker {
  const worker = new Worker(workerEntryUrl(), { type: "module" });
  // Tells a running analysis to end together with its worker.
  const stop = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let nextId = 0;
  let pending:
    | {
      id: number;
      resolve: (response: SourceAnalysisWorkerResponse & { ok: true }) => void;
      reject: (error: Error) => void;
    }
    | undefined;
  const fail = (reason: string) => {
    const current = pending;
    pending = undefined;
    current?.reject(new SourceAnalysisWorkerError(reason));
  };
  type WorkerMessage = SourceAnalysisWorkerResponse | MemoryLimitNotice;
  worker.addEventListener("message", (event: MessageEvent<WorkerMessage>) => {
    const response = event.data;
    if (typeof response === "object" && response !== null && "memoryLimit" in response) {
      return warnOnceWithoutMemoryLimit((message) => logger.warn(message));
    }
    if (pending?.id === undefined || response?.id !== pending.id) return;
    const current = pending;
    pending = undefined;
    if (response.ok) current.resolve(response);
    else current.reject(new SourceAnalysisWorkerError(response.error));
  });
  worker.addEventListener("error", (event) => {
    event.preventDefault();
    fail("worker error");
  });
  worker.addEventListener("messageerror", () => fail("unreadable worker response"));

  const send = (
    request: Omit<SourceAnalysisWorkerRequest, "id">,
  ): Promise<SourceAnalysisWorkerResponse & { ok: true }> => {
    if (pending) return Promise.reject(new SourceAnalysisWorkerError("worker busy"));
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending = { id, resolve, reject };
      worker.postMessage({ ...request, id, stop });
    });
  };

  const analyze = async (source: string, options: SourceParseOptions, task?: "patterns") => {
    const response = await send({
      source,
      ...(options.commonJS === undefined ? {} : { commonJS: options.commonJS }),
      ...(task === undefined ? {} : { task }),
    });
    // A reply to the other task is not an analysis: refuse it.
    if (!("analysis" in response)) throw new SourceAnalysisWorkerError("unexpected reply");
    return response.analysis;
  };

  return {
    analyze: (source, options) => analyze(source, options),
    analyzePatterns: (source, options) => analyze(source, options, "patterns"),
    async locateImportMeta(source) {
      const response = await send({ source, task: "import-meta" });
      if (!("importMeta" in response)) throw new SourceAnalysisWorkerError("unexpected reply");
      return response.importMeta;
    },
    terminate() {
      Atomics.store(stop, 0, 1);
      fail("worker terminated");
      worker.terminate();
    },
  };
}

interface AnalysisJob {
  readonly projectKey: string;
  /** Whether it analyzes a large module. */
  readonly large: boolean;
  /** The work, on a pool worker. */
  readonly onWorker: (worker: AnalysisWorker) => Promise<unknown>;
  /** The same work on the calling thread, for a runtime without workers. */
  readonly inProcess: () => Promise<unknown>;
  readonly signal: AbortSignal;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly cancelQueued: () => void;
}

interface ProjectBuildState {
  active: number;
  readonly waiters: Array<{ admit: () => void; cancel: () => void }>;
}

interface IdleWorker {
  readonly worker: AnalysisWorker;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * The wall-clock budget of one build. The time it spends on second checks,
 * waiting for a worker included, is added to it up to a limit. Then they stop,
 * so that they never cost a build the time it needs for anything else.
 */
class BuildBudget {
  private readonly patternChecks = new AbortController();
  private patternMs: number;
  private running = 0;
  private ended = false;
  private startedAt = 0;
  private deadline: number;
  private timer: ReturnType<typeof setTimeout>;
  private patternTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(budgetMs: number, patternMs: number, private readonly expire: () => void) {
    this.patternMs = patternMs;
    this.deadline = performance.now() + budgetMs;
    this.timer = setTimeout(this.check, budgetMs);
  }

  private readonly check = (): void => {
    const left = this.deadline - performance.now();
    // Timers can fire a little early.
    if (left <= 1) {
      this.ended = true;
      this.expire();
    } else this.timer = setTimeout(this.check, left);
  };

  /** Aborts once the build has used up its time for second checks. */
  get patternSignal(): AbortSignal {
    return this.patternChecks.signal;
  }

  /** Count the time until the result is called. Checks at the same time count once. */
  startPatternCheck(): () => void {
    if (this.running++ === 0) {
      this.startedAt = performance.now();
      this.deadline += this.patternMs;
      this.patternTimer = setTimeout(() => this.patternChecks.abort(), this.patternMs);
    }
    return () => {
      if (--this.running > 0) return;
      clearTimeout(this.patternTimer);
      const left = Math.max(0, this.patternMs - (performance.now() - this.startedAt));
      this.deadline -= left;
      this.patternMs = left;
      if (left < 1) this.patternChecks.abort();
      if (this.ended) return;
      // The timer may be set for the deadline that included the unused time.
      clearTimeout(this.timer);
      this.timer = setTimeout(this.check, Math.max(0, this.deadline - performance.now()));
    };
  }

  end(): void {
    this.ended = true;
    clearTimeout(this.timer);
    clearTimeout(this.patternTimer);
    // A build that failed can leave checks behind that nobody waits for.
    this.patternChecks.abort();
  }
}

/** The length from which a source counts as large. */
const LARGE_SOURCE_LENGTH = 128 * 1024;

/** Modules remembered as too complex to check, over all projects. */
const MAX_REFUSED_MODULES = 1_000;

const checkAlways: SourceCheckReuse = (_task, _source, _options, _signal, check) => check();

/** Marks the builds of a project that no request waits for. */
const BACKGROUND_PREFIX = "background:";

/** The key under which a project's builds run that no request waits for. */
export function backgroundBuildKey(projectKey: string): string {
  return BACKGROUND_PREFIX + projectKey;
}

export class ProjectBuildLimiter {
  private readonly limits: ProjectBuildLimits;
  private readonly projects = new Map<string, ProjectBuildState>();
  /** Insertion order is the round-robin order; a served project moves last. */
  private readonly jobs = new Map<string, AnalysisJob[]>();
  private readonly workersPerProject = new Map<string, number>();
  private readonly idle: IdleWorker[] = [];
  private readonly busy = new Set<AnalysisWorker>();
  /**
   * Refusals of modules that are too complex to check, by project and content.
   * Each used up its step limit, so no route computes one a second time.
   */
  private readonly refused = new Map<string, SourceCapabilityAnalysis>();
  private closed = false;
  /** Set when this runtime cannot start a worker at all. */
  private workerUnavailable = false;

  constructor(
    limits: Partial<ProjectBuildLimits> = {},
    /** Null analyzes in-process: the runtime has no worker support. */
    private readonly createWorker: AnalysisWorkerFactory | null = isDeno
      ? createDenoAnalysisWorker
      : null,
  ) {
    this.limits = { ...DEFAULT_PROJECT_BUILD_LIMITS, ...limits };
  }

  /**
   * Wait for work that takes no place, such as the build of another request,
   * for as long as a build may take from `startedAt` on. The work goes on.
   */
  async waitFor<T>(work: Promise<T>, startedAt = performance.now()): Promise<T> {
    const controller = new AbortController();
    const budget = new BuildBudget(this.timeLeft(startedAt), 0, () => {
      controller.abort(this.budgetError());
    });
    try {
      return await raceAbort(work, controller.signal);
    } finally {
      budget.end();
    }
  }

  /**
   * Run one build for `projectKey` within that project's limits. Rejects with
   * `ProjectBuildLimitError` when the project's queue is full or the build's
   * budget runs out; other projects are unaffected either way. The budget
   * counts from `startedAt`, when the request for the build began.
   */
  async run<T>(
    projectKey: string,
    build: (scope: ProjectBuild) => Promise<T>,
    startedAt = performance.now(),
  ): Promise<T> {
    const budgetMs = this.timeLeft(startedAt);
    if (budgetMs === 0) throw this.budgetError();
    const controller = new AbortController();
    const budget = new BuildBudget(
      budgetMs,
      this.limits.patternChecksPerBuildMs,
      () => controller.abort(this.budgetError()),
    );
    try {
      await this.admit(projectKey, controller.signal);
      // The slot frees when the build settles or its budget runs out. A build
      // abandoned at its deadline can no longer use a worker: every analysis
      // it still requests is refused by the aborted signal.
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        controller.signal.removeEventListener("abort", release);
        this.release(projectKey);
      };
      // The budget can run out while the build waits for its slot.
      if (controller.signal.aborted) {
        release();
        throw controller.signal.reason;
      }
      controller.signal.addEventListener("abort", release, { once: true });
      // Starting the build inside a promise turns a synchronous throw into a
      // rejection, so every failure path releases the slot below.
      const work = Promise.resolve().then(() => {
        // Other work can use up the budget before its timer gets a turn.
        if (this.timeLeft(startedAt) === 0) controller.abort(this.budgetError());
        controller.signal.throwIfAborted();
        return build({
          analyze: this.analyzerFor(projectKey, controller.signal, budget),
          signal: controller.signal,
        });
      });
      work.then(release, release);
      return await raceAbort(work, controller.signal);
    } finally {
      budget.end();
    }
  }

  /** Whether a build runs or waits that a request needs. */
  get hasForegroundBuilds(): boolean {
    for (const key of this.projects.keys()) if (!key.startsWith(BACKGROUND_PREFIX)) return true;
    return false;
  }

  private timeLeft(startedAt: number): number {
    return Math.max(0, startedAt + this.limits.buildBudgetMs - performance.now());
  }

  private budgetError(): ProjectBuildLimitError {
    return new ProjectBuildLimitError(
      `API route build exceeded its ${this.limits.buildBudgetMs} ms budget`,
    );
  }

  /** Terminate every worker. Builds still running fail closed. */
  close(): void {
    this.closed = true;
    for (const { worker, timer } of this.idle.splice(0)) {
      clearTimeout(timer);
      worker.terminate();
    }
    // Termination settles each job asynchronously, so `busy` is not changed
    // while this loop runs.
    for (const worker of this.busy) worker.terminate();
  }

  private admit(projectKey: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    let state = this.projects.get(projectKey);
    if (!state) {
      state = { active: 0, waiters: [] };
      this.projects.set(projectKey, state);
    }
    if (state.active < this.limits.maxConcurrentBuildsPerProject) {
      state.active++;
      return Promise.resolve();
    }
    if (state.waiters.length >= this.limits.maxQueuedBuildsPerProject) {
      return Promise.reject(
        new ProjectBuildLimitError("Too many API route builds are queued for this project"),
      );
    }
    const waiters = state.waiters;
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        admit: () => {
          signal.removeEventListener("abort", waiter.cancel);
          resolve();
        },
        cancel: () => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          reject(signal.reason);
        },
      };
      waiters.push(waiter);
      signal.addEventListener("abort", waiter.cancel, { once: true });
    });
  }

  private release(projectKey: string): void {
    const state = this.projects.get(projectKey);
    if (!state) return;
    const next = state.waiters.shift();
    // Hand the slot straight to the next queued build of the same project.
    if (next) return next.admit();
    state.active--;
    if (state.active === 0) this.projects.delete(projectKey);
  }

  /**
   * An `import.meta` locator for work that is not one project's build, such
   * as building a dependency every project shares. `key` takes a project's
   * place in the worker share, and `budgetMs` bounds each parse.
   */
  sharedImportMetaLocator(key: string, budgetMs = this.limits.buildBudgetMs): ImportMetaLocator {
    return async (source) => {
      const controller = new AbortController();
      const budget = setTimeout(() => {
        controller.abort(
          new ProjectBuildLimitError(`Source analysis exceeded its ${budgetMs} ms budget`),
        );
      }, budgetMs);
      try {
        return await this.locateImportMeta(key, controller.signal, source);
      } finally {
        clearTimeout(budget);
      }
    };
  }

  private locateImportMeta(
    projectKey: string,
    signal: AbortSignal,
    source: string,
  ): Promise<ImportMetaSites | null> {
    return this.submit(
      projectKey,
      false,
      signal,
      (worker) => worker.locateImportMeta(source),
      () => locateImportMetaSites(source),
    );
  }

  /**
   * The second check of one module, within its own limits. Null when a limit
   * or the end of the build stops it: the first check's answer then stands.
   */
  private async checkPatterns(
    projectKey: string,
    signal: AbortSignal,
    budget: BuildBudget,
    source: string,
    options: SourceParseOptions,
    reuse: SourceCheckReuse = checkAlways,
  ): Promise<SourceCapabilityAnalysis | null> {
    if (signal.aborted || budget.patternSignal.aborted) return null;
    const tooSlow = new AbortController();
    const stopped = AbortSignal.any([signal, budget.patternSignal, tooSlow.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = budget.startPatternCheck();
    try {
      return await reuse("patterns", source, options, stopped, () =>
        this.submit(
          projectKey,
          source.length >= LARGE_SOURCE_LENGTH,
          stopped,
          (worker) => {
            timer = setTimeout(() => tooSlow.abort(), this.limits.patternCheckMs);
            return worker.analyzePatterns(source, options);
          },
          () => analyzePatterns(source, options),
        ));
    } catch (error) {
      if (stopped.aborted) return null;
      throw error;
    } finally {
      clearTimeout(timer);
      end();
    }
  }

  private analyzerFor(
    projectKey: string,
    signal: AbortSignal,
    budget: BuildBudget,
  ): SourceAnalyzer {
    const locateImportMeta: ImportMetaLocator = (source) =>
      this.locateImportMeta(projectKey, signal, source);
    const analyze = async (
      source: string,
      options: SourceParseOptions,
      reuse: SourceCheckReuse = checkAlways,
    ) => {
      const key = () => refusedModuleKey(projectKey, source, options);
      if (this.refused.size > 0) {
        const refusal = this.refused.get(await key());
        if (refusal !== undefined) return refusal;
      }
      signal.throwIfAborted();
      const analysis = await reuse("analyze", source, options, signal, () =>
        this.submit(
          projectKey,
          source.length >= LARGE_SOURCE_LENGTH,
          signal,
          (worker) => worker.analyze(source, options),
          () => analyzeAndFindPatterns(source, options),
        ));
      if (analysis?.tooComplex === true) this.rememberRefusal(await key(), analysis);
      return analysis;
    };
    const checkPatterns: PatternAnalyzer = (source, options, reuse) =>
      this.checkPatterns(projectKey, signal, budget, source, options, reuse);
    return Object.assign(analyze, { locateImportMeta, analyzePatterns: checkPatterns });
  }

  private rememberRefusal(key: string, refusal: SourceCapabilityAnalysis): void {
    if (this.refused.size >= MAX_REFUSED_MODULES) {
      for (const oldest of this.refused.keys()) {
        this.refused.delete(oldest);
        break;
      }
    }
    this.refused.set(key, refusal);
  }

  private submit<T>(
    projectKey: string,
    large: boolean,
    signal: AbortSignal,
    onWorker: (worker: AnalysisWorker) => Promise<T>,
    inProcess: () => Promise<T>,
  ): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (!this.createWorker || this.workerUnavailable) return inProcess();
    if (this.closed) return Promise.reject(new SourceAnalysisWorkerError("pool closed"));
    return new Promise<T>((resolve, reject) => {
      const job: AnalysisJob = {
        projectKey,
        large,
        onWorker,
        inProcess,
        signal,
        resolve: resolve as (value: unknown) => void,
        reject,
        cancelQueued: () => {
          const queue = this.jobs.get(projectKey);
          const index = queue?.indexOf(job) ?? -1;
          if (queue && index !== -1) {
            queue.splice(index, 1);
            if (queue.length === 0) this.jobs.delete(projectKey);
          }
          reject(signal.reason);
        },
      };
      const queue = this.jobs.get(projectKey);
      if (queue) queue.push(job);
      else this.jobs.set(projectKey, [job]);
      signal.addEventListener("abort", job.cancelQueued, { once: true });
      this.dispatch();
    });
  }

  private dispatch(): void {
    while (!this.closed && this.busy.size < this.limits.maxWorkers) {
      const job = this.nextJob();
      if (!job) return;
      this.start(job);
    }
  }

  private nextJob(): AnalysisJob | undefined {
    for (const [projectKey, queue] of this.jobs) {
      const held = this.workersPerProject.get(projectKey) ?? 0;
      if (held >= this.limits.maxWorkersPerProject) continue;
      const job = queue.shift() as AnalysisJob;
      this.jobs.delete(projectKey);
      if (queue.length > 0) this.jobs.set(projectKey, queue);
      return job;
    }
    return undefined;
  }

  /**
   * Refuse a job whose build was aborted while it waited. An abort listener
   * added during the abort event never fires, so a job dequeued from inside
   * another job's abort handler must be checked here, before it takes a slot.
   */
  private rejectIfAborted(job: AnalysisJob): boolean {
    if (!job.signal.aborted) return false;
    job.signal.removeEventListener("abort", job.cancelQueued);
    job.reject(job.signal.reason);
    return true;
  }

  private start(job: AnalysisJob): void {
    if (this.rejectIfAborted(job)) return;
    job.signal.removeEventListener("abort", job.cancelQueued);
    let worker: AnalysisWorker;
    try {
      worker = this.acquireWorker();
    } catch (error) {
      // A runtime that cannot start workers still validates every module,
      // in-process as before; only the event-loop protection is lost.
      if (!this.workerUnavailable) {
        this.workerUnavailable = true;
        logger.warn("API route source analysis workers are unavailable; analyzing in-process", {
          reason: error instanceof Error ? error.name : typeof error,
        });
      }
      job.inProcess().then(job.resolve, job.reject);
      return;
    }
    const { projectKey } = job;
    this.busy.add(worker);
    this.workersPerProject.set(projectKey, (this.workersPerProject.get(projectKey) ?? 0) + 1);

    let settled = false;
    const finish = (reusable: boolean): void => {
      settled = true;
      job.signal.removeEventListener("abort", onAbort);
      this.busy.delete(worker);
      const held = (this.workersPerProject.get(projectKey) ?? 1) - 1;
      if (held > 0) this.workersPerProject.set(projectKey, held);
      else this.workersPerProject.delete(projectKey);
      // Ending the worker gives back the memory a large module needed.
      if (reusable && !job.large && !this.closed) this.park(worker);
      else worker.terminate();
      this.dispatch();
    };
    // Terminating the worker is what stops the CPU work; rejecting alone
    // would leave it spinning with the slot already handed on.
    const onAbort = (): void => {
      if (settled) return;
      finish(false);
      job.reject(job.signal.reason);
    };
    job.signal.addEventListener("abort", onAbort, { once: true });

    job.onWorker(worker).then(
      (result) => {
        if (settled) return;
        finish(true);
        job.resolve(result);
      },
      (error: unknown) => {
        if (settled) return;
        finish(false);
        job.reject(error);
      },
    );
  }

  private acquireWorker(): AnalysisWorker {
    const idle = this.idle.pop();
    if (idle) {
      clearTimeout(idle.timer);
      return idle.worker;
    }
    return (this.createWorker as AnalysisWorkerFactory)();
  }

  private park(worker: AnalysisWorker): void {
    const timer = setTimeout(() => {
      const index = this.idle.findIndex((entry) => entry.worker === worker);
      if (index !== -1) this.idle.splice(index, 1);
      worker.terminate();
    }, this.limits.idleWorkerTtlMs);
    unrefTimer(timer);
    this.idle.push({ worker, timer });
  }
}

async function refusedModuleKey(
  projectKey: string,
  source: string,
  options: SourceParseOptions,
): Promise<string> {
  return `${await computeHash(source)}:${options.commonJS}:${projectKey}`;
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

let sharedLimiter: ProjectBuildLimiter | undefined;

/** The process-wide limiter every API route build runs under. */
export function getProjectBuildLimiter(): ProjectBuildLimiter {
  if (sharedLimiter === undefined) sharedLimiter = new ProjectBuildLimiter();
  return sharedLimiter;
}

/** @internal Replace the process-wide limiter in tests; returns the previous one. */
export function __setProjectBuildLimiterForTests(
  limiter: ProjectBuildLimiter | undefined,
): ProjectBuildLimiter | undefined {
  const previous = sharedLimiter;
  sharedLimiter = limiter;
  return previous;
}
