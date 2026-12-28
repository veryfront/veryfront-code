import {
  drainSharedInitialization,
  isSharedInitializationAborted,
  joinSharedInitialization,
  onSharedInitializationSettled,
  type SharedInitialization,
  startSharedInitialization,
} from "#veryfront/platform/adapters/shared-initialization.ts";
import {
  resolveRequestSignal,
  runWithAmbientAbortSignal,
} from "#veryfront/platform/adapters/veryfront-api-client/ambient-abort.ts";
import { logger as baseLogger } from "#veryfront/utils";
import { isFrameworkSourcePath } from "#veryfront/utils/path-utils.ts";
import { isNameWithExtension } from "#veryfront/platform/adapters/veryfront-api-client/literal-name.ts";
import type { FileInfo, ResolveFileOptions } from "../../base.ts";
import type { ProjectFile } from "../../veryfront-api-client/index.ts";
import { VeryfrontOperationsBase } from "./base-operations.ts";
import { createError, FILE_NOT_FOUND, fromError, toError, VeryfrontError } from "#veryfront/errors";
import { buildStatCacheKeyPrefix } from "./cache-keys.ts";
import { STAT_OPERATION_EXTENSION_PRIORITY as EXTENSION_PRIORITY } from "./extension-priority.ts";
import {
  collectParentDirectories,
  normalizeIndexedFilePath,
  resolveByExtensionPriority,
  resolveIndexByExtensionPriority,
  sortPathsByExtensionPriority,
  stripKnownExtension,
} from "./stat-operations-helpers.ts";
import { ApiSearchCircuitBreaker } from "./api-search-circuit-breaker.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { loadVerifiedProjectFiles, type VerifiedProjectFiles } from "./file-list-access.ts";
import type { ResolvedContentContext } from "./types.ts";
import { toClientContext } from "./adapter-content-context.ts";
import { scopeFileOperationToRequestAuthority } from "./request-authority.ts";
import { getRequestScopedFile, setRequestScopedFile } from "./request-context.ts";
import {
  containsInvalidatedFile,
  namesInvalidatedFile,
  retryAcrossInvalidations,
} from "./invalidation-state.ts";
import { isCacheKeyPassThroughSafe } from "#veryfront/cache/keys/api-policy.ts";
import { getRequestCacheContext } from "#veryfront/cache/request-cache-batcher.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";

const logger = baseLogger.component("stat-operations");

const NOT_FOUND_SENTINEL = "__NOT_FOUND__";
const ORIGINAL_API_PATH_CACHE_PREFIX = "__vf_original_api_path__:";

/** A cached resolution that a reserved data file may answer. */
const RESERVED_RESOLUTION_KEY = /:resolve:(?:knowledge|evals\/reports)/;
/** Leaves room for the prefix a cache backend puts before the key. */
const BACKEND_PREFIX_MARGIN = "-".repeat(64);

const API_SEARCH_CIRCUIT_BREAKER_THRESHOLD = 5;
const API_SEARCH_CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;

/**
 * How long a built index may keep answering "absent" on its own authority.
 * Every invalidation path clears the index, so this only bounds the damage of
 * a poke that never arrived -- the same safety net FileListIndex applies to
 * the read path.
 */
const INDEX_AUTHORITY_LIMIT_MS = 5 * 60 * 1000;

/**
 * How many credential scopes keep the index their last verified refresh built
 * after another scope replaced the shared index. Scopes are evicted least
 * recently used first, so up to this many scopes taking turns on one adapter
 * each keep a single verified listing per authority window.
 */
const MAX_VERIFIED_SNAPSHOTS = 16;

/**
 * Whether absence authority for this context can be renewed by a forced,
 * verified listing refresh. Branch contexts have no such refresh here: their
 * index is kept current by pokes and by the adapter's branch-miss recovery.
 */
function hasVerifiedListingRefresh(
  contentContext: ResolvedContentContext | null | undefined,
): boolean {
  return !!contentContext && contentContext.sourceType !== "branch";
}

/**
 * Match one resolve search pattern against an index as the API search does:
 * an exact path, or a name followed by `.*` for its extension. Matches are
 * taken newest first, then by extension priority.
 * Returns `undefined` for any other pattern shape.
 */
function matchIndexedSearchPattern(
  fileIndex: Map<string, ProjectFile>,
  pattern: string,
): string | null | undefined {
  const wildcard = pattern.indexOf("*");
  if (wildcard === -1) return fileIndex.has(pattern) ? pattern : null;
  if (wildcard !== pattern.length - 1 || !pattern.endsWith(".*")) return undefined;
  const name = pattern.slice(0, -2);
  const candidates: Array<{ path: string; updatedAt: string }> = [];
  for (const [path, file] of fileIndex) {
    if (isNameWithExtension(path, name)) {
      candidates.push({ path, updatedAt: file.updated_at ?? "" });
    }
  }
  candidates.sort((a, b) =>
    compareStrings(b.updatedAt, a.updatedAt) || compareStrings(a.path, b.path)
  );
  return sortPathsByExtensionPriority(candidates, EXTENSION_PRIORITY)[0]?.path ?? null;
}

/** Whether a cached resolution names the requested file, not one a wildcard matched. */
function isResolutionOf(cached: string, normalizedPath: string): boolean {
  if (cached === NOT_FOUND_SENTINEL || cached === normalizedPath) return true;
  const name = stripKnownExtension(normalizedPath, EXTENSION_PRIORITY);
  return [normalizedPath, name].some((base) =>
    [base, `pages/${base}`, `${base}/index`, `pages/${base}/index`].some((candidate) =>
      isNameWithExtension(cached, candidate)
    )
  );
}

interface StatIndexSnapshot {
  scopeKey: string;
  generation: number;
  fileIndex: Map<string, ProjectFile>;
  directoryIndex: Set<string>;
  pathMapping: Map<string, string>;
  builtAt: number;
}

/** The request scope and index generation a listing fetch was started for. */
export interface IndexAuthority {
  scopeKey: string;
  generation: number;
}

function haveSamePaths(
  previous: Map<string, ProjectFile>,
  next: Map<string, ProjectFile>,
): boolean {
  if (previous.size !== next.size) return false;
  for (const path of next.keys()) {
    if (!previous.has(path)) return false;
  }
  return true;
}

function isFileNotFoundError(error: unknown): boolean {
  if (error instanceof VeryfrontError && error.slug === "file-not-found") {
    return true;
  }

  const veryfrontError = fromError(error);
  return veryfrontError?.type === "file" && veryfrontError.message.startsWith("File not found:");
}

export class StatOperations extends VeryfrontOperationsBase {
  private fileIndex: Map<string, ProjectFile> | null = null;
  private directoryIndex: Set<string> | null = null;
  private buildingIndex: SharedInitialization<StatIndexSnapshot> | null = null;
  private buildingIndexScopeKey: string | null = null;
  private buildingIndexGeneration: number | null = null;
  private buildingIndexFresh = false;
  private indexScopeKey: string | null = null;
  private indexGeneration = 0;
  private indexBuiltAt = 0;
  private refreshFailure: {
    scopeKey: string;
    generation: number;
    error: unknown;
    retryAt: number;
  } | null = null;

  private pathMapping: Map<string, string> = new Map();

  /**
   * The index each scope's latest verified refresh built, keyed by scope. A
   * scope that loses the shared index to another credential rebuilds from
   * this instead of from its older cached listing, which would otherwise
   * restore the pre-refresh file set or force another listing request. It is
   * keyed per credential scope and never answers for another scope.
   */
  private readonly verifiedSnapshots = new Map<string, StatIndexSnapshot>();

  /**
   * Advances when a refresh starts dropping a scope's cached resolutions and
   * again when that drop settles, so a resolution computed against the older
   * listing cannot be written back, and a cached resolution read across a
   * drop is not trusted.
   */
  private resolveEpoch = 0;

  /** Resolution drops whose backend deletion has not settled yet. */
  private resolveDropsInFlight = 0;

  /**
   * Per request: the resolve epoch at which this request last trusted or
   * wrote each resolve key. The request-scoped cache keeps what a request
   * read for its whole lifetime, and a refresh run by another request cannot
   * reach it, so a later hit is trusted only while that epoch is unchanged.
   */
  private readonly requestResolveEpochs = new WeakMap<object, Map<string, number>>();

  private resolveEpochsForRequest(): Map<string, number> | undefined {
    const requestCache = getRequestCacheContext();
    if (!requestCache) return undefined;
    let epochs = this.requestResolveEpochs.get(requestCache);
    if (!epochs) {
      epochs = new Map();
      this.requestResolveEpochs.set(requestCache, epochs);
    }
    return epochs;
  }

  /**
   * Whether a cached resolution read between `epochBefore` and now can be
   * answered from. A read that overlapped a drop may have returned the value
   * the drop was removing, and a value this request already held from an
   * earlier epoch predates the latest drop. Either is refused, and stays
   * refused for this request until a current resolution replaces it.
   */
  private trustCachedResolution(cacheKey: string, epochBefore: number): boolean {
    const epochs = this.resolveEpochsForRequest();
    const current = epochBefore === this.resolveEpoch && this.resolveDropsInFlight === 0;
    const heldEpoch = epochs?.get(cacheKey);
    if (!current || (heldEpoch !== undefined && heldEpoch !== this.resolveEpoch)) {
      epochs?.set(cacheKey, -1);
      return false;
    }
    epochs?.set(cacheKey, this.resolveEpoch);
    return true;
  }

  private readonly apiSearchCircuitBreaker = new ApiSearchCircuitBreaker({
    threshold: API_SEARCH_CIRCUIT_BREAKER_THRESHOLD,
    cooldownMs: API_SEARCH_CIRCUIT_BREAKER_COOLDOWN_MS,
  });

  private cacheResolutionIfCurrent(
    cacheKey: string,
    value: string,
    generation: number,
    scopeKey: string,
    resolveEpoch: number,
  ): void {
    // Deletion patterns cannot reach a key the shared cache has to rewrite, so
    // an answer that a data poke must delete is not stored under one.
    if (
      RESERVED_RESOLUTION_KEY.test(cacheKey) &&
      !isCacheKeyPassThroughSafe(`${cacheKey}${BACKEND_PREFIX_MARGIN}`)
    ) return;
    const currentScopeKey = scopeFileOperationToRequestAuthority(
      buildStatCacheKeyPrefix(this.contextProvider?.getContentContext()),
    );
    const scopeInvalidated = this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ??
      false;
    if (
      generation === this.indexGeneration && resolveEpoch === this.resolveEpoch &&
      this.resolveDropsInFlight === 0 && currentScopeKey === scopeKey && !scopeInvalidated
    ) {
      this.cache.set(cacheKey, value);
      this.resolveEpochsForRequest()?.set(cacheKey, resolveEpoch);
    }
  }

  stat(path: string): Promise<FileInfo> {
    return withSpan("fs.veryfront.stat", () => this.statWithoutSpan(path), { "fs.path": path });
  }

  private async statWithoutSpan(path: string): Promise<FileInfo> {
    const normalizedPath = this.normalizer.normalize(path);
    const ctx = this.contextProvider?.getContentContext();
    return await retryAcrossInvalidations(
      () =>
        this.contextProvider?.getPathInvalidationGeneration?.(
          ctx,
          (invalidated) =>
            invalidated === normalizedPath ||
            containsInvalidatedFile([invalidated], normalizedPath),
        ) ?? 0,
      () => this.statOnce(path, normalizedPath, ctx),
    );
  }

  private async statOnce(
    path: string,
    normalizedPath: string,
    ctx: ResolvedContentContext | null | undefined,
  ): Promise<FileInfo> {
    const cacheKey = `${buildStatCacheKeyPrefix(ctx)}:${normalizedPath}`;

    logger.debug("stat called", { path, normalizedPath, cacheKey });

    const scopeKey = scopeFileOperationToRequestAuthority(buildStatCacheKeyPrefix(ctx));
    // Folders are inferred from files, so a write can also add or remove any
    // folder above the file it names.
    const isPathInvalidated = () => {
      const invalidatedPaths = this.contextProvider?.getInvalidatedPaths?.(ctx) ?? [];
      return invalidatedPaths.includes(normalizedPath) ||
        containsInvalidatedFile(invalidatedPaths, normalizedPath);
    };
    const unshared = isPathInvalidated();
    let snapshot = unshared
      ? await this.buildUnsharedIndex(ctx, scopeKey)
      : await this.ensureIndexBuilt(ctx);
    // The write may have arrived while the index was awaited.
    if (!unshared && isPathInvalidated()) {
      snapshot = await this.buildUnsharedIndex(ctx, scopeKey);
    }
    if (
      hasVerifiedListingRefresh(ctx) &&
      !snapshot.fileIndex.has(normalizedPath) && !snapshot.directoryIndex.has(normalizedPath) &&
      !this.isSnapshotAuthoritative(snapshot, ctx) &&
      !isFrameworkSourcePath(normalizedPath)
    ) {
      // Only a complete, verified listing can renew published absence authority.
      // Keep that scoped snapshot, even if another request replaces the index.
      snapshot = await this.ensureIndexBuilt(ctx, 1, true);
    }

    const fileIdx = snapshot.fileIndex;
    const dirIdx = snapshot.directoryIndex;

    if (!fileIdx || !dirIdx) {
      logger.debug("stat - no index available", { normalizedPath });
      throw toError(
        createError({
          type: "file",
          message: `Index not available for: ${normalizedPath}`,
        }),
      );
    }

    const file = fileIdx.get(normalizedPath);
    if (file) {
      logger.debug("stat found file", { normalizedPath });
      return {
        size: file.size,
        mtime: new Date(file.updated_at),
        isDirectory: false,
        isFile: true,
        isSymlink: false,
      };
    }

    if (dirIdx.has(normalizedPath)) {
      logger.debug("stat found directory", { normalizedPath });
      return {
        size: 0,
        mtime: new Date(),
        isDirectory: true,
        isFile: false,
        isSymlink: false,
      };
    }

    const searchContext = () => ctx ? toClientContext(ctx) : undefined;
    const reportSearchFailure = (error: unknown) => {
      const result = this.apiSearchCircuitBreaker.recordFailure();
      if (result.tripped) {
        logger.warn("stat API search circuit breaker tripped", {
          failures: result.failures,
        });
      }
      logger.debug("stat API search failed", {
        normalizedPath,
        error: error instanceof Error ? error.message : String(error),
      });
    };

    // File not in index - try API pattern search as fallback for project files
    // Skip for framework paths (node_modules, _veryfront, etc.) and whenever
    // the index is the authoritative listing for this snapshot: it has already
    // answered, and asking again costs one file-listing request per probe.
    if (
      !this.isSnapshotAuthoritative(snapshot, ctx) && !isFrameworkSourcePath(normalizedPath)
    ) {
      if (!this.apiSearchCircuitBreaker.canSearch()) {
        throw new Error("Project source lookup is temporarily unavailable");
      }
      const hasKnownExt = EXTENSION_PRIORITY.some((ext) => normalizedPath.endsWith(ext));
      logger.debug("stat file not in index, trying API search", {
        normalizedPath,
        indexSize: fileIdx.size,
      });

      try {
        // Search for the exact file path
        const matches = await this.client.searchFiles(
          normalizedPath,
          searchContext(),
        );
        const exactMatch = matches.find((m) => m.path === normalizedPath);
        const children = !exactMatch && !hasKnownExt
          ? await this.client.searchFiles(`${normalizedPath}/*`, searchContext())
          : [];
        this.apiSearchCircuitBreaker.recordSuccess();

        if (children.some((m) => m.path.startsWith(`${normalizedPath}/`))) {
          dirIdx.add(normalizedPath);
          return {
            size: 0,
            mtime: new Date(),
            isDirectory: true,
            isFile: false,
            isSymlink: false,
          };
        }
        if (exactMatch) {
          logger.debug("stat found via API search", { normalizedPath });
          // Add to index for future lookups
          fileIdx.set(normalizedPath, {
            id: exactMatch.id,
            version_id: undefined,
            path: normalizedPath,
            content: undefined,
            type: "file",
            size: 0,
            updated_at: new Date().toISOString(),
          });
          return {
            size: 0,
            mtime: new Date(),
            isDirectory: false,
            isFile: true,
            isSymlink: false,
          };
        }
      } catch (error) {
        resolveRequestSignal(undefined)?.throwIfAborted();
        reportSearchFailure(error);
        // A failed search is not an authoritative not-found answer, including
        // when its transport error has a not-found cause.
        throw new Error("Project source lookup is temporarily unavailable");
      }
    }

    logger.debug("stat file not found (not in index)", {
      normalizedPath,
      indexSize: fileIdx.size,
    });
    throw FILE_NOT_FOUND.create({
      detail: `File not found: ${normalizedPath}`,
      context: { path: normalizedPath },
    });
  }

  private async ensureIndexBuilt(
    contentContext: ResolvedContentContext | null | undefined,
    rebuildsLeft = 1,
    forceRefresh = false,
  ): Promise<StatIndexSnapshot> {
    const signal = resolveRequestSignal(undefined);
    signal?.throwIfAborted();
    const scopeKey = scopeFileOperationToRequestAuthority(buildStatCacheKeyPrefix(contentContext));
    if (this.buildingIndex && isSharedInitializationAborted(this.buildingIndex)) {
      await drainSharedInitialization(this.buildingIndex, signal);
      return await this.ensureIndexBuilt(contentContext, rebuildsLeft, forceRefresh);
    }
    if (
      forceRefresh && this.refreshFailure?.scopeKey === scopeKey &&
      this.refreshFailure.generation === this.indexGeneration &&
      Date.now() < this.refreshFailure.retryAt
    ) {
      throw this.refreshFailure.error;
    }
    const isScopeInvalidated = () =>
      this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ?? false;
    if (
      this.fileIndex && this.directoryIndex && this.indexScopeKey === scopeKey &&
      !isScopeInvalidated() &&
      (!forceRefresh || Date.now() - this.indexBuiltAt < INDEX_AUTHORITY_LIMIT_MS)
    ) {
      logger.debug("ensureIndexBuilt - index already built");
      return {
        scopeKey,
        generation: this.indexGeneration,
        fileIndex: this.fileIndex,
        directoryIndex: this.directoryIndex,
        pathMapping: this.pathMapping,
        builtAt: this.indexBuiltAt,
      };
    }

    if (this.buildingIndex !== null) {
      logger.debug("ensureIndexBuilt - waiting for concurrent build");
      const waitStart = performance.now();
      const building = this.buildingIndex;
      const buildingScopeKey = this.buildingIndexScopeKey;
      const buildingGeneration = this.buildingIndexGeneration;
      const buildingFresh = this.buildingIndexFresh;
      let snapshot: StatIndexSnapshot;
      try {
        snapshot = await joinSharedInitialization(building, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (buildingScopeKey !== scopeKey || buildingGeneration !== this.indexGeneration) {
          return await this.ensureIndexBuilt(contentContext, rebuildsLeft, forceRefresh);
        }
        throw error;
      }
      logger.debug("ensureIndexBuilt - concurrent build done", {
        waitMs: Math.round(performance.now() - waitStart),
      });
      if (
        buildingScopeKey === scopeKey && buildingGeneration === this.indexGeneration &&
        (!forceRefresh || buildingFresh)
      ) {
        return snapshot;
      }
      return await this.ensureIndexBuilt(contentContext, rebuildsLeft, forceRefresh);
    }

    const verified = this.takeVerifiedSnapshot(scopeKey);
    if (verified) {
      logger.debug("ensureIndexBuilt - reusing this scope's verified refresh", { scopeKey });
      return verified;
    }

    const generation = this.indexGeneration;
    const building = startSharedInitialization((sharedSignal) =>
      runWithAmbientAbortSignal(sharedSignal, async () => {
        try {
          const snapshot = await this.buildIndex(
            generation,
            contentContext,
            scopeKey,
            forceRefresh,
          );
          if (
            forceRefresh && this.refreshFailure?.scopeKey === scopeKey &&
            this.refreshFailure.generation === generation
          ) {
            this.refreshFailure = null;
          }
          return snapshot;
        } catch (error) {
          if (forceRefresh && generation === this.indexGeneration && !sharedSignal.aborted) {
            this.refreshFailure = {
              scopeKey,
              generation,
              error,
              retryAt: Date.now() + API_SEARCH_CIRCUIT_BREAKER_COOLDOWN_MS,
            };
          }
          throw error;
        }
      })
    );
    this.buildingIndex = building;
    this.buildingIndexScopeKey = scopeKey;
    this.buildingIndexGeneration = generation;
    this.buildingIndexFresh = forceRefresh;
    onSharedInitializationSettled(building, () => {
      if (this.buildingIndex === building) {
        this.buildingIndex = null;
        this.buildingIndexScopeKey = null;
        this.buildingIndexGeneration = null;
        this.buildingIndexFresh = false;
      }
    });
    const snapshot = await joinSharedInitialization(building, signal);

    // A warmup that publishes the very listing this build asked for bumps the
    // index generation while the fetch is open, so `buildIndex` discards its
    // result instead of retaining it. Returning that orphan leaves
    // `isIndexAuthoritative()` false, and every later miss then pays an API
    // probe the listing could have answered. Rebuild once from the settled
    // snapshot; the listing is cached by then, so the retry costs no request.
    if (rebuildsLeft > 0 && this.indexScopeKey !== scopeKey && !isScopeInvalidated()) {
      logger.debug("ensureIndexBuilt - build superseded, rebuilding", { scopeKey });
      return await this.ensureIndexBuilt(contentContext, rebuildsLeft - 1, forceRefresh);
    }

    return snapshot;
  }

  private indexFiles(allFiles: readonly ProjectFile[]): {
    fileIdx: Map<string, ProjectFile>;
    dirIdx: Set<string>;
    pathMap: Map<string, string>;
  } {
    const fileIdx = new Map<string, ProjectFile>();
    const dirIdx = new Set<string>();
    const pathMap = new Map<string, string>();

    for (const file of allFiles) {
      const { normalizedPath, originalPath } = normalizeIndexedFilePath(file);
      if (originalPath) {
        pathMap.set(normalizedPath, originalPath);
        logger.debug("Normalized trailing slash path", {
          original: originalPath,
          normalized: normalizedPath,
        });
      }

      fileIdx.set(normalizedPath, file);

      for (const dir of collectParentDirectories(normalizedPath)) {
        dirIdx.add(dir);
      }
    }
    return { fileIdx, dirIdx, pathMap };
  }

  /**
   * Index the API's current listing for one lookup whose file is being
   * invalidated. Other lookups keep the shared index, and share nothing here.
   */
  private async buildUnsharedIndex(
    contentContext: ResolvedContentContext | null | undefined,
    scopeKey: string,
  ): Promise<StatIndexSnapshot> {
    const generation = this.indexGeneration;
    const { files, verifiedAt } = await this.getAllFilesRaw(contentContext, false, true);
    const { fileIdx, dirIdx, pathMap } = this.indexFiles(files);
    return {
      scopeKey,
      generation,
      fileIndex: fileIdx,
      directoryIndex: dirIdx,
      pathMapping: pathMap,
      builtAt: verifiedAt,
    };
  }

  private async buildIndex(
    generation: number,
    contentContext: ResolvedContentContext | null | undefined,
    scopeKey: string,
    forceRefresh: boolean,
  ): Promise<StatIndexSnapshot> {
    const buildStart = performance.now();
    logger.debug("buildIndex START");

    const fetchStart = performance.now();
    const { files: allFiles, verifiedAt } = await this.getAllFilesRaw(
      contentContext,
      forceRefresh,
    );
    const fetchMs = Math.round(performance.now() - fetchStart);
    logger.debug("buildIndex - getAllFilesRaw done", {
      fetchMs,
      fileCount: allFiles.length,
    });

    const indexStart = performance.now();
    const { fileIdx, dirIdx, pathMap } = this.indexFiles(allFiles);

    // Absence authority runs from when the API last confirmed this listing,
    // not from when this index was assembled. A listing served from a cache
    // keeps its original time, and one whose time is unknown starts expired,
    // so a rebuild can never open a new window without a verified fetch.
    // That needs a verified refresh to renew the window; a branch context has
    // none, so its index keeps answering from when it was built, bounded by
    // pokes and branch-miss recovery as before.
    const builtAt = hasVerifiedListingRefresh(contentContext) ? verifiedAt : Date.now();
    const snapshot: StatIndexSnapshot = {
      scopeKey,
      generation,
      fileIndex: fileIdx,
      directoryIndex: dirIdx,
      pathMapping: pathMap,
      builtAt,
    };

    if (forceRefresh) {
      const previous = this.findPreviousIndex(scopeKey, generation);
      if (!previous || !haveSamePaths(previous, fileIdx)) {
        // Cached `resolve` answers were derived from the older listing; a
        // not-found among them would keep hiding a file this refresh found.
        // Unknown previous contents count as changed.
        await this.dropCachedResolutions(() =>
          this.cache.deleteByPrefixAsync(`${scopeKey}:resolve:`)
        );
      }
    }

    const currentScopeKey = scopeFileOperationToRequestAuthority(
      buildStatCacheKeyPrefix(this.contextProvider?.getContentContext()),
    );
    const scopeInvalidated = this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ??
      false;
    if (forceRefresh && generation === this.indexGeneration && !scopeInvalidated) {
      this.rememberVerifiedSnapshot(snapshot);
    }
    if (
      generation === this.indexGeneration && currentScopeKey === scopeKey && !scopeInvalidated
    ) {
      this.fileIndex = fileIdx;
      this.directoryIndex = dirIdx;
      this.pathMapping = pathMap;
      this.indexBuiltAt = builtAt;
      this.indexScopeKey = scopeKey;
    }

    const indexMs = Math.round(performance.now() - indexStart);
    const totalMs = Math.round(performance.now() - buildStart);
    logger.debug("Index built", {
      files: fileIdx.size,
      directories: dirIdx.size,
      pathMappings: pathMap.size,
      fetchMs,
      indexMs,
      totalMs,
    });
    return snapshot;
  }

  /** The index this scope answered from before a refresh, if still known. */
  private findPreviousIndex(
    scopeKey: string,
    generation: number,
  ): Map<string, ProjectFile> | undefined {
    if (generation !== this.indexGeneration) return undefined;
    if (this.indexScopeKey === scopeKey && this.fileIndex) return this.fileIndex;
    const verified = this.verifiedSnapshots.get(scopeKey);
    return verified?.generation === generation ? verified.fileIndex : undefined;
  }

  private rememberVerifiedSnapshot(snapshot: StatIndexSnapshot): void {
    this.verifiedSnapshots.delete(snapshot.scopeKey);
    this.verifiedSnapshots.set(snapshot.scopeKey, snapshot);
    while (this.verifiedSnapshots.size > MAX_VERIFIED_SNAPSHOTS) {
      const oldest = this.verifiedSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this.verifiedSnapshots.delete(oldest);
    }
  }

  /**
   * This scope's verified refresh, while it still holds absence authority for
   * the current generation. It is installed as the shared index when the
   * request is still in that scope, exactly as a fresh build would be.
   */
  private takeVerifiedSnapshot(scopeKey: string): StatIndexSnapshot | undefined {
    const snapshot = this.verifiedSnapshots.get(scopeKey);
    if (!snapshot) return undefined;
    const scopeInvalidated = this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ??
      false;
    if (
      snapshot.generation !== this.indexGeneration || scopeInvalidated ||
      Date.now() - snapshot.builtAt >= INDEX_AUTHORITY_LIMIT_MS
    ) {
      this.verifiedSnapshots.delete(scopeKey);
      return undefined;
    }
    // Mark it most recently used, so scopes that take turns keep their own.
    this.verifiedSnapshots.delete(scopeKey);
    this.verifiedSnapshots.set(scopeKey, snapshot);
    const currentScopeKey = scopeFileOperationToRequestAuthority(
      buildStatCacheKeyPrefix(this.contextProvider?.getContentContext()),
    );
    if (currentScopeKey === scopeKey) {
      this.fileIndex = snapshot.fileIndex;
      this.directoryIndex = snapshot.directoryIndex;
      this.pathMapping = snapshot.pathMapping;
      this.indexBuiltAt = snapshot.builtAt;
      this.indexScopeKey = scopeKey;
    }
    return snapshot;
  }

  /**
   * Run a deletion of cached `resolve` answers. The resolve epoch advances
   * before it starts and again once it settles, and no resolution is trusted
   * or written back while it is in flight, so neither a value read across the
   * deletion nor one a request already held from before it can answer later.
   */
  async dropCachedResolutions<T>(drop: () => Promise<T>): Promise<T> {
    this.resolveEpoch += 1;
    this.resolveDropsInFlight += 1;
    try {
      return await drop();
    } finally {
      this.resolveDropsInFlight -= 1;
      this.resolveEpoch += 1;
    }
  }

  /**
   * The index authority a caller is about to verify: the current request's
   * scope and the index generation. Captured before a listing is fetched and
   * passed to `renewIndexAuthority`, so the renewal applies only to the index
   * that listing was fetched for.
   */
  captureIndexAuthority(): IndexAuthority {
    return {
      scopeKey: scopeFileOperationToRequestAuthority(
        buildStatCacheKeyPrefix(this.contextProvider?.getContentContext()),
      ),
      generation: this.indexGeneration,
    };
  }

  clearIndex(): void {
    this.refreshFailure = null;
    this.verifiedSnapshots.clear();
    // Every cached resolution was derived from the index being dropped. A
    // request that already holds one in its request-scoped cache cannot be
    // reached by the caller's cache deletions, so stop trusting it here.
    this.resolveEpoch += 1;
    this.indexGeneration += 1;
    this.fileIndex = null;
    this.directoryIndex = null;
    this.pathMapping.clear();
    this.indexBuiltAt = 0;
    this.indexScopeKey = null;
  }

  /**
   * Restart the authority window for the index already in memory, after the
   * API has confirmed the listing it was built from is still current.
   *
   * `INDEX_AUTHORITY_LIMIT_MS` bounds a poke that never arrived, so crossing
   * it has to cost one re-check -- not one per probe. A refresh that comes
   * back unchanged is exactly that re-check: it just compared this snapshot
   * against the API and found nothing new, which is stronger evidence than
   * the build that opened the window. Without renewing here the index stays
   * expired, and every distinct module probe pays its own refresh forever --
   * the fan-out this gate removes, returning after five minutes.
   *
   * This cannot become "never re-check again": only a completed refresh calls
   * it, so each renewal costs one verified listing fetch and the next window
   * expires on the same timer. An edit is still seen the moment its poke
   * lands, because `clearIndex` drops the index outright.
   *
   * The listing was fetched under one request's authority, captured with
   * `captureIndexAuthority` before the fetch. Only an index still built for
   * that scope and generation is renewed; if another credential replaced or
   * an invalidation dropped it meanwhile, nothing is. The window is dated by
   * when that fetch started, and a renewal never shortens it.
   */
  renewIndexAuthority(authority: IndexAuthority, verifiedAt: number): void {
    if (!this.fileIndex || !this.directoryIndex) return;
    if (
      authority.generation !== this.indexGeneration || authority.scopeKey !== this.indexScopeKey
    ) {
      return;
    }
    if (!Number.isFinite(verifiedAt)) return;
    const renewedAt = Math.min(verifiedAt, Date.now());
    if (renewedAt > this.indexBuiltAt) this.indexBuiltAt = renewedAt;
    // The scope's retained verified snapshot is the same listing when it holds
    // the same index object, so it is renewed with it. Otherwise a credential
    // switch would discard the renewed snapshot as expired and cost this scope
    // another listing.
    const retained = this.verifiedSnapshots.get(authority.scopeKey);
    if (
      retained && retained.fileIndex === this.fileIndex &&
      retained.generation === this.indexGeneration && renewedAt > retained.builtAt
    ) {
      this.verifiedSnapshots.set(authority.scopeKey, { ...retained, builtAt: renewedAt });
    }
  }

  /**
   * Whether the built index is the complete file listing for the snapshot
   * being rendered, and may therefore answer "this path does not exist"
   * without asking the API.
   *
   * The index is built from `loadAllProjectFiles`, the same listing that
   * serves every positive answer this render gives. A path missing from it is
   * missing from the snapshot, so re-asking the API for that exact path can
   * only re-derive the answer the index already holds -- which is what turned
   * one preview render into dozens of file-listing requests.
   *
   * This authority covers exact-path lookups only. `resolveFile`'s pattern
   * search still runs on a miss: it is the documented safety net for a listing
   * that came back incomplete, and it searches spellings the index was never
   * asked about.
   *
   * The authority lasts exactly as long as the index: every invalidation path
   * (`clearMemoryCaches`, snapshot replacement, token or branch change,
   * `dispose`) calls `clearIndex`, so an edit can never be answered from a
   * pre-edit listing.
   */
  isIndexAuthoritative(): boolean {
    if (!this.fileIndex || !this.directoryIndex) return false;
    // The shared index answers only for the credential it was built for.
    if (this.indexScopeKey !== this.captureIndexAuthority().scopeKey) return false;
    return Date.now() - this.indexBuiltAt < INDEX_AUTHORITY_LIMIT_MS;
  }

  private isSnapshotAuthoritative(
    snapshot: StatIndexSnapshot,
    contentContext: ResolvedContentContext | null | undefined,
  ): boolean {
    const scopeKey = scopeFileOperationToRequestAuthority(buildStatCacheKeyPrefix(contentContext));
    return snapshot.scopeKey === scopeKey && snapshot.generation === this.indexGeneration &&
      !(this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ?? false) &&
      Date.now() - snapshot.builtAt < INDEX_AUTHORITY_LIMIT_MS;
  }

  getOriginalApiPath(normalizedPath: string): string {
    const scopeKey = scopeFileOperationToRequestAuthority(
      buildStatCacheKeyPrefix(this.contextProvider?.getContentContext()),
    );
    return getRequestScopedFile(`${ORIGINAL_API_PATH_CACHE_PREFIX}${scopeKey}:${normalizedPath}`) ??
      this.pathMapping.get(normalizedPath) ?? normalizedPath;
  }

  private retainOriginalApiPath(
    normalizedPath: string,
    pathMapping: Map<string, string>,
    scopeKey: string,
  ): string {
    const originalPath = pathMapping.get(normalizedPath);
    if (originalPath !== undefined) {
      setRequestScopedFile(
        `${ORIGINAL_API_PATH_CACHE_PREFIX}${scopeKey}:${normalizedPath}`,
        originalPath,
      );
    }
    return normalizedPath;
  }

  private async getAllFilesRaw(
    contentContext: ResolvedContentContext | null | undefined,
    forceRefresh = false,
    bypassCaches = false,
  ): Promise<VerifiedProjectFiles> {
    return await loadVerifiedProjectFiles({
      client: this.client,
      cache: this.cache,
      contextProvider: this.contextProvider,
      logger,
      operationLabel: "stat",
      contentContext,
      forceRefresh,
      bypassCaches,
    });
  }

  private buildResolveSearchPatterns(
    normalizedPath: string,
    options?: ResolveFileOptions,
    knownExtensionFallback: "exact" | "wildcard" = "exact",
  ): string[] {
    const patterns = new Set<string>();
    const pathWithoutExt = stripKnownExtension(normalizedPath, EXTENSION_PRIORITY);
    const allowPagesPrefix = options?.allowPagesPrefix !== false;
    const addPattern = (pattern: string): void => {
      if (pattern.length > 0) patterns.add(pattern);
    };

    if (EXTENSION_PRIORITY.some((ext) => normalizedPath.endsWith(ext))) {
      addPattern(
        knownExtensionFallback === "wildcard" ? `${pathWithoutExt}.*` : normalizedPath,
      );
      return [...patterns];
    }

    addPattern(`${pathWithoutExt}.*`);
    if (allowPagesPrefix && !pathWithoutExt.startsWith("pages/")) {
      addPattern(`pages/${pathWithoutExt}.*`);
    }

    addPattern(`${pathWithoutExt}/index.*`);
    if (allowPagesPrefix && !pathWithoutExt.startsWith("pages/")) {
      addPattern(`pages/${pathWithoutExt}/index.*`);
    }

    return [...patterns];
  }

  private normalizeMatchedPaths(
    matches: Array<{ path: string }>,
  ): Array<{ path: string }> {
    return matches.map((match) => ({
      path: normalizeIndexedFilePath(match as ProjectFile).normalizedPath,
    }));
  }

  private async tryResolveViaApiSearch(
    normalizedPath: string,
    options?: ResolveFileOptions,
    contentContext?: ResolvedContentContext | null,
    knownExtensionFallback: "exact" | "wildcard" = "exact",
  ): Promise<string | null | undefined> {
    if (isFrameworkSourcePath(normalizedPath)) {
      logger.debug("Skipping API search for framework path", { normalizedPath });
      return null;
    }

    if (!this.apiSearchCircuitBreaker.canSearch()) {
      logger.warn("API search circuit breaker open, skipping", { normalizedPath });
      return undefined;
    }

    const patterns = this.buildResolveSearchPatterns(
      normalizedPath,
      options,
      knownExtensionFallback,
    );
    let sawSuccessfulSearch = false;

    const selectMatch = (normalizedMatches: Array<{ path: string }>, pattern: string) => {
      if (pattern === normalizedPath) {
        const exactMatch = normalizedMatches.find((match) => match.path === normalizedPath);
        if (exactMatch) {
          logger.debug("resolveFile found exact file via API search", {
            normalizedPath,
            pattern,
          });
          return { path: exactMatch.path, found: true, exact: true };
        }
        return { path: undefined, found: false, exact: true };
      }

      const sortedMatches = sortPathsByExtensionPriority(normalizedMatches, EXTENSION_PRIORITY);
      const first = sortedMatches[0];
      if (first) {
        logger.debug("resolveFile found via API search", {
          normalizedPath,
          pattern,
          resolvedPath: first.path,
        });
        return { path: first.path, found: true, exact: false };
      }
      return { path: undefined, found: false, exact: false };
    };

    const reportSearchFailure = (error: unknown, pattern: string) => {
      const result = this.apiSearchCircuitBreaker.recordFailure();
      if (result.tripped) {
        logger.warn("API search circuit breaker tripped", {
          failures: result.failures,
        });
        return true;
      }
      logger.error("API pattern search failed", { pattern, error });
      return false;
    };
    const finishSearch = () => {
      if (sawSuccessfulSearch) {
        logger.debug("resolveFile not found via API search", { normalizedPath, patterns });
        return null;
      }
      return undefined;
    };

    const searchContext = () => contentContext ? toClientContext(contentContext) : undefined;

    for (const pattern of patterns) {
      try {
        const matches = await this.client.searchFiles(
          pattern,
          searchContext(),
        );
        resolveRequestSignal(undefined)?.throwIfAborted();
        sawSuccessfulSearch = true;
        this.apiSearchCircuitBreaker.recordSuccess();

        // Every pattern is a literal name, followed by `.*` unless it is exact.
        const normalizedMatches = this.normalizeMatchedPaths(matches).filter((match) =>
          pattern === normalizedPath
            ? match.path === pattern
            : isNameWithExtension(match.path, pattern.slice(0, -2))
        );
        const selected = selectMatch(normalizedMatches, pattern);
        if (selected.found) return selected.path;
        if (selected.exact) continue;
      } catch (error) {
        resolveRequestSignal(undefined)?.throwIfAborted();
        if (reportSearchFailure(error, pattern)) return undefined;
      }

      if (!this.apiSearchCircuitBreaker.canSearch()) {
        logger.warn("API search circuit breaker open, aborting remaining patterns", {
          normalizedPath,
        });
        return undefined;
      }
    }

    return finishSearch();
  }

  private async hasCachedFileList(): Promise<boolean> {
    if (this.contextProvider?.hasCachedFileList) {
      return await this.contextProvider.hasCachedFileList();
    }

    const files = await this.contextProvider?.getFileList?.();
    return Array.isArray(files);
  }

  /**
   * The shared index, when it is the authoritative published listing for this
   * request's scope. Synchronous: it never builds, waits for, or refreshes it.
   */
  private currentAuthoritativeSnapshot(
    contentContext: ResolvedContentContext | null | undefined,
    scopeKey: string,
  ): StatIndexSnapshot | undefined {
    if (!hasVerifiedListingRefresh(contentContext)) return undefined;
    // A refresh that is dropping cached resolutions may be replacing this index.
    if (this.resolveDropsInFlight > 0) return undefined;
    if (!this.fileIndex || !this.directoryIndex || this.indexScopeKey !== scopeKey) {
      return undefined;
    }
    const snapshot: StatIndexSnapshot = {
      scopeKey,
      generation: this.indexGeneration,
      fileIndex: this.fileIndex,
      directoryIndex: this.directoryIndex,
      pathMapping: this.pathMapping,
      builtAt: this.indexBuiltAt,
    };
    return this.isSnapshotAuthoritative(snapshot, contentContext) ? snapshot : undefined;
  }

  /**
   * An authoritative snapshot for a resolution the index missed. A published
   * listing whose authority lapsed is renewed by one verified listing refresh,
   * shared by concurrent callers, instead of one API search per pattern for
   * every unknown path. A failed refresh leaves the caller on the API search.
   */
  private async authoritativeSnapshotForResolve(
    snapshot: StatIndexSnapshot,
    contentContext: ResolvedContentContext | null | undefined,
  ): Promise<StatIndexSnapshot | undefined> {
    if (!hasVerifiedListingRefresh(contentContext)) return undefined;
    // While a refresh drops cached resolutions, a snapshot taken before it may
    // be the listing it is replacing; only the refreshed one may answer.
    if (this.resolveDropsInFlight === 0 && this.isSnapshotAuthoritative(snapshot, contentContext)) {
      return snapshot;
    }
    if (!this.apiSearchCircuitBreaker.canSearch()) return undefined;
    try {
      const refreshed = await this.ensureIndexBuilt(contentContext, 1, true);
      return this.resolveDropsInFlight === 0 &&
          this.isSnapshotAuthoritative(refreshed, contentContext)
        ? refreshed
        : undefined;
    } catch (error) {
      logger.warn("resolveFile listing refresh failed, using API search", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /** The authoritative index's answer, or `undefined` when there is none. */
  private answerFromAuthoritativeSnapshot(
    snapshot: StatIndexSnapshot | undefined,
    scopeKey: string,
    normalizedPath: string,
    options: ResolveFileOptions | undefined,
    resolveStart: number,
  ): string | null | undefined {
    if (!snapshot) return undefined;
    const answer = this.resolveFromAuthoritativeIndex(
      snapshot,
      scopeKey,
      normalizedPath,
      options,
      resolveStart,
    );
    if (answer !== undefined) {
      logger.debug("resolveFile answered from authoritative index", {
        normalizedPath,
        found: answer !== null,
      });
    }
    return answer;
  }

  /**
   * Resolve from an authoritative index alone: the direct spellings first,
   * then the patterns the post-index API search would send, matched as the
   * API matches them (`*` spans any characters, `/` included). The index is
   * the complete verified listing, so that search could find nothing more.
   * Returns `undefined` when a pattern cannot be matched that way, leaving
   * the caller on its existing path.
   */
  private resolveFromAuthoritativeIndex(
    snapshot: StatIndexSnapshot,
    scopeKey: string,
    normalizedPath: string,
    options: ResolveFileOptions | undefined,
    resolveStart: number,
  ): string | null | undefined {
    const direct = this.resolveFromIndex(
      snapshot.fileIndex,
      snapshot.pathMapping,
      scopeKey,
      normalizedPath,
      options,
      0,
      resolveStart,
    );
    if (direct) return direct;
    if (isFrameworkSourcePath(normalizedPath)) return null;
    // A path holding a glob character would widen the API's pattern itself.
    if (/[*?]/.test(normalizedPath)) return undefined;

    for (const pattern of this.buildResolveSearchPatterns(normalizedPath, options, "wildcard")) {
      const match = matchIndexedSearchPattern(snapshot.fileIndex, pattern);
      if (match === undefined) return undefined;
      if (match !== null) {
        return this.retainOriginalApiPath(match, snapshot.pathMapping, scopeKey);
      }
    }
    return null;
  }

  private resolveFromCurrentBranchIndex(
    contentContext: ResolvedContentContext | null | undefined,
    scopeKey: string,
    normalizedPath: string,
    options: ResolveFileOptions | undefined,
    resolveStart: number,
  ): string | null {
    if (contentContext?.sourceType !== "branch" || this.resolveDropsInFlight > 0) return null;
    if (!this.fileIndex || !this.isIndexAuthoritative()) return null;
    return this.resolveFromIndex(
      this.fileIndex,
      this.pathMapping,
      scopeKey,
      normalizedPath,
      options,
      0,
      resolveStart,
    );
  }

  private resolveFromIndex(
    fileIdx: Map<string, ProjectFile>,
    pathMapping: Map<string, string>,
    scopeKey: string,
    normalizedPath: string,
    options: ResolveFileOptions | undefined,
    indexMs: number,
    resolveStart: number,
  ): string | null {
    if (fileIdx.has(normalizedPath)) {
      const totalMs = Math.round(performance.now() - resolveStart);
      logger.debug("resolveFile exact match found", {
        normalizedPath,
        indexMs,
        totalMs,
      });
      return this.retainOriginalApiPath(normalizedPath, pathMapping, scopeKey);
    }

    const pathWithoutExt = stripKnownExtension(normalizedPath, EXTENSION_PRIORITY);

    const resolvedDirect = resolveByExtensionPriority(fileIdx, pathWithoutExt, EXTENSION_PRIORITY);
    if (resolvedDirect) {
      const totalMs = Math.round(performance.now() - resolveStart);
      logger.debug("resolveFile found with extension", {
        pathWithExt: resolvedDirect,
        indexMs,
        totalMs,
      });
      return this.retainOriginalApiPath(resolvedDirect, pathMapping, scopeKey);
    }

    if (options?.allowPagesPrefix !== false && !pathWithoutExt.startsWith("pages/")) {
      const resolvedPages = resolveByExtensionPriority(
        fileIdx,
        `pages/${pathWithoutExt}`,
        EXTENSION_PRIORITY,
      );
      if (resolvedPages) {
        const totalMs = Math.round(performance.now() - resolveStart);
        logger.debug("resolveFile found with pages prefix", {
          pathWithExt: resolvedPages,
          indexMs,
          totalMs,
        });
        return this.retainOriginalApiPath(resolvedPages, pathMapping, scopeKey);
      }
    }

    const indexPath = resolveIndexByExtensionPriority(fileIdx, pathWithoutExt, EXTENSION_PRIORITY);
    if (indexPath) {
      const totalMs = Math.round(performance.now() - resolveStart);
      logger.debug("resolveFile found index file", {
        indexPath,
        indexMs,
        totalMs,
      });
      return this.retainOriginalApiPath(indexPath, pathMapping, scopeKey);
    }

    return null;
  }

  async exists(path: string): Promise<boolean> {
    return withSpan(
      "fs.veryfront.exists",
      async () => {
        try {
          await this.statWithoutSpan(path);
          return true;
        } catch (error) {
          if (isFileNotFoundError(error)) {
            return false;
          }
          throw error;
        }
      },
      { "fs.path": path },
    );
  }

  async resolveFile(basePath: string, options?: ResolveFileOptions): Promise<string | null> {
    const normalizedPath = this.normalizer.normalize(basePath);
    const ctx = this.contextProvider?.getContentContext();
    const pathWithoutExt = stripKnownExtension(normalizedPath, EXTENSION_PRIORITY);
    const mayResolveTo = (invalidated: string) =>
      namesInvalidatedFile([invalidated], normalizedPath) ||
      namesInvalidatedFile([invalidated], pathWithoutExt) ||
      namesInvalidatedFile([invalidated], `${pathWithoutExt}/index`);
    const getGeneration = () =>
      this.contextProvider?.getPathInvalidationGeneration?.(ctx, mayResolveTo) ?? 0;
    return await retryAcrossInvalidations(
      getGeneration,
      () =>
        this.resolveFileOnce(basePath, normalizedPath, ctx, mayResolveTo, getGeneration, options),
    );
  }

  private async resolveFileOnce(
    basePath: string,
    normalizedPath: string,
    ctx: ResolvedContentContext | null | undefined,
    mayResolveTo: (invalidatedPath: string) => boolean,
    getGeneration: () => number,
    options?: ResolveFileOptions,
  ): Promise<string | null> {
    const resolveStart = performance.now();
    const pathGeneration = getGeneration();
    const scopeKey = scopeFileOperationToRequestAuthority(buildStatCacheKeyPrefix(ctx));
    const cacheKey = `${scopeKey}:resolve:${normalizedPath}`;
    const generation = this.indexGeneration;
    const resolveEpoch = this.resolveEpoch;

    logger.debug("resolveFile called", {
      basePath,
      normalizedPath,
      cacheKey,
    });

    const isPathInvalidated = () =>
      (this.contextProvider?.getInvalidatedPaths?.(ctx) ?? []).some(mayResolveTo);
    const pathInvalidatedAtStart = isPathInvalidated();
    const isScopeInvalidated = () =>
      isPathInvalidated() ||
      (this.contextProvider?.isPersistentCacheInvalidated?.(scopeKey) ?? false);
    const cacheResolution = (value: string) => {
      // An answer that overlapped the invalidation may predate the write.
      if (
        pathInvalidatedAtStart || isPathInvalidated() || getGeneration() !== pathGeneration
      ) return;
      this.cacheResolutionIfCurrent(cacheKey, value, generation, scopeKey, resolveEpoch);
    };
    // A verified listing that is still authoritative answers on its own,
    // before the persistent cache or the API search is asked. Unknown paths
    // (a scanner probing /adminer.php, /go.mod, ...) then cost no remote call.
    const earlyAnswer = pathInvalidatedAtStart || isScopeInvalidated()
      ? undefined
      : this.answerFromAuthoritativeSnapshot(
        this.currentAuthoritativeSnapshot(ctx, scopeKey),
        scopeKey,
        normalizedPath,
        options,
        resolveStart,
      );
    if (earlyAnswer !== undefined) return earlyAnswer;

    // A branch listing cannot prove a path absent, but a path it holds is what
    // a persistent cache miss would resolve to below, without the round trip.
    const indexed = pathInvalidatedAtStart || isScopeInvalidated()
      ? null
      : this.resolveFromCurrentBranchIndex(ctx, scopeKey, normalizedPath, options, resolveStart);
    if (indexed !== null) return indexed;

    const cachedCandidate = isScopeInvalidated()
      ? undefined
      : await this.cache.getAsync<string>(cacheKey);
    const cached = isScopeInvalidated() ||
        (cachedCandidate !== undefined && !this.trustCachedResolution(cacheKey, resolveEpoch)) ||
        (cachedCandidate !== undefined && !isResolutionOf(cachedCandidate, normalizedPath))
      ? undefined
      : cachedCandidate;
    if (cached === NOT_FOUND_SENTINEL) {
      logger.debug("resolveFile cached negative result", { normalizedPath });
      return null;
    }

    if (cached !== undefined) {
      logger.debug("resolveFile cache hit", {
        normalizedPath,
        cached,
      });
      return cached;
    }

    const hasCachedFileList = await this.hasCachedFileList();
    const attemptedApiResolve = !hasCachedFileList;

    const cacheApiResolution = (apiResolved: string | null | undefined) => {
      if (typeof apiResolved === "string") {
        cacheResolution(apiResolved);
        return apiResolved;
      }

      if (apiResolved === null) {
        cacheResolution(NOT_FOUND_SENTINEL);
        return null;
      }
      return undefined;
    };

    if (!hasCachedFileList) {
      const apiResolved = await this.tryResolveViaApiSearch(normalizedPath, options, ctx);
      const resolved = cacheApiResolution(apiResolved);
      if (resolved !== undefined) return resolved;
    }

    const indexStart = performance.now();
    const unshared = isPathInvalidated();
    let snapshot = unshared
      ? await this.buildUnsharedIndex(ctx, scopeKey)
      : await this.ensureIndexBuilt(ctx);
    if (!unshared && isPathInvalidated()) {
      snapshot = await this.buildUnsharedIndex(ctx, scopeKey);
    }
    const indexMs = Math.round(performance.now() - indexStart);

    const fileIdx = snapshot.fileIndex;
    if (!fileIdx) {
      logger.debug("resolveFile - no file index", { indexMs });
      return null;
    }

    const indexedResolution = this.resolveFromIndex(
      fileIdx,
      snapshot.pathMapping,
      scopeKey,
      normalizedPath,
      options,
      indexMs,
      resolveStart,
    );
    if (indexedResolution) {
      return indexedResolution;
    }

    const indexedAnswer = unshared || isPathInvalidated() || isFrameworkSourcePath(normalizedPath)
      ? undefined
      : this.answerFromAuthoritativeSnapshot(
        await this.authoritativeSnapshotForResolve(snapshot, ctx),
        scopeKey,
        normalizedPath,
        options,
        resolveStart,
      );
    if (indexedAnswer !== undefined) return indexedAnswer;

    if (hasCachedFileList && fileIdx.size === 0) {
      logger.debug("resolveFile not found in authoritative empty file list", {
        normalizedPath,
        indexMs,
      });
      cacheResolution(NOT_FOUND_SENTINEL);
      return null;
    }

    if (attemptedApiResolve) {
      logger.debug("resolveFile not found after pre-index API search", {
        normalizedPath,
        indexMs,
      });
      cacheResolution(NOT_FOUND_SENTINEL);
      return null;
    }

    if (isFrameworkSourcePath(normalizedPath)) {
      logger.debug("Skipping API search for framework path", { normalizedPath });
      return null;
    }

    // NOTE: Keep the post-index API fallback aligned with the pre-index helper for extensionless
    // paths, while preserving the older wildcard sibling-extension lookup for known-extension
    // paths. Incomplete file-list snapshots otherwise hide valid files until the cache refreshes.
    const apiResolved = await this.tryResolveViaApiSearch(
      normalizedPath,
      options,
      ctx,
      "wildcard",
    );
    if (typeof apiResolved === "string") {
      cacheResolution(apiResolved);
      return apiResolved;
    }
    if (apiResolved === null) {
      cacheResolution(NOT_FOUND_SENTINEL);
    }
    return null;
  }
}
