/**
 * In-memory cache for project environment variables with TTL and request deduplication.
 *
 * Cache authority is the complete project/environment/credential scope. Neither a
 * tenant-supplied environment ID nor a reusable platform credential may alias a
 * different project's cached secrets.
 *
 * A transient upstream failure (an attempt timeout, a connection failure, or a
 * 408/429/502/503/504 response) is retried with jittered backoff inside one
 * total deadline. If every attempt fails transiently, the last value fetched
 * for the exact same scope is served for a bounded staleness window. Any other
 * failure, including a rejected credential, is never retried, drops the
 * retained value and fails closed.
 *
 * @module server/project-env/cache
 */

import { createProjectEnvSnapshot } from "./snapshot.ts";
import {
  isTransientProjectEnvFailure,
  markTransientProjectEnvFailure,
} from "./transient-failure.ts";
import { isErrorAcrossRealms } from "#veryfront/platform/compat/error-introspection.ts";
import { getBaseLogger } from "#veryfront/utils";
import {
  CACHE_ERROR,
  SERVICE_OVERLOADED,
  TIMEOUT_ERROR,
  type VeryfrontError,
} from "#veryfront/errors";

const logger = getBaseLogger("PROJECT-ENV").component("project-env-cache");

export interface ProjectEnvironmentScope {
  /** Canonical project slug authorized by the credential. */
  projectSlug: string;
  /** Canonical project ID when the control plane supplied one. */
  projectId?: string;
  environmentId: string;
  /** The credential that authorizes the read. Entries are kept apart by it. */
  token: string;
  /** The project's own token, when `token` is a visitor's session. */
  projectToken?: string;
}

interface CacheEntry {
  vars: Record<string, string>;
  fetchedAt: number;
  environmentId: string;
}

interface FailureEntry {
  error: unknown;
  failedAt: number;
  environmentId: string;
}

const replayedProjectEnvironmentFailures = new WeakMap<object, unknown>();

class ReplayedProjectEnvironmentFailure extends Error {
  constructor(error: unknown) {
    super("Project environment request reused a cached failure");
    this.name = "ReplayedProjectEnvironmentFailure";
    replayedProjectEnvironmentFailures.set(this, error);
  }
}

export function unwrapReplayedProjectEnvironmentFailure(
  error: unknown,
): { error: unknown; replayed: boolean } {
  if (
    typeof error === "object" && error !== null &&
    replayedProjectEnvironmentFailures.has(error)
  ) {
    return {
      error: replayedProjectEnvironmentFailures.get(error),
      replayed: true,
    };
  }
  return { error, replayed: false };
}

type Fetcher = (
  scope: ProjectEnvironmentScope,
  signal: AbortSignal,
) => Promise<Record<string, string>>;

export interface EnvironmentVariableCacheOptions {
  /** Maximum time allowed for one upstream attempt. */
  fetchTimeoutMs?: number;
  /** Maximum time for all attempts and backoff of one cache-owned fetch. */
  totalFetchTimeoutMs?: number;
  /** Maximum upstream attempts per fetch, including the first. One disables retry. */
  maxAttempts?: number;
  /** Backoff ceiling before the second attempt; it doubles for each later attempt. */
  retryBaseDelayMs?: number;
  /** Upper bound for one backoff delay. */
  retryMaxDelayMs?: number;
  /**
   * How long past its TTL a value may still be served when a refresh fails
   * transiently. Zero disables stale-if-error.
   */
  staleIfErrorMs?: number;
  /** Random source in [0, 1) for backoff jitter. */
  random?: () => number;
  /** Maximum number of distinct upstream fetches across all projects. */
  maxInflight?: number;
  /** Maximum number of distinct upstream fetches for one canonical project. */
  maxInflightPerProject?: number;
  /**
   * How long a failed fetch is rethrown before the upstream is retried.
   * Collapses per-request refetch storms during a persistent upstream refusal
   * without ever serving stale or empty data. Zero disables negative caching.
   */
  failureTtlMs?: number;
  /** Mark replayed failures so an error boundary can suppress duplicate reporting. */
  markFailureReplays?: boolean;
}

/** Max number of scoped environments to cache. Evicts oldest entry when exceeded. */
const DEFAULT_MAX_ENTRIES = 100;
/**
 * Retry budget. The runtime request deadline (75 s by default) wraps page
 * rendering and control-plane run execution, and the environment load runs
 * inside it before the handler. Three attempts of at most 8 s, with at most
 * 250 ms and 500 ms of backoff, fit a 20 s total, which leaves most of the
 * request deadline for the handler itself.
 */
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_TOTAL_FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 1_000;
/** Do not start an attempt with less time than this left in the total deadline. */
const MIN_ATTEMPT_BUDGET_MS = 1_000;
/**
 * Long enough to bridge an upstream restart or database failover, short
 * enough that a lasting outage still surfaces as a failure.
 */
const DEFAULT_STALE_IF_ERROR_MS = 5 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 5_000;
const DEFAULT_MAX_INFLIGHT = 100;
const DEFAULT_MAX_INFLIGHT_PER_PROJECT = 10;
const encodeText = TextEncoder.prototype.encode;
const subtleDigest = crypto.subtle.digest.bind(crypto.subtle);
const textEncoder = new TextEncoder();

function frame(value: string): string {
  return `${value.length}:${value}`;
}

async function digestCredential(token: string): Promise<string> {
  const bytes = encodeText.call(textEncoder, token);
  const digest = await subtleDigest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function buildCacheKey(scope: ProjectEnvironmentScope): Promise<string> {
  const credentialPrincipal = await digestCredential(scope.token);
  return [
    "project-env-v2",
    frame(scope.projectSlug),
    frame(scope.projectId ?? ""),
    frame(scope.environmentId),
    credentialPrincipal,
  ].join("|");
}

function normalizeScope(scope: ProjectEnvironmentScope): ProjectEnvironmentScope {
  const projectSlug = scope?.projectSlug;
  const projectId = scope?.projectId;
  const environmentId = scope?.environmentId;
  const token = scope?.token;
  const projectToken = scope?.projectToken || undefined;

  if (typeof projectSlug !== "string" || !projectSlug.trim()) {
    throw new TypeError("Project environment scope requires a slug");
  }
  if (projectId !== undefined && (typeof projectId !== "string" || !projectId.trim())) {
    throw new TypeError("Project environment scope project ID must be a non-empty string");
  }
  if (typeof environmentId !== "string" || !environmentId.trim()) {
    throw new TypeError("Project environment scope requires an environment ID");
  }
  if (typeof token !== "string" || !token) {
    throw new TypeError("Project environment scope requires a credential");
  }

  return Object.freeze({
    projectSlug,
    projectId,
    environmentId,
    token,
    ...(projectToken && { projectToken }),
  });
}

interface Epoch {
  global: number;
  environment: number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timeoutId);
      reject(abortReason(signal));
    };
    const timeoutId = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface InflightEntry {
  controller: AbortController;
  environmentId: string;
  epoch: Epoch;
  key: string;
  projectSlug: string;
  promise: Promise<Record<string, string>>;
  removed: boolean;
  scope: ProjectEnvironmentScope;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  // Every internal abort passes a typed Error, but the typed error contract
  // must hold even for an unexpected non-Error reason.
  if (isErrorAcrossRealms(reason)) return reason;
  return CACHE_ERROR.create({
    detail: "Project environment fetch was cancelled",
    ...(reason === undefined || reason === null ? {} : { cause: reason }),
  });
}

function invalidatedError(): VeryfrontError {
  return CACHE_ERROR.create({
    detail: "Project environment fetch was invalidated",
  });
}

export class EnvironmentVariableCache {
  private cache = new Map<string, CacheEntry>();
  private failures = new Map<string, FailureEntry>();
  private inflight = new Map<string, InflightEntry>();
  private inflightByProject = new Map<string, number>();
  private fetcher: Fetcher;
  private ttlMs: number;
  private maxEntries: number;
  private fetchTimeoutMs: number;
  private totalFetchTimeoutMs: number;
  private maxAttempts: number;
  private retryBaseDelayMs: number;
  private retryMaxDelayMs: number;
  private staleIfErrorMs: number;
  private random: () => number;
  private maxInflight: number;
  private maxInflightPerProject: number;
  private failureTtlMs: number;
  private markFailureReplays: boolean;
  private globalEpoch = 0;
  private environmentEpochs = new Map<string, number>();

  constructor(
    fetcher: Fetcher,
    ttlMs = 60_000,
    maxEntries = DEFAULT_MAX_ENTRIES,
    options: EnvironmentVariableCacheOptions = {},
  ) {
    this.fetcher = fetcher;
    this.ttlMs = nonNegativeInteger(ttlMs, "ttlMs");
    this.maxEntries = nonNegativeInteger(maxEntries, "maxEntries");
    this.fetchTimeoutMs = positiveInteger(
      options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
      "fetchTimeoutMs",
    );
    this.totalFetchTimeoutMs = positiveInteger(
      options.totalFetchTimeoutMs ?? DEFAULT_TOTAL_FETCH_TIMEOUT_MS,
      "totalFetchTimeoutMs",
    );
    this.maxAttempts = positiveInteger(
      options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      "maxAttempts",
    );
    this.retryBaseDelayMs = nonNegativeInteger(
      options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
      "retryBaseDelayMs",
    );
    this.retryMaxDelayMs = nonNegativeInteger(
      options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
      "retryMaxDelayMs",
    );
    this.staleIfErrorMs = nonNegativeInteger(
      options.staleIfErrorMs ?? DEFAULT_STALE_IF_ERROR_MS,
      "staleIfErrorMs",
    );
    if (options.random !== undefined && typeof options.random !== "function") {
      throw new TypeError("random must be a function");
    }
    this.random = options.random ?? Math.random;
    this.maxInflight = positiveInteger(
      options.maxInflight ?? DEFAULT_MAX_INFLIGHT,
      "maxInflight",
    );
    this.maxInflightPerProject = positiveInteger(
      options.maxInflightPerProject ?? DEFAULT_MAX_INFLIGHT_PER_PROJECT,
      "maxInflightPerProject",
    );
    this.failureTtlMs = nonNegativeInteger(
      options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS,
      "failureTtlMs",
    );
    this.markFailureReplays = options.markFailureReplays === true;
  }

  async get(scope: ProjectEnvironmentScope): Promise<Record<string, string>> {
    const normalizedScope = normalizeScope(scope);
    const epoch = this.captureEpoch(normalizedScope.environmentId);
    const key = await buildCacheKey(normalizedScope);

    // Invalidations that occur while the credential digest is being computed
    // also invalidate this request. It must not join work from the newer epoch.
    if (!this.isCurrentEpoch(normalizedScope.environmentId, epoch)) {
      throw invalidatedError();
    }

    const cached = this.cache.get(key);
    const now = Date.now();

    if (cached && now - cached.fetchedAt < this.ttlMs) {
      return cached.vars;
    }

    // Deduplicate only requests with exactly the same canonical identity and
    // credential principal. A shared environment ID is never sufficient.
    const existing = this.inflight.get(key);
    if (existing) {
      if (!this.markFailureReplays) return existing.promise;
      return existing.promise.catch((error) => {
        throw new ReplayedProjectEnvironmentFailure(error);
      });
    }

    // Rethrow a recent upstream failure instead of starting another fetch so a
    // persistent refusal produces one upstream fetch per TTL window instead of
    // one per request. Only a transient failure may serve this scope's own
    // retained value; every other failure fails closed.
    const failure = this.failures.get(key);
    if (failure) {
      if (now - failure.failedAt < this.failureTtlMs) {
        if (isTransientProjectEnvFailure(failure.error)) {
          const stale = this.staleValue(key, now);
          if (stale) return stale;
        }
        if (this.markFailureReplays) {
          throw new ReplayedProjectEnvironmentFailure(failure.error);
        }
        throw failure.error;
      }
      this.failures.delete(key);
    }

    this.assertAdmission(normalizedScope.projectSlug);

    const controller = new AbortController();
    const start = Promise.withResolvers<InflightEntry>();
    const promise = start.promise.then((entry) => this.fetch(entry));
    const entry: InflightEntry = {
      controller,
      environmentId: normalizedScope.environmentId,
      epoch,
      key,
      projectSlug: normalizedScope.projectSlug,
      promise,
      removed: false,
      scope: normalizedScope,
    };

    this.addInflight(entry);
    start.resolve(entry);
    return promise;
  }

  invalidate(environmentId?: string): void {
    if (!environmentId) {
      this.globalEpoch++;
      this.environmentEpochs.clear();
      this.cache.clear();
      this.failures.clear();
      for (const entry of [...this.inflight.values()]) {
        this.invalidateInflight(entry);
      }
      return;
    }

    this.environmentEpochs.set(
      environmentId,
      (this.environmentEpochs.get(environmentId) ?? 0) + 1,
    );

    for (const [key, entry] of this.cache) {
      if (entry.environmentId === environmentId) this.cache.delete(key);
    }

    for (const [key, failure] of this.failures) {
      if (failure.environmentId === environmentId) this.failures.delete(key);
    }

    for (const entry of [...this.inflight.values()]) {
      if (entry.environmentId === environmentId) this.invalidateInflight(entry);
    }
  }

  private async fetch(entry: InflightEntry): Promise<Record<string, string>> {
    const { controller, scope } = entry;
    const deadline = Date.now() + this.totalFetchTimeoutMs;
    const minAttemptBudgetMs = Math.min(MIN_ATTEMPT_BUDGET_MS, this.fetchTimeoutMs);

    try {
      for (let attempt = 1;; attempt++) {
        let fetched: Record<string, string>;
        try {
          fetched = await this.attempt(
            entry,
            Math.min(this.fetchTimeoutMs, Math.max(1, deadline - Date.now())),
          );
        } catch (error) {
          if (!this.mayRetry(entry, error, attempt)) throw error;
          const delayMs = this.retryDelay(attempt);
          if (deadline - Date.now() - delayMs < minAttemptBudgetMs) throw error;
          logger.warn("Retrying project environment fetch after a transient failure", {
            projectSlug: scope.projectSlug,
            environmentId: scope.environmentId,
            attempt,
            delayMs,
            error: errorMessage(error),
          });
          await sleep(delayMs, controller.signal);
          continue;
        }

        if (controller.signal.aborted) throw abortReason(controller.signal);
        if (!this.isCurrentEpoch(scope.environmentId, entry.epoch)) {
          throw invalidatedError();
        }

        const vars = createProjectEnvSnapshot(fetched) as Record<string, string>;

        // Recheck immediately before commit. Invalidation aborts registered work,
        // while the epoch prevents an older result from racing a replacement.
        if (controller.signal.aborted) throw abortReason(controller.signal);
        if (!this.isCurrentEpoch(scope.environmentId, entry.epoch)) {
          throw invalidatedError();
        }

        this.failures.delete(entry.key);
        this.cache.delete(entry.key);
        this.cache.set(entry.key, {
          vars,
          fetchedAt: Date.now(),
          environmentId: scope.environmentId,
        });
        this.evictIfNeeded();
        return vars;
      }
    } catch (error) {
      // Invalidated work must neither poison the newer epoch with its
      // cancellation error nor touch values the newer epoch owns.
      if (!this.isCurrentEpoch(scope.environmentId, entry.epoch)) throw error;

      const transient = isTransientProjectEnvFailure(error);
      // Environment variables are an authorization-sensitive input. After a
      // refusal or an invalid response the retained value must never be
      // served again, or credential revocation would fail open.
      if (!transient) this.cache.delete(entry.key);

      if (this.failureTtlMs > 0) {
        this.failures.delete(entry.key);
        this.failures.set(entry.key, {
          error,
          failedAt: Date.now(),
          environmentId: scope.environmentId,
        });
        this.evictFailuresIfNeeded();
      }

      const stale = transient ? this.staleValue(entry.key, Date.now()) : undefined;
      if (stale) {
        logger.warn("Serving the last project environment after a transient fetch failure", {
          projectSlug: scope.projectSlug,
          environmentId: scope.environmentId,
          staleForMs: Date.now() - (this.cache.get(entry.key)?.fetchedAt ?? Date.now()),
          error: errorMessage(error),
        });
        return stale;
      }
      throw error;
    } finally {
      this.removeInflight(entry);
    }
  }

  /** Run one upstream attempt under its own deadline and the entry's cancellation. */
  private async attempt(
    entry: InflightEntry,
    timeoutMs: number,
  ): Promise<Record<string, string>> {
    const parent = entry.controller.signal;
    const controller = new AbortController();
    const timeoutError = markTransientProjectEnvFailure(TIMEOUT_ERROR.create({
      detail: "Project environment fetch timed out",
    }));
    const timeoutId = setTimeout(() => controller.abort(timeoutError), timeoutMs);
    const onParentAbort = () => controller.abort(parent.reason);
    if (parent.aborted) onParentAbort();
    else parent.addEventListener("abort", onParentAbort, { once: true });

    let removeAbortListener = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(abortReason(controller.signal));
      removeAbortListener = () => controller.signal.removeEventListener("abort", onAbort);
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      const fetched = await Promise.race([
        this.fetcher(entry.scope, controller.signal),
        aborted,
      ]);
      if (controller.signal.aborted) throw abortReason(controller.signal);
      return fetched;
    } finally {
      clearTimeout(timeoutId);
      removeAbortListener();
      parent.removeEventListener("abort", onParentAbort);
    }
  }

  private mayRetry(entry: InflightEntry, error: unknown, attempt: number): boolean {
    return attempt < this.maxAttempts &&
      isTransientProjectEnvFailure(error) &&
      !entry.controller.signal.aborted &&
      this.isCurrentEpoch(entry.scope.environmentId, entry.epoch);
  }

  /** Full-jitter exponential backoff before attempt `attempt + 1`. */
  private retryDelay(attempt: number): number {
    const ceiling = Math.min(
      this.retryMaxDelayMs,
      this.retryBaseDelayMs * 2 ** (attempt - 1),
    );
    const jitter = Math.min(Math.max(this.random(), 0), 1);
    return Math.floor(ceiling * jitter);
  }

  /** The exact scope's retained value, while it is inside the staleness window. */
  private staleValue(key: string, now: number): Record<string, string> | undefined {
    if (this.staleIfErrorMs === 0) return undefined;
    const entry = this.cache.get(key);
    if (!entry || now - entry.fetchedAt >= this.ttlMs + this.staleIfErrorMs) return undefined;
    return entry.vars;
  }

  private captureEpoch(environmentId: string): Epoch {
    return {
      global: this.globalEpoch,
      environment: this.environmentEpochs.get(environmentId) ?? 0,
    };
  }

  private isCurrentEpoch(environmentId: string, epoch: Epoch): boolean {
    return epoch.global === this.globalEpoch &&
      epoch.environment === (this.environmentEpochs.get(environmentId) ?? 0);
  }

  private assertAdmission(projectSlug: string): void {
    const projectInflight = this.inflightByProject.get(projectSlug) ?? 0;
    if (
      this.inflight.size >= this.maxInflight ||
      projectInflight >= this.maxInflightPerProject
    ) {
      throw SERVICE_OVERLOADED.create({
        detail: "Project environment fetch concurrency limit reached",
      });
    }
  }

  private addInflight(entry: InflightEntry): void {
    this.inflight.set(entry.key, entry);
    this.inflightByProject.set(
      entry.projectSlug,
      (this.inflightByProject.get(entry.projectSlug) ?? 0) + 1,
    );
  }

  private removeInflight(entry: InflightEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    if (this.inflight.get(entry.key) === entry) this.inflight.delete(entry.key);

    const count = this.inflightByProject.get(entry.projectSlug) ?? 0;
    if (count <= 1) this.inflightByProject.delete(entry.projectSlug);
    else this.inflightByProject.set(entry.projectSlug, count - 1);
  }

  private invalidateInflight(entry: InflightEntry): void {
    this.removeInflight(entry);
    entry.controller.abort(invalidatedError());
  }

  /** Evict oldest recorded failures when they exceed maxEntries. */
  private evictFailuresIfNeeded(): void {
    if (this.failures.size <= this.maxEntries) return;
    const excess = this.failures.size - this.maxEntries;
    let removed = 0;
    for (const key of this.failures.keys()) {
      if (removed >= excess) break;
      this.failures.delete(key);
      removed++;
    }
  }

  /** Evict oldest entries when cache exceeds maxEntries. */
  private evictIfNeeded(): void {
    if (this.cache.size <= this.maxEntries) return;
    const excess = this.cache.size - this.maxEntries;
    let removed = 0;
    for (const key of this.cache.keys()) {
      if (removed >= excess) break;
      this.cache.delete(key);
      removed++;
    }
  }
}
