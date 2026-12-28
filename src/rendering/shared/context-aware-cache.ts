import { hashString } from "#veryfront/cache/hash.ts";
import { getPageCacheName } from "#veryfront/cache/keys.ts";
import { rendererLogger } from "#veryfront/utils";
import { markRequestProfilePhase, metrics, SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import type { RenderResult } from "../orchestrator/types.ts";
import {
  CACHE_ALIAS_EPOCH_KEY,
  CACHE_ALIAS_KEY_PREFIX,
  CACHE_ALIAS_PROJECT_EPOCH_KEY,
  type CachePayload,
  type CacheStore,
} from "../cache/types.ts";
import type { CacheLookupStatus } from "../cache/cache-coordinator.ts";
import { MemoryCacheStore, type MemoryCacheStoreOptions } from "../cache/stores/index.ts";
import type { RenderContext } from "../context/render-context.ts";
import { createCacheKey } from "../context/render-context.ts";
import {
  bindHtmlNonceFromCache,
  isHtmlNonceCacheCompatible,
  sealHtmlNonceForCache,
} from "#veryfront/html/nonce-injection.ts";

const logger = rendererLogger.component("context-aware-cache");

/** Default TTL for context-aware cache entries (5 minutes) */
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;
/** Default stale window for expired public render entries (30 minutes). */
const DEFAULT_CACHE_STALE_MS = 30 * 60 * 1_000;
/** Default max entries for the in-memory cache store */
const DEFAULT_MAX_ENTRIES = 500;

export interface ContextAwareCacheOptions {
  /** Runtime/pinning-scoped entries need deleteByPrefix for shared invalidation. */
  store?: CacheStore;
  memory?: MemoryCacheStoreOptions;
  ttlMs?: number;
  staleMs?: number;
}

export interface ContextAwareCacheLookupResult {
  cachedResult?: RenderResult;
  cacheKey: string;
  hit: boolean;
  status: CacheLookupStatus;
  lookupDurationMs: number;
}

function hasResponseMetadata(result: RenderResult): boolean {
  return Object.keys(result.headers ?? {}).length > 0 || (result.cookies?.length ?? 0) > 0;
}

function isScopedOverride(key?: string): boolean {
  return Boolean(key && /(?:^|:)(?:react-runtime:|pins:|origin:|render-identity:hash-)/.test(key));
}

function pairedRenderHash(namespace: string, value: string): string {
  const first = hashString(`${namespace}:a:${value}`);
  const second = hashString(`${namespace}:b:${value}`);
  return `${first}-${second}`;
}

function scopedSlugPrefix(slug: string): string {
  const digest = pairedRenderHash("render-slug", slug);
  return `render-variants:v1:${digest}:`;
}

// Serialize legacy alias control operations within a process, including separate
// handles for one context. Stored generations provide invalidation across restarts.
const aliasGenerationOperations = new Map<string, { settled: Promise<void> }>();
async function withAliasGeneration<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = aliasGenerationOperations.get(key)?.settled ?? Promise.resolve();
  const operation = (async () => {
    await previous;
    return await action();
  })();
  const entry = { settled: operation.then(() => {}, () => {}) };
  aliasGenerationOperations.set(key, entry);
  try {
    return await operation;
  } finally {
    if (aliasGenerationOperations.get(key) === entry) aliasGenerationOperations.delete(key);
  }
}

export class ContextAwareCacheCoordinator {
  private readonly store: CacheStore;
  private readonly ttlMs: number | undefined;
  private readonly staleMs: number;
  private readonly defaultTtlMs = DEFAULT_CACHE_TTL_MS;
  // Track only writes in flight, not cached entries: eviction belongs to the store.
  private readonly writes = new Map<string, { slugKey: string; write: Promise<void> }>();
  private invalidationBarrier: Promise<void> = Promise.resolve();
  private destroyed = false;
  private readonly legacyKeys = new Map<string, string>();
  private readonly maxLegacyKeys: number;
  private legacyWriteBarrier: Promise<void> = Promise.resolve();
  private readonly aliasEpochKeys = new Set<string>();
  private readonly aliasProjectEpochKeys = new Set<string>();

  constructor(options: ContextAwareCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? this.defaultTtlMs;
    this.staleMs = options.staleMs ?? DEFAULT_CACHE_STALE_MS;
    const legacyLimit = options.memory?.maxEntries;
    this.maxLegacyKeys =
      typeof legacyLimit === "number" && Number.isSafeInteger(legacyLimit) && legacyLimit > 0
        ? legacyLimit
        : DEFAULT_MAX_ENTRIES;
    this.store = options.store ??
      new MemoryCacheStore({
        maxEntries: options.memory?.maxEntries ?? DEFAULT_MAX_ENTRIES,
        ttlMs: options.memory?.ttlMs ?? this.ttlMs,
        enforceStoreTtl: false,
      });
  }

  checkCache(
    slug: string,
    ctx: RenderContext,
    colorScheme?: "light" | "dark",
    cacheKeyOverride?: string,
    nonce?: string,
    cacheKeyKind: "route" | "alias" = isScopedOverride(cacheKeyOverride) ? "route" : "alias",
  ): Promise<ContextAwareCacheLookupResult> {
    const cacheKey = this.getCacheKey(slug, ctx, colorScheme, cacheKeyOverride, cacheKeyKind);
    if (
      cacheKeyKind === "route" && isScopedOverride(cacheKeyOverride) && !this.store.deleteByPrefix
    ) {
      return Promise.resolve({ cacheKey, hit: false, status: "miss", lookupDurationMs: 0 });
    }

    return withSpan(
      SpanNames.CACHE_CHECK_SPECULATIVE,
      async () => {
        const lookupStart = performance.now();
        const cached = (await this.store.get(cacheKey)) as CachePayload | undefined;

        if (!cached) {
          const lookupDurationMs = roundDurationMs(performance.now() - lookupStart);
          recordCacheLookup("miss", lookupDurationMs);
          logger.debug("Cache miss", {
            slug,
            cacheKey,
            projectId: ctx.projectId,
            environment: ctx.environment,
            lookupDurationMs,
          });
          return { cacheKey, hit: false, status: "miss", lookupDurationMs };
        }

        if (
          cached.aliasEpoch !== undefined || cached.aliasProjectEpoch !== undefined ||
          (!this.store.deleteByPrefix && cacheKeyOverride)
        ) {
          const [epoch, projectEpoch] = await Promise.all([
            this.store.get(this.aliasEpochKey(ctx)),
            this.store.get(this.aliasProjectEpochKey(ctx.projectId)),
          ]);
          if (
            this.aliasEpochsChanged(cached, epoch, projectEpoch)
          ) {
            const lookupDurationMs = roundDurationMs(performance.now() - lookupStart);
            recordCacheLookup("miss", lookupDurationMs);
            return { cacheKey, hit: false, status: "miss", lookupDurationMs };
          }
        }

        this.refreshTrackedLegacyKey(cacheKey, cached, ctx);

        if (hasResponseMetadata(cached.result)) {
          if (this.store.deleteIfUnchanged) {
            await this.store.deleteIfUnchanged(cacheKey, cached);
          } else {
            await this.store.delete(cacheKey);
          }
          const lookupDurationMs = roundDurationMs(performance.now() - lookupStart);
          recordCacheLookup("miss", lookupDurationMs);
          logger.debug("Rejected response-metadata-bearing cache entry", {
            slug,
            cacheKey,
            projectId: ctx.projectId,
            environment: ctx.environment,
            lookupDurationMs,
          });
          return { cacheKey, hit: false, status: "miss", lookupDurationMs };
        }

        if (!isHtmlNonceCacheCompatible(cached.htmlNoncePlaceholder, nonce)) {
          await this.store.delete(cacheKey);
          const lookupDurationMs = roundDurationMs(performance.now() - lookupStart);
          recordCacheLookup("miss", lookupDurationMs);
          logger.debug("Rejected unsealed nonce cache entry", {
            slug,
            cacheKey,
            projectId: ctx.projectId,
            environment: ctx.environment,
            lookupDurationMs,
          });
          return { cacheKey, hit: false, status: "miss", lookupDurationMs };
        }

        if (this.isExpired(cached)) {
          if (this.isStaleUsable(cached, ctx)) {
            this.touchCachedAliasEpochs(cached, ctx);
            const lookupDurationMs = roundDurationMs(performance.now() - lookupStart);
            recordCacheLookup("stale", lookupDurationMs);
            logger.debug("Cache stale hit", {
              slug,
              cacheKey,
              projectId: ctx.projectId,
              environment: ctx.environment,
              lookupDurationMs,
            });

            return {
              cachedResult: this.cloneResult(
                cached.result,
                cached.nodeMapEntries,
                cached.htmlNoncePlaceholder,
                nonce,
              ),
              cacheKey,
              hit: true,
              status: "stale",
              lookupDurationMs,
            };
          }

          await this.store.delete(cacheKey);

          const lookupDurationMs = roundDurationMs(performance.now() - lookupStart);
          recordCacheLookup("expired", lookupDurationMs);
          logger.debug("Cache expired", {
            slug,
            cacheKey,
            projectId: ctx.projectId,
            environment: ctx.environment,
            lookupDurationMs,
          });

          return { cacheKey, hit: false, status: "expired", lookupDurationMs };
        }

        this.touchCachedAliasEpochs(cached, ctx);
        const lookupDurationMs = roundDurationMs(performance.now() - lookupStart);
        recordCacheLookup("hit", lookupDurationMs);
        logger.debug("Cache hit", {
          slug,
          projectId: ctx.projectId,
          environment: ctx.environment,
          lookupDurationMs,
        });

        return {
          cachedResult: this.cloneResult(
            cached.result,
            cached.nodeMapEntries,
            cached.htmlNoncePlaceholder,
            nonce,
          ),
          cacheKey,
          hit: true,
          status: "hit",
          lookupDurationMs,
        };
      },
      {
        "cache.key": cacheKey,
        "cache.slug": slug,
        "cache.project_id": ctx.projectId,
        "cache.environment": ctx.environment,
        "cache.color_scheme": colorScheme ?? "default",
      },
    );
  }

  private aliasEpochsChanged(
    cached: CachePayload,
    epoch: CachePayload | undefined,
    projectEpoch: CachePayload | undefined,
  ): boolean {
    return !!(
      typeof cached.aliasEpoch !== "string" || cached.aliasEpoch !== epoch?.aliasEpoch ||
      (epoch && this.isExpired(epoch)) ||
      typeof cached.aliasProjectEpoch !== "string" ||
      cached.aliasProjectEpoch !== projectEpoch?.aliasEpoch ||
      (projectEpoch && this.isExpired(projectEpoch))
    );
  }

  private refreshTrackedLegacyKey(
    cacheKey: string,
    cached: CachePayload,
    ctx: RenderContext,
  ): void {
    const trackedSlug = this.legacyKeys.get(cacheKey);
    if (trackedSlug !== undefined) {
      this.legacyKeys.delete(cacheKey);
      if (!this.isExpired(cached) || this.isStaleUsable(cached, ctx)) {
        this.legacyKeys.set(cacheKey, trackedSlug);
      }
    }
  }

  async persistResult(
    result: RenderResult,
    slug: string,
    ctx: RenderContext,
    colorScheme?: "light" | "dark",
    cacheKeyOverride?: string,
    nonce?: string,
    cacheKeyKind: "route" | "alias" = isScopedOverride(cacheKeyOverride) ? "route" : "alias",
  ): Promise<void> {
    // A getServerData render reflects one request and is never stored.
    if (!result || result.stream || result.serverData || this.destroyed) return;
    // Scoped entries require store-level prefix deletion, including across
    // coordinators/restarts. An unsupported store remains usable for legacy keys.
    if (
      cacheKeyKind === "route" && isScopedOverride(cacheKeyOverride) && !this.store.deleteByPrefix
    ) return;

    const cacheKey = this.getCacheKey(slug, ctx, colorScheme, cacheKeyOverride, cacheKeyKind);
    const now = Date.now();

    const cachedResult = this.cloneResult(result);
    const sealedHtml = sealHtmlNonceForCache(result.html, nonce);
    cachedResult.html = sealedHtml.html;
    const previous = this.writes.get(cacheKey)?.write;
    const barrier = this.invalidationBarrier;
    const legacyWrite = !this.store.deleteByPrefix ? this.legacyWriteBarrier : undefined;
    const write = (async () => {
      // Prior operations report their errors to their own callers. Settlement
      // establishes ordering without making a failed write poison later writes.
      await Promise.allSettled([
        barrier,
        ...(previous !== undefined ? [previous] : []),
        ...(legacyWrite !== undefined ? [legacyWrite] : []),
      ]);
      if (!this.store.deleteByPrefix && !this.legacyKeys.has(cacheKey)) {
        while (this.legacyKeys.size >= this.maxLegacyKeys) {
          const oldest = this.legacyKeys.keys().next().value;
          if (oldest === undefined) break;
          await this.store.delete(oldest);
          this.legacyKeys.delete(oldest);
        }
      }
      const aliasEpoch = !this.store.deleteByPrefix && cacheKeyOverride
        ? await this.captureAliasEpoch(ctx)
        : undefined;
      const aliasProjectEpoch = aliasEpoch
        ? await this.captureAliasProjectEpoch(ctx.projectId)
        : undefined;
      await this.store.set(
        cacheKey,
        this.createPayload(
          result,
          ctx,
          cachedResult,
          sealedHtml,
          aliasEpoch,
          aliasProjectEpoch,
          now,
        ),
      );
      if (!this.store.deleteByPrefix) {
        this.legacyKeys.delete(cacheKey);
        this.legacyKeys.set(cacheKey, createCacheKey(ctx, `page:${getPageCacheName(slug)}`));
      }
    })();
    if (!this.store.deleteByPrefix) this.legacyWriteBarrier = write.then(() => {}, () => {});
    const entry = { slugKey: createCacheKey(ctx, `page:${getPageCacheName(slug)}`), write };
    this.writes.set(cacheKey, entry);
    try {
      await write;
    } finally {
      if (this.writes.get(cacheKey) === entry) this.writes.delete(cacheKey);
    }

    logger.debug("Cached result", {
      slug,
      projectId: ctx.projectId,
      environment: ctx.environment,
      cacheKey,
    });
  }

  private createPayload(
    result: RenderResult,
    ctx: RenderContext,
    cachedResult: RenderResult,
    sealedHtml: ReturnType<typeof sealHtmlNonceForCache>,
    aliasEpoch: string | undefined,
    aliasProjectEpoch: string | undefined,
    now: number,
  ): CachePayload {
    return {
      ...(aliasEpoch ? { aliasEpoch, aliasProjectEpoch } : {}),
      result: cachedResult,
      ...(sealedHtml.placeholder === undefined
        ? {}
        : { htmlNoncePlaceholder: sealedHtml.placeholder }),
      nodeMapEntries: result.nodeMap ? Array.from(result.nodeMap.entries()) : undefined,
      storedAt: now,
      expiresAt: this.ttlMs ? now + this.ttlMs : undefined,
      staleUntil: this.shouldServeStale(ctx) && this.ttlMs && this.staleMs > 0
        ? now + this.ttlMs + this.staleMs
        : undefined,
    };
  }

  private aliasEpochKey(ctx: RenderContext): string {
    return createCacheKey(ctx, CACHE_ALIAS_EPOCH_KEY);
  }

  private captureAliasEpoch(ctx: RenderContext): Promise<string> {
    const key = this.aliasEpochKey(ctx);
    return withAliasGeneration(key, () => this.initializeEpoch(key, this.aliasEpochKeys));
  }

  private aliasProjectEpochKey(projectId: string): string {
    return `${projectId}:${CACHE_ALIAS_PROJECT_EPOCH_KEY}`;
  }

  private touchCachedAliasEpochs(cached: CachePayload, ctx: RenderContext): void {
    if (cached.aliasEpoch !== undefined) this.touchAliasEpochs(ctx);
  }

  private touchAliasEpochs(ctx: RenderContext): void {
    const contextKey = this.aliasEpochKey(ctx);
    if (this.aliasEpochKeys.delete(contextKey)) this.aliasEpochKeys.add(contextKey);
    const projectKey = this.aliasProjectEpochKey(ctx.projectId);
    if (this.aliasProjectEpochKeys.delete(projectKey)) this.aliasProjectEpochKeys.add(projectKey);
  }

  private captureAliasProjectEpoch(projectId: string): Promise<string> {
    const key = this.aliasProjectEpochKey(projectId);
    return withAliasGeneration(key, () => this.initializeEpoch(key, this.aliasProjectEpochKeys));
  }

  // Cross-process cold starts may supersede a token and lose a cache hit.
  // The losing entry fails closed; the next write observes the winning token.
  // Arbitrary stores lack atomic creation, so this fallback is best effort.
  private async initializeEpoch(key: string, trackedKeys: Set<string>): Promise<string> {
    const existing = await this.store.get(key);
    // Do not renew a token read before another process revokes it. Generation
    // records have no TTL; bounded tracking and backing-store eviction own cleanup.
    // Rotate earlier finite leases instead of making their old tokens permanent.
    const valid = typeof existing?.aliasEpoch === "string" && existing.expiresAt === undefined;
    const token = valid ? existing.aliasEpoch! : crypto.randomUUID();
    if (!this.store.deleteByPrefix) {
      trackedKeys.delete(key);
      while (trackedKeys.size >= this.maxLegacyKeys) {
        const oldest = trackedKeys.values().next().value;
        if (oldest === undefined) break;
        await this.store.delete(oldest);
        trackedKeys.delete(oldest);
      }
      trackedKeys.add(key);
    }
    if (!valid) {
      await this.store.set(key, {
        aliasEpoch: token,
        storedAt: Date.now(),
        result: { html: "", frontmatter: {}, stream: null },
      });
    }
    return token;
  }

  private revokeAliasEpoch(ctx: RenderContext): Promise<void> {
    const key = this.aliasEpochKey(ctx);
    return withAliasGeneration(key, async () => {
      const epoch = await this.store.get(key);
      if (typeof epoch?.aliasEpoch === "string") await this.store.delete(key);
      this.aliasEpochKeys.delete(key);
    });
  }

  private async deleteAliasEpochs(matches: (key: string) => boolean): Promise<void> {
    const results = await Promise.allSettled(
      [...this.aliasEpochKeys].filter(matches).map(async (key) => {
        await this.store.delete(key);
        this.aliasEpochKeys.delete(key);
      }),
    );
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Alias epoch invalidation failed");
  }

  clearForContext(ctx: RenderContext): Promise<void> {
    const prefix = `${ctx.cachePrefix}:`;
    return this.invalidate((key) => key.startsWith(prefix), async () => {
      if (this.store.deleteByPrefix) await this.store.deleteByPrefix(prefix);
      else {
        const results = await Promise.allSettled([
          this.deleteLegacyKeys((key) => key.startsWith(prefix)),
          this.revokeAliasEpoch(ctx),
        ]);
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : []
        );
        if (errors.length) throw new AggregateError(errors, "Cache invalidation failed");
      }
    });
  }

  clearForProject(projectId: string): Promise<void> {
    const prefix = `${projectId}:`;
    return this.invalidate((key) => key.startsWith(prefix), async () => {
      if (this.store.deleteByPrefix) await this.store.deleteByPrefix(prefix);
      else {
        const results = await Promise.allSettled([
          this.deleteLegacyKeys((key) => key.startsWith(prefix)),
          this.deleteAliasEpochs((key) => key.startsWith(prefix)),
          withAliasGeneration(this.aliasProjectEpochKey(projectId), async () => {
            const key = this.aliasProjectEpochKey(projectId);
            await this.store.delete(key);
            this.aliasProjectEpochKeys.delete(key);
          }),
        ]);
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : []
        );
        if (errors.length) throw new AggregateError(errors, "Cache invalidation failed");
      }
    });
  }

  clearSlug(slug: string, ctx: RenderContext): Promise<void> {
    const slugKey = createCacheKey(ctx, `page:${getPageCacheName(slug)}`);
    // Alias keys intentionally erase route identity. Drain this context before
    // revoking its alias generation so pending writes cannot restore old data.
    return this.invalidate((key) => key.startsWith(`${ctx.cachePrefix}:`), async () => {
      const deletions = [slugKey, `${slugKey}:theme-light`, `${slugKey}:theme-dark`]
        .map((key) => Promise.resolve().then(() => this.store.delete(key)));
      if (!this.store.deleteByPrefix) deletions.push(this.revokeAliasEpoch(ctx));
      if (this.store.deleteByPrefix) {
        deletions.push(
          Promise.resolve().then(() =>
            this.store.deleteByPrefix!(createCacheKey(ctx, CACHE_ALIAS_KEY_PREFIX))
          ).then(() => {}),
          Promise.resolve().then(() => this.store.deleteByPrefix!(`${slugKey}:`)).then(() => {}),
          Promise.resolve().then(() => this.store.deleteByPrefix!(`${slugKey}?`)).then(() => {}),
          Promise.resolve().then(() =>
            this.store.deleteByPrefix!(createCacheKey(ctx, scopedSlugPrefix(slug)))
          ).then(() => {}),
        );
      }
      if (!this.store.deleteByPrefix) {
        deletions.push(this.deleteLegacyKeys((_key, trackedSlug) => trackedSlug === slugKey));
      }
      const settled = await Promise.allSettled(deletions);
      const errors = settled.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : []
      );
      if (errors.length) throw new AggregateError(errors, "Cache slug invalidation failed");
    });
  }

  private async deleteLegacyKeys(
    matches: (key: string, slugKey: string) => boolean,
  ): Promise<void> {
    const entries = [...this.legacyKeys].filter(([key, slugKey]) => matches(key, slugKey));
    const settled = await Promise.allSettled(entries.map(async ([key, slugKey]) => {
      await this.store.delete(key);
      if (this.legacyKeys.get(key) === slugKey) this.legacyKeys.delete(key);
    }));
    const errors = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Legacy cache invalidation failed");
  }

  private invalidate(
    matches: (key: string, slugKey: string) => boolean,
    clear: () => Promise<void>,
  ): Promise<void> {
    const writes = [...this.writes].filter(([key, entry]) => matches(key, entry.slugKey))
      .map(([, entry]) => entry.write);
    const previous = this.invalidationBarrier;
    const operation = (async () => {
      await previous;
      const settled = await Promise.allSettled(writes);
      const errors = settled.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : []
      );
      try {
        await clear();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length) throw new AggregateError(errors, "Cache invalidation failed");
    })();
    // Future writes wait for deletion, but receive only their own storage errors.
    this.invalidationBarrier = operation.then(() => {}, () => {});
    return operation;
  }

  clearAll(): Promise<void> {
    return this.invalidate(() => true, async () => {
      await this.store.clear();
      this.legacyKeys.clear();
      this.aliasEpochKeys.clear();
      this.aliasProjectEpochKeys.clear();
    });
  }

  destroy(): Promise<void> {
    this.destroyed = true;
    return this.invalidate(() => true, async () => {
      await this.store.destroy();
      this.legacyKeys.clear();
      this.aliasEpochKeys.clear();
      this.aliasProjectEpochKeys.clear();
    });
  }

  getStats(): { size: number } {
    const stats = this.store.getStats?.();
    if (stats) return stats;
    if (this.store.size) return { size: this.store.size() };
    return { size: 0 };
  }

  private getCacheKey(
    slug: string,
    ctx: RenderContext,
    colorScheme?: "light" | "dark",
    cacheKeyOverride?: string,
    cacheKeyKind: "route" | "alias" = isScopedOverride(cacheKeyOverride) ? "route" : "alias",
  ): string {
    // Use hyphen instead of equals sign (API cache key validation only allows: a-z A-Z 0-9 _ : . * - /)
    const themeKey = colorScheme ? `:theme-${colorScheme}` : "";
    if (
      isScopedOverride(cacheKeyOverride) && cacheKeyKind === "route"
    ) {
      const identity = `${cacheKeyOverride}:${colorScheme ?? "default"}`;
      const digest = pairedRenderHash("render-variant", identity);
      return createCacheKey(ctx, `${scopedSlugPrefix(slug)}${digest}${themeKey}`);
    }
    const baseKey = cacheKeyOverride && cacheKeyOverride.length > 0
      ? cacheKeyOverride
      : getPageCacheName(slug);
    const contentKey = baseKey.startsWith("page:") ? baseKey : `page:${baseKey}`;
    const themedKey = themeKey && !/:theme-(light|dark)$/.test(contentKey)
      ? `${contentKey}${themeKey}`
      : contentKey;
    if (cacheKeyOverride && cacheKeyKind === "alias") {
      const digest = pairedRenderHash("render-alias", themedKey);
      const suffix = /:theme-(light|dark)$/.exec(themedKey)?.[0] ?? "";
      return createCacheKey(ctx, `${CACHE_ALIAS_KEY_PREFIX}${digest}${suffix}`);
    }
    return createCacheKey(ctx, themedKey);
  }

  private isExpired(entry: CachePayload): boolean {
    return typeof entry.expiresAt === "number" && Date.now() > entry.expiresAt;
  }

  private isStaleUsable(entry: CachePayload, ctx: RenderContext): boolean {
    return this.shouldServeStale(ctx) &&
      typeof entry.staleUntil === "number" &&
      Date.now() <= entry.staleUntil;
  }

  private shouldServeStale(ctx: RenderContext): boolean {
    return ctx.environment === "production" && ctx.mode === "production";
  }

  private cloneResult(
    result: RenderResult,
    nodeMapEntries?: Array<[number, unknown]>,
    htmlNoncePlaceholder?: string,
    nonce?: string,
  ): RenderResult {
    let nodeMap: Map<number, unknown> | undefined;
    if (nodeMapEntries) {
      nodeMap = new Map(nodeMapEntries);
    } else if (result.nodeMap instanceof Map) {
      nodeMap = new Map(result.nodeMap);
    } else if (result.nodeMap && typeof result.nodeMap === "object") {
      nodeMap = new Map(
        Object.entries(result.nodeMap as Record<string, unknown>).map(([k, v]) => [
          Number(k),
          v,
        ]),
      );
    }

    const cloned: RenderResult = {
      html: bindHtmlNonceFromCache(result.html, htmlNoncePlaceholder, nonce),
      css: result.css,
      frontmatter: { ...result.frontmatter },
      headings: result.headings ? [...result.headings] : [],
      nodeMap,
      stream: null,
      ssrHash: result.ssrHash,
    };

    if (result.pageModule) {
      cloned.pageModule = { ...result.pageModule };
    }
    if (result.headers) {
      cloned.headers = { ...result.headers };
    }
    if (result.ignoresLeftOutParams) {
      cloned.ignoresLeftOutParams = true;
    }

    return cloned;
  }
}

function roundDurationMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function recordCacheLookup(status: CacheLookupStatus, durationMs: number): void {
  markRequestProfilePhase("render.cache_lookup", durationMs);
  markRequestProfilePhase(`render.cache_${status}`);
  metrics.recordCacheGet(status === "hit" || status === "stale");
}
