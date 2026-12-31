/**
 * Background work once for each release, one release at a time.
 *
 * @module rendering/release-check-queue
 */

import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { runWithoutRequestScopedFileCache } from "#veryfront/platform/request-context-access.ts";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";

export interface ReleaseCheckQueueOptions {
  /** How long the work for one release may take, without what it waits. */
  timeoutMs: number;
  /** After which time a release that is not done is reported as late. */
  lateMs: number;
  /** How many releases may wait or run. */
  maxPending: number;
}

/** Wraps a wait of the work, which its time limit leaves out. */
export type Paused = <T>(wait: Promise<T>) => Promise<T>;

/** A time limit that stands still during waits. */
class WorkTime {
  #waits = 0;
  #since = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private leftMs: number, private readonly onEnd: () => void) {
    this.#run();
  }

  #run(): void {
    this.#since = Date.now();
    this.#timer = runOutsideRequests(() => setTimeout(this.onEnd, this.leftMs));
  }

  readonly paused: Paused = async (wait) => {
    if (this.#waits++ === 0) {
      clearTimeout(this.#timer);
      this.leftMs = Math.max(0, this.leftMs - (Date.now() - this.#since));
    }
    try {
      return await wait;
    } finally {
      if (--this.#waits === 0) this.#run();
    }
  };

  end(): void {
    // A wait that ends later starts no timer.
    this.#waits = Infinity;
    clearTimeout(this.#timer);
  }
}

/**
 * Work that hangs holds up the others only until its time is over. A release
 * that finds the queue full, or whose work does not finish, gets another turn
 * when it is added again, up to `MAX_ATTEMPTS`.
 */
export class ReleaseCheckQueue {
  static readonly MAX_ATTEMPTS = 3;
  /** Attempts of each release; `MAX_ATTEMPTS` when it needs no further one. */
  private readonly attempts = new LRUCache<string, number>({ maxEntries: 1_000 });
  private readonly pending = new Set<string>();
  /** Releases that were reported as late. */
  private readonly late = new LRUCache<string, true>({ maxEntries: 1_000 });
  private last: Promise<void> = Promise.resolve();

  constructor(private readonly options: ReleaseCheckQueueOptions) {}

  /**
   * Whether `work` was added. A failure goes to `onError`. `onLate` hears once of
   * a release that is not done in time or finds no place.
   */
  add(
    release: string,
    work: (signal: AbortSignal, paused: Paused) => Promise<void | "incomplete">,
    onError: (error: unknown) => void,
    onLate?: () => void,
  ): boolean {
    const attempt = (this.attempts.get(release) ?? 0) + 1;
    if (attempt > ReleaseCheckQueue.MAX_ATTEMPTS || this.pending.has(release)) return false;
    const reportLate = () => {
      if (this.late.has(release)) return;
      this.late.set(release, true);
      onLate?.();
    };
    if (this.pending.size >= this.options.maxPending) {
      reportLate();
      return false;
    }
    this.pending.add(release);
    // It can wait for long, and must not keep the files that the visitor's request has read.
    runWithoutRequestScopedFileCache(() =>
      this.enqueue(release, attempt, work, onError, reportLate)
    );
    return true;
  }

  private enqueue(
    release: string,
    attempt: number,
    work: (signal: AbortSignal, paused: Paused) => Promise<void | "incomplete">,
    onError: (error: unknown) => void,
    reportLate: () => void,
  ): void {
    const lateTimer = runOutsideRequests(() => setTimeout(reportLate, this.options.lateMs));
    this.last = this.last.then(async () => {
      const cancel = new AbortController();
      const time = new WorkTime(
        this.options.timeoutMs,
        () =>
          cancel.abort(new DOMException("The check of the release took too long", "TimeoutError")),
      );
      try {
        const result = await awaitAbortable(work(cancel.signal, time.paused), cancel.signal);
        this.attempts.set(
          release,
          result === "incomplete" ? attempt : ReleaseCheckQueue.MAX_ATTEMPTS,
        );
      } catch (error) {
        this.attempts.set(release, attempt);
        onError(error);
      } finally {
        time.end();
        clearTimeout(lateTimer);
        this.pending.delete(release);
      }
    });
  }
}
