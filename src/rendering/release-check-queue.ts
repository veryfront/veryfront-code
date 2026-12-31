/**
 * Background work once for each release, a few releases at a time.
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
  /** How many of them may run, so that a long one does not hold up all others. */
  maxRunning: number;
}

/** A release to work for. */
export interface CheckedRelease {
  project: string;
  release: string;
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
 * Work that hangs keeps its place only until its time is over. A release that
 * waits is dropped when another one of its project is visited. A release
 * that finds the queue full, or whose work does not finish, gets another turn
 * when it is added again, up to `MAX_ATTEMPTS`.
 */
export class ReleaseCheckQueue {
  static readonly MAX_ATTEMPTS = 3;
  /** Attempts of each release; `MAX_ATTEMPTS` when it needs no further one. */
  private readonly attempts = new LRUCache<string, number>({ maxEntries: 1_000 });
  /** What waits, in order, by release. */
  private readonly waiting = new Map<
    string,
    { project: string; run(): Promise<void>; drop(): void }
  >();
  private readonly running = new Set<string>();
  /** When a release that waits or runs was first added, or `true` once it was reported as late. */
  private readonly since = new LRUCache<string, number | true>({ maxEntries: 1_000 });

  constructor(private readonly options: ReleaseCheckQueueOptions) {}

  /**
   * Whether `work` was added. A failure goes to `onError`. `onLate` hears once of
   * a release that is not done in time or finds no place.
   */
  add(
    { project, release: name }: CheckedRelease,
    work: (signal: AbortSignal, paused: Paused) => Promise<void | "incomplete">,
    onError: (error: unknown) => void,
    onLate?: () => void,
  ): boolean {
    const release = JSON.stringify([project, name]);
    const attempt = (this.attempts.get(release) ?? 0) + 1;
    if (
      attempt > ReleaseCheckQueue.MAX_ATTEMPTS || this.waiting.has(release) ||
      this.running.has(release)
    ) return false;
    // The release visited last waits, whichever is newer. Another one comes back with its visitors.
    for (const [other, entry] of this.waiting) {
      if (entry.project !== project) continue;
      this.waiting.delete(other);
      entry.drop();
    }
    const reportLate = () => {
      if (this.since.get(release) === true) return;
      this.since.set(release, true);
      onLate?.();
    };
    if (this.waiting.size + this.running.size >= this.options.maxPending) {
      reportLate();
      return false;
    }
    // It can wait for long, and must not keep the files that the visitor's request has read.
    runWithoutRequestScopedFileCache(() => {
      const since = this.since.get(release) ?? Date.now();
      this.since.set(release, since);
      const leftMs = since === true ? 0 : since + this.options.lateMs - Date.now();
      const lateTimer = since === true
        ? undefined
        : runOutsideRequests(() => setTimeout(reportLate, Math.max(0, leftMs)));
      const drop = () => clearTimeout(lateTimer);
      // Whatever starts it, it runs for the request that added it.
      const turn = Promise.withResolvers<void>();
      const done = turn.promise.then(() => this.run(release, attempt, work, onError)).finally(
        () => {
          drop();
          // The time until a visitor brings it back is not spent waiting here.
          if (this.since.get(release) !== true) this.since.delete(release);
        },
      );
      this.waiting.set(release, {
        project,
        drop,
        run: () => {
          turn.resolve();
          return done;
        },
      });
      this.startNext();
    });
    return true;
  }

  private startNext(): void {
    for (const [release, { run }] of this.waiting) {
      if (this.running.size >= this.options.maxRunning) return;
      this.waiting.delete(release);
      this.running.add(release);
      void run().finally(() => {
        this.running.delete(release);
        this.startNext();
      });
    }
  }

  private async run(
    release: string,
    attempt: number,
    work: (signal: AbortSignal, paused: Paused) => Promise<void | "incomplete">,
    onError: (error: unknown) => void,
  ): Promise<void> {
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
    }
  }
}
