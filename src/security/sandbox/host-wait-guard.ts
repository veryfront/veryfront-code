/**
 * Finds a worker that computes although all of its requests wait for the host.
 *
 * The time a request may take does not run while it waits, so nothing else
 * would end code that keeps the worker busy meanwhile. The guard compares the
 * CPU time a worker used with the time its requests had work to do. It adds up
 * CPU time instead of looking for a busy core, as busy workers can share one.
 *
 * @module security/sandbox/host-wait-guard
 */

/** The time over which CPU time and work are compared. CPU time is only reported once a second. */
export const HOST_WAIT_WINDOW_MS = 10_000;
/** How many windows in a row count together, a minute in all. */
const WINDOWS = 6;
/** CPU time without a reason in that minute from which a worker is stopped. */
const MAX_UNEXPLAINED_MS = 5_000;
/** CPU time that one millisecond of work may use: the engine has threads of its own. */
const CPU_PER_WORK_MS = 2;

/** What a request tells about the time it waits for the host. */
export interface HostWaitClock {
  /** Whether the request has nothing to do until the host answers. */
  readonly waits: boolean;
  /** The time the request had work to do so far. */
  readonly workedMs: number;
}

/** The requests of one worker that may wait for the host. */
export class HostWaitGuard {
  /** The requests, with the work that was already counted. */
  readonly #clocks = new Map<HostWaitClock, number>();
  #window: { readonly startedAt: number; readonly cpuMs: number } | undefined;
  /** CPU time without a reason in each of the latest windows. */
  #unexplainedMs: number[] = [];
  /** Work in this window, and since the latest sample. */
  #workedMs = 0;
  #newWorkMs = 0;
  #sampledAt = 0;
  #pingedAt = -HOST_WAIT_WINDOW_MS;

  /** Watch a request, until the returned function is called. */
  add(clock: HostWaitClock): () => void {
    this.#clocks.set(clock, clock.workedMs);
    return () => {
      this.#count(clock);
      this.#clocks.delete(clock);
    };
  }

  get size(): number {
    return this.#clocks.size;
  }

  /** How many of the watched requests wait for the host. */
  countWaiting(): number {
    let count = 0;
    for (const clock of this.#clocks.keys()) if (clock.waits) count++;
    return count;
  }

  /** Whether a ping is due. One that runs out of time is long enough to judge the worker. */
  startPing(now = performance.now()): boolean {
    if (now - this.#pingedAt < HOST_WAIT_WINDOW_MS) return false;
    this.#pingedAt = now;
    return true;
  }

  /**
   * Whether the worker used too much CPU time for the work it had, up to now.
   * `now` must come from a clock that never steps back, such as `performance.now()`.
   * `works` tells whether it has a request with work that is not watched.
   */
  overran(now: number, cpuMs: number, works: boolean): boolean {
    for (const clock of this.#clocks.keys()) this.#count(clock);
    // Requests that work at the same time share one thread.
    const passedMs = now - this.#sampledAt;
    this.#workedMs += works ? passedMs : Math.min(passedMs, this.#newWorkMs);
    this.#newWorkMs = 0;
    this.#sampledAt = now;
    const window = this.#window;
    const lastedMs = window ? now - window.startedAt : 0;
    if (window && lastedMs < HOST_WAIT_WINDOW_MS) return false;
    if (window) {
      // Work in one window is no reason for CPU time in another.
      const unexplained = Math.max(0, cpuMs - window.cpuMs - CPU_PER_WORK_MS * this.#workedMs);
      // A sample can come late, and the window then allows more.
      const share = unexplained * HOST_WAIT_WINDOW_MS / lastedMs;
      this.#unexplainedMs = [...this.#unexplainedMs, share].slice(-WINDOWS);
    }
    this.#window = { startedAt: now, cpuMs };
    this.#workedMs = 0;
    return this.#unexplainedMs.reduce((sum, ms) => sum + ms, 0) > MAX_UNEXPLAINED_MS;
  }

  #count(clock: HostWaitClock): void {
    const { workedMs } = clock;
    this.#newWorkMs += workedMs - (this.#clocks.get(clock) ?? workedMs);
    this.#clocks.set(clock, workedMs);
  }
}
