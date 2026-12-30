/**
 * Reading and collecting the memory of the current thread.
 *
 * @module
 */

import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { ThreadMemory } from "./value-resolution.ts";

/** Another thread can clear the flag in between, which is rare. */
const MAX_ATTEMPTS = 100;

/** The steps that make the engine's collector available to one new context. */
export interface CollectorAccess {
  expose(): void;
  read(): unknown;
  hide(): void;
}

const ENGINE: CollectorAccess = {
  expose: () => setFlagsFromString("--expose-gc"),
  // Only a context created while the flag is set has the function.
  read: () => runInNewContext("globalThis.gc"),
  hide: () => setFlagsFromString("--no-expose-gc"),
};

/**
 * This thread's memory. The runtime offers no memory limit per worker, and an
 * analysis can only tell what it really uses once garbage is collected. The
 * flag belongs to the whole process, so threads that start together can clear
 * it for each other: try again until the function is there. Undefined when the
 * runtime does not offer it.
 */
export function openThreadMemory(access: CollectorAccess = ENGINE): ThreadMemory | undefined {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let collect: unknown;
    try {
      access.expose();
      try {
        collect = access.read();
      } finally {
        access.hide();
      }
    } catch {
      // The runtime does not support this. The caller reports the missing limit.
      return undefined;
    }
    if (typeof collect !== "function") continue;
    const collectGarbage = collect as () => void;
    return {
      usedBytes: () => getHeapStatistics().used_heap_size,
      collectGarbage: () => collectGarbage(),
    };
  }
  return undefined;
}
