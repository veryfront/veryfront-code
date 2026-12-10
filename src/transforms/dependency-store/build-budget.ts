/**
 * What one linking build may take from the dependency store: how many
 * dependencies, how many bytes of them, and how many loads at once.
 *
 * @module transforms/dependency-store/build-budget
 */
import { createLimiter, dependencyUnavailableError } from "./store.ts";

export interface BuildBudgetOptions {
  readonly maxDependencies: number;
  /** Bytes of stored modules. A build's output has its own, smaller limit. */
  readonly maxBytes: number;
  readonly maxConcurrent?: number;
}

export interface BuildBudget {
  /**
   * Load one dependency within the budget. `id` names the request and the
   * result's `key` the stored module, which is counted once. Rejects, without
   * starting the load, when the build is over a limit; a load that takes the
   * build over its byte limit is counted before the next one may start.
   */
  load<T extends { readonly key: string; readonly bytes: number }>(
    id: string,
    load: () => Promise<T>,
  ): Promise<T>;
}

const DEFAULT_CONCURRENT_LOADS = 4;

export function createBuildBudget(options: BuildBudgetOptions): BuildBudget {
  const admitted = new Set<string>();
  const counted = new Set<string>();
  const inTurn = createLimiter(options.maxConcurrent ?? DEFAULT_CONCURRENT_LOADS);
  let bytes = 0;

  function assertWithinBytes(): void {
    if (bytes <= options.maxBytes) return;
    throw dependencyUnavailableError(
      `The dependencies of one build are ${bytes} bytes, over the ${options.maxBytes}-byte limit`,
    );
  }

  function admit(id: string): void {
    assertWithinBytes();
    if (admitted.has(id)) return;
    if (admitted.size >= options.maxDependencies) {
      throw dependencyUnavailableError(
        `One build links more than ${options.maxDependencies} dependencies from the store`,
      );
    }
    admitted.add(id);
  }

  return {
    async load(id, load) {
      admit(id);
      return await inTurn(async () => {
        // A load that waited does not start once the build is over its budget.
        assertWithinBytes();
        const entry = await load();
        // Counted here, before the next waiting load takes this one's turn.
        if (!counted.has(entry.key)) {
          counted.add(entry.key);
          bytes += entry.bytes;
        }
        assertWithinBytes();
        return entry;
      });
    },
  };
}
