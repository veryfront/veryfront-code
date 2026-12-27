/**
 * Batched reads and write-behind for the HTTP bundle distributed cache.
 *
 * A cold render of a large esm.sh graph used to read and write the project
 * cache one key at a time on the render's critical path: about five PUTs and
 * one GET per module, thousands of API round trips that used up the transform
 * tree budget (veryfront-issue-inbox#1510).
 *
 * - Writes are queued and the caller returns at once. A single drain per
 *   authority sends them with the backend's batch write. Within one drain the
 *   keys are distinct and drains run one after another, so a later write to a
 *   key always lands after an earlier one.
 * - Reads are coalesced: while a few batch reads are in flight, new keys wait
 *   and go out together through the backend's batch read.
 * - Reads see queued and in-flight writes, so this process reads its own
 *   writes before they reach the backend.
 *
 * Work is grouped by the backend and the authority (credential and project) the
 * backend resolves for the caller, and each request is made only in a context
 * that resolves the same authority, so one tenant's entries never travel under
 * another tenant's credential.
 *
 * No timers are used: a drain starts when work is queued and stops when the
 * queue is empty. The size of pending writes is capped; writes over the
 * cap are dropped and logged, and a failed write is logged and never reaches
 * the caller.
 *
 * @module transforms/esm/http-cache-batcher
 */

import { isCacheCredentialRejection } from "#veryfront/cache/backends/api.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { rendererLogger } from "#veryfront/utils";
import type { CacheBackend, CacheSetBatchEntry } from "#veryfront/cache/types.ts";

const logger = rendererLogger.component("http-cache-batcher");

/**
 * Most keys in one coalesced batch read. Bundle values can be large and share
 * one response, so this stays small; a failed batch is retried key by key.
 */
export const READ_BATCH_MAX_KEYS = 16;
/** Batch reads in flight per backend authority before new reads wait. */
export const READ_MAX_IN_FLIGHT = 4;
/** Most entries in one batch write request (the cache API's limit). */
export const WRITE_BATCH_MAX_ENTRIES = 100;
/**
 * Soft cap on the size of one batch write request, in UTF-16 code units
 * (string length); one entry always goes.
 */
export const WRITE_BATCH_MAX_CHARS = 8 * 1024 * 1024;
/** Batch write requests sent concurrently by one drain (distinct keys). */
export const WRITE_MAX_PARALLEL_REQUESTS = 4;
/**
 * Cap on queued, unsent writes across all backends, in UTF-16 code units
 * (string length): at most twice that many bytes of string memory.
 */
export const WRITE_QUEUE_MAX_CHARS = 32 * 1024 * 1024;

interface QueuedWrite {
  value: string;
  ttl: number;
  chars: number;
}

interface ReadWaiter {
  resolve: (value: string | null) => void;
}

interface Bucket {
  readonly backend: CacheBackend;
  readonly authorityKey: string;
  /** Writes not yet sent, in key order of first enqueue; the last value wins. */
  readonly pendingWrites: Map<string, QueuedWrite>;
  /** Writes sent but not yet acknowledged; still served to readers. */
  readonly sendingWrites: Map<string, string>;
  /** True from the start of a write drain until its loop has stopped. */
  writeDraining: boolean;
  /** The running write drain, for flushes. */
  writeDrain: Promise<void> | null;
  /** Settles when the batch writes currently on the wire have settled. */
  sendRound: Promise<void> | null;
  /** Keys waiting for a batch read, with every caller waiting on each. */
  readonly pendingReads: Map<string, ReadWaiter[]>;
  readsInFlight: number;
  readonly readDrains: Set<Promise<void>>;
}

const buckets = new Map<CacheBackend, Map<string, Bucket>>();
let queuedWriteChars = 0;
let droppedWrites = 0;

/** Counters exposed for tests and diagnostics. */
export function getHttpCacheBatcherStats(): {
  queuedWriteChars: number;
  droppedWrites: number;
  buckets: number;
} {
  let count = 0;
  for (const byAuthority of buckets.values()) count += byAuthority.size;
  return { queuedWriteChars, droppedWrites, buckets: count };
}

/**
 * The authority the backend would use for a request made now. Backends that do
 * not gate on a per-request authority share one bucket.
 */
function authorityKeyFor(backend: CacheBackend): string {
  const authority = backend.cacheAuthority?.();
  if (!authority) return "";
  return `${authority.tokenSource}\u0000${authority.projectRef ?? ""}\u0000${
    authority.token ?? ""
  }`;
}

function getBucket(backend: CacheBackend, authorityKey: string): Bucket {
  let byAuthority = buckets.get(backend);
  if (!byAuthority) {
    byAuthority = new Map();
    buckets.set(backend, byAuthority);
  }
  let bucket = byAuthority.get(authorityKey);
  if (!bucket) {
    bucket = {
      backend,
      authorityKey,
      pendingWrites: new Map(),
      sendingWrites: new Map(),
      writeDraining: false,
      writeDrain: null,
      sendRound: null,
      pendingReads: new Map(),
      readsInFlight: 0,
      readDrains: new Set(),
    };
    byAuthority.set(authorityKey, bucket);
  }
  return bucket;
}

function releaseBucketIfIdle(bucket: Bucket): void {
  if (
    bucket.pendingWrites.size > 0 || bucket.sendingWrites.size > 0 || bucket.writeDraining ||
    bucket.pendingReads.size > 0 || bucket.readsInFlight > 0
  ) return;
  const byAuthority = buckets.get(bucket.backend);
  if (byAuthority?.get(bucket.authorityKey) !== bucket) return;
  byAuthority.delete(bucket.authorityKey);
  if (byAuthority.size === 0) buckets.delete(bucket.backend);
}

/** The value this process has queued or is sending for `key`, if any. */
function localWriteFor(bucket: Bucket | undefined, key: string): string | undefined {
  if (!bucket) return undefined;
  return bucket.pendingWrites.get(key)?.value ?? bucket.sendingWrites.get(key);
}

function existingBucket(backend: CacheBackend, authorityKey: string): Bucket | undefined {
  return buckets.get(backend)?.get(authorityKey);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Queue writes and return without waiting for the backend. A drain sends them
 * in batches. Writes that would take the queue over its byte cap are dropped
 * and logged: the distributed cache is an optimization, and the local cache
 * stays authoritative for this process.
 */
export function enqueueDistributedWrites(
  backend: CacheBackend,
  entries: ReadonlyArray<{ key: string; value: string; ttl: number }>,
): void {
  if (entries.length === 0) return;
  const bucket = getBucket(backend, authorityKeyFor(backend));

  let dropped = 0;
  for (const { key, value, ttl } of entries) {
    const chars = key.length + value.length;
    const previous = bucket.pendingWrites.get(key);
    // Re-insert so that a key written again moves behind keys queued before it.
    if (previous) {
      bucket.pendingWrites.delete(key);
      queuedWriteChars -= previous.chars;
    }
    if (queuedWriteChars + chars > WRITE_QUEUE_MAX_CHARS) {
      // The older value for this key is gone too: sending it would break
      // "the last write to a key wins".
      dropped++;
      continue;
    }
    bucket.pendingWrites.set(key, { value, ttl, chars });
    queuedWriteChars += chars;
  }
  if (dropped > 0) {
    droppedWrites += dropped;
    logger.warn("Distributed cache write queue is full; dropped writes", {
      dropped,
      queuedChars: queuedWriteChars,
    });
  }

  if (!bucket.writeDraining && bucket.pendingWrites.size > 0) startWriteDrain(bucket);
  else releaseBucketIfIdle(bucket);
}

function startWriteDrain(bucket: Bucket): void {
  // Set synchronously: a writer queued after the drain's loop has stopped
  // sees `writeDraining === false` and starts a new drain.
  bucket.writeDraining = true;
  const drain = drainWrites(bucket)
    .catch((error) => {
      logger.warn("Distributed cache write drain failed", { error });
    })
    .finally(() => {
      if (bucket.writeDrain === drain) bucket.writeDrain = null;
      releaseBucketIfIdle(bucket);
    });
  bucket.writeDrain = drain;
}

/** Take queued writes into request-sized chunks with distinct keys. */
function takeWriteChunks(bucket: Bucket): CacheSetBatchEntry[][] {
  const chunks: CacheSetBatchEntry[][] = [];
  let chunk: CacheSetBatchEntry[] = [];
  let chunkChars = 0;
  for (const [key, write] of bucket.pendingWrites) {
    if (
      chunk.length > 0 &&
      (chunk.length >= WRITE_BATCH_MAX_ENTRIES || chunkChars + write.chars > WRITE_BATCH_MAX_CHARS)
    ) {
      chunks.push(chunk);
      chunk = [];
      chunkChars = 0;
      if (chunks.length >= WRITE_MAX_PARALLEL_REQUESTS) break;
    }
    chunk.push({ key, value: write.value, ttl: write.ttl });
    chunkChars += write.chars;
  }
  if (chunk.length > 0) chunks.push(chunk);

  for (const taken of chunks) {
    for (const entry of taken) {
      const write = bucket.pendingWrites.get(entry.key)!;
      bucket.pendingWrites.delete(entry.key);
      queuedWriteChars -= write.chars;
      bucket.sendingWrites.set(entry.key, entry.value);
    }
  }
  return chunks;
}

async function sendWriteChunk(backend: CacheBackend, chunk: CacheSetBatchEntry[]): Promise<void> {
  if (backend.setBatch) {
    await backend.setBatch(chunk);
    return;
  }
  const results = await Promise.allSettled(
    chunk.map((entry) => backend.set(entry.key, entry.value, entry.ttl)),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
}

/** Drop every queued write of a bucket, releasing its share of the cap. */
function dropPendingWrites(bucket: Bucket, reason: string): void {
  const count = bucket.pendingWrites.size;
  for (const write of bucket.pendingWrites.values()) queuedWriteChars -= write.chars;
  bucket.pendingWrites.clear();
  droppedWrites += count;
  logger.warn("Dropped queued distributed cache writes", { reason, count });
}

/** Send one round of chunks and settle it; never throws. */
async function sendWriteRound(bucket: Bucket, chunks: CacheSetBatchEntry[][]): Promise<void> {
  const round = Promise.withResolvers<void>();
  bucket.sendRound = round.promise;
  try {
    const results = await Promise.allSettled(
      chunks.map((chunk) => sendWriteChunk(bucket.backend, chunk)),
    );
    results.forEach((result, index) => {
      const chunk = chunks[index]!;
      for (const entry of chunk) {
        if (bucket.sendingWrites.get(entry.key) === entry.value) {
          bucket.sendingWrites.delete(entry.key);
        }
      }
      if (result.status === "rejected") {
        logger.warn("Distributed cache batch write failed", {
          entryCount: chunk.length,
          error: result.reason,
        });
      }
    });
  } finally {
    bucket.sendRound = null;
    round.resolve();
  }
}

async function drainWrites(bucket: Bucket): Promise<void> {
  try {
    // Let writers queued in the same turn join the first batch.
    await Promise.resolve();
    while (bucket.pendingWrites.size > 0) {
      // Requests are made under the authority of the context that started
      // this drain. If it no longer resolves to the bucket's authority, drop
      // the queue rather than send it under another credential or hold it.
      if (authorityKeyFor(bucket.backend) !== bucket.authorityKey) {
        dropPendingWrites(bucket, "authority changed");
        break;
      }
      await sendWriteRound(bucket, takeWriteChunks(bucket));
    }
  } finally {
    // No await between the loop's last check and this line, so no writer can
    // be queued behind a drain that has already decided to stop.
    bucket.writeDraining = false;
  }
}

/**
 * Forget queued writes for `keys` and wait for writes of them already on the
 * wire, so a delete issued next lands after them and is not undone.
 */
export async function settleDistributedWritesBeforeDelete(
  backend: CacheBackend,
  keys: readonly string[],
): Promise<void> {
  const bucket = existingBucket(backend, authorityKeyFor(backend));
  if (!bucket) return;
  for (const key of keys) {
    const write = bucket.pendingWrites.get(key);
    if (write) {
      bucket.pendingWrites.delete(key);
      queuedWriteChars -= write.chars;
    }
  }
  while (bucket.sendRound && keys.some((key) => bucket.sendingWrites.has(key))) {
    await bucket.sendRound;
  }
  releaseBucketIfIdle(bucket);
}

/** Every drain currently running, reads and writes. */
function activeDrains(): Promise<void>[] {
  const drains: Promise<void>[] = [];
  for (const byAuthority of buckets.values()) {
    for (const bucket of byAuthority.values()) {
      if (bucket.writeDrain) drains.push(bucket.writeDrain);
      drains.push(...bucket.readDrains);
    }
  }
  return drains;
}

/** Wait until every queued write has been sent (for shutdown and tests). */
export async function flushDistributedWrites(): Promise<void> {
  for (let drains = activeDrains(); drains.length > 0; drains = activeDrains()) {
    await Promise.allSettled(drains);
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * Read many keys, coalesced with other callers' reads into batch requests.
 * A failed read is reported as a miss. Values this process has queued or is
 * still sending are returned without a request.
 */
export function readDistributedKeys(
  backend: CacheBackend,
  keys: readonly string[],
): Promise<Map<string, string | null>> {
  const authorityKey = authorityKeyFor(backend);
  const results = new Map<string, string | null>();
  const waits: Promise<void>[] = [];
  let bucket: Bucket | undefined;

  for (const key of new Set(keys)) {
    const local = localWriteFor(existingBucket(backend, authorityKey), key);
    if (local !== undefined) {
      results.set(key, local);
      continue;
    }
    bucket ??= getBucket(backend, authorityKey);
    const { promise, resolve } = Promise.withResolvers<string | null>();
    const waiters = bucket.pendingReads.get(key);
    if (waiters) waiters.push({ resolve });
    else bucket.pendingReads.set(key, [{ resolve }]);
    waits.push(promise.then((value) => void results.set(key, value)));
  }

  if (!bucket) return Promise.resolve(results);
  while (bucket.readsInFlight < READ_MAX_IN_FLIGHT && bucket.pendingReads.size > 0) {
    startReadDrain(bucket);
  }
  return Promise.all(waits).then(() => results);
}

function isOversizedBatch(error: unknown): boolean {
  if (error instanceof RangeError) return true;
  if (!(error instanceof VeryfrontError)) return false;
  const context = error.context as
    | { responseTooLarge?: boolean; upstreamStatus?: number }
    | undefined;
  return context?.responseTooLarge === true || context?.upstreamStatus === 413;
}

async function readDirectChunk(
  backend: CacheBackend,
  chunk: string[],
  required?: ReadonlySet<string>,
): Promise<Map<string, string | null>> {
  if (!backend.getBatch) return await readChunk(backend, chunk);
  if (!required) return await backend.getBatch(chunk);
  try {
    return await backend.getBatch(chunk, { rejectOnBatchFailure: true });
  } catch (error) {
    // Drop speculative keys only on overflow. A miss or timeout is final.
    if (!isOversizedBatch(error)) throw error;
    const smaller = chunk.filter((key) => required.has(key));
    if (!smaller.length || smaller.length === chunk.length) throw error;
    return await backend.getBatch(smaller);
  }
}

/**
 * Read a caller-assembled list of keys with the backend's batch read, in
 * chunks, without waiting behind other callers. Values this process has queued
 * or is still sending take precedence. A failed chunk reads as misses.
 */
export async function readDistributedKeysDirect(
  backend: CacheBackend,
  keys: readonly string[],
  chunkSize: number,
  required?: ReadonlySet<string>,
): Promise<Map<string, string | null>> {
  const bucket = existingBucket(backend, authorityKeyFor(backend));
  const results = new Map<string, string | null>();
  const remote: string[] = [];
  for (const key of new Set(keys)) {
    const local = localWriteFor(bucket, key);
    if (local !== undefined) results.set(key, local);
    else remote.push(key);
  }
  for (let index = 0; index < remote.length; index += chunkSize) {
    const chunk = remote.slice(index, index + chunkSize);
    let values: Map<string, string | null>;
    try {
      values = await readDirectChunk(backend, chunk, required);
    } catch (error) {
      logger.debug("Distributed cache batch read failed", { keyCount: chunk.length, error });
      values = new Map();
    }
    for (const key of chunk) results.set(key, values.get(key) ?? null);
  }
  return results;
}

/** Read one key through the coalesced batch reader. */
export async function readDistributedKey(
  backend: CacheBackend,
  key: string,
): Promise<string | null> {
  return (await readDistributedKeys(backend, [key])).get(key) ?? null;
}

function startReadDrain(bucket: Bucket): void {
  // Released by drainReads itself, synchronously after its last check, so a
  // reader queued after that starts a new drain.
  bucket.readsInFlight++;
  const drain = drainReads(bucket)
    .catch((error) => {
      logger.warn("Distributed cache read drain failed", { error });
    })
    .finally(() => {
      bucket.readDrains.delete(drain);
      releaseBucketIfIdle(bucket);
    });
  bucket.readDrains.add(drain);
}

function takeReadChunk(bucket: Bucket): Map<string, ReadWaiter[]> {
  const chunk = new Map<string, ReadWaiter[]>();
  for (const [key, waiters] of bucket.pendingReads) {
    if (chunk.size >= READ_BATCH_MAX_KEYS) break;
    chunk.set(key, waiters);
  }
  for (const key of chunk.keys()) bucket.pendingReads.delete(key);
  return chunk;
}

/** Read keys one request each; a failed read is a miss. */
async function readEach(
  backend: CacheBackend,
  keys: string[],
): Promise<Map<string, string | null>> {
  const values = await Promise.allSettled(keys.map(async (key) => await backend.get(key)));
  return new Map(
    keys.map((key, index) => {
      const result = values[index]!;
      if (result.status === "rejected") {
        logger.debug("Distributed cache read failed", { error: result.reason });
        return [key, null] as const;
      }
      return [key, result.value] as const;
    }),
  );
}

async function readChunk(
  backend: CacheBackend,
  keys: string[],
): Promise<Map<string, string | null>> {
  // One key goes as a plain read; coalesced keys share one batch request. A
  // failed batch (an oversized response, say) must reject so that its keys
  // are retried one by one rather than all read as misses.
  if (backend.getBatch && keys.length > 1) {
    return await backend.getBatch(keys, { rejectOnBatchFailure: true });
  }
  return await readEach(backend, keys);
}

function resolveReadChunk(
  bucket: Bucket,
  chunk: Map<string, ReadWaiter[]>,
  values: ReadonlyMap<string, string | null>,
): void {
  for (const [key, waiters] of chunk) {
    // A write queued while the read was in flight is newer than the read.
    const value = localWriteFor(bucket, key) ?? values.get(key) ?? null;
    for (const waiter of waiters) waiter.resolve(value);
  }
}

/** Read a chunk; if the batch fails, read its keys one by one, misses on failure. */
export async function readCacheChunkWithFallback(
  backend: CacheBackend,
  keys: string[],
): Promise<Map<string, string | null>> {
  try {
    return await readChunk(backend, keys);
  } catch (error) {
    logger.debug("Distributed cache batch read failed", { keyCount: keys.length, error });
    // A timeout spent the cache budget. A refused credential cannot serve
    // the same keys individually either.
    if (
      keys.length === 1 || isCacheCredentialRejection(error) ||
      error instanceof Error && error.name === "AbortError"
    ) {
      return new Map();
    }
    // One oversized value must not turn its neighbours into misses.
    return await readEach(backend, keys);
  }
}

async function drainReads(bucket: Bucket): Promise<void> {
  try {
    while (bucket.pendingReads.size > 0) {
      const chunk = takeReadChunk(bucket);
      // Never read under a different authority: report the keys as misses.
      const values = authorityKeyFor(bucket.backend) === bucket.authorityKey
        ? await readCacheChunkWithFallback(bucket.backend, [...chunk.keys()])
        : new Map<string, string | null>();
      resolveReadChunk(bucket, chunk, values);
    }
  } finally {
    bucket.readsInFlight--;
  }
}

/** Drop all queued work and counters. Tests only. */
export function __resetHttpCacheBatcherForTests(): void {
  for (const byAuthority of buckets.values()) {
    for (const bucket of byAuthority.values()) {
      for (const waiters of bucket.pendingReads.values()) for (const w of waiters) w.resolve(null);
      bucket.pendingReads.clear();
      bucket.pendingWrites.clear();
      bucket.sendingWrites.clear();
    }
  }
  buckets.clear();
  queuedWriteChars = 0;
  droppedWrites = 0;
}
