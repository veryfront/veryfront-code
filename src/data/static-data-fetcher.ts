import type { CacheManager } from "./data-fetching-cache.ts";
import { isDataControlResult, toDataControlResult } from "./helpers.ts";
import { validateDataResult } from "./data-result-validation.ts";
import type { DataContext, PageWithData, StaticDataResult } from "./types.ts";
import { serverLogger } from "#veryfront/utils";
import { DATA_FETCH_TIMEOUT_MS } from "#veryfront/config/defaults.ts";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import { TimeoutError, withDeadlineSignal } from "#veryfront/rendering/utils/stream-utils.ts";
import { getSemaphore } from "#veryfront/utils/semaphore.ts";
import {
  MAX_CONCURRENT_REVALIDATIONS,
  REVALIDATION_PER_PROJECT_LIMIT,
  REVALIDATION_TIMEOUT_MS,
} from "#veryfront/utils/constants/cache.ts";
import { SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { CircuitBreakerOpen, getCircuitBreaker } from "#veryfront/utils/circuit-breaker.ts";
import { runInRagStoreProjectDir } from "#veryfront/embedding/host-rag-store.ts";

/** Semaphore to limit concurrent revalidations and prevent resource exhaustion */
const revalidationSemaphore = getSemaphore("revalidation", MAX_CONCURRENT_REVALIDATIONS, {
  acquireTimeoutMs: 5000, // Don't wait more than 5s for a permit
});

/**
 * Per-project revalidation tracking for multi-tenant fairness.
 * Prevents one project with many stale entries from starving other projects.
 *
 * Bounded in practice: an entry is created on slot acquire and deleted in
 * releaseRevalidationSlot once its count returns to 0, so the map only holds
 * projects with in-flight revalidations. Its high-water mark is the number of
 * projects revalidating concurrently, not the total number of projects seen.
 */
const projectRevalidationCounts = new Map<string, number>();

/** Acquire a revalidation slot for a project (returns false if at per-project limit) */
function acquireRevalidationSlot(projectId: string): boolean {
  if (REVALIDATION_PER_PROJECT_LIMIT <= 0) return true;

  const current = projectRevalidationCounts.get(projectId) ?? 0;
  if (current >= REVALIDATION_PER_PROJECT_LIMIT) return false;

  projectRevalidationCounts.set(projectId, current + 1);
  return true;
}

/** Release a revalidation slot for a project */
function releaseRevalidationSlot(projectId: string): void {
  const current = projectRevalidationCounts.get(projectId) ?? 0;

  if (current <= 1) {
    projectRevalidationCounts.delete(projectId);
    return;
  }

  projectRevalidationCounts.set(projectId, current - 1);
}

function resolveProjectId(context: DataContext, fallback: string): string {
  return context.request?.headers?.get("x-project-id") ?? context.url?.hostname ?? fallback;
}

/** The context a static data function sees: no request, no query. */
export type StaticDataContext = Omit<DataContext, "request" | "query">;

/** Runs a static data function within `timeoutMs`. */
type StaticDataHandler = (context: StaticDataContext, timeoutMs: number) => unknown;

export interface StaticDataFetchOptions {
  modulePath?: string;
  /** Project directory a host-run `getStaticData` resolves relative store paths against. */
  projectDir?: string;
  /**
   * Runs the module's `getStaticData` somewhere other than this realm, such as
   * its project worker. The cache and revalidation behave exactly as they do
   * for a function the host imported.
   */
  runStaticData?: (context: StaticDataContext, timeoutMs: number) => Promise<unknown>;
}

export class StaticDataFetcher {
  private pendingRevalidations = new Map<string, Promise<void>>();

  constructor(private cacheManager: CacheManager) {}

  async fetch(
    pageModule: Pick<PageWithData, "getStaticData">,
    context: DataContext,
    options: StaticDataFetchOptions = {},
  ): Promise<StaticDataResult> {
    const hostStaticData = pageModule.getStaticData;
    const getStaticData: StaticDataHandler | undefined = options.runStaticData ??
      (typeof hostStaticData === "function"
        // A data function on the host uses the same project-relative store
        // as the project's API routes, on first fetch and on revalidation.
        ? (staticContext) =>
          runInRagStoreProjectDir(options.projectDir, () => hostStaticData(staticContext))
        : undefined);
    if (getStaticData === undefined) return { props: {} };

    const pathname = context.url?.pathname ?? "unknown";
    const cacheKey = this.cacheManager.createCacheKey(context, options.modulePath);

    // No caching in preview mode (cacheKey is null)
    if (!cacheKey) {
      return withSpan("data.fetch_static", () => this.fetchFreshNoCache(getStaticData, context), {
        "data.fetch_method": "getStaticData",
        "data.pathname": pathname,
        "data.cache": "disabled",
      });
    }

    const cached = await withSpan(
      SpanNames.DATA_CACHE_GET,
      () => Promise.resolve(this.cacheManager.get(cacheKey)),
      { "data.cache_key": cacheKey, "data.pathname": pathname },
    );

    if (!cached) {
      return withSpan(
        "data.fetch_static",
        () => this.fetchFresh(getStaticData, context, cacheKey),
        {
          "data.fetch_method": "getStaticData",
          "data.pathname": pathname,
          "data.cache": "miss",
        },
      );
    }

    if (this.cacheManager.shouldRevalidate(cached) && !this.pendingRevalidations.has(cacheKey)) {
      this.pendingRevalidations.set(
        cacheKey,
        this.revalidateInBackground(getStaticData, context, cacheKey),
      );
    }

    return cached.data;
  }

  /**
   * Cache a result the caller already fetched with `getStaticData`, exactly
   * as a cache miss would have stored it.
   */
  store(
    context: DataContext,
    result: StaticDataResult,
    options: StaticDataFetchOptions = {},
  ): void {
    const cacheKey = this.cacheManager.createCacheKey(context, options.modulePath);
    if (cacheKey) this.storeCacheEntry(cacheKey, result);
  }

  private async executeStaticData(
    getStaticData: StaticDataHandler,
    context: DataContext,
    timeoutMs: number,
    label: string,
  ): Promise<StaticDataResult> {
    try {
      const result = await withDeadlineSignal(
        (signal) =>
          Promise.resolve(
            getStaticData({ params: context.params, url: context.url, signal }, timeoutMs),
          ),
        timeoutMs,
        label,
        context.signal,
      );
      throwIfAborted(context.signal);
      return validateDataResult(result, "getStaticData");
    } catch (error) {
      if (!(context.signal?.reason instanceof TimeoutError)) throwIfAborted(context.signal);
      // `throw notFound()` / `throw redirect(...)`: treat a thrown control
      // result exactly like a returned one. Normalising at the one place every
      // path runs the handler covers the cached path as well as the preview
      // one, and keeps a 404 from counting against the caller's circuit
      // breaker.
      if (isDataControlResult(error)) {
        return validateDataResult(toDataControlResult(error), "getStaticData");
      }
      throw error;
    }
  }

  private storeCacheEntry(cacheKey: string, result: StaticDataResult): void {
    this.cacheManager.set(cacheKey, {
      data: result,
      timestamp: Date.now(),
      revalidate: result.revalidate,
    });
  }

  private async fetchFreshNoCache(
    getStaticData: StaticDataHandler,
    context: DataContext,
  ): Promise<StaticDataResult> {
    const pathname = context.url?.pathname ?? "unknown";
    const start = performance.now();

    try {
      return await this.executeStaticData(
        getStaticData,
        context,
        DATA_FETCH_TIMEOUT_MS,
        `getStaticData for ${pathname}`,
      );
    } catch (error) {
      if (!(context.signal?.reason instanceof TimeoutError)) throwIfAborted(context.signal);
      const durationMs = Math.round(performance.now() - start);

      if (error instanceof TimeoutError) {
        serverLogger.error("DATA_FETCH_TIMEOUT getStaticData timed out", {
          pathname,
          durationMs,
          timeoutMs: DATA_FETCH_TIMEOUT_MS,
        });
        throw error;
      }

      this.logError("DATA_FETCH_ERROR getStaticData failed", error, { pathname, durationMs });
      throw error;
    }
  }

  private async fetchFresh(
    getStaticData: StaticDataHandler,
    context: DataContext,
    cacheKey: string,
  ): Promise<StaticDataResult> {
    const pathname = context.url?.pathname ?? "unknown";
    // Extract projectId from request headers (set by proxy) for proper circuit breaker isolation
    const projectId = resolveProjectId(context, "default");
    const start = performance.now();

    // Circuit breaker per project to prevent cascade failures
    const circuitBreaker = getCircuitBreaker(`static-data-fetch:${projectId}`, {
      failureThreshold: 5,
      resetTimeoutMs: 30_000,
      successThreshold: 2,
    });

    try {
      const result = await circuitBreaker.execute(() =>
        this.executeStaticData(
          getStaticData,
          context,
          DATA_FETCH_TIMEOUT_MS,
          `getStaticData for ${pathname}`,
        ), {
        isNeutralError: () =>
          context.signal?.aborted === true && !(context.signal.reason instanceof TimeoutError),
      });

      throwIfAborted(context.signal);
      await withSpan(
        SpanNames.DATA_CACHE_SET,
        () => {
          this.storeCacheEntry(cacheKey, result);
          return Promise.resolve();
        },
        { "data.cache_key": cacheKey, "data.revalidate": result.revalidate ?? 0 },
      );

      return result;
    } catch (error) {
      if (!(context.signal?.reason instanceof TimeoutError)) throwIfAborted(context.signal);
      const durationMs = Math.round(performance.now() - start);

      if (error instanceof CircuitBreakerOpen) {
        serverLogger.warn("DATA_FETCH_CIRCUIT_OPEN circuit breaker open, failing fast", {
          pathname,
          projectId,
          retryAfterMs: error.nextAttemptMs,
          cacheKey,
        });
        throw error;
      }

      if (error instanceof TimeoutError) {
        serverLogger.error("DATA_FETCH_TIMEOUT getStaticData timed out", {
          pathname,
          durationMs,
          timeoutMs: DATA_FETCH_TIMEOUT_MS,
          cacheKey,
        });
        throw error;
      }

      this.logError("DATA_FETCH_ERROR getStaticData failed", error, {
        pathname,
        durationMs,
        cacheKey,
      });
      throw error;
    }
  }

  private async revalidateInBackground(
    getStaticData: StaticDataHandler,
    context: DataContext,
    cacheKey: string,
  ): Promise<void> {
    const pathname = context.url?.pathname ?? "unknown";
    // Use projectId from request headers for proper per-project fairness
    const projectId = resolveProjectId(context, "unknown");

    // Check per-project limit before acquiring global semaphore
    if (!acquireRevalidationSlot(projectId)) {
      serverLogger.debug("DATA_REVALIDATION_SKIPPED per-project limit reached", {
        pathname,
        projectId,
        cacheKey,
        limit: REVALIDATION_PER_PROJECT_LIMIT,
      });
      this.pendingRevalidations.delete(cacheKey);
      return;
    }

    try {
      await revalidationSemaphore.acquire(async () => {
        const start = performance.now();

        try {
          const result = await this.executeStaticData(
            getStaticData,
            // The refresh belongs to the cache, independent of the requesting render.
            { ...context, signal: undefined },
            REVALIDATION_TIMEOUT_MS,
            `getStaticData revalidation for ${pathname}`,
          );

          // A background revalidation refreshes a page that is already being
          // served. A notFound or redirect is not a refreshed page, so keep
          // the entry that is live and let the next revalidation try again.
          // Storing it would serve a 404 for the previously healthy page, and
          // a control result carries no revalidate interval, so the entry
          // would never revalidate again either.
          if (result.notFound || result.redirect) {
            serverLogger.warn(
              "DATA_REVALIDATION_CONTROL_RESULT background revalidation returned a control result, keeping the cached entry",
              {
                pathname,
                durationMs: Math.round(performance.now() - start),
                cacheKey,
                control: result.notFound ? "notFound" : "redirect",
              },
            );
            return;
          }

          this.storeCacheEntry(cacheKey, result);
        } catch (error) {
          const durationMs = Math.round(performance.now() - start);

          if (error instanceof TimeoutError) {
            serverLogger.error("DATA_REVALIDATION_TIMEOUT background revalidation timed out", {
              pathname,
              durationMs,
              timeoutMs: REVALIDATION_TIMEOUT_MS,
              cacheKey,
            });
            return;
          }

          this.logError("DATA_REVALIDATION_ERROR background revalidation failed", error, {
            pathname,
            durationMs,
            cacheKey,
          });
        }
      });
    } catch (_) {
      // expected: semaphore timeout when too many concurrent revalidations
      serverLogger.warn("DATA_REVALIDATION_SKIPPED semaphore timeout", {
        pathname,
        cacheKey,
        activeRevalidations: revalidationSemaphore.active,
        waitingRevalidations: revalidationSemaphore.waitingCount,
      });
    } finally {
      releaseRevalidationSlot(projectId);
      this.pendingRevalidations.delete(cacheKey);
    }
  }

  /**
   * Log errors unconditionally. Production errors should always be logged
   * for debugging and monitoring purposes.
   *
   * @see plans/architecture-audit/010-error-handling.md
   */
  private logError(message: string, error: unknown, context?: Record<string, unknown>): void {
    // Always log errors - silent failures hide production bugs
    serverLogger.error(message, context ?? {}, error);
  }
}
