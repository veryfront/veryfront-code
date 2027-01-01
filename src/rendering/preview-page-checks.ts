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
/** How many pages may wait for that. */
const MAX_WAITING = 200;

let quietMs = QUIET_MS;

/** One version of a page of a preview. */
export interface PreviewPageVersion {
  readonly projectId: string | undefined;
  /** The preview's branch, as its content source is named. */
  readonly source: string;
  readonly version: number;
  readonly path: string;
}

export interface PreviewPageCheck {
  /** Whether the source still has the version of the page. */
  isCurrent(): Promise<boolean>;
  /** `false` when the check could not decide. */
  run(signal: AbortSignal, paused: Paused): Promise<boolean>;
  /** An edit came before the check was done. */
  onEdited(): void;
  onError(error: unknown): void;
  onLate(): void;
}

export class PreviewPageChecks {
  /** The version of each page that waits for its preview to stay as it is. */
  readonly #waiting = new Map<string, number>();

  constructor(private readonly queue: ReleaseCheckQueue) {}

  add(page: PreviewPageVersion, check: PreviewPageCheck): void {
    const { version } = page;
    const key = JSON.stringify([page.projectId, page.source, page.path]);
    const waiting = this.#waiting.get(key);
    if (waiting === version) return;
    if (waiting !== undefined) check.onEdited();
    else if (this.#waiting.size >= MAX_WAITING) return;
    this.#waiting.set(key, version);
    const whenQuiet = async () => {
      await runOutsideRequests(() => sleep(quietMs));
      // A visit to a newer version waits instead.
      if (this.#waiting.get(key) !== version) return;
      this.#waiting.delete(key);
      if (!await isStillCurrent(check)) return;
      this.queue.add(
        { project: key, release: String(version) },
        async (signal, paused) => {
          const decided = await check.run(signal, paused);
          if (!decided) return "incomplete";
        },
        check.onError,
        check.onLate,
      );
    };
    // It outlives the visit, and must not keep the files that the visit has read.
    void runWithoutRequestScopedFileCache(whenQuiet);
  }
}

async function isStillCurrent(check: PreviewPageCheck): Promise<boolean> {
  try {
    if (await check.isCurrent()) return true;
  } catch {
    // Without a known version there is nothing to check.
  }
  check.onEdited();
  return false;
}

/** Test seam: how long a preview has to stay as it is; `undefined` restores it. */
export function __setPreviewQuietTimeForTests(ms: number | undefined): void {
  quietMs = ms ?? QUIET_MS;
}
