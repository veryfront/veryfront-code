import { logger as baseLogger } from "#veryfront/utils/logger/logger.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import type { VeryfrontApiClient } from "../../veryfront-api-client/index.ts";
import { FileCache } from "../cache/file-cache.ts";
import { isImmutableReleaseFileCacheKey } from "#veryfront/cache/immutable-l1.ts";
import { getRequestCacheContext } from "#veryfront/cache/request-cache-batcher.ts";
import { logContentMetric, type MissReason } from "./content-metrics.ts";
import { FileListIndex, type FileListMatchResult } from "./file-list-index.ts";
import { namesInvalidatedFile } from "./invalidation-state.ts";
import { InFlightRequestDeduper } from "./in-flight-dedupe.ts";
import { getRequestScopedFile, setRequestScopedFile } from "./request-context.ts";
import { PathNormalizer } from "./path-normalizer.ts";
import type { ContentContextProvider } from "./file-list-access.ts";
import {
  assertProjectSourcePath,
  buildExtensionCandidatePaths,
  buildReadFetchState,
  createNotFoundLikeError,
  getResolvedCacheKey,
  isNotFoundLikeError,
  isReadPathInvalidated,
  READ_OPERATION_EXTENSION_PRIORITY as EXTENSION_PRIORITY,
  requiresExactPublishedPath,
  splitKnownFileExtension,
} from "./read-operations-helpers.ts";
import type { ResolvedContentContext } from "./types.ts";
import { requireBoundedFileReadLimit } from "../../bounded-file-read.ts";
import { buildFileCacheKeyPrefix, buildFileListCacheKey } from "./cache-keys.ts";
import { toClientContext } from "./adapter-content-context.ts";
import { currentRequestContext } from "#veryfront/platform/request-context-access.ts";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import {
  getRequestAuthorityCacheVariant,
  requestAuthorityFingerprint,
  scopeFileListCacheKeyToRequestAuthority,
} from "./request-authority.ts";

export {
  endRequestMetrics,
  getContentMetricsSnapshot,
  resetContentMetrics,
  startRequestMetrics,
} from "./content-metrics.ts";

const logger = baseLogger.component("read-operations");

const IN_FLIGHT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_IN_FLIGHT_REQUESTS = 100;
const IN_FLIGHT_CLEANUP_INTERVAL_MS = 1_000;
/** How long a file list that could not renew the index is left alone. */
const FILE_LIST_INDEX_RENEWAL_RETRY_MS = 30_000;
const MAX_EXTENSION_RESOLUTION_ENTRIES = 1_024;
interface ReadSignalOptions {
  readonly signal?: AbortSignal;
}

export class ReadOperations {
  private readonly inFlightRequests = new InFlightRequestDeduper<string>({
    timeoutMs: IN_FLIGHT_REQUEST_TIMEOUT_MS,
    maxEntries: MAX_IN_FLIGHT_REQUESTS,
    cleanupIntervalMs: IN_FLIGHT_CLEANUP_INTERVAL_MS,
  });
  private readonly fileListIndex: FileListIndex;
  /** Caches extensionless base paths → resolved full paths to avoid repeated API resolution calls */
  private readonly extensionResolutionCache = new Map<string, string>();
  private requestBranchScope: string | null | undefined;
  private fileListIndexRenewal: Promise<void> | null = null;
  private fileListIndexRenewalRetryAt = 0;

  constructor(
    private readonly client: VeryfrontApiClient,
    private readonly cache: FileCache,
    private readonly normalizer: PathNormalizer,
    private readonly contextProvider?: ContentContextProvider,
    private readonly getOriginalApiPath?: (path: string) => string,
    private readonly getFileListCache?: (
      cacheKey?: string,
      contentContext?: ResolvedContentContext | null,
    ) => Promise<Array<{ path: string; content?: string }> | undefined>,
    private readonly getSourceSnapshotVersion?: () => number,
    elapsedNow?: () => number,
  ) {
    this.fileListIndex = new FileListIndex(
      this.getFileListCache,
      getSourceSnapshotVersion,
      (contentContext) => {
        const context = contentContext ?? this.contextProvider?.getContentContext();
        return context
          ? this.contextProvider?.isPersistentCacheInvalidated?.(
            buildFileCacheKeyPrefix(context),
          ) ?? false
          : false;
      },
      elapsedNow,
    );
  }

  setFileListReadyPromise(promise: Promise<void>): void {
    this.fileListIndex.setReadyPromise(promise);
  }

  clearFileListIndex(): void {
    this.fileListIndex.clear();
    this.extensionResolutionCache.clear();
  }

  private getInFlightKey(
    cacheKey: string,
    snapshotVersion: number | undefined,
    invalidated: boolean,
    pathGeneration: number,
  ): string {
    const token = currentRequestContext()?.token;
    const authority = token ? requestAuthorityFingerprint(token) : "adapter";
    return `${cacheKey}:authority:${authority}:snapshot:${snapshotVersion ?? "unknown"}:` +
      `invalidated:${invalidated ? "yes" : "no"}:path:${pathGeneration}`;
  }

  private syncRequestBranchScope(): string | null | undefined {
    const requestContext = currentRequestContext();
    const requestBranch = requestContext?.branch !== undefined
      ? requestContext.branch
      : this.client.getRequestBranch();
    if (requestBranch !== this.requestBranchScope) {
      this.fileListIndex.clear();
      this.extensionResolutionCache.clear();
      this.requestBranchScope = requestBranch;
    }
    return requestBranch;
  }

  readFile(path: string, options: ReadSignalOptions = {}): Promise<Uint8Array> {
    return withSpan(
      "fs.veryfront.readFile",
      async () => {
        const normalizedPath = this.normalizer.normalize(path);
        const content = await this.fetchContent(normalizedPath, options);
        return new TextEncoder().encode(content);
      },
      { "fs.path": path },
    );
  }

  readFileBytesWithinLimit(path: string, byteLimit: number): Promise<Uint8Array> {
    const admittedLimit = requireBoundedFileReadLimit(byteLimit);
    return withSpan(
      "fs.veryfront.readFileBytesWithinLimit",
      async () => {
        const normalizedPath = this.normalizer.normalize(path);
        assertProjectSourcePath(normalizedPath);
        const context = this.contextProvider?.getContentContext() ?? null;
        const requestBranch = this.syncRequestBranchScope();
        const { apiPath, hasKnownExtension, isPublished, effectiveContentContext } =
          buildReadFetchState({
            normalizedPath,
            contentContext: context,
            contextProvider: this.contextProvider,
            getOriginalApiPath: this.getOriginalApiPath,
            requestBranch,
          });

        const hasExplicitFileExtension = () => {
          const lastSlash = normalizedPath.lastIndexOf("/");
          return hasKnownExtension || normalizedPath.includes(".", lastSlash + 1);
        };
        const rethrowUnlessMissing = (error: unknown) => {
          if (!isNotFoundLikeError(error)) throw error;
        };
        const publishedFallback = (error: unknown) => {
          if (!isPublished || !isNotFoundLikeError(error)) throw error;
          if (requiresExactPublishedPath(apiPath)) throw error;
          const split = splitKnownFileExtension(apiPath);
          if (!split) throw error;
          return split;
        };
        const failRead = (error: unknown): never => {
          if (isNotFoundLikeError(error)) {
            throw createNotFoundLikeError(normalizedPath);
          }
          throw error;
        };

        try {
          const hasExplicitExtension = hasExplicitFileExtension();
          if (!hasExplicitExtension) {
            for (const candidate of buildExtensionCandidatePaths(normalizedPath)) {
              const candidateApiPath = this.getOriginalApiPath?.(candidate) ?? candidate;
              try {
                return await this.readExactApiPath(
                  candidateApiPath,
                  admittedLimit,
                  isPublished,
                  effectiveContentContext,
                  true,
                );
              } catch (error) {
                rethrowUnlessMissing(error);
              }
            }
          }

          try {
            return await this.readExactApiPath(
              apiPath,
              admittedLimit,
              isPublished,
              effectiveContentContext,
            );
          } catch (error) {
            const split = publishedFallback(error);
            for (const extension of EXTENSION_PRIORITY) {
              if (extension === split.originalExtension) continue;
              try {
                return await this.readExactApiPath(
                  split.basePath + extension,
                  admittedLimit,
                  true,
                  effectiveContentContext,
                  true,
                );
              } catch (candidateError) {
                rethrowUnlessMissing(candidateError);
              }
            }
            throw error;
          }
        } catch (error) {
          return failRead(error);
        }
      },
      { "fs.path": path, "fs.maximum_bytes": admittedLimit },
    );
  }

  private readExactApiPath(
    apiPath: string,
    admittedLimit: number,
    isPublished: boolean,
    context: ResolvedContentContext | null,
    expectedMissing = false,
  ): Promise<Uint8Array> {
    const options = expectedMissing ? { expectedMissing: true } : undefined;
    const clientContext = () => context ? toClientContext(context) : undefined;
    return isPublished
      ? this.client.getPublishedFileContentBytesWithinLimit(
        apiPath,
        admittedLimit,
        context?.releaseId ?? undefined,
        context?.environmentName ?? undefined,
        options,
      )
      : this.client.getFileContentBytesWithinLimit(
        apiPath,
        admittedLimit,
        options,
        clientContext(),
      );
  }

  readTextFile(path: string, options: ReadSignalOptions = {}): Promise<string> {
    return withSpan(
      "fs.veryfront.readTextFile",
      () => {
        const normalizedPath = this.normalizer.normalize(path);
        logger.debug("readTextFile called", { path, normalizedPath });
        return this.fetchContent(normalizedPath, options);
      },
      { "fs.path": path },
    );
  }

  readOptionalTextFile(path: string, options: ReadSignalOptions = {}): Promise<string> {
    return withSpan(
      "fs.veryfront.readOptionalTextFile",
      async () => {
        const normalizedPath = this.normalizer.normalize(path);
        logger.debug("readOptionalTextFile called", { path, normalizedPath });
        // Route through the cached fetchContent pipeline (request-scoped cache,
        // persistent production cache, file-list index with fresh negative
        // misses, and in-flight dedup) instead of an uncached API round trip,
        // so per-render optional reads cannot amplify public traffic into
        // repeated authenticated control-plane requests. Missing files still
        // surface as not-found-like errors, which callers treat as the
        // optional miss.
        //
        // `optional` keeps the three behaviours the direct
        // `getOptionalFileContent` call had, which the module-read pipeline
        // does not share: the read stays on the exact requested path, it is
        // not subject to the framework-module guard, and its 404 is declared
        // expected. See fetchContent for why each matters.
        return await this.fetchContent(normalizedPath, { ...options, optional: true });
      },
      { "fs.path": path },
    );
  }

  private getRequestScopedHit(
    normalizedPath: string,
    cacheKey: string,
    ctx: ResolvedContentContext | null,
  ): string | null {
    const requestCached = getRequestScopedFile(cacheKey);
    if (requestCached === undefined) return null;

    logContentMetric("REQUEST_SCOPED_HIT", {
      path: normalizedPath,
      mode: ctx?.sourceType ?? "unknown",
      cacheKey,
    });
    logger.debug("REQUEST_CACHE_HIT", {
      path: normalizedPath,
      cacheKey,
      contentLength: requestCached.length,
    });
    return requestCached;
  }

  private async getProductionPersistentCacheHit(
    normalizedPath: string,
    cacheKeyPrefix: string,
    cacheKey: string,
    isProduction: boolean,
    skipPersistentCaches: boolean,
    releaseId: string | null | undefined,
    isPrefixInvalidated: boolean,
    ctx: ResolvedContentContext | null,
  ): Promise<string | null> {
    if (isProduction && skipPersistentCaches) {
      logger.info("PERSISTENT_CACHE_SKIPPED - cache invalidation in progress", {
        path: normalizedPath,
        cacheKey,
        cacheKeyPrefix,
        releaseId: releaseId ?? undefined,
        prefixInvalidated: isPrefixInvalidated,
      });
    }

    // Check persistent cache for PRODUCTION mode only
    // Preview mode skips persistent cache to avoid staleness risk when WebSocket is slow/disconnected
    if (!isProduction || skipPersistentCaches) return null;

    const cached = await this.cache.getAsync<string>(cacheKey);
    if (cached === undefined) return null;

    logContentMetric("PERSISTENT_CACHE_HIT", {
      path: normalizedPath,
      mode: ctx?.sourceType ?? "unknown",
      cacheKey,
    });
    logger.debug("PERSISTENT_CACHE_HIT", {
      path: normalizedPath,
      cacheKey,
      contentLength: cached.length,
    });
    setRequestScopedFile(cacheKey, cached);
    return cached;
  }

  private async getFileListCacheHit(
    normalizedPath: string,
    cacheKeyPrefix: string,
    cacheKey: string,
    isProduction: boolean,
    skipPersistentCaches: boolean,
    isPreviewMode: boolean,
    ctx: ResolvedContentContext | null,
    fileListCacheKey?: string,
  ): Promise<FileListMatchResult> {
    // File list cache is enabled for BOTH preview and production modes.
    // The file list is an in-memory index built from API response at init, updated by WebSocket pokes.
    // This is safe because:
    // - File list is refreshed on every WebSocket poke (websocket-manager.ts:483-500)
    // - Request-scoped cache ensures consistency within a single render
    // - Persistent cache is only written for production mode (to avoid staleness risk in preview)
    if (skipPersistentCaches) {
      logger.debug("Skipping file list cache due to invalidation", {
        path: normalizedPath,
        cacheKeyPrefix,
      });
      return { status: "unavailable", fresh: false };
    }

    const match = await this.fileListIndex.match(normalizedPath, fileListCacheKey, ctx);
    if (isReadPathInvalidated(this.contextProvider, ctx, normalizedPath)) {
      return { status: "unavailable", fresh: false };
    }
    if (match.status === "hit" && match.content !== undefined) {
      logContentMetric("FILE_LIST_HIT", {
        path: normalizedPath,
        mode: ctx?.sourceType ?? "unknown",
        cacheKey,
        isPreviewMode,
      });
      // Only cache to persistent storage for production mode
      // Preview mode uses file list cache directly without persisting (fresher, WebSocket-driven)
      if (isProduction) {
        this.cache.set(cacheKey, match.content);
      }
      setRequestScopedFile(cacheKey, match.content);
    }

    return match;
  }

  /**
   * Build the file list index in the background when it cannot answer for
   * this scope, so the reads after a persistent cache hit are answered from
   * memory.
   *
   * Never awaited by a read: a slow or failing file list must not delay
   * content the persistent cache already returned. One renewal runs at a time,
   * a renewal that leaves the index unusable is not repeated for
   * `FILE_LIST_INDEX_RENEWAL_RETRY_MS`, and an index that is serving another
   * scope is left alone, so alternating scopes do not rebuild it on each read.
   */
  private renewFileListIndex(
    fileListCacheKey: string | undefined,
    contentContext: ResolvedContentContext | null,
  ): void {
    if (this.fileListIndexRenewal !== null) return;
    if (Date.now() < this.fileListIndexRenewalRetryAt) return;
    if (this.fileListIndex.isFreshFor(fileListCacheKey, contentContext)) return;
    if (this.fileListIndex.servesAnotherScope(fileListCacheKey)) return;

    const settle = () => {
      this.fileListIndexRenewal = null;
      if (!this.fileListIndex.isFreshFor(fileListCacheKey, contentContext)) {
        this.fileListIndexRenewalRetryAt = Date.now() + FILE_LIST_INDEX_RENEWAL_RETRY_MS;
      }
    };
    this.fileListIndexRenewal = this.fileListIndex.build(fileListCacheKey, contentContext)
      .then(settle, settle);
  }

  private setupInFlightFetch(
    normalizedPath: string,
    apiPath: string,
    cacheKey: string,
    isPublished: boolean,
    isProduction: boolean,
    isPreviewMode: boolean,
    ctx: ResolvedContentContext | null,
    missReason: MissReason,
    expectedMissing = false,
    signal?: AbortSignal,
  ): Promise<string> {
    const cleanupResult = this.inFlightRequests.cleanup();
    if (cleanupResult) {
      logger.warn("Cleaned up in-flight requests", cleanupResult);
    }

    const snapshotVersion = this.getSourceSnapshotVersion?.();
    const fileCachePrefix = ctx ? buildFileCacheKeyPrefix(ctx) : undefined;
    const isInvalidated = () =>
      fileCachePrefix !== undefined &&
      ((this.contextProvider?.isPersistentCacheInvalidated?.(fileCachePrefix) ?? false) ||
        isReadPathInvalidated(this.contextProvider, ctx, normalizedPath));
    // A file poke keeps the snapshot version, so each one needs its own key.
    const inFlightKey = this.getInFlightKey(
      cacheKey,
      snapshotVersion,
      isInvalidated(),
      this.contextProvider?.getPathInvalidationGeneration?.(
        ctx,
        (path) => namesInvalidatedFile([path], normalizedPath),
      ) ?? 0,
    );
    if (signal === undefined) {
      const existingEntry = this.inFlightRequests.get(inFlightKey);
      if (existingEntry) {
        logger.debug("Deduplicating request - joining existing fetch", {
          path: normalizedPath,
          cacheKey,
          ageMs: Date.now() - existingEntry.startedAt,
        });
        return existingEntry.promise;
      }
    }

    // Track why we're making a network fetch (for optimization analysis)
    logContentMetric("CACHE_MISS", {
      path: normalizedPath,
      mode: ctx?.sourceType ?? "unknown",
      missReason,
      isPreviewMode,
    });

    // THIS IS A NETWORK FETCH - every call here = API round trip
    // With caching enabled for preview mode, this should only happen on true cache misses
    logContentMetric("NETWORK_FETCH", {
      path: normalizedPath,
      mode: ctx?.sourceType ?? "unknown",
      isPublished,
      isPreviewMode,
    });

    logger.debug("fetchContent decision", {
      path: normalizedPath,
      isPublished,
      willFetch: isPublished ? "published (environment)" : "draft (branch)",
      sourceType: ctx?.sourceType ?? "null/undefined",
    });

    const shouldCache = () =>
      isProduction && !isInvalidated() &&
      (snapshotVersion === undefined || this.getSourceSnapshotVersion?.() === snapshotVersion);
    const fetchStartTime = performance.now();
    const fetchPromise = (async () => {
      try {
        const result = isPublished
          ? await this.fetchPublishedContent(
            normalizedPath,
            apiPath,
            cacheKey,
            ctx?.releaseId ?? null,
            ctx?.environmentName ?? null,
            shouldCache,
            expectedMissing,
            signal,
          )
          : await this.fetchDraftContent(
            normalizedPath,
            apiPath,
            cacheKey,
            shouldCache,
            expectedMissing,
            ctx?.branch,
            signal,
          );

        const fetchDuration = Math.round(performance.now() - fetchStartTime);

        // Record fetch completion with timing for per-request metrics
        logContentMetric("NETWORK_FETCH_COMPLETE", {
          path: normalizedPath,
          mode: ctx?.sourceType ?? "unknown",
          durationMs: fetchDuration,
          contentLength: result.length,
          isPreviewMode,
        });

        return result;
      } finally {
        if (signal === undefined) {
          this.inFlightRequests.delete(inFlightKey);
        }
      }
    })();

    if (signal === undefined) {
      this.inFlightRequests.set(inFlightKey, fetchPromise, Date.now());
    }
    return fetchPromise;
  }

  private async tryResolveExtensionlessPath(
    apiPath: string,
    cacheKeyPrefix: string,
    cacheKey: string,
    isProduction: boolean,
    skipPersistentCaches: boolean,
    contentContext: ResolvedContentContext | null,
    signal?: AbortSignal,
  ): Promise<string | null> {
    // Check extension resolution cache first to skip the API call entirely.
    // Reuse known mappings while they remain in the bounded cache.
    if (!skipPersistentCaches) {
      const cachedResolvedPath = this.extensionResolutionCache.get(`${cacheKeyPrefix}:${apiPath}`);
      if (cachedResolvedPath) {
        const resolvedCacheKey = getResolvedCacheKey(cacheKeyPrefix, cachedResolvedPath);
        const cached = this.cache.get<string>(resolvedCacheKey) ?? this.cache.get<string>(cacheKey);
        if (cached !== undefined) {
          logger.debug("Extension resolution cache hit", {
            basePath: apiPath,
            resolvedPath: cachedResolvedPath,
          });
          setRequestScopedFile(cacheKey, cached);
          return cached;
        }
      }
    }

    try {
      const resolved = await this.client.resolveFileWithExtension(
        apiPath,
        [...EXTENSION_PRIORITY],
        contentContext ? toClientContext(contentContext) : undefined,
        { signal },
      );
      if (!resolved) return null;

      const resolvedPath = this.normalizer.normalize(resolved.path);
      return this.finalizeResolvedExtension({
        requestedPath: apiPath,
        resolvedPath,
        cacheKeyPrefix,
        cacheKey,
        content: resolved.content,
        persistToCache: isProduction && !skipPersistentCaches,
        logMessage: "Resolved extension for base path",
      });
    } catch (error) {
      throwIfAborted(signal);
      logger.debug("resolveFileWithExtension failed", {
        basePath: apiPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private async tryResolveExtensionlessPathFromFileList(
    normalizedPath: string,
    cacheKeyPrefix: string,
    cacheKey: string,
    isProduction: boolean,
    ctx: ResolvedContentContext | null,
    isPreviewMode: boolean,
    fileListCacheKey?: string,
  ): Promise<FileListMatchResult> {
    const candidatePaths = buildExtensionCandidatePaths(normalizedPath);
    const resolved = await this.fileListIndex.findFirstMatch(
      candidatePaths,
      fileListCacheKey,
      ctx,
    );
    if (isReadPathInvalidated(this.contextProvider, ctx, normalizedPath)) {
      return { status: "unavailable", fresh: false };
    }
    if (resolved.status !== "hit" || !resolved.path || resolved.content === undefined) {
      return resolved;
    }

    logContentMetric("FILE_LIST_HIT", {
      path: normalizedPath,
      resolvedPath: resolved.path,
      mode: ctx?.sourceType ?? "unknown",
      cacheKey,
      isPreviewMode,
    });

    this.finalizeResolvedExtension({
      requestedPath: normalizedPath,
      resolvedPath: resolved.path,
      cacheKeyPrefix,
      cacheKey,
      content: resolved.content,
      persistToCache: isProduction,
      logMessage: "Resolved extension from file list index",
    });

    return resolved;
  }

  private finalizeResolvedExtension(
    {
      requestedPath,
      resolvedPath,
      cacheKeyPrefix,
      cacheKey,
      content,
      persistToCache,
      logMessage,
    }: {
      requestedPath: string;
      resolvedPath: string;
      cacheKeyPrefix: string;
      cacheKey: string;
      content: string;
      persistToCache: boolean;
      logMessage: string;
    },
  ): string {
    const resolvedCacheKey = getResolvedCacheKey(cacheKeyPrefix, resolvedPath);

    // Cache the path mapping to avoid future API resolution calls.
    const mappingKey = `${cacheKeyPrefix}:${requestedPath}`;
    if (
      !this.extensionResolutionCache.has(mappingKey) &&
      this.extensionResolutionCache.size >= MAX_EXTENSION_RESOLUTION_ENTRIES
    ) {
      const oldestKey = this.extensionResolutionCache.keys().next().value;
      if (oldestKey !== undefined) this.extensionResolutionCache.delete(oldestKey);
    }
    this.extensionResolutionCache.set(mappingKey, resolvedPath);

    logger.debug(logMessage, {
      basePath: requestedPath,
      resolvedPath,
      cacheKey,
      resolvedCacheKey: resolvedCacheKey === cacheKey ? undefined : resolvedCacheKey,
    });

    this.cacheResolvedContent(cacheKey, resolvedCacheKey, content, persistToCache);
    return content;
  }

  private cacheResolvedContent(
    cacheKey: string,
    resolvedCacheKey: string,
    content: string,
    persistToCache: boolean,
  ): void {
    if (persistToCache) {
      this.cache.set(cacheKey, content);
      if (resolvedCacheKey !== cacheKey) this.cache.set(resolvedCacheKey, content);
    }
    setRequestScopedFile(cacheKey, content);
    if (resolvedCacheKey !== cacheKey) {
      setRequestScopedFile(resolvedCacheKey, content);
    }
  }

  private storeFetchedContent(
    cacheKey: string,
    content: string,
    shouldCache: boolean | (() => boolean),
  ): string {
    if (typeof shouldCache === "function" ? shouldCache() : shouldCache) {
      this.cache.set(cacheKey, content);
    }
    setRequestScopedFile(cacheKey, content);
    return content;
  }

  private fetchPublishedVariant(
    apiPath: string,
    releaseId: string | null,
    environmentName?: string | null,
    expectedMissing = false,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.client.getPublishedFileContent(
      apiPath,
      releaseId ?? undefined,
      environmentName ?? undefined,
      expectedMissing || signal
        ? { expectedMissing: expectedMissing || undefined, signal }
        : undefined,
    );
  }

  /**
   * Shared read pipeline for module reads and optional reads.
   *
   * `optional` marks a read whose target is a configured project file that may
   * legitimately be absent (a global stylesheet, say) rather than a module the
   * resolver expects to exist. Such a read is exact: it skips extension
   * resolution, the framework-module guard, and published extension fallback,
   * and it declares its 404 expected. Every cache layer, the fresh negative
   * miss, and the in-flight dedupe still apply -- those are what keep an
   * absent optional file from becoming one authenticated API call per render.
   */
  private async fetchContent(
    normalizedPath: string,
    { optional = false, signal }: ReadSignalOptions & { optional?: boolean } = {},
  ): Promise<string> {
    // Framework paths should NEVER be fetched from API - they must be read from local filesystem.
    // If we reach here for a framework path, the module server's local resolution failed.
    //
    // Optional reads are exempt: they carry a project-relative path the
    // project's own config chose, and that path is allowed to sit under a
    // directory this guard reserves for framework modules (`src/lib/app.css`
    // collides with the framework's `src/lib/`). Rejecting it would surface as
    // an optional miss and silently drop the file from the render.
    if (!optional) assertProjectSourcePath(normalizedPath);

    const ctx = this.contextProvider?.getContentContext() ?? null;
    const requestBranch = this.syncRequestBranchScope();
    const authorityCacheVariant = getRequestAuthorityCacheVariant();
    const cacheVariant = [
      optional ? "optional-exact" : undefined,
      authorityCacheVariant,
    ].filter((part): part is string => part !== undefined).join(":") || undefined;
    const {
      apiPath,
      cacheKeyPrefix,
      scopedCacheKeyPrefix,
      cacheKey,
      isProduction,
      hasKnownExtension: hasKnownExt,
      isPreviewMode,
      isPublished,
      releaseId: currentReleaseId,
      isPrefixInvalidated,
      skipPersistentCaches,
      effectiveContentContext,
    } = buildReadFetchState({
      normalizedPath,
      contentContext: ctx,
      contextProvider: this.contextProvider,
      getOriginalApiPath: this.getOriginalApiPath,
      requestBranch,
      cacheVariant,
    });
    const fileListCacheKey = effectiveContentContext
      ? scopeFileListCacheKeyToRequestAuthority(buildFileListCacheKey(effectiveContentContext))
      : undefined;

    logger.debug("fetchContent context", {
      path: normalizedPath,
      hasContextProvider: !!this.contextProvider,
      hasContext: !!ctx,
      sourceType: ctx?.sourceType,
      projectSlug: ctx?.projectSlug,
      branch: ctx?.branch,
      releaseId: ctx?.releaseId,
      cacheKeyPrefix,
      isProduction,
    });

    const requestCached = this.getRequestScopedHit(normalizedPath, cacheKey, ctx);
    if (requestCached !== null) return requestCached;

    // A release's files never change, so its indexed file list answers from
    // memory what the persistent cache, a remote round trip, would answer: the
    // content of a file it holds inline, and the absence of a name it cannot
    // satisfy.
    //
    // Content served this way skips the backend's authorization, so it obeys
    // the immutable L1 TTL (`cache/immutable-l1.ts`): a file is answered only
    // inside that lifetime of the last persistent cache read that reached the
    // backend for this request authority and returned the same content. Keys
    // the L1 admits are left to the L1: a hit on them may itself be an L1
    // answer, which confirms nothing.
    //
    // The cache can hold content under a name the list lacks, because a read
    // that fell back to a sibling extension stores what it found under the
    // name that was asked for. So a name counts as absent only when every
    // name such a fallback could have served it from is absent too: the
    // extension candidates of a name without a source extension, and the
    // sibling extensions of a name with one.
    const releaseListAnswers = Boolean(
      isProduction && isPublished && currentReleaseId && !skipPersistentCaches &&
        apiPath === normalizedPath,
    );
    const indexContentMaxAgeMs = releaseListAnswers && !isImmutableReleaseFileCacheKey(cacheKey)
      ? this.cache.getImmutableL1Ttl()
      : 0;
    if (releaseListAnswers) {
      const indexed = this.fileListIndex.getKnownContent(
        normalizedPath,
        indexContentMaxAgeMs,
        fileListCacheKey,
        effectiveContentContext,
      );
      if (
        indexed !== undefined &&
        !isReadPathInvalidated(this.contextProvider, effectiveContentContext, normalizedPath)
      ) {
        logContentMetric("FILE_LIST_HIT", {
          path: normalizedPath,
          mode: effectiveContentContext?.sourceType ?? "unknown",
          cacheKey,
          isPreviewMode,
        });
        setRequestScopedFile(cacheKey, indexed);
        return indexed;
      }

      const candidates = [normalizedPath];
      if (!optional) {
        const split = hasKnownExt && !requiresExactPublishedPath(apiPath)
          ? splitKnownFileExtension(apiPath)
          : null;
        if (split) {
          candidates.push(...buildExtensionCandidatePaths(split.basePath));
        } else if (!hasKnownExt) {
          candidates.push(...buildExtensionCandidatePaths(normalizedPath));
        }
      }
      const knownMissing = candidates.every((candidate) =>
        this.fileListIndex.isKnownMissing(candidate, fileListCacheKey, effectiveContentContext)
      );
      if (knownMissing) throw createNotFoundLikeError(normalizedPath);
    }

    // This request's own optimistic write can answer the read below without
    // the backend: one already made, one that lands while the read is in
    // flight, or a read that started before now. None of them confirms
    // anything, which is the rule the immutable L1 applies at admission.
    const requestCache = getRequestCacheContext();
    const requestMutationVersion = requestCache?.mutationVersions.get(cacheKey);
    const requestHoldsKey = (requestCache?.cache.has(cacheKey) ?? false) ||
      (requestCache?.pending.has(cacheKey) ?? false);
    const persistentReadStartedAt = this.fileListIndex.elapsedNow();
    const persistentCached = await this.getProductionPersistentCacheHit(
      normalizedPath,
      cacheKeyPrefix,
      cacheKey,
      isProduction,
      skipPersistentCaches,
      currentReleaseId,
      isPrefixInvalidated,
      ctx,
    );
    if (persistentCached !== null) {
      // This return skips the file list read below, the only place the index
      // is built. Without a renewal every later read comes back here.
      if (releaseListAnswers) {
        const answeredByBackend = !requestHoldsKey &&
          requestCache?.mutationVersions.get(cacheKey) === requestMutationVersion;
        if (indexContentMaxAgeMs > 0 && answeredByBackend) {
          this.fileListIndex.confirmContent(
            normalizedPath,
            persistentCached,
            persistentReadStartedAt,
            fileListCacheKey,
          );
        }
        this.renewFileListIndex(fileListCacheKey, effectiveContentContext);
      }
      return persistentCached;
    }

    const fileListMatch = await this.getFileListCacheHit(
      normalizedPath,
      cacheKeyPrefix,
      cacheKey,
      isProduction,
      skipPersistentCaches,
      isPreviewMode,
      effectiveContentContext,
      fileListCacheKey,
    );
    if (fileListMatch.status === "hit" && fileListMatch.content !== undefined) {
      return fileListMatch.content;
    }
    if (fileListMatch.status === "present_without_content") {
      return this.setupInFlightFetch(
        normalizedPath,
        apiPath,
        cacheKey,
        isPublished,
        isProduction,
        isPreviewMode,
        effectiveContentContext,
        "indexed_without_content",
        optional,
        signal,
      );
    }

    // Extension resolution is for module specifiers written without one
    // ("components/Button" -> "components/Button.tsx"). An optional read names
    // a complete filename, but one whose extension this pipeline does not
    // recognise as a source extension, so `hasKnownExt` is false for every
    // "globals.css". Running resolution on it would search "globals.css.*" and
    // hand back the best-ranked sibling -- a "globals.css.map" would be
    // injected as the stylesheet, ahead of the real file. Optional reads stay
    // on the exact path.
    if (!hasKnownExt && !optional) {
      if (!skipPersistentCaches) {
        const resolvedFromFileList = await this.tryResolveExtensionlessPathFromFileList(
          normalizedPath,
          scopedCacheKeyPrefix,
          cacheKey,
          isProduction,
          effectiveContentContext,
          isPreviewMode,
          fileListCacheKey,
        );
        if (
          resolvedFromFileList.status === "hit" &&
          resolvedFromFileList.content !== undefined
        ) {
          return resolvedFromFileList.content;
        }

        if (
          resolvedFromFileList.status === "present_without_content" &&
          resolvedFromFileList.path
        ) {
          const resolvedCacheKey = getResolvedCacheKey(
            scopedCacheKeyPrefix,
            resolvedFromFileList.path,
          );
          const resolvedApiPath = this.getOriginalApiPath?.(resolvedFromFileList.path) ??
            resolvedFromFileList.path;
          const fetchedResolved = await this.setupInFlightFetch(
            resolvedFromFileList.path,
            resolvedApiPath,
            resolvedCacheKey,
            isPublished,
            isProduction,
            isPreviewMode,
            effectiveContentContext,
            "indexed_without_content",
            false,
            signal,
          );

          this.cacheResolvedContent(
            cacheKey,
            resolvedCacheKey,
            fetchedResolved,
            isProduction && !skipPersistentCaches,
          );

          return fetchedResolved;
        }

        if (
          fileListMatch.status === "missing" &&
          fileListMatch.fresh &&
          resolvedFromFileList.status === "missing" &&
          resolvedFromFileList.fresh
        ) {
          throw createNotFoundLikeError(normalizedPath);
        }
      }

      const resolved = await this.tryResolveExtensionlessPath(
        apiPath,
        scopedCacheKeyPrefix,
        cacheKey,
        isProduction,
        skipPersistentCaches ||
          isReadPathInvalidated(this.contextProvider, effectiveContentContext, normalizedPath),
        effectiveContentContext,
        signal,
      );
      if (resolved !== null) return resolved;
    }

    if (fileListMatch.status === "missing" && fileListMatch.fresh) {
      throw createNotFoundLikeError(normalizedPath);
    }

    return this.setupInFlightFetch(
      normalizedPath,
      apiPath,
      cacheKey,
      isPublished,
      isProduction,
      isPreviewMode,
      effectiveContentContext,
      skipPersistentCaches
        ? "invalidation"
        : fileListMatch.status === "missing" && fileListMatch.fresh
        ? "not_in_filelist"
        : "no_filelist_cache",
      optional,
      signal,
    );
  }

  private async fetchPublishedContent(
    normalizedPath: string,
    apiPath: string,
    cacheKey: string,
    releaseId: string | null,
    environmentName: string | null,
    shouldCache: boolean | (() => boolean),
    expectedMissing = false,
    signal?: AbortSignal,
  ): Promise<string> {
    logger.debug("Fetching published content", {
      path: normalizedPath,
      apiPath,
      cacheKey,
      environmentName: environmentName ?? undefined,
    });

    try {
      const content = await this.fetchPublishedVariant(
        apiPath,
        releaseId,
        environmentName,
        expectedMissing,
        signal,
      );

      logger.debug("Fetched published content", {
        path: normalizedPath,
        contentLength: content.length,
        releaseId,
      });

      return this.storeFetchedContent(cacheKey, content, shouldCache);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const is404Error = isNotFoundLikeError(error);

      if (!is404Error) {
        logger.error("Failed to fetch published content", {
          path: normalizedPath,
          apiPath,
          releaseId,
          error: errorMessage,
        });
        throw error;
      }

      // An optional read is exact for the same reason it skips extension
      // resolution on the way in: the caller asked for one named file, and a
      // differently-suffixed sibling is not that file.
      if (expectedMissing || requiresExactPublishedPath(apiPath)) {
        throw createNotFoundLikeError(normalizedPath);
      }

      const fallbackContent = await this.tryFallbackExtensions(
        apiPath,
        cacheKey,
        shouldCache,
        releaseId,
        environmentName,
        signal,
      );
      if (fallbackContent !== null) return fallbackContent;

      logger.debug("File not found (expected for optional files)", {
        path: normalizedPath,
        apiPath,
      });
      throw error;
    }
  }

  private async tryFallbackExtensions(
    apiPath: string,
    cacheKey: string,
    shouldCache: boolean | (() => boolean),
    releaseId: string | null,
    environmentName?: string | null,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const pathParts = splitKnownFileExtension(apiPath);
    if (!pathParts) return null;

    const { originalExtension: originalExt, basePath } = pathParts;

    logger.debug("Searching for file with pattern", {
      originalPath: apiPath,
      pattern: `${basePath}.*`,
    });

    try {
      const result = await this.client.resolveFileWithExtension(
        basePath,
        [...EXTENSION_PRIORITY],
        undefined,
        { signal },
      );
      if (!result) return null;

      logger.debug("Pattern search found file", {
        originalPath: apiPath,
        foundPath: result.path,
        contentLength: result.content.length,
      });

      return this.storeFetchedContent(cacheKey, result.content, shouldCache);
    } catch (error) {
      throwIfAborted(signal);
      logger.debug("Pattern search failed, trying sequential fallback", {
        originalPath: apiPath,
        error: error instanceof Error ? error.message : String(error),
      });

      return this.tryFallbackExtensionsSequential(
        apiPath,
        originalExt,
        basePath,
        cacheKey,
        shouldCache,
        releaseId,
        environmentName,
        signal,
      );
    }
  }

  private async tryFallbackExtensionsSequential(
    apiPath: string,
    originalExt: string,
    basePath: string,
    cacheKey: string,
    shouldCache: boolean | (() => boolean),
    releaseId: string | null,
    environmentName?: string | null,
    signal?: AbortSignal,
  ): Promise<string | null> {
    // Start all extension fetches in parallel, but resolve in priority order.
    // This gives us parallel network initiation (no sequential round trips)
    // AND returns as soon as the highest-priority extension succeeds —
    // without waiting for slow lower-priority extensions to settle.
    const candidates = EXTENSION_PRIORITY.filter((ext) => ext !== originalExt);
    const startTime = performance.now();

    const promises = candidates.map(async (ext) => {
      const content = await this.fetchPublishedVariant(
        basePath + ext,
        releaseId,
        environmentName,
        false,
        signal,
      );
      return { ext, content };
    });

    // Mark all promises as handled to prevent unhandled rejection errors
    // when we return early after a high-priority success (skipping lower-priority promises).
    for (const p of promises) {
      p.catch((err) => {
        logger.debug("Fallback attempt failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    // Await in priority order: return as soon as highest-priority succeeds
    for (const promise of promises) {
      try {
        const { ext, content } = await promise;
        const fallbackPath = basePath + ext;
        const durationMs = Math.round(performance.now() - startTime);

        logger.debug("Parallel fallback succeeded", {
          originalPath: apiPath,
          fallbackPath,
          contentLength: content.length,
          durationMs,
          candidateCount: candidates.length,
        });

        return this.storeFetchedContent(cacheKey, content, shouldCache);
      } catch (error) {
        if (signal?.aborted) throw error;
        /* expected: this extension variant does not exist, try next priority */
        continue;
      }
    }

    return null;
  }

  private async fetchDraftContent(
    normalizedPath: string,
    apiPath: string,
    cacheKey: string,
    shouldCache: boolean | (() => boolean),
    expectedMissing = false,
    branch = "main",
    signal?: AbortSignal,
  ): Promise<string> {
    logger.debug("API_FETCH_START - fetching draft from API", {
      path: normalizedPath,
      apiPath,
      cacheKey,
    });

    const content = await this.client.getFileContent(
      apiPath,
      expectedMissing || signal
        ? { expectedMissing: expectedMissing || undefined, signal }
        : undefined,
      { type: "branch", name: branch ?? "main" },
    );

    logger.debug("API_FETCH_DONE - got content from API", {
      path: normalizedPath,
      contentLength: content.length,
      willCache: typeof shouldCache === "function" ? shouldCache() : shouldCache,
    });

    return this.storeFetchedContent(cacheKey, content, shouldCache);
  }
}
