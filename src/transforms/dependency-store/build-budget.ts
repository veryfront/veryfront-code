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
  /** Count a dependency before it is loaded. Throws when the build is over a limit. */
  admit(id: string): void;
  /** Record a loaded dependency's size. Throws when that takes the build over its limit. */
  loaded(id: string, bytes: number): void;
  /** Run one load, with at most `maxConcurrent` running for this build. */
  run<T>(load: () => Promise<T>): Promise<T>;
}

const DEFAULT_CONCURRENT_LOADS = 4;

export function createBuildBudget(options: BuildBudgetOptions): BuildBudget {
  const admitted = new Set<string>();
  const sizes = new Map<string, number>();
  let bytes = 0;

  function assertWithinBytes(): void {
    if (bytes <= options.maxBytes) return;
    throw dependencyUnavailableError(
      `The dependencies of one build are ${bytes} bytes, over the ${options.maxBytes}-byte limit`,
    );
  }

  return {
    admit(id) {
      assertWithinBytes();
      if (admitted.has(id)) return;
      if (admitted.size >= options.maxDependencies) {
        throw dependencyUnavailableError(
          `One build links more than ${options.maxDependencies} dependencies from the store`,
        );
      }
      admitted.add(id);
    },
    loaded(id, size) {
      if (!sizes.has(id)) {
        sizes.set(id, size);
        bytes += size;
      }
      assertWithinBytes();
    },
    run: createLimiter(options.maxConcurrent ?? DEFAULT_CONCURRENT_LOADS),
  };
}
