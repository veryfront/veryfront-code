/**
 * Pages Router API Handler
 *
 * Handles Pages Router API routes (under /api/ directory).
 * Supports optional cache injection for testing.
 *
 * @module server/handlers/request/api/pages-api-handler
 */

import { APIRouteHandler } from "#veryfront/routing";
import { serverLogger } from "#veryfront/utils";
import { LRUCacheAdapter } from "#veryfront/utils/cache/stores/memory/lru-cache-adapter.ts";
import {
  extractCacheKeyContext,
  tryGetCacheKeyContext,
} from "#veryfront/cache/cache-key-builder.ts";
import type { HandlerContext } from "../../types.ts";
import { ensurePreviewSourceSnapshotFresh } from "../source-snapshot-freshness.ts";
import { getProjectEnvSnapshot } from "#veryfront/server/project-env/storage.ts";
import { evictWorkerScopeIfPresent } from "#veryfront/security/sandbox/worker-pool.ts";
import { withResponseBodyScope } from "#veryfront/utils/response-body-scope.ts";

const logger = serverLogger.component("reset-api-handler");

export interface HandlerCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  delete(key: string): boolean;
  clear(): void;
  entries(): IterableIterator<[string, T]>;
  values(): IterableIterator<T>;
}

// LRU-backed implementation of HandlerCache so entries evict naturally in
// long-lived / multi-tenant processes instead of growing without bound.
export class LRUHandlerCache<T> implements HandlerCache<T> {
  private readonly lru: LRUCacheAdapter;
  private suppressEvictionCleanup = false;

  constructor(
    options: {
      maxEntries?: number;
      onEvict?: (value: T) => void;
    } = {},
  ) {
    this.lru = new LRUCacheAdapter({
      maxEntries: options.maxEntries ?? 1000,
      onEvict: (_key, value) => {
        if (!this.suppressEvictionCleanup) options.onEvict?.(value as T);
      },
    });
  }

  get(key: string): T | undefined {
    return this.lru.get<T>(key);
  }
  set(key: string, value: T): void {
    this.lru.set(key, value);
  }
  delete(key: string): boolean {
    const had = this.lru.has(key);
    this.suppressEvictionCleanup = true;
    try {
      this.lru.delete(key);
    } finally {
      this.suppressEvictionCleanup = false;
    }
    return had;
  }
  clear(): void {
    this.suppressEvictionCleanup = true;
    try {
      this.lru.clear();
    } finally {
      this.suppressEvictionCleanup = false;
    }
  }
  entries(): IterableIterator<[string, T]> {
    return this.lru.entries<T>();
  }
  *values(): IterableIterator<T> {
    for (const [, v] of this.lru.entries<T>()) yield v;
  }
}

const apiHandlerCache = new LRUHandlerCache<Promise<APIRouteHandler>>({
  onEvict: (promise) => {
    void destroyHandler(promise);
  },
});
let injectedCache: HandlerCache<Promise<APIRouteHandler>> | null = null;

interface HandlerLeaseState {
  active: number;
  destroyRequested: boolean;
  destroyPromise?: Promise<void>;
}

const handlerLeaseStates = new WeakMap<Promise<APIRouteHandler>, HandlerLeaseState>();
// Hosted config snapshots are deeply frozen and cached by their source and
// environment fingerprint. Keep that exact process-local identity in the
// handler key so changed environment values cannot reuse a stale handler.
const configSnapshotIds = new WeakMap<object, number>();
let nextConfigSnapshotId = 1;

function getCache(): HandlerCache<Promise<APIRouteHandler>> {
  return injectedCache ?? apiHandlerCache;
}

export function __injectCacheForTests(
  cache: HandlerCache<Promise<APIRouteHandler>> | null,
): void {
  injectedCache = cache;
}

function getApiHandlerCacheContext(ctx: HandlerContext) {
  return tryGetCacheKeyContext() ?? extractCacheKeyContext(ctx);
}

function getConfigSnapshotId(config: NonNullable<HandlerContext["config"]>): number {
  let id = configSnapshotIds.get(config);
  if (id === undefined) {
    id = nextConfigSnapshotId++;
    configSnapshotIds.set(config, id);
  }
  return id;
}

function getCacheKey(ctx: HandlerContext): string {
  if (!ctx.projectSlug) return ctx.projectDir;

  const cacheContext = getApiHandlerCacheContext(ctx);
  // No safe scoped key (e.g. production without a releaseId): fall back to the
  // project-specific dir key rather than a shared bucket.
  if (!cacheContext) return ctx.projectDir;
  const environmentIdentity = ctx.environmentId ?? ctx.environmentName;
  const environmentKey = environmentIdentity
    ? `:environment:${encodeURIComponent(environmentIdentity)}`
    : "";
  const configKey = ctx.config ? `:config:${getConfigSnapshotId(ctx.config)}` : "";
  return `${ctx.projectDir}:${ctx.projectSlug}:${cacheContext.mode}:${cacheContext.versionId}${environmentKey}${configKey}`;
}

function shouldCacheApiHandler(ctx: HandlerContext): boolean {
  if (!ctx.projectSlug) return true;

  // A config-less hosted handler has no environment fingerprint in its outer
  // cache key. Recreate it for each request so route loading reaches the
  // environment-scoped module discriminator instead of returning a route
  // initialized under an earlier environment snapshot.
  if (ctx.config === undefined && getProjectEnvSnapshot() !== undefined) return false;

  // Cannot confirm a production context → do not cache.
  return getApiHandlerCacheContext(ctx)?.mode === "production";
}

interface ApiHandlerOptions {
  sourceSnapshotReady?: boolean;
}

/**
 * The worker scope shared by every handler of one project context.
 *
 * The worker key must not depend on which handler instance serves a request.
 * Uncached handlers are recreated for every request, and a cached handler is
 * replaced whenever its context's config snapshot changes identity: a hosted
 * release without a config file gets a fresh defaults object on every
 * request. With a handler-owned scope each new handler would start a cold
 * worker, and the replaced handlers' workers would fill the project's worker
 * slots. The scope names the project, its release or branch and its
 * environment only: the worker key adds the env and source-policy generation,
 * and prepared route modules are content-addressed inside the worker, so
 * changed source never runs a stale module. A context without a project
 * identity keeps a handler-owned scope.
 */
async function resolveSharedApiWorkerScope(ctx: HandlerContext): Promise<string | undefined> {
  if (!ctx.projectSlug && !ctx.projectId) return undefined;
  const cacheContext = getApiHandlerCacheContext(ctx);
  const material = JSON.stringify([
    "api-handler-scope:v1",
    ctx.projectDir,
    ctx.projectSlug ?? null,
    ctx.projectId ?? null,
    cacheContext?.projectId ?? null,
    cacheContext?.mode ?? null,
    cacheContext?.versionId ?? null,
    ctx.environmentId ?? null,
    ctx.environmentName ?? null,
  ]);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material)),
  );
  const scopeId = `api-shared:${
    Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
  }`;
  return scopeId;
}

/** Who a shared worker scope belongs to, so a reset can find it. */
interface SharedApiWorkerScopeOwner {
  projectDir: string;
  projectSlug: string | undefined;
}

/** A shared worker scope and the live handlers that can start its workers. */
interface SharedApiWorkerScopeEntry {
  owner: SharedApiWorkerScopeOwner;
  handlers: Set<APIRouteHandler>;
}

/** The shared scope a handler was built with. */
interface HandlerSharedScope {
  scopeId: string;
  owner: SharedApiWorkerScopeOwner;
}

/**
 * Most idle shared scopes remembered for resets. Past this, the least recently
 * used scope that no live handler holds has its workers retired, as a reset
 * would, so the map stays bounded by the live handlers plus this many.
 */
const MAX_SHARED_API_WORKER_SCOPES = 1024;

/**
 * Shared worker scopes in use, least recently used first. No handler owns a
 * shared scope, so a reset is what retires its workers; without this the
 * project's warm worker would outlive every reset. A scope stays registered
 * while any live handler holds it, because that handler can start a new
 * worker in it on its next request.
 */
const sharedApiWorkerScopes = new Map<string, SharedApiWorkerScopeEntry>();
const handlerSharedScopes = new WeakMap<APIRouteHandler, HandlerSharedScope>();

/**
 * Register the handler's shared scope and mark it most recently used. Every
 * acquisition calls this, cached handlers included, so a scope dropped by a
 * reset is registered again before the handler can start a worker in it.
 */
function holdSharedApiWorkerScope(handler: APIRouteHandler): void {
  const held = handlerSharedScopes.get(handler);
  if (!held) return;
  const entry = sharedApiWorkerScopes.get(held.scopeId) ??
    { owner: held.owner, handlers: new Set<APIRouteHandler>() };
  entry.handlers.add(handler);
  sharedApiWorkerScopes.delete(held.scopeId);
  sharedApiWorkerScopes.set(held.scopeId, entry);
  trimSharedApiWorkerScopes();
}

/**
 * Drop a destroyed handler's hold on its shared scope. A handler whose hold a
 * reset already dropped may have started a worker after that reset, so its
 * scope's workers are retired instead of left for the next handler.
 */
function releaseSharedApiWorkerScope(handler: APIRouteHandler): void {
  const held = handlerSharedScopes.get(handler);
  if (!held) return;
  handlerSharedScopes.delete(handler);
  const entry = sharedApiWorkerScopes.get(held.scopeId);
  if (!entry?.handlers.delete(handler)) {
    evictWorkerScopeIfPresent(held.scopeId);
    return;
  }
  trimSharedApiWorkerScopes();
}

function trimSharedApiWorkerScopes(): void {
  if (sharedApiWorkerScopes.size <= MAX_SHARED_API_WORKER_SCOPES) return;
  for (const [scopeId, entry] of sharedApiWorkerScopes) {
    if (sharedApiWorkerScopes.size <= MAX_SHARED_API_WORKER_SCOPES) return;
    if (entry.handlers.size > 0) continue;
    sharedApiWorkerScopes.delete(scopeId);
    evictWorkerScopeIfPresent(scopeId);
  }
}

/** Retire the workers of every shared scope whose owner matches. */
function evictSharedApiWorkerScopes(
  matches: (owner: SharedApiWorkerScopeOwner) => boolean,
): void {
  for (const [scopeId, entry] of sharedApiWorkerScopes) {
    if (!matches(entry.owner)) continue;
    sharedApiWorkerScopes.delete(scopeId);
    evictWorkerScopeIfPresent(scopeId);
  }
}

async function createApiHandler(
  ctx: HandlerContext,
  options: ApiHandlerOptions = {},
): Promise<APIRouteHandler> {
  if (!options.sourceSnapshotReady) {
    await ensurePreviewSourceSnapshotFresh(ctx);
  }

  const sharedWorkerScope = await resolveSharedApiWorkerScope(ctx);
  const handler = new APIRouteHandler(ctx.projectDir, ctx.adapter, ctx.config, {
    sharedWorkerScope,
  });
  if (sharedWorkerScope) {
    handlerSharedScopes.set(handler, {
      scopeId: sharedWorkerScope,
      owner: { projectDir: ctx.projectDir, projectSlug: ctx.projectSlug },
    });
    holdSharedApiWorkerScope(handler);
  }
  try {
    await handler.initialize();
  } catch (error) {
    releaseSharedApiWorkerScope(handler);
    handler.destroy();
    throw error;
  }
  return handler;
}

function getHandlerLeaseState(promise: Promise<APIRouteHandler>): HandlerLeaseState {
  let state = handlerLeaseStates.get(promise);
  if (!state) {
    state = { active: 0, destroyRequested: false };
    handlerLeaseStates.set(promise, state);
  }
  return state;
}

function destroyHandlerNow(
  promise: Promise<APIRouteHandler>,
  state: HandlerLeaseState,
): Promise<void> {
  if (state.destroyPromise) return state.destroyPromise;

  state.destroyPromise = (async () => {
    try {
      const handler = await promise;
      try {
        handler.destroy?.();
      } finally {
        releaseSharedApiWorkerScope(handler);
      }
    } catch (error) {
      try {
        logger.debug("Failed to destroy handler", error);
      } catch (_) {
        // expected: logger itself may throw during shutdown
      }
    }
  })();
  return state.destroyPromise;
}

async function destroyHandler(promise?: Promise<APIRouteHandler>): Promise<void> {
  if (!promise) return;

  const state = getHandlerLeaseState(promise);
  state.destroyRequested = true;
  if (state.active > 0) return;
  await destroyHandlerNow(promise, state);
}

function retainHandler(promise: Promise<APIRouteHandler>): () => Promise<void> {
  const state = getHandlerLeaseState(promise);
  state.active++;
  let released = false;

  return async () => {
    if (released) return;
    released = true;
    state.active--;
    if (state.active === 0 && state.destroyRequested) {
      await destroyHandlerNow(promise, state);
    }
  };
}

function getApiHandlerPromise(
  ctx: HandlerContext,
  options: ApiHandlerOptions = {},
): { promise: Promise<APIRouteHandler>; cached: boolean } {
  if (!shouldCacheApiHandler(ctx)) {
    return { promise: createApiHandler(ctx, options), cached: false };
  }

  const cache = getCache();
  const key = getCacheKey(ctx);

  let promise = cache.get(key);
  if (!promise) {
    const building = createApiHandler(ctx, options);
    promise = building;
    cache.set(key, building);
    void building.catch(() => {
      // A reset or replacement may have installed a newer build meanwhile.
      if (cache.get(key) === building) cache.delete(key);
    });
  }

  return { promise, cached: true };
}

export async function getApiHandler(ctx: HandlerContext): Promise<APIRouteHandler> {
  const handler = await getApiHandlerPromise(ctx).promise;
  holdSharedApiWorkerScope(handler);
  return handler;
}

/**
 * Use an API handler while holding a lease that defers cache-eviction cleanup.
 * The lease begins before the handler promise is awaited, closing the gap
 * between a cache lookup and APIRouteHandler.handle() registering the request.
 */
export async function withApiHandler<T>(
  ctx: HandlerContext,
  use: (handler: APIRouteHandler) => T | Promise<T>,
  options: ApiHandlerOptions = {},
): Promise<T> {
  const { promise, cached } = getApiHandlerPromise(ctx, options);
  const release = retainHandler(promise);

  // The lease also covers a response body that is still streaming.
  return await withResponseBodyScope(async () => {
    const handler = await promise;
    holdSharedApiWorkerScope(handler);
    return await use(handler);
  }, async () => {
    if (!cached) await destroyHandler(promise);
    await release();
  });
}

export async function resetApiHandler(projectDir?: string): Promise<void> {
  const cache = getCache();

  if (projectDir) {
    const cached = cache.get(projectDir);
    cache.delete(projectDir);
    evictSharedApiWorkerScopes((owner) => owner.projectDir === projectDir);
    await destroyHandler(cached);
    return;
  }

  const handlers = Array.from(cache.values());
  cache.clear();
  evictSharedApiWorkerScopes(() => true);
  await Promise.all(handlers.map(destroyHandler));
}

/**
 * Reset cached API handlers for a specific project slug.
 *
 * In proxy/production mode the cache key includes the project slug and release
 * context, so we can't reuse `resetApiHandler(projectDir)`. Instead we iterate
 * all entries and destroy those scoped to the project slug.
 */
export async function resetApiHandlerForProject(
  projectSlug: string,
): Promise<void> {
  const cache = getCache();
  const toDestroy: Promise<APIRouteHandler>[] = [];

  for (const [key, promise] of cache.entries()) {
    if (
      key === projectSlug || key.endsWith(`:${projectSlug}`) || key.includes(`:${projectSlug}:`)
    ) {
      cache.delete(key);
      toDestroy.push(promise);
    }
  }

  evictSharedApiWorkerScopes((owner) => owner.projectSlug === projectSlug);
  await Promise.all(toDestroy.map(destroyHandler));
}
