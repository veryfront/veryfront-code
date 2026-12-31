/**
 * The mark of the provisional render that code in a worker runs for, also in
 * its timers. The worker only passes it on; the host decides what it means.
 *
 * @module security/sandbox/worker-render-mark
 */

import { createPrivateAsyncLocalStorage } from "../private-async-context.ts";

const scope = createPrivateAsyncLocalStorage<string>();

export function currentRenderMark(): string | undefined {
  return scope.getStore();
}

export function runWithRenderMark<T>(mark: string | undefined, fn: () => T): T {
  return mark === undefined ? fn() : scope.run(mark, fn);
}
