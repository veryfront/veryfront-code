import { captureRequestContext } from "#veryfront/utils/logger/request-context.ts";
/** Redis caching for cross-pod SSR module sharing */

import { rendererLogger } from "#veryfront/utils";
import { getSSRModuleRedisTTL, LOCAL_DEV_SSR_MODULE_TTL_SEC } from "../constants.ts";
import { CacheBackends, createDistributedCodeCacheAccessor } from "#veryfront/cache/backend.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { getCacheBaseDir } from "#veryfront/utils/cache-dir.ts";
import { isDevelopment } from "#veryfront/platform/environment.ts";
import { getRequestCacheContext } from "#veryfront/cache/request-cache-batcher.ts";
import { resolveCacheRequestAuthority } from "#veryfront/cache/request-authority.ts";
import { buildImmutableL1Scope } from "#veryfront/cache/immutable-l1.ts";
import { MAX_BATCH_SIZE } from "#veryfront/utils/constants/limits.ts";

const logger = rendererLogger.component("ssr-module-loader");
const SSR_MODULE_CACHE_PREFIX = "ssr-module";
// Mirrors the maximum key length accepted by veryfront-api.
const API_CACHE_KEY_MAX_LENGTH = 512;
const API_CACHE_KEY_PATTERN = /^[a-zA-Z0-9_:.\-/]+$/;
const SHA256_KEY_PREFIX = "sha256:";

/**
 * Lazy-loaded distributed cache gateway for cross-pod sharing.
 * Uses TokenizingCacheGateway to automatically handle tokenization/detokenization.
 */
const getDistributedCodeCache = createDistributedCodeCacheAccessor(
  () => CacheBackends.ssrModule(),
  "SSR-MODULE-LOADER",
  getCacheBaseDir,
);

/**
 * Background cache writes started by the render path.
 *
 * A transform publishes to the distributed cache without blocking the render on
 * it, which leaves the write running with nobody holding its promise. Tracking
 * those promises keeps the fire-and-forget deliberate rather than unobservable:
 * a caller that is about to tear down the cache directory -- a test, or a
 * shutdown path -- can wait for the disk to settle instead of racing it.
 *
 * Racing it is not harmless. The write fails mid-flight when its directory
 * disappears, and the failure lands in a cleanup path that is still running
 * after its owner has gone.
 */
const backgroundWrites = new Set<Promise<unknown>>();

/** Register a write started without an owner awaiting it. */
export function trackBackgroundWrite(write: Promise<unknown>): void {
  backgroundWrites.add(write);
  void write.catch(() => {}).finally(() => {
    backgroundWrites.delete(write);
  });
}

/**
 * Wait for every tracked background write to settle.
 *
 * Loops because a settling write can register another one; the set is empty
 * only when nothing is left in flight.
 */
export async function drainBackgroundWrites(): Promise<void> {
  while (backgroundWrites.size > 0) {
    await Promise.allSettled([...backgroundWrites]);
  }
}

let distributedCacheEnabled = false;

/** Initialize distributed caching for SSR modules */
export async function initializeSSRDistributedCache(): Promise<boolean> {
  distributedCacheEnabled = (await getDistributedCodeCache()) !== null;
  return distributedCacheEnabled;
}

/**
 * Report whether initialization actually resolved a distributed backend.
 * Stays false when the process runs on the in-memory backend, where
 * `initializeSSRDistributedCache` is never called.
 */
export function isSSRDistributedCacheEnabled(): boolean {
  return distributedCacheEnabled;
}

async function getDistributedCacheKey(cacheKey: string): Promise<string> {
  const fullyPrefixedKey = `${SSR_MODULE_CACHE_PREFIX}:${cacheKey}`;
  if (
    fullyPrefixedKey.length <= API_CACHE_KEY_MAX_LENGTH &&
    API_CACHE_KEY_PATTERN.test(fullyPrefixedKey)
  ) {
    return cacheKey;
  }

  return `${SHA256_KEY_PREFIX}${await computeHash(fullyPrefixedKey)}`;
}

type CodeCacheGateway = NonNullable<Awaited<ReturnType<typeof getDistributedCodeCache>>>;

/**
 * One request's reads under one cache authority and directory: found entries,
 * and the queue.
 *
 * `getCachedWithBatching()` in `#veryfront/cache/request-cache-batcher.ts` does
 * the same job for `CacheBackend` reads, and this path cannot call it, for
 * three reasons:
 *
 * - It reads through a {@link CodeCacheGateway} (`getCode`/`getCodeBatch`),
 *   which detokenizes `__VF_CACHE_DIR__`, not through `CacheBackend.get`.
 * - Its queue is request-wide and bound to the single backend passed at flush
 *   time, while a module's gateway differs per cache directory and per
 *   credential, so one queue would flush keys of several authorities together.
 * - It keeps a miss in `ctx.cache` for the rest of the request. A module cache
 *   is written during the request it misses in, so a miss here must not be
 *   kept.
 *
 * Only {@link getRequestCacheContext} is shared, as the request identity these
 * reads hang off. If the gateway ever reads through a `CacheBackend` with an
 * authority-scoped queue, the two should become one batcher.
 */
interface ScopedReads {
  reads: Map<string, Promise<string | null>>;
  queue: Array<{
    key: string;
    read: Promise<string | null>;
    resolve: (code: string | null) => void;
  }>;
  timer: ReturnType<typeof setTimeout> | null;
}

const BATCH_DELAY_MS = 1;
const readsByRequest = new WeakMap<object, Map<string, ScopedReads>>();

/**
 * The reads of the current request under the authority the backend would use,
 * in the current cache directory (each directory has its own gateway).
 *
 * A render reaches the same module through many import paths and many loads,
 * and its siblings ask for their modules at about the same time. Sharing reads
 * per request and authority turns that into one batched request per wave, and
 * never serves one project's or credential's entry to another. Outside a
 * request scope, or without a project, reads go one by one as before.
 */
function scopedReads(gateway: CodeCacheGateway): ScopedReads | null {
  const request = getRequestCacheContext();
  if (!request) return null;
  const authority = resolveCacheRequestAuthority();
  const scope = buildImmutableL1Scope(gateway.type, authority);
  if (scope === null) return null;
  const scopeKey = `${getCacheBaseDir()}\u0000${authority.tokenSource}\u0000${scope}`;

  let byScope = readsByRequest.get(request);
  if (!byScope) {
    byScope = new Map();
    readsByRequest.set(request, byScope);
  }
  let reads = byScope.get(scopeKey);
  if (!reads) {
    reads = { reads: new Map(), queue: [], timer: null };
    byScope.set(scopeKey, reads);
  }
  return reads;
}

async function flushReads(gateway: CodeCacheGateway, reads: ScopedReads): Promise<void> {
  if (reads.timer) clearTimeout(reads.timer);
  reads.timer = null;
  const queue = reads.queue;
  reads.queue = [];
  const keys = queue.map((read) => read.key);

  let results: Map<string, string | null>;
  try {
    results = keys.length === 1
      ? new Map([[keys[0]!, await gateway.getCode(keys[0]!)]])
      : await gateway.getCodeBatch(keys);
  } catch (error) {
    // A failed read is a miss, so the module is rebuilt.
    logger.debug("Distributed cache batch get failed", { keys: keys.length, error });
    results = new Map();
  }
  for (const { key, read, resolve } of queue) {
    const code = results.get(key) ?? null;
    // Keep only hits. Backends report a failed read as a miss too, so a later
    // read in this request must be free to try the cache again.
    if (code === null && reads.reads.get(key) === read) reads.reads.delete(key);
    resolve(code);
  }
}

/**
 * Get code from distributed cache with automatic detokenization.
 * The TokenizingCacheGateway handles replacing __VF_CACHE_DIR__ tokens with local paths.
 */
export async function getFromRedis(cacheKey: string): Promise<string | null> {
  const gateway = await getDistributedCodeCache();
  if (!gateway) return null;

  try {
    const key = await getDistributedCacheKey(cacheKey);
    const reads = scopedReads(gateway);
    // Use getCode() for automatic detokenization
    if (!reads) return await gateway.getCode(key);

    const existing = reads.reads.get(key);
    if (existing) return await existing;
    let resolve!: (code: string | null) => void;
    const read = new Promise<string | null>((settle) => {
      resolve = settle;
    });
    reads.reads.set(key, read);
    reads.queue.push({ key, read, resolve });
    // Backends accept at most MAX_BATCH_SIZE keys per batch.
    if (reads.queue.length >= MAX_BATCH_SIZE) void flushReads(gateway, reads);
    else {reads.timer ??= captureRequestContext()(() =>
        setTimeout(() => void flushReads(gateway, reads), BATCH_DELAY_MS)
      );}
    return await read;
  } catch (error) {
    logger.debug("Distributed cache get failed", { key: cacheKey, error });
    return null;
  }
}

/**
 * Store transformed code in distributed cache with automatic tokenization.
 * The TokenizingCacheGateway handles replacing absolute file:// paths with __VF_CACHE_DIR__ tokens.
 */
export async function setInRedis(
  cacheKey: string,
  code: string,
  options?: { isProduction?: boolean; ttlSeconds?: number },
): Promise<void> {
  const gateway = await getDistributedCodeCache();
  if (!gateway) return;

  // The preview TTL is tuned for a shared branch cache and expires long before
  // a developer returns to the project, so an on-disk local dev cache would go
  // cold anyway. Keep those entries for a working day instead.
  const ttl = options?.ttlSeconds ??
    (isDevelopment() && gateway.type === "disk"
      ? LOCAL_DEV_SSR_MODULE_TTL_SEC
      : getSSRModuleRedisTTL(options?.isProduction ?? true));

  try {
    // Use setCode() for automatic tokenization
    const key = await getDistributedCacheKey(cacheKey);
    await gateway.setCode(key, code, ttl);
    // Later reads in this request ask the backend again, which applies the TTL.
    // Credentials of one project share the stored entry, so evict it from all.
    const request = getRequestCacheContext();
    for (const reads of (request && readsByRequest.get(request)?.values()) ?? []) {
      reads.reads.delete(key);
    }
  } catch (error) {
    logger.debug("Distributed cache set failed", { key: cacheKey, error });
  }
}
