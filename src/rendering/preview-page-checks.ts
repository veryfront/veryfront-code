/**
 * Background checks of pages of previews, whose source can change at any time.
 *
 * Only a page that someone visited is checked, once its preview was not edited
 * for a while. An edit before the check is done makes it useless, so the next
 * visit asks for another one.
 *
 * @module rendering/preview-page-checks
 */

import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { runWithoutRequestScopedFileCache } from "#veryfront/platform/request-context-access.ts";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import { withTimeoutThrow } from "./utils/stream-utils.ts";
import type { Paused, ReleaseCheckQueue } from "./release-check-queue.ts";

/** How long a preview has to stay as it is before one of its pages is checked. */
const QUIET_MS = 5_000;
/** How many versions of pages may wait for that or for their check. */
const MAX_PENDING = 200;
/** How long telling the version of a preview's source may take. */
const VERSION_TIMEOUT_MS = 1_000;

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
  /** Whether the source still has its version, or `undefined` when nobody can tell now. */
  isCurrent(): Promise<boolean | undefined>;
  onEdited(): void;
  /** Whether a visit to another version is asking already. */
  isAsked: boolean;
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
      if (pending.page === name && !pending.isAsked) void this.#askIfEdited(other, pending);
    }
    if (this.#pending.size >= MAX_PENDING) return;
    // It outlives the visit, and must not keep the files that the visit has read.
    runWithoutRequestScopedFileCache(() => {
      // Other visits ask too, and the adapter would tell them the version that they read.
      const inVisit = AsyncLocalStorage.snapshot();
      const pending: PendingCheck = {
        page: name,
        outdated: new AbortController(),
        isCurrent: () => inVisit(readIsCurrent, check),
        onEdited: () => check.onEdited(),
        isAsked: false,
      };
      this.#pending.set(key, pending);
      void this.#whenQuiet(key, pending, check);
    });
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
    const isCurrent = await this.#endIfEdited(key, pending);
    if (signal.aborted) return;
    if (!isCurrent) return this.#end(key, pending);
    const isAdded = this.queue.add(
      // Versions that are read at the same time must not take each other's turn.
      { project: key, release: "" },
      async (abortSignal, paused) => {
        try {
          // A newer version came while this one waited for its turn.
          if (signal.aborted) return;
          const checked = await settle(check.run(abortSignal, paused));
          // An edit can fail the check too, which says nothing about the page.
          const isCurrent = await this.#endIfEdited(key, pending);
          if (signal.aborted) return;
          abortSignal.throwIfAborted();
          if (!isCurrent) return "incomplete";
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

  async #askIfEdited(key: string, pending: PendingCheck): Promise<void> {
    pending.isAsked = true;
    await this.#endIfEdited(key, pending);
    pending.isAsked = false;
  }

  /** Ends the check if the source has another version by now. Returns whether it still has this one. */
  async #endIfEdited(key: string, pending: PendingCheck): Promise<boolean | undefined> {
    const isCurrent = await pending.isCurrent();
    if (isCurrent === false && !pending.outdated.signal.aborted) {
      pending.outdated.abort();
      this.#end(key, pending);
      pending.onEdited();
    }
    return isCurrent;
  }

  #end(key: string, pending: PendingCheck): void {
    if (this.#pending.get(key) === pending) this.#pending.delete(key);
  }
}

async function settle<Result>(work: Promise<Result>): Promise<PromiseSettledResult<Result>> {
  const [settled] = await Promise.allSettled([work]);
  return settled;
}

async function readIsCurrent(
  check: Pick<PreviewPageCheck<unknown>, "isCurrent">,
): Promise<boolean | undefined> {
  try {
    return await withTimeoutThrow(check.isCurrent(), VERSION_TIMEOUT_MS, "Source version");
  } catch {
    // Says nothing about an edit, so a later visit asks again.
    return undefined;
  }
}

/** Test seam: how long a preview has to stay as it is; `undefined` restores it. */
export function __setPreviewQuietTimeForTests(ms: number | undefined): void {
  quietMs = ms ?? QUIET_MS;
}
