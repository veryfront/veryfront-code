/**
 * Keeps what the project worker said about a project's modules.
 *
 * @module server/handlers/request/project-run/described-modules
 */

import type { DiscoveryResult } from "#veryfront/discovery";
import type { HandlerContext } from "../../types.ts";
import {
  PRODUCTION_DISCOVERY_ERROR_RETRY_MS,
  shouldCacheCompletedDiscovery,
} from "../api/project-discovery.ts";

export interface DescribedModules<T> {
  items: ReadonlyMap<string, T>;
  /** Whether a module could not be described, so its items are missing. */
  incomplete: boolean;
}

/**
 * Find an item by its id in the modules that `describe` reads. They are read once for each
 * discovery, which stands for one state of the project's source.
 */
export function createDescribedModuleFinder<T>(
  describe: (ctx: HandlerContext) => Promise<DescribedModules<T>>,
): (ctx: HandlerContext, discovery: DiscoveryResult, id: string) => Promise<T | undefined> {
  interface Entry {
    items: ReadonlyMap<string, T>;
    /** Set when a module failed: describe the modules again from then on. */
    retryAt?: number;
  }
  const entries = new WeakMap<DiscoveryResult, Promise<Entry>>();

  async function read(ctx: HandlerContext): Promise<Entry> {
    const { items, incomplete } = await describe(ctx);
    if (!incomplete) return { items };
    // A release keeps its defects, so it does not pay for them on every run.
    const keepMs = shouldCacheCompletedDiscovery(ctx) ? PRODUCTION_DISCOVERY_ERROR_RETRY_MS : 0;
    return { items, retryAt: Date.now() + keepMs };
  }

  return async function find(ctx, discovery, id) {
    // Runs that start together share one read: nothing is awaited between
    // finding no current entry and setting one.
    const existing = entries.get(discovery);
    if (existing) {
      const { items, retryAt } = await existing;
      if (retryAt === undefined || Date.now() < retryAt) return items.get(id);
      // Another run may have replaced it meanwhile.
      if (entries.get(discovery) !== existing) return await find(ctx, discovery, id);
    }
    const created = read(ctx).catch((error) => {
      // A read that failed is not kept. No other read replaces it before it ends.
      entries.delete(discovery);
      throw error;
    });
    entries.set(discovery, created);
    return (await created).items.get(id);
  };
}
