import { logger as baseLogger } from "#veryfront/utils";

const logger = baseLogger.component("invalidation-state");

export const STALE_INVALIDATION_THRESHOLD_MS = 5 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 30 * 1000;

let lastCleanupTime = 0;
let totalBlockedReads = 0;

const pendingInvalidations = new Map<string, { startedAt: number; count: number }>();

interface PathInvalidationMark {
  startedAt: number;
}

/**
 * Files of a source that are being invalidated on their own, keyed by the
 * source's file cache prefix and then by project path. Kept apart from
 * `pendingInvalidations`, whose entries block every key above and below them.
 */
const pendingPathInvalidations = new Map<string, Map<string, Set<PathInvalidationMark>>>();

/**
 * The newest invalidation of each file, by source. Kept after the mark is
 * released, so a read cannot join a request that started before the mark.
 */
const pathGenerations = new Map<string, Map<string, { generation: number; startedAt: number }>>();
let lastPathGeneration = 0;

function cleanupStaleInvalidations(): void {
  const now = Date.now();

  if (now - lastCleanupTime < CLEANUP_INTERVAL_MS) return;
  lastCleanupTime = now;

  const staleEntries: Array<{ prefix: string; ageMs: number }> = [];

  for (const [prefix, entry] of pendingInvalidations) {
    const { startedAt } = entry;
    const ageMs = now - startedAt;
    if (ageMs <= STALE_INVALIDATION_THRESHOLD_MS) continue;

    staleEntries.push({ prefix, ageMs });
    pendingInvalidations.delete(prefix);
  }

  for (const [source, paths] of pendingPathInvalidations) {
    for (const [path, marks] of paths) {
      for (const mark of marks) {
        const ageMs = now - mark.startedAt;
        if (ageMs <= STALE_INVALIDATION_THRESHOLD_MS) continue;

        staleEntries.push({ prefix: `${source}:${path}`, ageMs });
        removePathMark(source, path, mark);
      }
    }
  }

  // No deduplicated request stays joinable this long.
  for (const [source, paths] of pathGenerations) {
    for (const [path, { startedAt }] of paths) {
      if (now - startedAt > STALE_INVALIDATION_THRESHOLD_MS) paths.delete(path);
    }
    if (paths.size === 0) pathGenerations.delete(source);
  }

  if (staleEntries.length === 0) return;

  logger.warn("INVALIDATION_STALE_CLEANUP - removed orphaned entries", {
    removedCount: staleEntries.length,
    entries: staleEntries,
    remainingCount: pendingInvalidations.size,
  });
}

function removePathMark(source: string, path: string, mark: PathInvalidationMark): void {
  const paths = pendingPathInvalidations.get(source);
  const marks = paths?.get(path);
  if (!paths || !marks?.delete(mark)) return;
  if (marks.size === 0) paths.delete(path);
  if (paths.size === 0) pendingPathInvalidations.delete(source);
}

/**
 * Mark only the named files of a source as being invalidated. `source` is the
 * source's file cache prefix. The returned function releases exactly these
 * marks, so one adapter can never release another adapter's.
 */
export function addPendingPathInvalidations(
  source: string,
  projectPaths: readonly string[],
): () => void {
  const mark: PathInvalidationMark = { startedAt: Date.now() };
  const markedPaths = [...projectPaths];
  const paths = pendingPathInvalidations.get(source) ??
    new Map<string, Set<PathInvalidationMark>>();
  const generations = pathGenerations.get(source) ??
    new Map<string, { generation: number; startedAt: number }>();
  const generation = ++lastPathGeneration;
  for (const path of markedPaths) {
    generations.set(path, { generation, startedAt: mark.startedAt });
    const marks = paths.get(path) ?? new Set<PathInvalidationMark>();
    marks.add(mark);
    paths.set(path, marks);
  }
  if (paths.size > 0) pendingPathInvalidations.set(source, paths);
  if (generations.size > 0) pathGenerations.set(source, generations);

  return () => {
    for (const path of markedPaths) removePathMark(source, path, mark);
  };
}

/** Project paths of `source` that are being invalidated on their own. */
export function getPendingPathInvalidations(source: string): string[] {
  cleanupStaleInvalidations();
  return Array.from(pendingPathInvalidations.get(source)?.keys() ?? []);
}

/**
 * The newest recent invalidation of a file that `matches`; 0 when there is
 * none. Never repeats for a later invalidation.
 */
export function getPathInvalidationGeneration(
  source: string,
  matches: (invalidatedPath: string) => boolean,
): number {
  cleanupStaleInvalidations();
  let newest = 0;
  for (const [invalidated, { generation }] of pathGenerations.get(source) ?? []) {
    if (generation > newest && matches(invalidated)) newest = generation;
  }
  return newest;
}

/** Listings per lookup: the first, and one after each overlapping invalidation. */
const MAX_LOOKUP_ATTEMPTS = 3;

/**
 * Run a lookup again when a file it depends on is invalidated meanwhile. After
 * the last attempt its outcome is kept, even if a newer invalidation overlapped
 * it: it was current after the lookup began, and is never cached.
 */
export async function retryAcrossInvalidations<T>(
  getGeneration: () => number,
  lookup: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1;; attempt++) {
    const generation = getGeneration();
    const isFinal = () => attempt >= MAX_LOOKUP_ATTEMPTS || getGeneration() <= generation;
    try {
      const result = await lookup();
      if (isFinal()) return result;
    } catch (error) {
      if (isFinal()) throw error;
    }
  }
}

/** Whether `path` is an invalidated file, or that file without its extension. */
export function namesInvalidatedFile(
  invalidatedPaths: readonly string[],
  path: string,
): boolean {
  return invalidatedPaths.some((invalidated) =>
    invalidated === path || invalidated.startsWith(`${path}.`)
  );
}

/** Whether an invalidated file lies somewhere below the directory `path`. */
export function containsInvalidatedFile(
  invalidatedPaths: readonly string[],
  path: string,
): boolean {
  return invalidatedPaths.some((invalidated) => path === "" || invalidated.startsWith(`${path}/`));
}

export function addPendingInvalidation(prefix: string): void {
  const startedAt = Date.now();
  // The entry object identifies the mark, so it is updated in place.
  const entry = pendingInvalidations.get(prefix) ?? { startedAt, count: 0 };
  entry.count++;
  pendingInvalidations.set(prefix, entry);

  const count = entry.count;

  logger.info("INVALIDATION_STARTED - cache prefix marked for invalidation", {
    prefix,
    startedAt,
    count,
    totalPending: pendingInvalidations.size,
  });
}

/**
 * Mark a prefix and return a function that releases this mark once. After the
 * stale cleanup dropped the mark, it does nothing, so it can never release a
 * newer mark on the same prefix.
 */
export function addOwnedPendingInvalidation(prefix: string): () => void {
  addPendingInvalidation(prefix);
  const entry = pendingInvalidations.get(prefix);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (pendingInvalidations.get(prefix) === entry) removePendingInvalidation(prefix);
  };
}

export function removePendingInvalidation(prefix: string): void {
  const entry = pendingInvalidations.get(prefix);
  const durationMs = entry != null ? Date.now() - entry.startedAt : null;

  if (entry && entry.count > 1) {
    entry.count--;
  } else {
    pendingInvalidations.delete(prefix);
  }

  const remainingCount = pendingInvalidations.get(prefix)?.count ?? 0;

  logger.info("INVALIDATION_COMPLETED - cache prefix invalidation finished", {
    prefix,
    durationMs,
    remainingCount,
    totalPending: pendingInvalidations.size,
  });
}

export function isPrefixBeingInvalidated(prefix: string): boolean {
  cleanupStaleInvalidations();

  for (const [pendingPrefix, entry] of pendingInvalidations) {
    if (!prefix.startsWith(pendingPrefix) && !pendingPrefix.startsWith(prefix)) continue;

    const ageMs = Date.now() - entry.startedAt;
    totalBlockedReads++;

    logger.info("CACHE_READ_BLOCKED - preventing stale cache read", {
      requestedPrefix: prefix,
      blockingPrefix: pendingPrefix,
      invalidationAgeMs: ageMs,
      blockingCount: entry.count,
      totalBlockedReads,
      totalPending: pendingInvalidations.size,
    });

    return true;
  }

  return false;
}

export function getPendingInvalidationsCount(): number {
  return pendingInvalidations.size;
}

export function getInvalidationDebugState(): {
  pendingCount: number;
  totalBlockedReads: number;
  entries: Array<{ prefix: string; ageMs: number; startedAt: number; count: number }>;
} {
  const now = Date.now();

  return {
    pendingCount: pendingInvalidations.size,
    totalBlockedReads,
    entries: Array.from(pendingInvalidations, ([prefix, entry]) => ({
      prefix,
      startedAt: entry.startedAt,
      ageMs: now - entry.startedAt,
      count: entry.count,
    })),
  };
}

export function clearAllPendingInvalidations(): void {
  pendingInvalidations.clear();
  pendingPathInvalidations.clear();
  pathGenerations.clear();
  totalBlockedReads = 0;
}
