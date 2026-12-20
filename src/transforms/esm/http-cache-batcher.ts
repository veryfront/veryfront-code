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
 * queue is empty. The number of pending write bytes is capped; writes over the
 * cap are dropped and logged, and a failed write is logged and never reaches
 * the caller.
 *
 * @module transforms/esm/http-cache-batcher
 */

import { rendererLogger } from "#veryfront/utils";
import type { CacheBackend, CacheSetBatchEntry } from "#veryfront/cache/types.ts";

const logger = rendererLogger.component("http-cache-batcher");

/** Most keys in one batch read; large bundle values share one response. */
export const READ_BATCH_MAX_KEYS = 50;
/** Batch reads in flight per backend authority before new reads wait. */
export const READ_MAX_IN_FLIGHT = 4;
/** Most entries in one batch write request (the cache API's limit). */
export const WRITE_BATCH_MAX_ENTRIES = 100;
/** Soft cap on value bytes in one batch write request; one entry always goes. */
export const WRITE_BATCH_MAX_BYTES = 8 * 1024 * 1024;
/** Batch write requests sent concurrently by one drain (distinct keys). */
export const WRITE_MAX_PARALLEL_REQUESTS = 4;
/** Cap on queued, unsent write bytes across all backends. */
export const WRITE_QUEUE_MAX_BYTES = 64 * 1024 * 1024;

interface QueuedWrite {
  value: string;
  ttl: number;
  bytes: number;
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
  writeDrain: Promise<void> | null;
  /** Keys waiting for a batch read, with every caller waiting on each. */
  readonly pendingReads: Map<string, ReadWaiter[]>;
  readsInFlight: number;
  readonly readDrains: Set<Promise<void>>;
}

const buckets = new Map<CacheBackend, Map<string, Bucket>>();
let queuedWriteBytes = 0;
let droppedWrites = 0;

/** Counters exposed for tests and diagnostics. */
export function getHttpCacheBatcherStats(): {
  queuedWriteBytes: number;
  droppedWrites: number;
  buckets: number;
} {
  let count = 0;
  for (const byAuthority of buckets.values()) count += byAuthority.size;
  return { queuedWriteBytes, droppedWrites, buckets: count };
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
      writeDrain: null,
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
    bucket.pendingWrites.size > 0 || bucket.sendingWrites.size > 0 || bucket.writeDrain ||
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
    const bytes = key.length + value.length;
    const previous = bucket.pendingWrites.get(key);
    const delta = bytes - (previous?.bytes ?? 0);
    if (queuedWriteBytes + delta > WRITE_QUEUE_MAX_BYTES) {
      dropped++;
      continue;
    }
    // Re-insert so that a key written again moves behind keys queued before it.
    bucket.pendingWrites.delete(key);
    bucket.pendingWrites.set(key, { value, ttl, bytes });
    queuedWriteBytes += delta;
  }
  if (dropped > 0) {
    droppedWrites += dropped;
    logger.warn("Distributed cache write queue is full; dropped writes", {
      dropped,
      queuedBytes: queuedWriteBytes,
    });
  }

  if (!bucket.writeDrain && bucket.pendingWrites.size > 0) startWriteDrain(bucket);
  else releaseBucketIfIdle(bucket);
}

function startWriteDrain(bucket: Bucket): void {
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
  let chunkBytes = 0;
  for (const [key, write] of bucket.pendingWrites) {
    if (
      chunk.length > 0 &&
      (chunk.length >= WRITE_BATCH_MAX_ENTRIES || chunkBytes + write.bytes > WRITE_BATCH_MAX_BYTES)
    ) {
      chunks.push(chunk);
      if (chunks.length >= WRITE_MAX_PARALLEL_REQUESTS) {
        chunk = [];
        break;
      }
      chunk = [];
      chunkBytes = 0;
    }
    chunk.push({ key, value: write.value, ttl: write.ttl });
    chunkBytes += write.bytes;
  }
  if (chunk.length > 0) chunks.push(chunk);

  for (const taken of chunks) {
    for (const entry of taken) {
      const write = bucket.pendingWrites.get(entry.key)!;
      bucket.pendingWrites.delete(entry.key);
      queuedWriteBytes -= write.bytes;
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

async function drainWrites(bucket: Bucket): Promise<void> {
  // Let writers queued in the same turn join the first batch.
  await Promise.resolve();
  while (bucket.pendingWrites.size > 0) {
    // Requests are made under the authority of the context that started this
    // drain. Stop if it no longer resolves to the bucket's authority; the next
    // writer in a matching context starts a new drain.
    if (authorityKeyFor(bucket.backend) !== bucket.authorityKey) {
      logger.warn("Distributed cache write drain stopped: authority changed");
      return;
    }
    const chunks = takeWriteChunks(bucket);
    const results = await Promise.allSettled(
      chunks.map((chunk) => sendWriteChunk(bucket.backend, chunk)),
    );
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!;
      for (const entry of chunk) {
        if (bucket.sendingWrites.get(entry.key) === entry.value) {
          bucket.sendingWrites.delete(entry.key);
        }
      }
      const result = results[index]!;
      if (result.status === "rejected") {
        logger.warn("Distributed cache batch write failed", {
          entryCount: chunk.length,
          error: result.reason,
        });
      }
    }
  }
}

/**
 * Forget queued writes for `keys`, so a delete is not undone by a write that
 * was queued before it.
 */
export function cancelQueuedDistributedWrites(
  backend: CacheBackend,
  keys: readonly string[],
): void {
  const bucket = existingBucket(backend, authorityKeyFor(backend));
  if (!bucket) return;
  for (const key of keys) {
    const write = bucket.pendingWrites.get(key);
    if (write) {
      bucket.pendingWrites.delete(key);
      queuedWriteBytes -= write.bytes;
    }
    bucket.sendingWrites.delete(key);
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

/**
 * Read a caller-assembled list of keys with the backend's batch read, in
 * chunks, without waiting behind other callers. Values this process has queued
 * or is still sending take precedence. A failed chunk reads as misses.
 */
export async function readDistributedKeysDirect(
  backend: CacheBackend,
  keys: readonly string[],
  chunkSize: number,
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
      values = backend.getBatch ? await backend.getBatch(chunk) : await readChunk(backend, chunk);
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
  bucket.readsInFlight++;
  const drain = drainReads(bucket)
    .catch((error) => {
      logger.warn("Distributed cache read drain failed", { error });
    })
    .finally(() => {
      bucket.readsInFlight--;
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

async function readChunk(
  backend: CacheBackend,
  keys: string[],
): Promise<Map<string, string | null>> {
  // One key goes as a plain read; coalesced keys share one batch request.
  if (backend.getBatch && keys.length > 1) return await backend.getBatch(keys);
  const values = await Promise.allSettled(keys.map((key) => backend.get(key)));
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

async function readChunkAsMisses(
  backend: CacheBackend,
  keys: string[],
): Promise<Map<string, string | null>> {
  try {
    return await readChunk(backend, keys);
  } catch (error) {
    logger.debug("Distributed cache batch read failed", { keyCount: keys.length, error });
    return new Map();
  }
}

async function drainReads(bucket: Bucket): Promise<void> {
  while (bucket.pendingReads.size > 0) {
    const chunk = takeReadChunk(bucket);
    // Never read under a different authority: report the keys as misses.
    const values = authorityKeyFor(bucket.backend) === bucket.authorityKey
      ? await readChunkAsMisses(bucket.backend, [...chunk.keys()])
      : new Map<string, string | null>();
    resolveReadChunk(bucket, chunk, values);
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
  queuedWriteBytes = 0;
  droppedWrites = 0;
}
