/**
 * Tries the pages of a chosen project in the project's own worker.
 *
 * A page takes part once the check of its release found it ready. A render
 * that fails there is thrown away, and this process renders the page with the
 * data already loaded. Such a page then stays here for the rest of the
 * release. What the outcome was goes to the log, never to the visitor.
 *
 * A try takes a finished build of the page, first the one of the check. Without
 * one this process renders the page at once, and a build follows for later visits
 * when the server has room for it (see `spare-build.ts`). Nor does a try wait for
 * the worker to start: it starts beside the render in this process.
 *
 * Everything is kept per server process and forgotten when it ends.
 *
 * @module rendering/project-render-trial
 */

import { VeryfrontError } from "#veryfront/errors";
import { ProvisionalRender } from "#veryfront/security/sandbox/provisional-render.ts";
import { findProjectProcessGap } from "#veryfront/security/project-execution.ts";
import {
  WorkerPoolLimitError,
  WorkerStartingError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import {
  ModuleNotBuiltError,
  ProjectBuildLimitError,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { rendererLogger } from "#veryfront/utils";
import { runWithoutRequestScopedFileCache } from "#veryfront/platform/request-context-access.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { LASTING_BUILD_MS } from "#veryfront/routing/api/module-loader/loader.ts";
import { type GiveWay, startSpareBuild } from "./spare-build.ts";
import { ProjectRenderError } from "./isolated-worker-render.ts";
import { getProjectRenderStage } from "./project-render-stage.ts";
import { isSSRControlOutcome } from "./ssr-outcome.ts";
import { TimeoutError, withTimeoutThrow } from "./utils/stream-utils.ts";

const logger = rendererLogger.component("project-render-trial");

/** How long a page may take in the project's worker, in milliseconds. */
export const RENDER_TRIAL_TIMEOUT_ENV = "WORKER_ISOLATION_SSR_TRIAL_TIMEOUT_MS";
const DEFAULT_TIMEOUT_MS = 3_000;
const MIN_TIMEOUT_MS = 500;
/** Since rendering was asked for, waiting and data functions included. What follows is time to render it here. */
const LATEST_END_MS = 10_000;
/** How long a release waits after its worker did not get to the page's code in time. */
const PAUSE_MS = 30_000;
/** When a page gets another build after visitors took the time of the last one. */
const GAVE_WAY_RETRY_MS = 10 * 60_000;

export function parseRenderTrialTimeout(value: string | undefined): number {
  const timeoutMs = value?.trim() ? Number(value) : NaN;
  if (!Number.isFinite(timeoutMs)) return DEFAULT_TIMEOUT_MS;
  return Math.min(LATEST_END_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(timeoutMs)));
}

export interface TrialRelease {
  readonly projectId: string | undefined;
  readonly releaseId: string | undefined;
}

interface ReleaseRecord {
  /** Files of the pages that the check found ready, or `undefined` before it is done. */
  ready: ReadonlySet<string> | undefined;
  /** Pages that rendered in the worker, to log each once. */
  readonly rendered: Set<string>;
  /** Pages that stay in this process. */
  readonly kept: Set<string>;
  /** When a build of a page last began that no visitor waited for. */
  readonly builtAt: Map<string, number>;
  /** Pages whose last try had no build or no process, with the reason that was logged. */
  readonly unbuilt: Map<string, string>;
  pausedUntil: number;
}

const releases = new LRUCache<string, ReleaseRecord>({ maxEntries: 200 });
/** The last failed try of each project, by slug. */
const failures = new LRUCache<string, { at: number; phase: TrialPhase }>({ maxEntries: 1_000 });

/** Whether a failed try was still waiting for the worker or already ran the page's code. */
export type TrialPhase = "waiting" | "page-code";

type TrialOutcome =
  /** The worker's document was the answer. */
  | "rendered"
  /** This server starts no processes for projects, so it renders the page as before. */
  | "not-tried"
  /** There was no finished build of the page. It can be tried again. */
  | "not-built"
  /** The worker did not get to the page's code. The page can be tried again. */
  | "not-started"
  /** The page was not handed to a worker, because a check refused to start one. */
  | "start-refused"
  /** The worker ended for something else. The page can be tried again. */
  | "interrupted"
  /** This process rendered the page, and does so from now on. */
  | "failed"
  /** Neither the worker nor this process could render the page. */
  | "failed-in-both"
  /** The server had no room, or not for long enough, for the build that a page was to get after its visit. */
  | "build-skipped"
  | "build-failed";

type TrialSink = (message: string, context: Record<string, unknown>) => void;
const logSink: TrialSink = (message, context) => logger.info(message, context);
let sink = logSink;

function releaseKey({ projectId, releaseId }: TrialRelease): string {
  return JSON.stringify([projectId, releaseId]);
}

/** Why a page has no build before the check of its release is done. */
const NOT_CHECKED = "not-checked";

function recordOf(release: TrialRelease): ReleaseRecord {
  const key = releaseKey(release);
  const known = releases.get(key);
  if (known) return known;
  const record: ReleaseRecord = {
    ready: undefined,
    rendered: new Set(),
    kept: new Set(),
    builtAt: new Map(),
    unbuilt: new Map(),
    pausedUntil: 0,
  };
  releases.set(key, record);
  return record;
}

/** Record which pages of a release the check found ready. */
export function recordReadyPages(release: TrialRelease, paths: Iterable<string>): void {
  const record = recordOf(release);
  record.ready = new Set(paths);
  for (const [path, reason] of record.unbuilt) {
    if (reason === NOT_CHECKED) record.unbuilt.delete(path);
  }
}

/** Log once per page and reason why it isn't tried. */
function logUntried(
  input: RenderTrialInput,
  record: ReleaseRecord,
  outcome: "not-tried" | "not-built",
  reason: string,
): undefined {
  if (record.unbuilt.get(input.path) === reason) return;
  record.unbuilt.set(input.path, reason);
  logOutcome(input, record, outcome, reason);
}

/** What the last failed try of a project in the past `withinMs` was doing. */
export function recentRenderTrialFailure(
  projectSlug: string,
  withinMs: number,
): TrialPhase | undefined {
  const failure = failures.get(projectSlug);
  return failure && Date.now() - failure.at < withinMs ? failure.phase : undefined;
}

export interface RenderTrialInput extends TrialRelease {
  readonly projectSlug?: string;
  readonly environment?: string;
  /** The page's file, and how the log names it. */
  readonly path: string;
  readonly page: string;
  /** When rendering was asked for, by `performance.now()`. */
  readonly startedAt: number;
}

/** Makes what a try of the page needs. */
type PageBuild = (giveWay: GiveWay) => Promise<unknown>;

/** What a render in the project's worker needs to be a try. */
export interface TrialRenderOptions {
  readonly provisional: ProvisionalRender;
  readonly timeoutMs: number;
  readonly abortSignal: AbortSignal;
}

/** Start a try of a page, or `undefined` when this process renders it as before. */
export function startRenderTrial(input: RenderTrialInput): RenderTrial | undefined {
  if (input.environment !== "production" || !input.releaseId) return undefined;
  if (getProjectRenderStage(input.projectId) !== "trial") return undefined;
  const record = recordOf(input);
  if (record.kept.has(input.path) || record.ready && !record.ready.has(input.path)) {
    return undefined;
  }
  const missing = findProjectProcessGap();
  if (missing !== undefined) {
    return logUntried(input, record, "not-tried", `no-process (${missing})`);
  }
  if (!record.ready) return logUntried(input, record, "not-built", NOT_CHECKED);
  if (Date.now() < record.pausedUntil) return undefined;
  return new RenderTrial(input, record);
}

export class RenderTrial {
  #failure: { outcome: TrialOutcome; reason: string } | undefined;
  #build: PageBuild | undefined;

  constructor(private readonly input: RenderTrialInput, private readonly record: ReleaseRecord) {}

  /** Whether this process will probably render the page, as the last try found no build. */
  get isUnlikely(): boolean {
    return this.record.unbuilt.has(this.input.path);
  }

  /**
   * Render in the project's worker. Resolves with `undefined` when this process
   * has to render the page. Rejects only with an answer that the page itself
   * gave, such as a redirect, or when the visitor has left. `build` makes what
   * `render` needs, and may run after {@link renderedHere} when it was missing.
   */
  async run<T>(
    render: (options: TrialRenderOptions) => Promise<T>,
    abortSignal?: AbortSignal,
    build?: PageBuild,
  ): Promise<{ value: T } | undefined> {
    const limitMs = parseRenderTrialTimeout(getHostEnv(RENDER_TRIAL_TIMEOUT_ENV));
    const timeoutMs = Math.min(
      limitMs,
      Math.floor(this.input.startedAt + LATEST_END_MS - performance.now()),
    );
    if (timeoutMs < MIN_TIMEOUT_MS) {
      this.#fail("not-started", "no-time-left", "waiting");
      return undefined;
    }
    const provisional = new ProvisionalRender({ needsStartedWorker: true });
    const cancel = new AbortController();
    const signal = abortSignal ? AbortSignal.any([abortSignal, cancel.signal]) : cancel.signal;
    try {
      // The limit also holds when something below does not follow its own.
      const value = await withTimeoutThrow(
        awaitAbortable(render({ provisional, timeoutMs, abortSignal: signal }), abortSignal),
        timeoutMs,
        "Render in the project worker",
      );
      if (provisional.accept()) {
        this.record.unbuilt.delete(this.input.path);
        if (!this.record.rendered.has(this.input.path)) {
          this.record.rendered.add(this.input.path);
          this.#log("rendered");
        }
        return { value };
      }
      this.#classify(undefined, provisional);
    } catch (error) {
      // Nobody renders the page again for a visitor who has left.
      if (abortSignal?.aborted) {
        provisional.accept();
        throw error;
      }
      if (isAnswer(error, provisional.dispatched) && provisional.accept()) {
        this.record.unbuilt.delete(this.input.path);
        throw error;
      }
      if (error instanceof WorkerStartingError) this.#awaitStart(error);
      else if (!this.#lacksBuild(error, provisional, build)) this.#classify(error, provisional);
    }
    provisional.discard();
    cancel.abort(new DOMException("The render was thrown away", "AbortError"));
    return undefined;
  }

  /** Report how the render in this process ended after a failed try. */
  renderedHere(error?: unknown): void {
    const failure = this.#failure;
    if (!failure) return;
    this.#failure = undefined;
    const inBoth = failure.outcome === "failed" && error !== undefined &&
      !isSSRControlOutcome(error);
    const reason = this.#build ? this.#startBuild(this.#build) : failure.reason;
    if (failure.outcome === "not-built" && !this.#isNews(reason)) return;
    this.#log(inBoth ? "failed-in-both" : failure.outcome, reason);
  }

  /** Whether the page did not lack its build for the same reason before. A build that starts is always news. */
  #isNews(reason: string): boolean {
    const { unbuilt } = this.record;
    const known = unbuilt.get(this.input.path) === reason;
    unbuilt.set(this.input.path, reason);
    return !known || reason === "build-follows";
  }

  /** Build the page for later visits, or say why not. */
  #startBuild(build: PageBuild): string {
    const { builtAt, unbuilt } = this.record;
    const { path } = this.input;
    if (Date.now() - (builtAt.get(path) ?? -Infinity) < LASTING_BUILD_MS) return "built-lately";
    const started = startSpareBuild(async (giveWay) => {
      builtAt.set(path, Date.now());
      await build(giveWay);
      unbuilt.delete(path);
    }, {
      skipped: (reason) => {
        if (reason === "gave-way") {
          builtAt.set(path, Date.now() - LASTING_BUILD_MS + GAVE_WAY_RETRY_MS);
        }
        this.#log("build-skipped", reason);
      },
      failed: (error) => this.#log("build-failed", failureReason(error)),
    });
    return started ? "build-follows" : "other-build";
  }

  /** Whether the try ended because the page has no finished build. `build` can follow then. */
  #lacksBuild(error: unknown, { dispatched }: ProvisionalRender, build?: PageBuild): boolean {
    // The page's error component is only looked up once the page has failed.
    if (!(error instanceof ModuleNotBuiltError) || dispatched) return false;
    this.#failure = { outcome: "not-built", reason: "not-keepable" };
    if (error.keepable) this.#build = build;
    return true;
  }

  /** The worker takes the page's later visits, unless it can't start. */
  #awaitStart({ started }: WorkerStartingError): void {
    this.#failure = { outcome: "not-started", reason: "starting" };
    const pauseOnFailure = async () => {
      if (await started || Date.now() < this.record.pausedUntil) return;
      this.record.pausedUntil = Date.now() + PAUSE_MS;
      this.#log("not-started", "start-failed");
    };
    // It can take longer than the visit, and must not keep the files that the visit has read.
    void runWithoutRequestScopedFileCache(pauseOnFailure);
  }

  #classify(error: unknown, provisional: ProvisionalRender): void {
    const { begun } = provisional;
    const phase = begun ? "page-code" : "waiting";
    if (provisional.state === "refused" && provisional.refusedForOther) {
      this.#fail("interrupted", "other-page-sends", phase);
    } else if (provisional.state === "refused") {
      this.#fail("failed", "sends-while-rendering", phase);
    } else if (wasInterrupted(error, provisional)) {
      this.#fail("interrupted", failureReason(error), phase);
    } else if (isRefusal(error) && !provisional.dispatched) {
      this.#fail("start-refused", failureReason(error), phase);
    } else if (!begun && (provisional.dispatched || isLimit(error))) {
      // A worker that does not start, or not in time, would only be started again.
      if (!isOverload(error)) this.record.pausedUntil = Date.now() + PAUSE_MS;
      this.#fail("not-started", failureReason(error), phase);
    } else {
      this.#fail("failed", failureReason(error), phase);
    }
  }

  #fail(outcome: TrialOutcome, reason: string, phase: TrialPhase): void {
    if (outcome === "failed" || outcome === "start-refused") this.record.kept.add(this.input.path);
    this.#failure = { outcome, reason };
    const { projectSlug } = this.input;
    if (projectSlug) failures.set(projectSlug, { at: Date.now(), phase });
  }

  #log(outcome: TrialOutcome, reason?: string): void {
    logOutcome(this.input, this.record, outcome, reason);
  }
}

function logOutcome(
  { projectId, releaseId, page }: RenderTrialInput,
  { rendered, ready }: ReleaseRecord,
  outcome: TrialOutcome,
  reason?: string,
): void {
  sink("Render trial", {
    projectId,
    releaseId,
    page,
    outcome,
    ...(reason ? { reason } : {}),
    // How much of the release the worker has really rendered.
    ...(outcome === "rendered"
      ? { pages: { rendered: rendered.size, ready: ready?.size ?? 0 } }
      : {}),
  });
}

/**
 * A result that the page or a security check decided on. Rendering again would not change it.
 * A refusal before any worker had the page is about the worker, which this process
 * doesn't need. The host knows that by itself. In doubt the refusal counts.
 */
function isAnswer(error: unknown, dispatched: boolean): boolean {
  return isSSRControlOutcome(error) || dispatched && isRefusal(error);
}

/** A check of this server refused. What the page's own code throws is a {@link ProjectRenderError}. */
function isRefusal(error: unknown): boolean {
  return error instanceof VeryfrontError && (error.status === 401 || error.status === 403);
}

/**
 * Whether the worker ended for another request, its own or one that needed its place. Memory and CPU time belong to
 * all of its requests, so this page could be the reason for those limits.
 */
function wasInterrupted(error: unknown, { begun, dispatched }: ProvisionalRender): boolean {
  // A page can need more than one request, and no room for the next one says nothing about it.
  if (begun && isOverload(error)) return true;
  if (!(error instanceof WorkerPoolLimitError)) return false;
  if (error.reason === "pool_capacity") return dispatched;
  if (error.slug !== "project-worker-restarted") return false;
  return error.reason !== "memory_budget" && error.reason !== "cpu_budget";
}

function isLimit(error: unknown): boolean {
  return error instanceof TimeoutError || error instanceof WorkerPoolLimitError ||
    isOverload(error);
}

/** There was no room for the page. A worker that ran past its own budget is no overload. */
function isOverload(error: unknown): boolean {
  if (error instanceof WorkerPoolLimitError) return error.budgetOutcome === undefined;
  return error instanceof ProjectBuildLimitError ||
    // A worker that is about to be replaced refuses with this.
    (error instanceof VeryfrontError && error.slug === "service-overloaded");
}

/** A name for the log. The message may hold what the page works with. */
function failureReason(error: unknown): string {
  if (error instanceof TimeoutError) return "timeout";
  if (error instanceof ProjectRenderError) return "page-error";
  if (error instanceof WorkerPoolLimitError) return `${error.slug} (${error.reason})`;
  if (error instanceof VeryfrontError) return error.slug;
  return "error";
}

/** Test seam: receive the outcomes instead of the log; `undefined` restores it. */
export function __setRenderTrialSinkForTests(next: TrialSink | undefined): void {
  sink = next ?? logSink;
}

/** Test seam: forget every release. */
export function __resetRenderTrialsForTests(): void {
  releases.clear();
  failures.clear();
}
