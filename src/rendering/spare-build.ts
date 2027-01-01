/**
 * Builds that no visitor waits for, and the check of a release.
 *
 * One runs at a time per server process. It starts only when the server has
 * processor time and memory to spare, and stops between two files while a
 * visitor waits for a render or a build.
 *
 * @module rendering/spare-build
 */

import {
  getProjectBuildLimiter,
  ProjectBuildLimitError,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { resolveCpuBudget } from "#veryfront/security/sandbox/cpu-budget.ts";
import { runWithoutRequestScopedFileCache } from "#veryfront/platform/request-context-access.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { getHeapStats } from "#veryfront/utils/memory/index.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import process from "node:process";
import { isRendering } from "./renderer-concurrency.ts";
import { TimeoutError, withTimeoutThrow } from "./utils/stream-utils.ts";

/** How long a build waits for room before it is given up. */
const START_WAIT_MS = 30_000;
/** Above the limit of the module build in it, which ends first unless something else hangs. */
const MAX_BUILD_MS = 90_000;
/** When work that has to be done asks for room again. */
const RETRY_MS = 5_000;
/** How often such work starts again after visitors took the time it had. */
const MAX_RESTARTS = 3;
const CHECK_INTERVAL_MS = 50;
const CPU_SAMPLE_MS = 1_000;
/** The share of the server's processor time from which on it has none to spare. */
const MAX_CPU_SHARE = 0.5;
/** Below the 70 percent from which on the worker pool ends idle workers. */
const MAX_HEAP_PERCENT = 65;

/** What the server is doing right now. */
export interface ServerLoad {
  /** Whether a visitor waits for a render or a build. */
  hasVisitors(): boolean;
  heapUsedPercent(): number;
  /** The share of the processor time that the server used in the next `ms`. */
  cpuShare(ms: number): Promise<number>;
}

/** Processor time used so far in ms, with that of the project workers where the system tells. */
function cpuTimeMs(): number {
  try {
    const stat = Deno.readTextFileSync("/sys/fs/cgroup/cpu.stat");
    const usage = /^usage_usec (\d+)$/m.exec(stat);
    if (usage) return Number(usage[1]) / 1_000;
  } catch {
    // Not in a container, or not Deno.
  }
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
}

const serverLoad: ServerLoad = {
  hasVisitors: () => isRendering() || getProjectBuildLimiter().hasForegroundBuilds,
  heapUsedPercent: () => getHeapStats().heapUsedPercent,
  async cpuShare(ms) {
    const [startedAt, before] = [performance.now(), cpuTimeMs()];
    await wait(ms);
    return (cpuTimeMs() - before) / (performance.now() - startedAt) / resolveCpuBudget().cpus;
  },
};
let load: ServerLoad = serverLoad;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return runOutsideRequests(() => sleep(ms, signal));
}

/** Wait until no visitor waits for this server. Rejects when `signal` aborts. */
async function giveWayToVisitors(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  while (load.hasVisitors()) await wait(CHECK_INTERVAL_MS, signal);
}

/** Why a build did not start, or that visitors took the time it had. */
export type SkippedBuild = "busy" | "memory" | "gave-way";

/** Why the server has no room for a build now. Waits for visitors first. */
async function findShortage(): Promise<SkippedBuild | undefined> {
  const latest = AbortSignal.timeout(START_WAIT_MS);
  try {
    // Visitors can come while the processor time is measured.
    do {
      await giveWayToVisitors(latest);
      if (await load.cpuShare(CPU_SAMPLE_MS) >= MAX_CPU_SHARE) return "busy";
    } while (load.hasVisitors());
  } catch {
    return "busy";
  }
  // Without statistics there may be no memory.
  return load.heapUsedPercent() < MAX_HEAP_PERCENT ? undefined : "memory";
}

/** What a build calls between two files. */
export type GiveWay = (signal: AbortSignal) => Promise<void>;

/** Hears of each wait for visitors or for room, such as to stop a time limit. */
export type WhileWaiting = <T>(wait: Promise<T>) => Promise<T>;

/** Adds up the time of waits. Those at the same time count once. */
class WaitTime {
  #endedMs = 0;
  #waiting = 0;
  #waitingSince = 0;

  async during<T>(wait: () => Promise<T>): Promise<T> {
    if (this.#waiting++ === 0) this.#waitingSince = Date.now();
    try {
      return await wait();
    } finally {
      if (--this.#waiting === 0) this.#endedMs += Date.now() - this.#waitingSince;
    }
  }

  get ms(): number {
    return this.#endedMs + (this.#waiting > 0 ? Date.now() - this.#waitingSince : 0);
  }
}

/** Measures how long builds work, without the time in which they give way to visitors. */
export class BuildTime {
  #ms = 0;

  async measure<T>(
    giveWay: GiveWay | undefined,
    build: (giveWay: GiveWay | undefined) => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    const waits = new WaitTime();
    const result = await build(giveWay && ((signal) => waits.during(() => giveWay(signal))));
    this.#ms += Math.max(0, Date.now() - startedAt - waits.ms);
    return result;
  }

  /** In whole milliseconds. */
  get ms(): number {
    return Math.round(this.#ms);
  }
}

/** Gives way to visitors and knows how much of its time that took. */
class CourteousBuild {
  readonly #startedAt = Date.now();
  readonly #waits = new WaitTime();

  constructor(private readonly whileWaiting: WhileWaiting = (wait) => wait) {}

  giveWay(signal: AbortSignal): Promise<void> {
    return this.#waits.during(() => this.whileWaiting(giveWayToVisitors(signal)));
  }

  /** Whether `error` is a time limit that the build reached mostly by giving way. */
  lostToVisitors(error: unknown): boolean {
    if (!(error instanceof TimeoutError || error instanceof ProjectBuildLimitError)) return false;
    const gaveWayMs = this.#waits.ms;
    return gaveWayMs > 0 && gaveWayMs * 2 >= Date.now() - this.#startedAt;
  }
}

let isTaken = false;
/** What waits for its turn, in order. */
const waiting: (() => void)[] = [];

/** Give the turn to what waits longest. */
function passTurnOn(): void {
  const next = waiting.shift();
  if (next) next();
  else isTaken = false;
}

/** Wait for the turn. Whoever has it calls {@link passTurnOn} once. */
async function takeTurn(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!isTaken) {
    isTaken = true;
    return;
  }
  const turn = Promise.withResolvers<void>();
  waiting.push(turn.resolve);
  try {
    await awaitAbortable(turn.promise, signal);
  } catch (error) {
    const index = waiting.indexOf(turn.resolve);
    if (index >= 0) waiting.splice(index, 1);
    // The turn came at the same moment.
    else passTurnOn();
    throw error;
  }
}

let spareBuild: Promise<void> | undefined;

/**
 * Build something once the server has room for it. Returns `false`, without
 * doing anything, while another such build waits or runs. `ended` hears why the build
 * did not start or ran out of time for visitors, or how it failed, a build that
 * hangs included.
 */
export function startSpareBuild(
  build: (giveWay: GiveWay) => Promise<unknown>,
  ended: { skipped(reason: SkippedBuild): void; failed(error: unknown): void },
): boolean {
  if (spareBuild !== undefined) return false;
  const run = async () => {
    const shortage = await findShortage();
    if (shortage) return ended.skipped(shortage);
    const cancel = new AbortController();
    const courtesy = new CourteousBuild();
    try {
      await withTimeoutThrow(
        build((signal) => courtesy.giveWay(AbortSignal.any([signal, cancel.signal]))),
        MAX_BUILD_MS,
        "Page build for later visits",
      );
    } catch (error) {
      const lost = courtesy.lostToVisitors(error);
      cancel.abort(error);
      if (lost) ended.skipped("gave-way");
      else ended.failed(error);
    }
  };
  // The files that the visitor's request has read are not kept for this.
  spareBuild = runWithoutRequestScopedFileCache(async () => {
    await takeTurn();
    try {
      await run();
    } finally {
      spareBuild = undefined;
      passTurnOn();
    }
  });
  return true;
}

/** Wait for the turn and for room. Others get their turn while there is none. */
async function takeTurnWithRoom(signal: AbortSignal): Promise<void> {
  while (true) {
    await takeTurn(signal);
    let hasRoom = false;
    try {
      hasRoom = await awaitAbortable(findShortage(), signal) === undefined;
    } finally {
      if (!hasRoom) passTurnOn();
    }
    if (hasRoom) return;
    await wait(RETRY_MS, signal);
  }
}

/**
 * Do work that has to be done some time, once the server has room for it. It
 * takes turns with {@link startSpareBuild}, starts again when visitors took its
 * time, and rejects when `signal` aborts.
 */
export async function runInSpareTime<T>(
  work: (giveWay: GiveWay) => Promise<T>,
  signal: AbortSignal,
  whileWaiting: WhileWaiting = (wait) => wait,
): Promise<T> {
  for (let restarts = 0;; restarts++) {
    await whileWaiting(takeTurnWithRoom(signal));
    const courtesy = new CourteousBuild(whileWaiting);
    try {
      return await awaitAbortable(
        runWithoutRequestScopedFileCache(() =>
          work((build) => courtesy.giveWay(AbortSignal.any([build, signal])))
        ),
        signal,
      );
    } catch (error) {
      if (signal.aborted || restarts >= MAX_RESTARTS || !courtesy.lostToVisitors(error)) {
        throw error;
      }
    } finally {
      passTurnOn();
    }
  }
}

/** Test seam: settles when no build waits or runs. */
export async function __spareBuildForTests(): Promise<void> {
  await spareBuild;
}

/** Test seam: replace what the server is doing, or parts of it; `undefined` restores it. */
export function __setServerLoadForTests(next: Partial<ServerLoad> | undefined): void {
  load = { ...serverLoad, ...next };
}
