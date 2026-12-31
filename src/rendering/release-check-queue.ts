/**
 * Background work once for each release, one release at a time.
 *
 * @module rendering/release-check-queue
 */

import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";

export interface ReleaseCheckQueueOptions {
  /** How long the work for one release may take. */
  timeoutMs: number;
  /** How many releases may wait or run. */
  maxPending: number;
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
  private last: Promise<void> = Promise.resolve();

  constructor(private readonly options: ReleaseCheckQueueOptions) {}

  /** Whether `work` was added. A failure goes to `onError`. */
  add(
    release: string,
    work: (signal: AbortSignal) => Promise<void | "incomplete">,
    onError: (error: unknown) => void,
  ): boolean {
    const attempt = (this.attempts.get(release) ?? 0) + 1;
    if (attempt > ReleaseCheckQueue.MAX_ATTEMPTS || this.pending.has(release)) return false;
    if (this.pending.size >= this.options.maxPending) return false;
    this.pending.add(release);
    this.last = this.last.then(async () => {
      const cancel = new AbortController();
      const timer = runOutsideRequests(() =>
        setTimeout(
          () =>
            cancel.abort(
              new DOMException("The check of the release took too long", "TimeoutError"),
            ),
          this.options.timeoutMs,
        )
      );
      try {
        const result = await awaitAbortable(work(cancel.signal), cancel.signal);
        this.attempts.set(
          release,
          result === "incomplete" ? attempt : ReleaseCheckQueue.MAX_ATTEMPTS,
        );
      } catch (error) {
        this.attempts.set(release, attempt);
        onError(error);
      } finally {
        clearTimeout(timer);
        this.pending.delete(release);
      }
    });
    return true;
  }
}
