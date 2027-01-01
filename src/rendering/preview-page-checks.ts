/**
 * Background checks of pages of previews, whose source can change at any time.
 *
 * Only a page that someone visited is checked, once its preview was not edited
 * for a while. An edit before the check is done makes it useless, so the next
 * visit asks for another one.
 *
 * @module rendering/preview-page-checks
 */

import { runWithoutRequestScopedFileCache } from "#veryfront/platform/request-context-access.ts";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import type { Paused, ReleaseCheckQueue } from "./release-check-queue.ts";

/** How long a preview has to stay as it is before one of its pages is checked. */
const QUIET_MS = 5_000;
/** How many versions of pages may wait for that or for their check. */
const MAX_PENDING = 200;

let quietMs = QUIET_MS;

/** One version of a page of a preview. */
export interface PreviewPageVersion {
  readonly projectId: string | undefined;
  /** The preview's branch, as its content source is named. */
  readonly source: string;
  readonly version: number;
  readonly path: string;
}

export interface PreviewPageCheck<Result> {
  /** Whether the source still has the version of the page. */
  isCurrent(): Promise<boolean>;
  run(signal: AbortSignal, paused: Paused): Promise<Result>;
  /** Hears of a result for the current version. Returns whether the check could decide. */
  onChecked(result: Result): boolean;
  /** An edit came before the check was done. */
  onEdited(): void;
  onError(error: unknown): void;
  onLate(): void;
}

interface PendingCheck {
  readonly page: string;
  /** Ends the wait for the preview to stay as it is. */
  readonly outdated: AbortController;
  readonly check: Pick<PreviewPageCheck<unknown>, "isCurrent" | "onEdited">;
}

export class PreviewPageChecks {
  /**
   * The check of each version of a page, from the visit that asks for it until it is done.
   * People with their own access read the same source under versions of their own.
   */
  readonly #pending = new Map<string, PendingCheck>();

  constructor(private readonly queue: ReleaseCheckQueue) {}

  add<Result>(page: PreviewPageVersion, check: PreviewPageCheck<Result>): void {
    const name = JSON.stringify([page.projectId, page.source, page.path]);
    const key = JSON.stringify([name, page.version]);
    if (this.#pending.has(key)) return;
    for (const [other, pending] of this.#pending) {
      if (pending.page === name) void this.#endIfEdited(other, pending);
    }
    if (this.#pending.size >= MAX_PENDING) return;
    const pending: PendingCheck = { page: name, outdated: new AbortController(), check };
    this.#pending.set(key, pending);
    // It outlives the visit, and must not keep the files that the visit has read.
    void runWithoutRequestScopedFileCache(() => this.#whenQuiet(key, pending, check));
  }

  async #whenQuiet<Result>(
    key: string,
    pending: PendingCheck,
    check: PreviewPageCheck<Result>,
  ): Promise<void> {
    const { signal } = pending.outdated;
    try {
      await runOutsideRequests(() => sleep(quietMs, signal));
    } catch {
      // A visit found a newer version.
      return;
    }
    if (await this.#endIfEdited(key, pending) || signal.aborted) return;
    const isAdded = this.queue.add(
      // Versions that are read at the same time must not take each other's turn.
      { project: key, release: "" },
      async (abortSignal, paused) => {
        try {
          // A newer version came while this one waited for its turn.
          if (signal.aborted) return;
          const checked = await settle(check.run(abortSignal, paused));
          // An edit can fail the check too, which says nothing about the page.
          if (await this.#endIfEdited(key, pending) || signal.aborted) return;
          abortSignal.throwIfAborted();
          if (checked.status === "rejected") throw checked.reason;
          if (!check.onChecked(checked.value)) return "incomplete";
        } finally {
          this.#end(key, pending);
        }
      },
      (error) => {
        // Its time can end before its work does.
        this.#end(key, pending);
        check.onError(error);
      },
      check.onLate,
    );
    if (!isAdded) this.#end(key, pending);
  }

  /** Whether the source has another version by now, which ends the check. */
  async #endIfEdited(key: string, pending: PendingCheck): Promise<boolean> {
    if (await isStillCurrent(pending.check)) return false;
    if (!pending.outdated.signal.aborted) {
      pending.outdated.abort();
      this.#end(key, pending);
      pending.check.onEdited();
    }
    return true;
  }

  #end(key: string, pending: PendingCheck): void {
    if (this.#pending.get(key) === pending) this.#pending.delete(key);
  }
}

async function settle<Result>(work: Promise<Result>): Promise<PromiseSettledResult<Result>> {
  const [settled] = await Promise.allSettled([work]);
  return settled;
}

async function isStillCurrent(check: PendingCheck["check"]): Promise<boolean> {
  try {
    return await check.isCurrent();
  } catch {
    // Without a known version there is nothing to check.
    return false;
  }
}

/** Test seam: how long a preview has to stay as it is; `undefined` restores it. */
export function __setPreviewQuietTimeForTests(ms: number | undefined): void {
  quietMs = ms ?? QUIET_MS;
}
