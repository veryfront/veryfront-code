import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
/**************************
 * Memory Profiler
 *
 * Advanced memory profiling utilities for monitoring heap usage,
 * tracking cache sizes, and detecting memory leaks.
 **************************/

import { rendererLogger } from "#veryfront/utils";
import { INVALID_ARGUMENT } from "#veryfront/errors/error-registry/general.ts";
import {
  getArgs,
  getEnv,
  getV8HeapSizeLimit,
  memoryUsage,
} from "#veryfront/platform/compat/process.ts";

const logger = rendererLogger.component("memory-profiler");

/**
 * V8's default old-space ceiling (2 GB on 64-bit) — the honest cap for any
 * heap limit that cannot be verified against runtime heap statistics.
 *
 * The actual default heap_size_limit scales with available system memory
 * (e.g. ~4 GB on large machines), so this floor is deliberately
 * conservative: if it is ever wrong, pressure eviction fires earlier than
 * strictly necessary, never later.
 */
const V8_DEFAULT_HEAP_LIMIT_MB = 2_048;

/** Default interval for periodic memory snapshots (30 seconds) */
export const DEFAULT_MEMORY_MONITORING_INTERVAL_MS = 30_000;

/** Heap growth (MB) per interval that triggers a rapid-growth warning */
const HEAP_RAPID_GROWTH_THRESHOLD_MB = 100;

const cacheRegistry = new Map<string, () => CacheStats>();

export interface CacheStats {
  name: string;
  entries: number;
  maxEntries?: number;
  estimatedSizeBytes?: number;
  /** Cache backend type (memory, redis, api) */
  backend?: string;
}

export interface HeapStats {
  usedHeapSizeMB: number;
  totalHeapSizeMB: number;
  heapSizeLimitMB: number;
  externalMemoryMB: number;
  heapUsedPercent: number;
  rss?: number;
}

export interface MemorySnapshot {
  timestamp: string;
  heap: HeapStats;
  caches: CacheStats[];
  totalCacheEntries: number;
  gcStats?: GCStats;
}

export interface MonitoringCacheStats {
  name: string;
  entries: number;
  maxEntries?: number;
  estimatedSizeBytes?: number;
  backend?: string;
}

export interface MemoryMonitoringLogContext {
  heapUsedMB: number;
  heapTotalMB: number;
  heapLimitMB: number;
  heapUsedPercent: number;
  rssMB?: number;
  totalCacheEntries: number;
  topCaches: MonitoringCacheStats[];
}

export interface MemoryMonitoringEnv {
  get(key: string): string | null | undefined;
}

export interface MemoryMonitoringConfig {
  enabled: boolean;
  intervalMs: number;
}

export type MemoryRecycleConfig =
  | { enabled: false }
  | {
    enabled: true;
    rssThresholdMB: number;
    consecutiveSamples: number;
  };

export interface MemoryRecycleState {
  consecutiveSamples: number;
  notified: boolean;
}

/** Process RSS sample and policy values when recycling is requested. */
export interface MemoryRecycleEvent {
  rssMB: number;
  rssThresholdMB: number;
  consecutiveSamples: number;
}

export interface MemoryRecycleEvaluation {
  state: MemoryRecycleState;
  shouldNotify: boolean;
}

export interface MemoryMonitoringOptions {
  recycle?: MemoryRecycleConfig;
  onRecycle?: (event: MemoryRecycleEvent) => void | Promise<void>;
}

export interface MemoryMonitoringState {
  active: boolean;
  intervalMs: number | undefined;
}

export interface GCStats {
  majorGCs: number;
  minorGCs: number;
  lastGCDurationMs?: number;
}

let memoryCheckInterval: ReturnType<typeof setInterval> | undefined;
let memoryCheckIntervalMs: number | undefined;
let lastHeapUsed = 0;
let heapGrowthWarningThreshold = 0.8;
let pendingRapidHeapGrowth: PendingRapidHeapGrowth | undefined;

export interface PendingRapidHeapGrowth {
  baselineHeapUsedMB: number;
  observedGrowthMB: number;
}

export interface RapidHeapGrowthEvaluationInput {
  previousHeapUsedMB: number;
  currentHeapUsedMB: number;
  currentHeapUsedPercent?: number;
  pending: PendingRapidHeapGrowth | undefined;
  thresholdMB: number;
  memoryPressureWarningThresholdPercent?: number;
}

export interface RapidHeapGrowthEvaluation {
  shouldWarn: boolean;
  growthMB?: number;
  observedGrowthMB?: number;
  pending?: PendingRapidHeapGrowth;
}

export interface RapidHeapGrowthState {
  lastHeapUsedMB: number;
  pending: PendingRapidHeapGrowth | undefined;
}

export function registerCache(name: string, getStats: () => CacheStats): void {
  cacheRegistry.set(name, getStats);
  logger.debug(`Registered cache: ${name}`);
}

export function unregisterCache(name: string): void {
  cacheRegistry.delete(name);
}

export function getHeapStats(): HeapStats {
  const mem = memoryUsage();

  const usedHeapSizeMB = mem.heapUsed / (1024 * 1024);
  const totalHeapSizeMB = mem.heapTotal / (1024 * 1024);
  const heapSizeLimitMB = resolveEffectiveHeapLimitMB({
    runtimeHeapLimitMB: getRuntimeHeapLimitMB(),
    configuredHeapLimitMB: getConfiguredHeapLimit(),
  });
  const externalMemoryMB = mem.external / (1024 * 1024);
  const heapUsedPercent = (usedHeapSizeMB / heapSizeLimitMB) * 100;

  return {
    usedHeapSizeMB: Math.round(usedHeapSizeMB * 100) / 100,
    totalHeapSizeMB: Math.round(totalHeapSizeMB * 100) / 100,
    heapSizeLimitMB,
    externalMemoryMB: Math.round(externalMemoryMB * 100) / 100,
    heapUsedPercent: Math.round(heapUsedPercent * 100) / 100,
    rss: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
  };
}

export interface EffectiveHeapLimitInput {
  /** Real V8 `heap_size_limit` (MB) read from runtime heap statistics, when available. */
  runtimeHeapLimitMB: number | undefined;
  /** Limit (MB) parsed from CLI args / `DENO_V8_FLAGS` env strings — unverified. */
  configuredHeapLimitMB: number | undefined;
}

/**
 * Resolve the heap limit used for `heapUsedPercent` and memory-pressure
 * thresholds.
 *
 * The runtime-reported limit always wins. Env/CLI strings like
 * `DENO_V8_FLAGS` only describe a limit the runtime may silently ignore:
 * `deno compile` binaries have shipped without applying `DENO_V8_FLAGS`,
 * aborting at V8's ~2048MB default while the env string claimed 4096MB —
 * which made pressure eviction mathematically unreachable.
 * When the runtime limit cannot be read, an
 * env-derived limit is therefore clamped to the V8 default so eviction
 * still fires before the real ceiling.
 */
export function resolveEffectiveHeapLimitMB(input: EffectiveHeapLimitInput): number {
  const { runtimeHeapLimitMB, configuredHeapLimitMB } = input;

  if (runtimeHeapLimitMB !== undefined && runtimeHeapLimitMB > 0) {
    return Math.round(runtimeHeapLimitMB * 100) / 100;
  }

  if (configuredHeapLimitMB !== undefined && configuredHeapLimitMB > 0) {
    return Math.min(configuredHeapLimitMB, V8_DEFAULT_HEAP_LIMIT_MB);
  }

  return V8_DEFAULT_HEAP_LIMIT_MB;
}

function getRuntimeHeapLimitMB(): number | undefined {
  const limitBytes = getV8HeapSizeLimit();
  return limitBytes !== undefined ? limitBytes / (1024 * 1024) : undefined;
}

function getConfiguredHeapLimit(): number | undefined {
  const args = getArgs().join(" ");

  const v8FlagsMatch = args.match(/--max-old-space-size=(\d+)/);
  if (v8FlagsMatch?.[1]) return Number.parseInt(v8FlagsMatch[1], 10);

  const denoV8Flags = getEnv("DENO_V8_FLAGS");
  const denoV8Match = denoV8Flags?.match(/--max-old-space-size=(\d+)/);
  if (denoV8Match?.[1]) return Number.parseInt(denoV8Match[1], 10);

  const v8MaxOldSpaceSize = Number.parseInt(getEnv("V8_MAX_OLD_SPACE_SIZE") ?? "", 10);
  if (!Number.isNaN(v8MaxOldSpaceSize) && v8MaxOldSpaceSize > 0) return v8MaxOldSpaceSize;

  return undefined;
}

export function getCacheStats(): CacheStats[] {
  const stats: CacheStats[] = [];

  for (const [name, getStats] of cacheRegistry) {
    try {
      stats.push(getStats());
    } catch (error) {
      logger.warn(`Failed to get stats for cache ${name}:`, error);
      stats.push({ name, entries: -1 });
    }
  }

  return stats;
}

export function getMemorySnapshot(): MemorySnapshot {
  const heap = getHeapStats();
  const caches = getCacheStats();
  const totalCacheEntries = caches.reduce((sum, c) => sum + Math.max(0, c.entries), 0);

  return {
    timestamp: new Date().toISOString(),
    heap,
    caches,
    totalCacheEntries,
  };
}

function toMonitoringCacheStats(cache: CacheStats): MonitoringCacheStats {
  return {
    name: cache.name,
    entries: cache.entries,
    ...(cache.maxEntries !== undefined ? { maxEntries: cache.maxEntries } : {}),
    ...(cache.estimatedSizeBytes !== undefined
      ? { estimatedSizeBytes: cache.estimatedSizeBytes }
      : {}),
    ...(cache.backend !== undefined ? { backend: cache.backend } : {}),
  };
}

export function getTopCacheStats(caches: CacheStats[], limit = 8): MonitoringCacheStats[] {
  return [...caches]
    .filter((cache) => cache.entries > 0)
    .sort((a, b) => b.entries - a.entries || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(toMonitoringCacheStats);
}

export function getMemoryMonitoringLogContext(
  snapshot: MemorySnapshot,
  topCacheLimit = 8,
): MemoryMonitoringLogContext {
  const { heap } = snapshot;

  return {
    heapUsedMB: heap.usedHeapSizeMB,
    heapTotalMB: heap.totalHeapSizeMB,
    heapLimitMB: heap.heapSizeLimitMB,
    heapUsedPercent: heap.heapUsedPercent,
    rssMB: heap.rss,
    totalCacheEntries: snapshot.totalCacheEntries,
    topCaches: getTopCacheStats(snapshot.caches, topCacheLimit),
  };
}

export function getMemoryMonitoringConfig(env: MemoryMonitoringEnv): MemoryMonitoringConfig {
  const enabled = env.get("ENABLE_MEMORY_MONITORING") === "true";
  const rawInterval = env.get("MEMORY_MONITORING_INTERVAL_MS");
  const parsedInterval = Number.parseInt(
    rawInterval ?? String(DEFAULT_MEMORY_MONITORING_INTERVAL_MS),
    10,
  );
  const intervalMs = Number.isFinite(parsedInterval) && parsedInterval > 0
    ? parsedInterval
    : DEFAULT_MEMORY_MONITORING_INTERVAL_MS;

  return { enabled, intervalMs };
}

function parseRequiredPositiveNumber(raw: string | null | undefined, name: string): number {
  const value = raw?.trim() ?? "";
  const parsed = Number(value);
  if (value === "" || !Number.isFinite(parsed) || parsed <= 0) {
    throw INVALID_ARGUMENT.create({
      detail: `${name} must be a positive number when MEMORY_RECYCLE_ENABLED=true`,
    });
  }
  return parsed;
}

/** Resolve the process-owner RSS recycle policy. The policy is off unless explicitly enabled. */
export function getMemoryRecycleConfig(env: MemoryMonitoringEnv): MemoryRecycleConfig {
  const enabled = env.get("MEMORY_RECYCLE_ENABLED")?.trim();
  if (enabled === undefined || enabled === "" || enabled === "false") {
    return { enabled: false };
  }
  if (enabled !== "true") {
    throw INVALID_ARGUMENT.create({
      detail: 'MEMORY_RECYCLE_ENABLED must be "true" or "false" when set',
    });
  }

  const rssThresholdMB = parseRequiredPositiveNumber(
    env.get("MEMORY_RECYCLE_RSS_THRESHOLD_MB"),
    "MEMORY_RECYCLE_RSS_THRESHOLD_MB",
  );
  const consecutiveSamples = parseRequiredPositiveNumber(
    env.get("MEMORY_RECYCLE_CONSECUTIVE_SAMPLES"),
    "MEMORY_RECYCLE_CONSECUTIVE_SAMPLES",
  );
  if (!Number.isInteger(consecutiveSamples)) {
    throw INVALID_ARGUMENT.create({
      detail:
        "MEMORY_RECYCLE_CONSECUTIVE_SAMPLES must be a positive integer when MEMORY_RECYCLE_ENABLED=true",
    });
  }

  return { enabled: true, rssThresholdMB, consecutiveSamples };
}

export function getMemoryRecycleEvaluation(
  rssMB: number,
  config: MemoryRecycleConfig,
  state: MemoryRecycleState,
): MemoryRecycleEvaluation {
  if (!config.enabled || state.notified) return { state, shouldNotify: false };

  if (rssMB < config.rssThresholdMB) {
    return {
      state: { consecutiveSamples: 0, notified: false },
      shouldNotify: false,
    };
  }

  const consecutiveSamples = state.consecutiveSamples + 1;
  const shouldNotify = consecutiveSamples >= config.consecutiveSamples;
  return {
    state: { consecutiveSamples, notified: shouldNotify },
    shouldNotify,
  };
}

function roundMemoryMB(value: number): number {
  return Math.round(value * 100) / 100;
}

export function getInitialRapidHeapGrowthState(initialHeapUsedMB: number): RapidHeapGrowthState {
  return {
    lastHeapUsedMB: initialHeapUsedMB,
    pending: undefined,
  };
}

export function getRapidHeapGrowthEvaluation(
  input: RapidHeapGrowthEvaluationInput,
): RapidHeapGrowthEvaluation {
  const intervalGrowthMB = roundMemoryMB(input.currentHeapUsedMB - input.previousHeapUsedMB);

  if (input.pending) {
    const sustainedGrowthMB = roundMemoryMB(
      input.currentHeapUsedMB - input.pending.baselineHeapUsedMB,
    );
    if (sustainedGrowthMB > input.thresholdMB) {
      if (
        input.currentHeapUsedPercent !== undefined &&
        input.memoryPressureWarningThresholdPercent !== undefined &&
        input.currentHeapUsedPercent <= input.memoryPressureWarningThresholdPercent
      ) {
        return {
          shouldWarn: false,
          pending: input.pending,
        };
      }

      return {
        shouldWarn: true,
        growthMB: sustainedGrowthMB,
        observedGrowthMB: input.pending.observedGrowthMB,
      };
    }
    return { shouldWarn: false };
  }

  if (intervalGrowthMB > input.thresholdMB) {
    return {
      shouldWarn: false,
      pending: {
        baselineHeapUsedMB: input.previousHeapUsedMB,
        observedGrowthMB: intervalGrowthMB,
      },
    };
  }

  return { shouldWarn: false };
}

export function getMemoryMonitoringState(): MemoryMonitoringState {
  return {
    active: memoryCheckInterval !== undefined,
    intervalMs: memoryCheckIntervalMs,
  };
}

export async function forceGC(): Promise<boolean> {
  const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
  if (typeof gc !== "function") {
    // GC not exposed; pass --v8-flags=--expose-gc to enable
    return false;
  }

  try {
    gc();
    return true;
  } catch (error) {
    logger.debug("Exposed garbage collection failed", { error });
    return false;
  }
}

export function startMemoryMonitoring(
  intervalMs = DEFAULT_MEMORY_MONITORING_INTERVAL_MS,
  options: MemoryMonitoringOptions = {},
): void {
  if (memoryCheckInterval) clearInterval(memoryCheckInterval);

  logger.info(`Starting memory monitoring (interval: ${intervalMs}ms)`);
  memoryCheckIntervalMs = intervalMs;
  const rapidGrowthState = getInitialRapidHeapGrowthState(getHeapStats().usedHeapSizeMB);
  lastHeapUsed = rapidGrowthState.lastHeapUsedMB;
  pendingRapidHeapGrowth = rapidGrowthState.pending;
  let recycleState: MemoryRecycleState = { consecutiveSamples: 0, notified: false };

  memoryCheckInterval = runOutsideRequests(() =>
    setInterval(() => {
      const snapshot = getMemorySnapshot();
      const { heap } = snapshot;
      const monitoringContext = getMemoryMonitoringLogContext(snapshot);

      if (options.recycle?.enabled && options.onRecycle && heap.rss !== undefined) {
        const evaluation = getMemoryRecycleEvaluation(heap.rss, options.recycle, recycleState);
        recycleState = evaluation.state;
        if (evaluation.shouldNotify) {
          const event: MemoryRecycleEvent = {
            rssMB: heap.rss,
            rssThresholdMB: options.recycle.rssThresholdMB,
            consecutiveSamples: recycleState.consecutiveSamples,
          };
          logger.warn("RSS recycle threshold reached", event);
          void Promise.resolve()
            .then(() => options.onRecycle?.(event))
            .catch((error) => logger.warn("Memory recycle callback failed", { error }));
        }
      }

      logger.info("Memory status", monitoringContext);

      const thresholdPercent = heapGrowthWarningThreshold * 100;
      if (heap.heapUsedPercent > thresholdPercent) {
        logger.warn("HIGH MEMORY USAGE", {
          heapUsedPercent: heap.heapUsedPercent,
          threshold: thresholdPercent,
          topCaches: monitoringContext.topCaches,
          caches: snapshot.caches.map((c) => `${c.name}: ${c.entries}`).join(", "),
        });
      }

      const rapidGrowthEvaluation = getRapidHeapGrowthEvaluation({
        previousHeapUsedMB: lastHeapUsed,
        currentHeapUsedMB: heap.usedHeapSizeMB,
        currentHeapUsedPercent: heap.heapUsedPercent,
        pending: pendingRapidHeapGrowth,
        thresholdMB: HEAP_RAPID_GROWTH_THRESHOLD_MB,
        memoryPressureWarningThresholdPercent: thresholdPercent,
      });
      pendingRapidHeapGrowth = rapidGrowthEvaluation.pending;
      if (rapidGrowthEvaluation.shouldWarn) {
        logger.warn("Rapid heap growth detected", {
          growthMB: rapidGrowthEvaluation.growthMB,
          observedGrowthMB: rapidGrowthEvaluation.observedGrowthMB,
          intervalMs,
          topCaches: monitoringContext.topCaches,
        });
      }

      lastHeapUsed = heap.usedHeapSizeMB;
    }, intervalMs)
  );
}

export function startConfiguredMemoryMonitoring(
  env: MemoryMonitoringEnv,
  options: Pick<MemoryMonitoringOptions, "onRecycle"> = {},
): MemoryMonitoringConfig {
  const config = getMemoryMonitoringConfig(env);
  const recycle = options.onRecycle ? getMemoryRecycleConfig(env) : { enabled: false } as const;
  if (!config.enabled && !recycle.enabled) return config;

  startMemoryMonitoring(config.intervalMs, { recycle, onRecycle: options.onRecycle });
  logger.info("Memory monitoring enabled", {
    intervalMs: config.intervalMs,
    recycleEnabled: recycle.enabled,
  });

  const initialSnapshot = getMemorySnapshot();
  logger.info("Initial memory state", {
    heapUsedMB: initialSnapshot.heap.usedHeapSizeMB,
    heapLimitMB: initialSnapshot.heap.heapSizeLimitMB,
    cacheCount: initialSnapshot.caches.length,
  });

  return config.enabled ? config : { ...config, enabled: true };
}

export function stopMemoryMonitoring(): void {
  if (!memoryCheckInterval) return;

  clearInterval(memoryCheckInterval);
  memoryCheckInterval = undefined;
  memoryCheckIntervalMs = undefined;
  pendingRapidHeapGrowth = undefined;
  logger.info("Memory monitoring stopped");
}

export function setHeapWarningThreshold(threshold: number): void {
  heapGrowthWarningThreshold = Math.max(0.1, Math.min(0.99, threshold));
}

/**
 * Memory pressure thresholds - should match pressure.ts defaults for consistency.
 * Uses same env vars: MEMORY_WARNING_THRESHOLD (default: 65), MEMORY_CRITICAL_THRESHOLD (default: 80)
 */
function getMemoryThreshold(envVar: string, fallback: number): number {
  try {
    const value = getEnv(envVar);
    if (!value) return fallback;

    const parsed = Number.parseInt(value, 10);
    if (Number.isNaN(parsed)) return fallback;

    return parsed;
  } catch (_) {
    /* expected: Deno.env.get may fail without --allow-env */
    return fallback;
  }
}

export const DEFAULT_PROFILER_WARNING_THRESHOLD = 65;
export const DEFAULT_PROFILER_CRITICAL_THRESHOLD = 80;

const PROFILER_WARNING_THRESHOLD = getMemoryThreshold(
  "MEMORY_WARNING_THRESHOLD",
  DEFAULT_PROFILER_WARNING_THRESHOLD,
);
const PROFILER_CRITICAL_THRESHOLD = getMemoryThreshold(
  "MEMORY_CRITICAL_THRESHOLD",
  DEFAULT_PROFILER_CRITICAL_THRESHOLD,
);

export interface MemoryPressureThresholds {
  warning: number;
  critical: number;
}

/** Pure threshold evaluation. Runtime env overrides are passed by `checkMemoryPressure`. */
export function evaluateMemoryPressure(
  heapUsedPercent: number,
  thresholds: MemoryPressureThresholds = {
    warning: DEFAULT_PROFILER_WARNING_THRESHOLD,
    critical: DEFAULT_PROFILER_CRITICAL_THRESHOLD,
  },
): { critical: boolean; warning: boolean } {
  const critical = heapUsedPercent >= thresholds.critical;
  return {
    critical,
    warning: critical || heapUsedPercent >= thresholds.warning,
  };
}

export function checkMemoryPressure(): {
  critical: boolean;
  warning: boolean;
  heapUsedPercent: number;
} {
  const heap = getHeapStats();
  const heapUsedPercent = heap.heapUsedPercent;
  const { critical, warning } = evaluateMemoryPressure(heapUsedPercent, {
    warning: PROFILER_WARNING_THRESHOLD,
    critical: PROFILER_CRITICAL_THRESHOLD,
  });

  if (critical) {
    logger.error("CRITICAL MEMORY PRESSURE", {
      heapUsedPercent,
      usedMB: heap.usedHeapSizeMB,
      limitMB: heap.heapSizeLimitMB,
      threshold: PROFILER_CRITICAL_THRESHOLD,
    });
  }

  return { critical, warning, heapUsedPercent };
}

export type { MemorySnapshot as MemorySnapshotType };
