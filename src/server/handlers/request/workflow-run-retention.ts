import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { serverLogger } from "#veryfront/utils";
import { unrefTimer } from "#veryfront/compat/process.ts";
import { getRegisteredRedisRuntimeProvider } from "#veryfront/extensions/distributed/defaults.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { reapTerminalRuns, RedisBackend, type WorkflowBackend } from "#veryfront/workflow";

/** Finished workflow runs are deleted from the runtime store after this long. */
export const WORKFLOW_RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const WORKFLOW_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** How often the timer asks whether a sweep is due; a due sweep starts at most this late. */
export const WORKFLOW_RETENTION_TIMER_TICK_MS = 5 * 60 * 1000;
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
  let failed = false;
  for (const prefix of prefixes) {
    const backend = stores.open(prefix);
    try {
      deleted += await reapExpiredWorkflowRuns(backend, nowMs);
    } catch (error) {
      failed = true;
      logSweepFailure("reap store", error);
    } finally {
      await backend.destroy().catch(() => undefined);
    }
  }
  const result = { stores: prefixes.length, deleted };
  if (!failed && deleted === 0) {
    // A busy repair lock or the per-store call limit can leave work for the next sweep.
    serverLogger.info("[workflow-run-retention] Sweep returned without step errors", result);
  }
  return result;
}

// Redis replies carry their code in the message. Never log the rest of the
// reply, arbitrary error properties or connection details.
const REDIS_FAILURE_CODES = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "MOVED",
  "CROSSSLOT",
  "CLUSTERDOWN",
  "NOPERM",
  "NOAUTH",
  "WRONGPASS",
  "OOM",
  "READONLY",
  "LOADING",
  "WRONGTYPE",
]);

function logSweepFailure(step: string, error: unknown): void {
  let errorName = "unknown";
  let errorCode = "unknown";
  try {
    if (error instanceof Error) {
      errorName = error instanceof TypeError ? "TypeError" : "Error";
      const code = "code" in error ? error.code : undefined;
      const message = error.message;
      if (typeof code === "string" && REDIS_FAILURE_CODES.has(code)) {
        errorCode = code;
      } else if (message === "Connection timeout") {
        // node-redis ConnectionTimeoutError inherits the name Error and has no code.
        errorCode = "ETIMEDOUT";
      } else if (typeof message === "string") {
        const reply = message.split(" ", 1)[0];
        if (reply && REDIS_FAILURE_CODES.has(reply)) errorCode = reply;
      }
    }
  } catch {
    // A provider error can expose throwing getters. Keep the sweep non-throwing.
  }
  serverLogger.warn("[workflow-run-retention] Sweep step failed", { step, errorName, errorCode });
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

/**
 * The throttle key for sweeping `scope` on the Redis server at `url`: the server's host, port
 * and database plus the prefix. Credentials are left out, so a rotated password keeps the key.
 */
export function workflowRetentionSweepKey(url: string, scope: string): string {
  let destination: string;
  try {
    const parsed = new URL(url);
    destination = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    // Not a URL: drop everything up to the last "@", where credentials would be.
    destination = url.replace(/^[^@]*@/, "");
  }
  return `${destination}\n${scope}`;
}

const sweepStartedAt = new Map<string, number>();
const sweepsInFlight = new Set<string>();

/**
 * Sweep `stores` unless this process started a sweep under `key` in the last interval. Build
 * the key with `workflowRetentionSweepKey`, so each Redis server and prefix has its own schedule.
 *
 * Called whenever a workflow client opens a store, so only Redis servers in current use are
 * swept. Nothing outlives a sweep but its start time, so a project's credential is not kept
 * and a rotated credential is never retried. Start times older than the interval are dropped.
 *
 * @returns The sweep, or `null` when the key is not due.
 */
export function sweepExpiredWorkflowRunsWhenDue(
  key: string,
  stores: WorkflowRetentionStores,
  nowMs: number,
): Promise<{ stores: number; deleted: number }> | null {
  for (const [startedKey, startedAt] of sweepStartedAt) {
    if (
      nowMs - startedAt >= WORKFLOW_RETENTION_SWEEP_INTERVAL_MS && !sweepsInFlight.has(startedKey)
    ) {
      sweepStartedAt.delete(startedKey);
    }
  }
  if (sweepStartedAt.has(key)) return null;
  sweepStartedAt.set(key, nowMs);
  sweepsInFlight.add(key);
  return sweepExpiredWorkflowRuns(stores, nowMs).then((result) => {
    if (result.deleted > 0) {
      serverLogger.info("[workflow-run-retention] Deleted expired workflow runs", result);
    }
    return result;
  }).finally(() => sweepsInFlight.delete(key));
}

/** Options for `startWorkflowRetentionTimer`. Tests replace the clock, timer and stores. */
export interface WorkflowRetentionTimerOptions {
  stores?: WorkflowRetentionStores;
  now?: () => number;
  /** Calls `tick` repeatedly and returns a function that stops it. */
  schedule?: (tick: () => void) => () => void;
}

function scheduleRetentionTicks(tick: () => void): () => void {
  const interval = runOutsideRequests(() => setInterval(tick, WORKFLOW_RETENTION_TIMER_TICK_MS));
  unrefTimer(interval);
  return () => clearInterval(interval);
}

/**
 * Sweep every project store on the host Redis at `url` once an hour, whether or not workflow
 * runs execute. Request-started sweeps only run when a workflow client opens a store, so an idle
 * server would otherwise never delete finished runs. Shares the throttle key with those sweeps,
 * so a process never sweeps the host Redis more than once an hour.
 *
 * @returns `stop`, which cancels the timer. A sweep still running is left to finish or fail on
 * its own: shutdown must not wait for it, and an interrupted sweep resumes from the progress it
 * keeps in Redis.
 */
export function startWorkflowRetentionTimer(
  url: string,
  options: WorkflowRetentionTimerOptions = {},
): { stop(): void } {
  const scope = PROJECT_WORKFLOW_STORE_PREFIX;
  const key = workflowRetentionSweepKey(url, scope);
  const stores = options.stores ?? redisWorkflowRetentionStores(url, scope);
  const now = options.now ?? Date.now;
  let stopped = false;
  const tick = () => {
    if (!stopped) void sweepExpiredWorkflowRunsWhenDue(key, stores, now());
  };
  const cancel = (options.schedule ?? scheduleRetentionTicks)(tick);
  tick();
  return {
    stop() {
      stopped = true;
      cancel();
    },
  };
}

/**
 * The host Redis that uncaptured workflow runs use, when this process serves hosted projects
 * and has the Redis runtime loaded. Otherwise `undefined`: there is no shared store to sweep.
 */
export function hostedWorkflowRetentionRedisUrl(
  proxyMode: boolean,
  readHostEnv: typeof getHostEnv = getHostEnv,
): string | undefined {
  if (!proxyMode || getRegisteredRedisRuntimeProvider() === undefined) return undefined;
  const url = readHostEnv("REDIS_URL")?.trim();
  return url === "" ? undefined : url;
}
