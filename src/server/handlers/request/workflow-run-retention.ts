import { unrefTimer } from "#veryfront/compat/process.ts";
import { serverLogger } from "#veryfront/utils";
import { reapTerminalRuns, RedisBackend, type WorkflowBackend } from "#veryfront/workflow";

/** Finished workflow runs are deleted from the runtime store after this long. */
export const WORKFLOW_RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const WORKFLOW_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** Every project workflow store lives under this prefix. */
export const PROJECT_WORKFLOW_STORE_PREFIX = "vf:workflow:project:";

const BATCH_LIMIT = 100;
// Index repair advances one bounded page per call and returns no candidates until it is done,
// so one store may need many calls before the first deletion. Progress is kept in Redis, so a
// sweep cut short here resumes where it stopped on the next sweep, in any pod.
const MAX_CALLS_PER_STORE = 1000;

/**
 * Delete finished runs older than the retention window from one store.
 *
 * Safe beside live workers and other sweepers: repair requeues a delivery only when it has been
 * idle past the threshold, its run has no lock or stalled-run claim, and the run is not running
 * or waiting. A per-store lock keeps concurrent sweepers from repeating a repair page.
 *
 * @returns Number of runs deleted.
 */
export async function reapExpiredWorkflowRuns(
  backend: WorkflowBackend,
  nowMs: number,
): Promise<number> {
  const completedBefore = new Date(nowMs - WORKFLOW_RUN_RETENTION_MS);
  let deleted = 0;
  for (let call = 0; call < MAX_CALLS_PER_STORE; call++) {
    const result = await reapTerminalRuns(backend, { completedBefore, limit: BATCH_LIMIT });
    if (!result.supported) break;
    deleted += result.deleted;
    if (!result.hasMore) break;
  }
  return deleted;
}

/** Where a sweep finds stores and how it opens one. */
export interface WorkflowRetentionStores {
  listPrefixes(): Promise<string[]>;
  open(prefix: string): WorkflowBackend;
}

/**
 * Reap every store, including ones no current request names: finished preview branches
 * and per-run captured namespaces are never opened again by a run.
 *
 * A failing store is logged and skipped; the sweep never throws.
 */
export async function sweepExpiredWorkflowRuns(
  stores: WorkflowRetentionStores,
  nowMs: number,
): Promise<{ stores: number; deleted: number }> {
  let prefixes: string[];
  try {
    prefixes = await stores.listPrefixes();
  } catch (error) {
    logSweepFailure("list stores", error);
    return { stores: 0, deleted: 0 };
  }
  let deleted = 0;
  for (const prefix of prefixes) {
    const backend = stores.open(prefix);
    try {
      deleted += await reapExpiredWorkflowRuns(backend, nowMs);
    } catch (error) {
      logSweepFailure("reap store", error);
    } finally {
      await backend.destroy().catch(() => undefined);
    }
  }
  return { stores: prefixes.length, deleted };
}

function logSweepFailure(step: string, error: unknown): void {
  serverLogger.warn("[workflow-run-retention] Sweep step failed", {
    step,
    errorName: error instanceof Error ? error.name : "unknown",
  });
}

/** Redis-backed stores under `within` on one Redis server. */
export function redisWorkflowRetentionStores(
  url: string,
  within: string,
): WorkflowRetentionStores {
  return {
    async listPrefixes() {
      const discovery = new RedisBackend({ url });
      try {
        return await discovery.listStoragePrefixes(within);
      } finally {
        await discovery.destroy();
      }
    },
    open: (prefix) =>
      new RedisBackend({
        url,
        prefix,
        streamKey: `${prefix}stream`,
        groupName: `${prefix}workers`,
      }),
  };
}

const sweeperTimers = new Map<string, ReturnType<typeof setInterval>[]>();

/**
 * Start the hourly sweep once per Redis URL and store prefix; the first sweep runs right away.
 *
 * Each workflow Redis URL gets its own sweeper, so stores on a project's own Redis are swept
 * with that project's credential and only within `within`.
 *
 * @returns Whether a new sweeper was started.
 */
export function startWorkflowRetentionSweeper(url: string, within: string): boolean {
  const key = `${within}\n${url}`;
  if (sweeperTimers.has(key)) return false;
  const stores = redisWorkflowRetentionStores(url, within);
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const result = await sweepExpiredWorkflowRuns(stores, Date.now());
      if (result.deleted > 0) {
        serverLogger.info("[workflow-run-retention] Deleted expired workflow runs", result);
      }
    } finally {
      running = false;
    }
  };
  const first = setTimeout(sweep, 0);
  const hourly = setInterval(sweep, WORKFLOW_RETENTION_SWEEP_INTERVAL_MS);
  unrefTimer(first);
  unrefTimer(hourly);
  sweeperTimers.set(key, [first, hourly]);
  return true;
}

/** Stop every sweeper this process started. */
export function stopWorkflowRetentionSweepers(): void {
  for (const timers of sweeperTimers.values()) {
    for (const timer of timers) clearInterval(timer);
  }
  sweeperTimers.clear();
}
