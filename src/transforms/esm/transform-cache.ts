import { getRequestCacheContext } from "#veryfront/cache/request-cache-batcher.ts";
import { resolveCacheRequestAuthority } from "#veryfront/cache/request-authority.ts";
import { buildImmutableL1Scope } from "#veryfront/cache/immutable-l1.ts";
import { getCacheBaseDir } from "#veryfront/utils/cache-dir.ts";
import { READ_BATCH_MAX_KEYS, readCacheChunkWithFallback } from "./http-cache-batcher.ts";
import { registerCache } from "#veryfront/utils/memory/index.ts";
import { logger as baseLogger } from "#veryfront/utils";
import { buildTransformCacheKey } from "#veryfront/cache/keys.ts";
import { Singleflight, waitForSharedPromise } from "#veryfront/utils/singleflight.ts";
import {
  type CacheBackend,
  CacheBackends,
  MemoryCacheBackend,
  type TokenizingCacheGateway,
} from "#veryfront/cache/backend.ts";
import { hashCodeHex } from "#veryfront/utils/hash-utils.ts";
import { detokenizeAllCachePaths, tokenizeAllVeryFrontPaths } from "#veryfront/cache/paths.ts";
import type {
  TransformProgressEvent,
  TransformProgressListener,
} from "#veryfront/transforms/progress.ts";
import type { DependencyResolutionObservation } from "../import-rewriter/dependency-resolution.ts";

const logger = baseLogger.component("transform-cache");

const DEFAULT_TTL_SECONDS = 300; // 5 minutes
const FALLBACK_MAX_ENTRIES = 500;
const FALLBACK_MAX_SIZE_BYTES = 50 * 1024 * 1024;
export const TRANSFORM_FLIGHT_STALE_EVICTION_MS = 5 * 60_000;

/**
 * Pattern to match unresolved /_vf_modules/_veryfront/ imports.
 * These should have been resolved to file:// paths by ssrVfModulesPlugin.
 * Matches:
 * - from "/_vf_modules/_veryfront/..."
 * - from "file:///_vf_modules/_veryfront/..." (Deno adds file:// prefix to raw paths)
 */
const UNRESOLVED_VF_MODULES_PATTERN =
  /from\s*["']((?:file:\/\/)?\/?\/?_vf_modules\/_veryfront\/[^"']+)["']/;

interface TransformCacheEntry {
  code: string;
  hash: string;
  timestamp: number;
  /** ID of the bundle manifest tracking HTTP bundles for this transform */
  bundleManifestId?: string;
  /**
   * Inert unresolved imports observed while producing this entry. Presence is
   * mandatory for dependency-pinning cache entries so legacy entries cannot
   * bypass retry replay.
   */
  dependencyResolutionObservations?: ReadonlyArray<DependencyResolutionObservation>;
}

let cacheGateway: TokenizingCacheGateway | null = null;
let cacheInitialized = false;
let cacheInitPromise: Promise<void> | null = null;
let transformFlight = new Singleflight<TransformCacheResult>();
const transformCachePublications = new Map<string, Promise<void>>();

interface TransformFlightAbortState {
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

let transformFlightAbortStates = new Map<string, TransformFlightAbortState>();

interface TransformProgressState {
  listeners: Set<TransformProgressListener>;
  flights: number;
  lastEvent?: TransformProgressEvent;
}

const transformProgress = new Map<string, TransformProgressState>();

function ensureTransformProgressState(key: string): TransformProgressState {
  let state = transformProgress.get(key);
  if (!state) {
    state = { listeners: new Set(), flights: 0 };
    transformProgress.set(key, state);
  }
  return state;
}

function deleteTransformProgressStateIfIdle(key: string, state: TransformProgressState): void {
  if (state.flights === 0 && state.listeners.size === 0) {
    transformProgress.delete(key);
  }
}

function beginTransformProgressFlight(key: string): {
  state: TransformProgressState;
  end: () => void;
} {
  const state = ensureTransformProgressState(key);
  state.flights++;

  return {
    state,
    end: () => {
      state.flights = Math.max(0, state.flights - 1);
      if (transformProgress.get(key) === state) {
        deleteTransformProgressStateIfIdle(key, state);
      }
    },
  };
}

function notifyTransformProgressListener(
  key: string,
  listener: TransformProgressListener,
  event: TransformProgressEvent,
): void {
  try {
    listener(event);
  } catch (error) {
    logger.debug("Transform progress listener failed", { key, error });
  }
}

function subscribeToTransformProgress(
  key: string,
  listener?: TransformProgressListener,
): () => void {
  if (!listener) return () => {};

  const state = ensureTransformProgressState(key);
  state.listeners.add(listener);
  if (state.lastEvent) notifyTransformProgressListener(key, listener, state.lastEvent);

  return () => {
    state.listeners.delete(listener);
    if (transformProgress.get(key) === state) {
      deleteTransformProgressStateIfIdle(key, state);
    }
  };
}

function publishTransformProgress(
  key: string,
  state: TransformProgressState,
  event: TransformProgressEvent,
): void {
  if (transformProgress.get(key) !== state) return;
  state.lastEvent = event;
  for (const listener of state.listeners) {
    notifyTransformProgressListener(key, listener, event);
  }
}

interface LocalFallbackLike<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): unknown;
  delete(key: K): boolean;
  has(key: K): boolean;
  clear(): void;
  readonly size: number;
  entries(): IterableIterator<[K, V]>;
}

class BoundedFallback<K, V> implements LocalFallbackLike<K, V> {
  private readonly store = new Map<K, V>();
  private readonly entrySizes = new Map<K, number>();
  private currentSizeBytes = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxSizeBytes: number,
    private readonly estimateSizeOf: (key: K, value: V) => number,
  ) {}

  get(key: K): V | undefined {
    const value = this.store.get(key);
    if (value === undefined) return undefined;
    this.store.delete(key);
    this.store.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    const entrySize = this.estimateSizeOf(key, value);
    // Reject individually oversized entries up front: admitting one would make
    // the eviction loop below flush every cached entry (including this one).
    if (entrySize > this.maxSizeBytes) {
      return;
    }
    this.delete(key);
    this.store.set(key, value);
    this.entrySizes.set(key, entrySize);
    this.currentSizeBytes += entrySize;

    // The just-admitted entry fits within maxSizeBytes, so evicting oldest
    // entries always terminates before the store can run empty.
    while (
      this.store.size > 0 &&
      (this.store.size > this.maxEntries || this.currentSizeBytes > this.maxSizeBytes)
    ) {
      this.delete(this.store.keys().next().value as K);
    }
  }

  delete(key: K): boolean {
    const deleted = this.store.delete(key);
    if (deleted) {
      this.currentSizeBytes -= this.entrySizes.get(key) ?? 0;
      this.entrySizes.delete(key);
    }
    return deleted;
  }

  has(key: K): boolean {
    return this.store.has(key);
  }

  clear(): void {
    this.store.clear();
    this.entrySizes.clear();
    this.currentSizeBytes = 0;
  }

  get size(): number {
    return this.store.size;
  }

  entries(): IterableIterator<[K, V]> {
    return this.store.entries();
  }
}

/** Rough per-entry object/bookkeeping overhead beyond the string payloads. */
const FALLBACK_ENTRY_OVERHEAD_BYTES = 64;
/** Rough per-observation object overhead beyond its string payloads. */
const FALLBACK_OBSERVATION_OVERHEAD_BYTES = 32;

function estimateUtf16Bytes(value: string): number {
  return value.length * 2;
}

/**
 * Estimate the retained size of one fallback cache entry, counting every
 * field the cache keeps alive: the key string, the transformed code, the
 * hash, the bundle manifest id, and the dependency-resolution observations.
 * Leaving any retained field out of this estimate would reopen the memory
 * exhaustion path the byte budget exists to close.
 */
function estimateFallbackEntrySize(key: string, entry: TransformCacheEntry): number {
  let size = FALLBACK_ENTRY_OVERHEAD_BYTES +
    estimateUtf16Bytes(key) +
    estimateUtf16Bytes(entry.code) +
    estimateUtf16Bytes(entry.hash);
  if (entry.bundleManifestId !== undefined) {
    size += estimateUtf16Bytes(entry.bundleManifestId);
  }
  for (const observation of entry.dependencyResolutionObservations ?? []) {
    size += FALLBACK_OBSERVATION_OVERHEAD_BYTES +
      estimateUtf16Bytes(observation.packageName) +
      (observation.declaration === null ? 0 : estimateUtf16Bytes(observation.declaration));
  }
  return size;
}

const defaultLocalFallback = new BoundedFallback<string, TransformCacheEntry>(
  FALLBACK_MAX_ENTRIES,
  FALLBACK_MAX_SIZE_BYTES,
  estimateFallbackEntrySize,
);

/** Injected caches for testing */
let injectedLocalFallback: LocalFallbackLike<string, TransformCacheEntry> | null = null;
let injectedCacheGateway: TokenizingCacheGateway | CacheBackend | null | undefined = undefined;

function getLocalFallback(): LocalFallbackLike<string, TransformCacheEntry> {
  return injectedLocalFallback ?? defaultLocalFallback;
}

function getEffectiveCacheGateway(): TokenizingCacheGateway | CacheBackend | null {
  return injectedCacheGateway !== undefined ? injectedCacheGateway : cacheGateway;
}

/**
 * Inject custom caches for testing.
 * Call with null to restore default behavior.
 */
export function __injectCachesForTests(
  caches: {
    localFallback?: LocalFallbackLike<string, TransformCacheEntry> | null;
    cacheBackend?: CacheBackend | null;
  } | null,
): void {
  if (caches === null) {
    injectedLocalFallback = null;
    injectedCacheGateway = undefined;
    return;
  }

  if (caches.localFallback !== undefined) injectedLocalFallback = caches.localFallback;
  if (caches.cacheBackend !== undefined) injectedCacheGateway = caches.cacheBackend;
}

/**
 * Reset initialization state for testing.
 * This allows tests to simulate fresh initialization.
 */
function __resetInitStateForTests(): void {
  cacheInitialized = false;
  cacheInitPromise = null;
  cacheGateway = null;
}

registerCache("transform-cache", () => ({
  name: "transform-cache",
  entries: getLocalFallback().size,
  maxEntries: FALLBACK_MAX_ENTRIES,
  backend: getEffectiveCacheGateway()?.type ?? "uninitialized",
}));

export async function initializeTransformCache(): Promise<boolean> {
  if (cacheInitialized) return cacheGateway?.type !== "memory";

  cacheInitPromise ??= (async () => {
    try {
      // Use TokenizingCacheGateway for consistent interface and isDistributed() checks
      cacheGateway = await CacheBackends.codeStore("TRANSFORM-CACHE", { keyPrefix: "transform" });
      logger.debug("Initialized with gateway", { backend: cacheGateway.type });
    } catch (error) {
      logger.warn("Backend init failed, using memory", { error });
      // Fallback to memory backend wrapped in gateway for consistent interface
      const memBackend = new MemoryCacheBackend(FALLBACK_MAX_ENTRIES);
      const { createTokenizingGateway } = await import("../../cache/tokenizing-gateway.ts");
      cacheGateway = createTokenizingGateway(memBackend, "TRANSFORM-CACHE");
    } finally {
      cacheInitialized = true;
    }
  })();

  await cacheInitPromise;
  cacheInitPromise = null;

  return cacheGateway?.type !== "memory";
}

interface CacheKeyOptions {
  depsHash?: string;
  configHash?: string;
  projectId?: string;
}

export function generateCacheKey(
  filePath: string,
  contentHash: string,
  ssr: boolean = false,
  studioEmbed: boolean = false,
  options?: CacheKeyOptions,
): string {
  return buildTransformCacheKey(filePath, contentHash, ssr, studioEmbed, options);
}

type TransformGateway = NonNullable<ReturnType<typeof getEffectiveCacheGateway>>;
type TransformReadContext = NonNullable<ReturnType<typeof getRequestCacheContext>>;
type PendingTransformRead = PromiseWithResolvers<string | null>;
interface TransformReadQueue {
  pending: Map<string, PendingTransformRead>;
  waiting: Map<string, PendingTransformRead>;
  timer: ReturnType<typeof setTimeout> | null;
}
const transformReads = new WeakMap<
  TransformReadContext,
  WeakMap<TransformGateway, Map<string, TransformReadQueue>>
>();

function transformReadQueue(
  request: TransformReadContext,
  gateway: TransformGateway,
  scopeKey: string,
): TransformReadQueue {
  let gateways = transformReads.get(request);
  if (!gateways) {
    gateways = new WeakMap();
    transformReads.set(request, gateways);
  }
  let scopes = gateways.get(gateway);
  if (!scopes) {
    scopes = new Map();
    gateways.set(gateway, scopes);
  }
  let queue = scopes.get(scopeKey);
  if (!queue) {
    queue = { pending: new Map(), waiting: new Map(), timer: null };
    scopes.set(scopeKey, queue);
  }
  return queue;
}

async function flushTransformReads(
  gateway: TransformGateway,
  reads: TransformReadQueue,
): Promise<void> {
  if (reads.timer !== null) clearTimeout(reads.timer);
  reads.timer = null;
  const batch = reads.waiting;
  reads.waiting = new Map();
  const values = await readCacheChunkWithFallback(gateway, [...batch.keys()]);
  for (const [key, read] of batch) {
    reads.pending.delete(key);
    read.resolve(values.get(key) ?? null);
  }
}

/**
 * Read raw transform data without retaining settled hits or misses.
 * Callers detokenize their own payload shape after the shared pending read.
 * @internal
 */
export function readRawTransformCache(
  gateway: TransformGateway,
  key: string,
): Promise<string | null> {
  const request = getRequestCacheContext();
  if (!request || gateway.type === "memory" || !gateway.getBatch) return gateway.get(key);
  const authority = resolveCacheRequestAuthority();
  const scope = buildImmutableL1Scope(gateway.type, authority);
  if (scope === null) return gateway.get(key);

  const scopeKey = `${getCacheBaseDir()}\0${authority.tokenSource}\0${scope}`;
  const reads = transformReadQueue(request, gateway, scopeKey);
  const existing = reads.pending.get(key);
  if (existing) return existing.promise;

  const read = Promise.withResolvers<string | null>();
  reads.pending.set(key, read);
  reads.waiting.set(key, read);
  if (reads.waiting.size >= READ_BATCH_MAX_KEYS) void flushTransformReads(gateway, reads);
  else reads.timer ??= setTimeout(() => void flushTransformReads(gateway, reads), 1);
  return read.promise;
}

const SERVER_KEY_PREFIX = "server:";

/** A key whose entry stays in the memory of this server, not in a cache that servers share. */
export function toServerTransformKey(key: string): string {
  return `${SERVER_KEY_PREFIX}${key}`;
}

function getCacheGatewayFor(key: string): ReturnType<typeof getEffectiveCacheGateway> {
  return key.startsWith(SERVER_KEY_PREFIX) ? null : getEffectiveCacheGateway();
}

export async function getCachedTransformAsync(
  key: string,
): Promise<TransformCacheEntry | undefined> {
  const gateway = getCacheGatewayFor(key);

  if (gateway) {
    try {
      // Batch raw JSON envelopes; detokenize only their code field below.
      const raw = await readRawTransformCache(gateway, key);
      if (raw) {
        const entry = JSON.parse(raw) as TransformCacheEntry;
        if (!entry.code) {
          logger.warn("Cache entry has empty code, discarding", { key });
          return undefined;
        }
        // Detokenize code from distributed cache
        // The gateway's isDistributed() tells us if we need to detokenize
        const isDistributed = "isDistributed" in gateway
          ? (gateway as TokenizingCacheGateway).isDistributed()
          : gateway.type !== "memory";
        if (isDistributed) {
          entry.code = detokenizeAllCachePaths(entry.code);
        }
        return entry;
      }
    } catch (error) {
      logger.error("Transform cache backend get failed", {
        key: key.slice(-60),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return getLocalFallback().get(key);
}

export function getCachedTransform(key: string): TransformCacheEntry | undefined {
  const gateway = getEffectiveCacheGateway();
  if (gateway && gateway.type !== "memory") return undefined;
  return getLocalFallback().get(key);
}

export async function setCachedTransformAsync(
  key: string,
  code: string,
  hash: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
  bundleManifestId?: string,
  dependencyResolutionObservations?: ReadonlyArray<DependencyResolutionObservation>,
): Promise<void> {
  const entry: TransformCacheEntry = {
    code,
    hash,
    timestamp: Date.now(),
    bundleManifestId,
    ...(dependencyResolutionObservations === undefined ? {} : {
      dependencyResolutionObservations: dependencyResolutionObservations.map(
        (observation) => ({ ...observation }),
      ),
    }),
  };
  const gateway = getCacheGatewayFor(key);

  if (gateway) {
    try {
      // Tokenize code before storing in distributed cache
      // This replaces absolute file:// paths with __VF_CACHE_DIR__ tokens for cross-pod portability
      const isDistributed = "isDistributed" in gateway
        ? (gateway as TokenizingCacheGateway).isDistributed()
        : gateway.type !== "memory";
      const entryToStore = isDistributed
        ? { ...entry, code: tokenizeAllVeryFrontPaths(code) }
        : entry;
      await gateway.set(key, JSON.stringify(entryToStore), normalizeTtl(ttlSeconds));
      return;
    } catch (error) {
      logger.error("Transform cache backend set failed", {
        key: key.slice(-60),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  setLocalFallback(key, entry);
}

export function setCachedTransform(
  key: string,
  code: string,
  hash: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
): void {
  const entry: TransformCacheEntry = { code, hash, timestamp: Date.now() };
  const gateway = getEffectiveCacheGateway();

  if (!gateway) {
    setLocalFallback(key, entry);
    return;
  }

  // Tokenize code before storing in distributed cache
  // This replaces absolute file:// paths with __VF_CACHE_DIR__ tokens for cross-pod portability
  const isDistributed = "isDistributed" in gateway
    ? (gateway as TokenizingCacheGateway).isDistributed()
    : gateway.type !== "memory";
  const entryToStore = isDistributed ? { ...entry, code: tokenizeAllVeryFrontPaths(code) } : entry;
  gateway.set(key, JSON.stringify(entryToStore), normalizeTtl(ttlSeconds)).catch((error) => {
    logger.debug("Backend set failed", { key, error });
  });

  if (gateway.type === "memory") setLocalFallback(key, entry);
}

function normalizeTtl(ttlSeconds: number): number {
  return ttlSeconds > 0 ? ttlSeconds : DEFAULT_TTL_SECONDS;
}

function setLocalFallback(key: string, entry: TransformCacheEntry): void {
  const fallback = getLocalFallback();
  fallback.set(key, entry);
}

export function destroyTransformCache(): void {
  getLocalFallback().clear();
  for (const abortState of transformFlightAbortStates.values()) {
    if (!abortState.settled) {
      abortState.controller.abort(
        new DOMException("The transform cache was destroyed", "AbortError"),
      );
    }
  }
  transformFlight = new Singleflight<TransformCacheResult>();
  transformFlightAbortStates = new Map();
  transformProgress.clear();
}

export async function getDistributedTransformBackend(): Promise<CacheBackend | null> {
  await initializeTransformCache();
  const gateway = getEffectiveCacheGateway();
  if (!gateway || gateway.type === "memory") return null;
  return gateway as CacheBackend;
}

interface TransformCacheResult {
  code: string;
  /** Bundle manifest ID if the cached entry has one (for manifest-based validation) */
  bundleManifestId?: string;
  /** Inert unresolved dependency metadata used for authority-gated retries. */
  dependencyResolutionObservations?: ReadonlyArray<DependencyResolutionObservation>;
  /** Whether this was a cache hit */
  cacheHit: boolean;
}

/** Decide whether a cached transform is safe to reuse in the current runtime. */
export type TransformCachedEntryValidator = (
  entry: TransformCacheResult,
) => boolean | Promise<boolean>;

function publishComputedTransform(
  key: string,
  code: string,
  ttlSeconds: number,
  dependencyResolutionObservations?: ReadonlyArray<DependencyResolutionObservation>,
): void {
  const previousPublication = transformCachePublications.get(key) ?? Promise.resolve();
  const publication = previousPublication
    .catch(() => {})
    .then(async () => {
      const hash = hashCodeHex(code).slice(0, 16);
      await setCachedTransformAsync(
        key,
        code,
        hash,
        ttlSeconds,
        undefined,
        dependencyResolutionObservations,
      );
    })
    .finally(() => {
      if (transformCachePublications.get(key) === publication) {
        transformCachePublications.delete(key);
      }
    });

  transformCachePublications.set(key, publication);
  void publication.catch((error) => {
    logger.debug("Failed to cache computed transform", { key, error });
  });
}

export async function getOrComputeTransform(
  key: string,
  computeFn: (
    reportProgress?: TransformProgressListener,
    abortSignal?: AbortSignal,
  ) => Promise<string>,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
  onProgress?: TransformProgressListener,
  signal?: AbortSignal,
  validateCachedEntry?: TransformCachedEntryValidator,
  getDependencyResolutionObservations?: () => ReadonlyArray<DependencyResolutionObservation>,
): Promise<TransformCacheResult> {
  signal?.throwIfAborted();
  const flightRegistry = transformFlight;
  const hasExistingFlight = flightRegistry.has(key);
  if (!hasExistingFlight) {
    transformProgress.set(key, { listeners: new Set(), flights: 0 });
  }
  let abortState = transformFlightAbortStates.get(key);
  if (!hasExistingFlight || !abortState) {
    abortState = {
      controller: new AbortController(),
      waiters: 0,
      settled: false,
    };
    transformFlightAbortStates.set(key, abortState);
  }
  abortState.waiters++;
  const unsubscribe = subscribeToTransformProgress(key, onProgress);

  try {
    const flight = flightRegistry.do(
      key,
      async (control) => {
        const progressFlight = beginTransformProgressFlight(key);
        const reportProgress: TransformProgressListener = (event) =>
          publishTransformProgress(key, progressFlight.state, event);
        try {
          const cached = await getCachedTransformAsync(key);
          if (cached) {
            // Validate cached code doesn't have unresolved _vf_modules imports.
            // These imports should have been resolved to file:// paths by ssrVfModulesPlugin.
            // If they're still present, the cache is stale and we need to recompute.
            if (UNRESOLVED_VF_MODULES_PATTERN.test(cached.code)) {
              const match = cached.code.match(UNRESOLVED_VF_MODULES_PATTERN);
              logger.warn("Cache contains unresolved _vf_modules import, invalidating", {
                key: key.slice(-60),
                unresolvedImport: match?.[1]?.slice(0, 60),
              });
              // Fall through to recompute
            } else {
              const cacheEntry = {
                code: cached.code,
                bundleManifestId: cached.bundleManifestId,
                ...(cached.dependencyResolutionObservations === undefined ? {} : {
                  dependencyResolutionObservations: cached.dependencyResolutionObservations,
                }),
                cacheHit: true,
              };
              if (validateCachedEntry) {
                reportProgress({ phase: "transform-cache:validating" });
              }
              let cacheEntryValid = true;
              let cacheValidationError: string | undefined;
              if (validateCachedEntry) {
                try {
                  cacheEntryValid = await validateCachedEntry(cacheEntry);
                } catch (error) {
                  cacheEntryValid = false;
                  cacheValidationError = error instanceof Error ? error.message : String(error);
                }
              }
              if (cacheEntryValid) {
                logger.debug("Cache hit", { key });
                reportProgress({ phase: "transform-cache:hit" });
                return cacheEntry;
              }
              logger.warn("Cached transform failed validation, recomputing", {
                key: key.slice(-60),
                ...(cacheValidationError ? { error: cacheValidationError } : {}),
              });
              reportProgress({ phase: "transform-cache:invalidated" });
            }
          }

          logger.debug("Cache miss, computing", { key });
          reportProgress({ phase: "transform-cache:miss" });
          const code = await computeFn(reportProgress, abortState.controller.signal);
          const dependencyResolutionObservations = getDependencyResolutionObservations?.().map(
            (observation) => ({ ...observation }),
          );
          reportProgress({ phase: "transform-cache:computed" });

          if (transformFlight === flightRegistry && control.isCurrent()) {
            // Serialize publications for one key. If this generation is reset
            // after this synchronous identity check, a replacement publication
            // queues behind it and therefore commits last.
            publishComputedTransform(
              key,
              code,
              ttlSeconds,
              dependencyResolutionObservations,
            );
          } else {
            logger.debug("Skipped cache write from stale transform flight", {
              key: key.slice(-60),
            });
          }

          return {
            code,
            cacheHit: false,
            ...(dependencyResolutionObservations === undefined
              ? {}
              : { dependencyResolutionObservations }),
          };
        } finally {
          abortState.settled = true;
          if (
            abortState.waiters === 0 &&
            transformFlightAbortStates.get(key) === abortState
          ) {
            transformFlightAbortStates.delete(key);
          }
          progressFlight.end();
        }
      },
      {
        staleAfterMs: TRANSFORM_FLIGHT_STALE_EVICTION_MS,
        onStaleEvicted: () => {
          logger.warn("Evicted stalled transform-cache flight", {
            key: key.slice(-60),
            timeoutMs: TRANSFORM_FLIGHT_STALE_EVICTION_MS,
          });
        },
      },
    );

    // A caller timeout detaches that request. Shared work remains active while
    // another render is waiting, but is canceled once its last waiter leaves.
    return await waitForSharedPromise(flight, signal);
  } finally {
    unsubscribe();
    abortState.waiters = Math.max(0, abortState.waiters - 1);
    if (abortState.waiters === 0 && !abortState.settled) {
      if (transformFlightAbortStates.get(key) === abortState) {
        flightRegistry.forget(key);
        transformFlightAbortStates.delete(key);
      }
      abortState.controller.abort(
        signal?.reason ?? new DOMException("The transform was canceled", "AbortError"),
      );
    }
    if (
      abortState.waiters === 0 && abortState.settled &&
      transformFlightAbortStates.get(key) === abortState
    ) {
      transformFlightAbortStates.delete(key);
    }
  }
}
