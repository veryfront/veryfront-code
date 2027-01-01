/**
 * What a visitor gets whose time runs out before a page is built, when the page renders only in
 * its project's own process. The build goes on and a later visit finds it, so the answer says to
 * try again, unless the same source failed to build before.
 *
 * @module rendering/unfinished-builds
 */

import { unsupportedImportRefusal } from "./isolated-worker-render.ts";
import { RenderPipelineTimeoutError, TimeoutError } from "./utils/stream-utils.ts";

/** How the last build of the same source failed, if it did. */
type LastFailure = { readonly error: unknown } | undefined;

/** The builds that a visit had to wait for and that a later one can use. */
export class UnfinishedBuilds {
  #found = false;
  #last: LastFailure;

  readonly note = (last: LastFailure): void => {
    this.#found = true;
    this.#last ??= last;
  };

  /** They succeeded, so how one failed before no longer matters. The visit still lost that time. */
  finish(): void {
    this.#last = undefined;
  }

  /** They are done, and later visits share this note. */
  clear(): void {
    this.#found = false;
  }

  /** The answer to the visit that `error` ended. */
  answer(error: unknown, label: string, timeoutMs: number): unknown {
    if (!this.#found || !(error instanceof TimeoutError)) return error;
    if (this.#last === undefined) return new RenderPipelineTimeoutError(label, timeoutMs);
    return unsupportedImportRefusal(this.#last.error) ?? this.#last.error;
  }
}
