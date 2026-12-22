import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Marks catalog listings that run because a call named a tool the cached
 * catalog lacks. A source that caches its catalog refetches it once for such a
 * listing instead of answering from the cache. Only listings started inside
 * the callback carry the request; tool execution never does.
 */
const refreshRequest = new AsyncLocalStorage<true>();
const RefreshRun = AsyncLocalStorage.prototype.run;
const RefreshGet = AsyncLocalStorage.prototype.getStore;
const ReflectApply = Reflect.apply;

/** Run catalog listings that should bypass a cached catalog once. */
export function withRemoteToolCatalogRefresh<T>(listing: () => Promise<T>): Promise<T> {
  return ReflectApply(RefreshRun, refreshRequest, [true, listing]) as Promise<T>;
}

/** Whether the current listing asks a cached catalog to refetch. */
export function isRemoteToolCatalogRefreshRequested(): boolean {
  return ReflectApply(RefreshGet, refreshRequest, []) === true;
}
