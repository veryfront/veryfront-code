import {
  captureRequestContext,
  runOutsideRequests,
} from "#veryfront/utils/logger/request-context.ts";
/**
 * In-flight request tracker for debugging stuck requests.
 *
 * Tracks active requests and logs warnings when requests exceed thresholds.
 * Helps identify when the event loop is blocked or requests are hanging.
 */

import { serverLogger } from "#veryfront/utils";
import { unrefTimer } from "#veryfront/compat/process.ts";
import { isLightweightPath, isWebSocketPath } from "./request-utils.ts";
import type { RequestProfileRecord } from "#veryfront/observability";
import { getEnv } from "#veryfront/platform/compat/process.ts";
import { isProduction } from "#veryfront/platform/environment.ts";

const logger = serverLogger.component("request-tracker");

interface TrackedRequest {
  requestId: string;
  projectSlug: string | undefined;
  path: string;
  method: string;
  startTime: number;
  env?: string;
  releaseId?: string;
  productionRuntime: boolean;
  slowTimer?: ReturnType<typeof setTimeout>;
  verySlowTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Only a request that ran at least this long can explain a reportable stall
 * (the detector's threshold is 2s), so fast traffic never enters the ring and
 * cannot evict the culprit before the overdue sampler runs.
 */
const RECENTLY_COMPLETED_MIN_DURATION_MS = 1_000;
/** Long enough to outlive any delayed sampler tick. */
const RECENTLY_COMPLETED_RETENTION_MS = 5 * 60_000;
/** Memory bound only; reached only by sustained slow traffic. */
const RECENTLY_COMPLETED_CAP = 1_024;

/** Threshold in ms before logging a warning about a slow request */
const SLOW_REQUEST_THRESHOLD_MS = 10_000; // 10 seconds

/** Threshold in ms before logging an error about a very slow request */
const VERY_SLOW_REQUEST_THRESHOLD_MS = 25_000; // 25 seconds

/** How often to log the current state of in-flight requests */
const STATUS_LOG_INTERVAL_MS = 30_000; // 30 seconds

/** How often to log drain progress during graceful shutdown */
const DRAIN_PROGRESS_LOG_INTERVAL_MS = 5_000; // 5 seconds

/** Only log module requests that exceed this duration (to reduce noise) */
const MODULE_REQUEST_LOG_THRESHOLD_MS = 100;

/** Attach request-profiler details to completion logs at or above this duration. */
const DEFAULT_SLOW_REQUEST_PROFILE_LOG_THRESHOLD_MS = 2_000;

/** Control-plane execution can legitimately run until the configured request timeout. */
const RUN_EXECUTION_PATH_PATTERN = /^\/api\/control-plane\/runs\/[^/]+\/execute$/u;

function isExpectedLongRunningRequest(path: string, method: string): boolean {
  return method === "POST" && RUN_EXECUTION_PATH_PATTERN.test(path);
}

function getSlowRequestProfileLogThresholdMs(): number {
  const raw = getEnv("VERYFRONT_SLOW_REQUEST_PROFILE_LOG_THRESHOLD_MS");
  if (!raw) return DEFAULT_SLOW_REQUEST_PROFILE_LOG_THRESHOLD_MS;

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_SLOW_REQUEST_PROFILE_LOG_THRESHOLD_MS;
  }
  return parsed;
}

function buildRequestProfileLogContext(record: RequestProfileRecord): Record<string, unknown> {
  const slowestPhases = Object.entries(record.phases)
    .sort(([, left], [, right]) => right - left)
    .slice(0, 10)
    .map(([name, durationMs]) => ({ name, durationMs }));

  return {
    sequence: record.sequence,
    category: record.category,
    method: record.method,
    pathname: record.pathname,
    projectSlug: record.projectSlug,
    requestMode: record.requestMode,
    status: record.status,
    totalMs: record.totalMs,
    phases: record.phases,
    slowestPhases,
  };
}

function logRequestCompletion(
  message: string,
  statusCode: number,
  context: Record<string, unknown>,
  productionRuntime: boolean,
): void {
  if ((!isProduction() && !productionRuntime) || statusCode < 400) {
    logger.debug(message, context);
    return;
  }

  try {
    if (statusCode >= 500) logger.error(message, context);
    else logger.warn(message, context);
  } catch {
    // Completion observability must not change an already-produced response.
  }
}

class RequestTracker {
  private inFlight = new Map<string, TrackedRequest>();
  /** Recently completed requests, kept so a stall sampled after a synchronous handler returns still names it. */
  private recentlyCompleted: Array<TrackedRequest & { endTime: number }> = [];
  private statusInterval: ReturnType<typeof setInterval> | undefined;
  private totalRequests = 0;
  private duplicateKeySeq = 0;
  private totalCompleted = 0;
  private totalTimedOut = 0;

  private startStatusLogging(): void {
    if (this.statusInterval) return;

    // The line is about the whole server, not about the request that starts the timer.
    this.statusInterval = runOutsideRequests(
      setInterval.bind(undefined, () => this.logStatus(), STATUS_LOG_INTERVAL_MS),
    );

    // Global singleton status logging should not keep short-lived CLI processes alive.
    if (this.statusInterval) unrefTimer(this.statusInterval);
  }

  /** The line is about every request, so it names no project, path or method. */
  private logStatus(): void {
    if (this.inFlight.size === 0) return;

    const now = performance.now();
    const requests = Array.from(this.inFlight.values())
      .map((r) => ({
        requestId: r.requestId,
        elapsedMs: Math.round(now - r.startTime),
      }))
      .sort((a, b) => b.elapsedMs - a.elapsedMs);

    logger.info("In-flight requests status", {
      inFlightCount: this.inFlight.size,
      totalRequests: this.totalRequests,
      totalCompleted: this.totalCompleted,
      totalTimedOut: this.totalTimedOut,
      requests: requests.slice(0, 10),
    });
  }

  private stopStatusLogging(): void {
    if (!this.statusInterval) return;
    clearInterval(this.statusInterval);
    this.statusInterval = undefined;
  }

  start(
    requestId: string,
    projectSlug: string | undefined,
    path: string,
    method: string,
    env?: string,
    releaseId?: string,
    productionRuntime = false,
  ): string {
    this.startStatusLogging();
    // Clients may reuse x-request-id across overlapping requests; give each its
    // own key so completing one never removes or reports the other.
    // A client id may itself look like a generated key, so probe until free.
    let trackingKey = requestId;
    while (this.inFlight.has(trackingKey)) {
      trackingKey = `${requestId}#${++this.duplicateKeySeq}`;
    }

    const startTime = performance.now();
    this.totalRequests++;

    const tracked: TrackedRequest = {
      requestId,
      projectSlug,
      path,
      method,
      startTime,
      env,
      releaseId,
      productionRuntime,
    };

    // WebSocket connections and control-plane execution are long-lived by design.
    // Lightweight internal asset/module requests can be noisy under CI jitter.
    if (
      !isExpectedLongRunningRequest(path, method) &&
      !isWebSocketPath(path) &&
      !isLightweightPath(path)
    ) {
      tracked.slowTimer = captureRequestContext()(setTimeout.bind(undefined, () => {
        const elapsedMs = Math.round(performance.now() - startTime);
        logger.warn("Slow request detected", {
          requestId,
          projectSlug,
          path,
          method,
          elapsedMs,
          inFlightCount: this.inFlight.size,
        });

        tracked.verySlowTimer = captureRequestContext()(() =>
          setTimeout(() => {
            const verySlowElapsedMs = Math.round(performance.now() - startTime);
            logger.error("Very slow request - likely stuck", {
              requestId,
              projectSlug,
              path,
              method,
              elapsedMs: verySlowElapsedMs,
              inFlightCount: this.inFlight.size,
            });
          }, VERY_SLOW_REQUEST_THRESHOLD_MS - SLOW_REQUEST_THRESHOLD_MS)
        );
        if (tracked.verySlowTimer) unrefTimer(tracked.verySlowTimer);
      }, SLOW_REQUEST_THRESHOLD_MS));
      if (tracked.slowTimer) unrefTimer(tracked.slowTimer);
    }

    this.inFlight.set(trackingKey, tracked);

    logger.debug("Request started", {
      requestId,
      projectSlug,
      path,
      method,
      inFlightCount: this.inFlight.size,
    });
    return trackingKey;
  }

  /** `trackingKey` is the value returned by start(). */
  complete(
    trackingKey: string,
    statusCode: number,
    timedOut = false,
    profile?: RequestProfileRecord | null,
  ): void {
    const tracked = this.inFlight.get(trackingKey);
    if (!tracked) return;

    if (tracked.slowTimer) clearTimeout(tracked.slowTimer);
    if (tracked.verySlowTimer) clearTimeout(tracked.verySlowTimer);

    this.inFlight.delete(trackingKey);
    if (this.inFlight.size === 0) this.stopStatusLogging();

    const endTime = performance.now();
    this.rememberCompletion(tracked, endTime);

    const durationMs = Math.round(endTime - tracked.startTime);

    if (timedOut) this.totalTimedOut++;
    else this.totalCompleted++;

    if (isLightweightPath(tracked.path)) {
      if (durationMs > MODULE_REQUEST_LOG_THRESHOLD_MS) {
        logger.debug(`${tracked.method} ${tracked.path} ${statusCode} ${durationMs}ms`);
      }
      return;
    }

    const logContext: Record<string, unknown> = {
      project_slug: tracked.projectSlug,
      request_url: tracked.path,
      durationMs,
      method: tracked.method,
      statusCode,
      env: tracked.env,
      release_id: tracked.releaseId,
    };

    if (profile && durationMs >= getSlowRequestProfileLogThresholdMs()) {
      logContext.request_profile = buildRequestProfileLogContext(profile);
    }

    logRequestCompletion(
      `${tracked.method} ${tracked.path} ${statusCode}`,
      statusCode,
      logContext,
      tracked.productionRuntime,
    );
  }

  markLongLived(trackingKey: string): void {
    const tracked = this.inFlight.get(trackingKey);
    if (!tracked) return;

    if (tracked.slowTimer) {
      clearTimeout(tracked.slowTimer);
      delete tracked.slowTimer;
    }
    if (tracked.verySlowTimer) {
      clearTimeout(tracked.verySlowTimer);
      delete tracked.verySlowTimer;
    }
  }

  getInFlightCount(): number {
    return this.inFlight.size;
  }

  getInFlightRequests(): TrackedRequest[] {
    return Array.from(this.inFlight.values());
  }

  private rememberCompletion(tracked: TrackedRequest, endTime: number): void {
    const cutoff = endTime - RECENTLY_COMPLETED_RETENTION_MS;
    while (this.recentlyCompleted.length > 0 && this.recentlyCompleted[0]!.endTime < cutoff) {
      this.recentlyCompleted.shift();
    }
    if (endTime - tracked.startTime < RECENTLY_COMPLETED_MIN_DURATION_MS) return;
    this.recentlyCompleted.push({ ...tracked, endTime });
    if (this.recentlyCompleted.length > RECENTLY_COMPLETED_CAP) this.recentlyCompleted.shift();
  }

  /** Requests completed at or after `sinceMs` (performance.now() clock), newest last. */
  getRecentlyCompletedRequests(sinceMs: number): Array<TrackedRequest & { endTime: number }> {
    return this.recentlyCompleted.filter((r) => r.endTime >= sinceMs);
  }

  getStats(): { inFlight: number; total: number; completed: number; timedOut: number } {
    return {
      inFlight: this.inFlight.size,
      total: this.totalRequests,
      completed: this.totalCompleted,
      timedOut: this.totalTimedOut,
    };
  }

  async waitForDrain(timeoutMs: number, pollIntervalMs = 100): Promise<boolean> {
    const startTime = Date.now();

    if (this.inFlight.size === 0) {
      logger.info("No in-flight requests, drain complete");
      return true;
    }

    logger.info("Waiting for in-flight requests to drain", {
      inFlightCount: this.inFlight.size,
      timeoutMs,
    });

    while (this.inFlight.size > 0) {
      const elapsedMs = Date.now() - startTime;

      if (elapsedMs >= timeoutMs) {
        const now = performance.now();
        const remainingRequests = Array.from(this.inFlight.values()).map((r) => ({
          requestId: r.requestId,
          projectSlug: r.projectSlug,
          path: r.path,
          method: r.method,
          elapsedMs: Math.round(now - r.startTime),
        }));

        logger.warn(
          "[RequestTracker] Drain timeout - forcing shutdown with in-flight requests",
          {
            inFlightCount: this.inFlight.size,
            timeoutMs,
            remainingRequests: remainingRequests.slice(0, 10),
          },
        );
        return false;
      }

      if (elapsedMs > 0 && elapsedMs % DRAIN_PROGRESS_LOG_INTERVAL_MS < pollIntervalMs) {
        logger.info("Drain progress", {
          inFlightCount: this.inFlight.size,
          elapsedMs,
          remainingMs: timeoutMs - elapsedMs,
        });
      }

      const remainingMs = Math.max(0, timeoutMs - (Date.now() - startTime));
      await new Promise<void>((resolve) =>
        captureRequestContext()(
          setTimeout.bind(undefined, resolve, Math.min(pollIntervalMs, remainingMs)),
        )
      );
    }

    logger.info("All requests drained successfully", {
      drainTimeMs: Date.now() - startTime,
    });
    return true;
  }

  shutdown(): void {
    this.stopStatusLogging();

    for (const tracked of this.inFlight.values()) {
      if (tracked.slowTimer) clearTimeout(tracked.slowTimer);
      if (tracked.verySlowTimer) clearTimeout(tracked.verySlowTimer);
    }

    this.inFlight.clear();
  }
}

export const requestTracker = new RequestTracker();
