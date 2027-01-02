/**
 * Dedicated Server Resolver
 *
 * Resolves an environment ID to a dedicated server origin. Control-plane
 * failures use the shared pool by default. With `requireAssignment`, no
 * assignment is distinguished from an unavailable or unknown one, which is
 * refused. With `cacheAssignments`, an environment whose first server has never
 * run still uses the shared pool. `cacheAssignments` also caches those answers and keeps the last
 * confirmed one for use while lookups fail.
 */

import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { getErrorMessage } from "#veryfront/errors";
import { unrefTimer } from "#veryfront/platform/compat/process.ts";
import { isErrorAcrossRealms } from "#veryfront/platform/compat/error-introspection.ts";
import { encodeBase64 } from "#veryfront/utils";
import {
  hasProjectIdentityControlCharacters,
  isCanonicalOpaqueProjectIdentifier,
} from "#veryfront/utils/project-identity.ts";
import {
  ProxyResponseBodyError,
  readProxyResponseJson,
  settleProxyResponseBody,
} from "./response-body.ts";
import { proxyLogger } from "./logger.ts";

const DEFAULT_CACHE_TTL_MS = 30_000;
// An assigned server that is not running yet is about to start. Remember that
// answer only briefly so traffic moves to the server as soon as it is running,
// while a burst of requests during startup still shares one lookup per window.
const NOT_RUNNING_CACHE_TTL_MS = 1_000;
// How long a confirmed assignment may stand in for a lookup that fails.
const LAST_CONFIRMED_MAX_AGE_MS = 60 * 60 * 1_000;
/** Shorter for "no server", because a server may be assigned meanwhile. */
const NO_SERVER_MAX_AGE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_CACHE_ENTRIES = 10_000;
const DEFAULT_MAX_INFLIGHT = 200;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const MAX_API_URL_CODE_UNITS = 4_096;
const MAX_CACHE_TTL_MS = 60 * 60 * 1_000;
const MAX_CACHE_ENTRIES = 100_000;
const MAX_INFLIGHT = 1_000;
const MAX_REQUEST_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 64 * 1_024;
const MAX_CREDENTIAL_CODE_UNITS = 4_096;
const MAX_SERVER_STATUS_CODE_UNITS = 64;

const logger = proxyLogger.child({ module: "server-resolver" });

interface CacheEntry {
  readonly targetUrl: string | null;
  /** True when a server is assigned but must not be used now. */
  readonly refused: boolean;
  readonly expiresAt: number;
  /** How long this answer is used before the next lookup. */
  readonly ttlMs: number;
  /** Until when this answer may be used after a failed lookup. */
  readonly reusableUntil: number;
}

interface ServerTarget {
  readonly targetUrl: string | null;
  readonly shortId?: string;
}

interface LookupResult extends ServerTarget {
  /** True when a server is assigned but is not running yet. */
  readonly assignedNotRunning: boolean;
}

interface PendingLookup {
  readonly controller: AbortController;
  readonly promise: Promise<ServerTarget>;
}

export interface ServerResolverOptions {
  maxEntries?: number;
  maxInflight?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  requireAssignment?: boolean;
  /** Cache assignments and reuse the last confirmed one. Needs `requireAssignment`. */
  cacheAssignments?: boolean;
}

class ServerResolverError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ServerResolverError";
  }
}

export class DedicatedServerLookupUnavailable extends Error {
  constructor() {
    super("Dedicated server assignment is unavailable");
    this.name = "DedicatedServerLookupUnavailable";
  }
}

function monotonicMilliseconds(): number {
  return Math.floor(performance.now());
}

function assertPlainOptions(options: ServerResolverOptions): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("Server resolver options must be an object");
  }
  let prototype: object | null;
  let keys: PropertyKey[];
  try {
    prototype = Object.getPrototypeOf(options);
    keys = Reflect.ownKeys(options);
  } catch (error) {
    throw new TypeError("Server resolver options are unreadable", {
      cause: error,
    });
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Server resolver options must be a plain object");
  }
  const allowed = new Set([
    "maxEntries",
    "maxInflight",
    "requestTimeoutMs",
    "fetchImpl",
    "now",
    "requireAssignment",
    "cacheAssignments",
  ]);
  if (keys.some((key) => typeof key !== "string" || !allowed.has(key))) {
    throw new TypeError("Server resolver options contain an unknown option");
  }
}

function readOwnOption(
  options: ServerResolverOptions,
  key: keyof ServerResolverOptions,
): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(options, key);
  if (!descriptor) return undefined;
  if (!("value" in descriptor)) {
    throw new TypeError(`Server resolver option ${key} must be a data property`);
  }
  return descriptor.value;
}

function resolveInteger(
  value: unknown,
  fallback: number,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new RangeError(
      `${label} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return value;
}

function requireCredential(
  value: unknown,
  label: string,
  policy: Readonly<{
    allowColon: boolean;
    allowOuterWhitespace: boolean;
  }>,
): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_CREDENTIAL_CODE_UNITS ||
    hasProjectIdentityControlCharacters(value) ||
    (!policy.allowOuterWhitespace && value !== value.trim()) ||
    (!policy.allowColon && value.includes(":"))
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function normalizeApiBaseUrl(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_API_URL_CODE_UNITS ||
    value !== value.trim() ||
    hasProjectIdentityControlCharacters(value)
  ) {
    throw new TypeError("Dedicated server API URL is invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("Dedicated server API URL is invalid");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new TypeError("Dedicated server API URL must be an HTTP(S) origin or path");
  }
  if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
  return parsed.toString();
}

function ownDataValue(
  descriptors: PropertyDescriptorMap,
  key: string,
): unknown {
  const descriptor = descriptors[key];
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function parseTargetUrl(value: unknown): LookupResult {
  if (value === null) return { targetUrl: null, assignedNotRunning: false };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Dedicated server API returned an invalid server");
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const id = ownDataValue(descriptors, "id");
  const shortId = ownDataValue(descriptors, "short_id");
  const hostname = ownDataValue(descriptors, "hostname");
  const status = ownDataValue(descriptors, "status");
  if (
    !isCanonicalOpaqueProjectIdentifier(id) ||
    !isCanonicalOpaqueProjectIdentifier(shortId) ||
    typeof hostname !== "string" ||
    hostname.length === 0 ||
    hostname.length > 253 ||
    hostname !== hostname.trim() ||
    hasProjectIdentityControlCharacters(hostname) ||
    !isCanonicalOpaqueProjectIdentifier(status) ||
    status.length > MAX_SERVER_STATUS_CODE_UNITS
  ) {
    throw new TypeError("Dedicated server API returned an invalid server");
  }
  let target: URL;
  try {
    target = new URL(`http://${hostname}`);
  } catch {
    throw new TypeError("Dedicated server API returned an invalid hostname");
  }
  if (
    target.protocol !== "http:" ||
    !target.hostname ||
    target.hostname !== hostname.toLowerCase() ||
    target.username ||
    target.password ||
    target.port ||
    target.pathname !== "/" ||
    target.search ||
    target.hash
  ) {
    throw new TypeError("Dedicated server API returned an invalid hostname");
  }
  return status.toLowerCase() === "running"
    ? { targetUrl: target.origin, shortId, assignedNotRunning: false }
    : { targetUrl: null, assignedNotRunning: true };
}

function parseResponse(
  value: unknown,
  requireAssignment: boolean,
  cacheAssignments: boolean,
): LookupResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Dedicated server API returned an invalid response");
  }
  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    throw new TypeError("Dedicated server API returned an unreadable response");
  }
  const server = ownDataValue(descriptors, "server");
  if (requireAssignment) {
    const assignment = ownDataValue(descriptors, "assignment");
    if (assignment === "none" && server === null) {
      return { targetUrl: null, assignedNotRunning: false };
    }
    // The environment's first server has never run, so the shared pool still
    // serves it. Strict routing has no such grace period and refuses.
    if (cacheAssignments && assignment === "starting" && server === null) {
      return { targetUrl: null, assignedNotRunning: true };
    }
    if (assignment === "unavailable") throw new DedicatedServerLookupUnavailable();
    if (assignment !== "running" || server === null) {
      throw new DedicatedServerLookupUnavailable();
    }
    const target = parseTargetUrl(server);
    if (!target.targetUrl) throw new DedicatedServerLookupUnavailable();
    return target;
  }
  return parseTargetUrl(server);
}

function abortReason(signal: AbortSignal): Error {
  return isErrorAcrossRealms(signal.reason)
    ? signal.reason
    : new DOMException("Dedicated server lookup was aborted", "AbortError");
}

async function awaitAbortable<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  let rejectForAbort!: (reason: Error) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectForAbort = reject;
  });
  const onAbort = () => rejectForAbort(abortReason(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export class ServerResolver {
  private readonly apiEndpointBase: string;
  private readonly authorizationHeader: string | null;
  private readonly cacheTtlMs: number;
  private readonly maxEntries: number;
  private readonly maxInflight: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly requireAssignment: boolean;
  private readonly cacheAssignments: boolean;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, PendingLookup>();
  private readonly pendingControllers = new Set<AbortController>();
  private readonly activeRequests = new Map<Promise<Response>, AbortController>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private closed = false;
  private capacityWarningEmitted = false;

  constructor(
    apiInternalUrl: string,
    apiUser: string,
    apiPass: string,
    cacheTtlMs: number = DEFAULT_CACHE_TTL_MS,
    options: ServerResolverOptions = {},
  ) {
    assertPlainOptions(options);
    this.apiEndpointBase = normalizeApiBaseUrl(apiInternalUrl);
    const user = requireCredential(apiUser, "Dedicated server API user", {
      allowColon: false,
      allowOuterWhitespace: false,
    });
    const password = requireCredential(
      apiPass,
      "Dedicated server API password",
      {
        allowColon: true,
        allowOuterWhitespace: true,
      },
    );
    if ((user.length === 0) !== (password.length === 0)) {
      throw new TypeError(
        "Dedicated server API user and password must be configured together",
      );
    }
    this.authorizationHeader = user ? `Basic ${encodeBase64(`${user}:${password}`)}` : null;
    this.cacheTtlMs = resolveInteger(
      cacheTtlMs,
      DEFAULT_CACHE_TTL_MS,
      "Server resolver cache TTL",
      0,
      MAX_CACHE_TTL_MS,
    );
    this.maxEntries = resolveInteger(
      readOwnOption(options, "maxEntries"),
      DEFAULT_MAX_CACHE_ENTRIES,
      "Server resolver maxEntries",
      0,
      MAX_CACHE_ENTRIES,
    );
    this.maxInflight = resolveInteger(
      readOwnOption(options, "maxInflight"),
      DEFAULT_MAX_INFLIGHT,
      "Server resolver maxInflight",
      1,
      MAX_INFLIGHT,
    );
    this.requestTimeoutMs = resolveInteger(
      readOwnOption(options, "requestTimeoutMs"),
      DEFAULT_REQUEST_TIMEOUT_MS,
      "Server resolver requestTimeoutMs",
      1,
      MAX_REQUEST_TIMEOUT_MS,
    );
    const fetchImpl = readOwnOption(options, "fetchImpl");
    if (fetchImpl !== undefined && typeof fetchImpl !== "function") {
      throw new TypeError("Server resolver fetchImpl must be a function");
    }
    this.fetchImpl = (fetchImpl as typeof fetch | undefined) ?? fetch;
    const now = readOwnOption(options, "now");
    if (now !== undefined && typeof now !== "function") {
      throw new TypeError("Server resolver now must be a function");
    }
    const requireAssignment = readOwnOption(options, "requireAssignment");
    if (requireAssignment !== undefined && typeof requireAssignment !== "boolean") {
      throw new TypeError("Server resolver requireAssignment must be boolean");
    }
    this.requireAssignment = requireAssignment === true;
    const cacheAssignments = readOwnOption(options, "cacheAssignments");
    if (cacheAssignments !== undefined && typeof cacheAssignments !== "boolean") {
      throw new TypeError("Server resolver cacheAssignments must be boolean");
    }
    if (cacheAssignments === true && !this.requireAssignment) {
      throw new TypeError("Server resolver cacheAssignments needs requireAssignment");
    }
    this.cacheAssignments = cacheAssignments === true;
    this.now = (now as (() => number) | undefined) ?? monotonicMilliseconds;
    this.readClock();

    if (this.cacheTtlMs > 0 && this.maxEntries > 0) {
      const cleanupInterval = Math.min(
        60_000,
        Math.max(1_000, this.cacheTtlMs),
      );
      this.cleanupTimer = runOutsideRequests(() =>
        setInterval(() => this.cleanup(), cleanupInterval)
      );
      unrefTimer(this.cleanupTimer);
    }
  }

  async resolve(environmentId: string | undefined): Promise<string | null> {
    this.assertOpen();
    if (environmentId === undefined) return null;
    return (await this.lookup(environmentId)).targetUrl;
  }

  /** Keep the server identity and origin from the same strict assignment lookup. */
  async resolveFrameworkAssignment(environmentId: string) {
    this.assertOpen();
    if (this.usesCache()) throw new DedicatedServerLookupUnavailable();
    const { targetUrl, shortId } = await this.lookup(environmentId);
    if (targetUrl === null) return null;
    if (!shortId) throw new DedicatedServerLookupUnavailable();
    return { targetUrl, shortId };
  }

  private async lookup(environmentId: string): Promise<ServerTarget> {
    if (!isCanonicalOpaqueProjectIdentifier(environmentId)) {
      throw new TypeError("Dedicated server environment ID is invalid");
    }

    const cached = this.cachedTarget(environmentId);
    if (cached) return cached;

    const existing = this.pending.get(environmentId);
    if (existing) return await existing.promise;
    if (this.isAtCapacity()) {
      if (!this.capacityWarningEmitted) {
        this.capacityWarningEmitted = true;
        logger.warn(
          this.requireAssignment
            ? "[ServerResolver] Lookup capacity exhausted; not using the shared pool"
            : "[ServerResolver] Lookup capacity exhausted; using shared pool",
          { maxInflight: this.maxInflight },
        );
      }
      if (this.requireAssignment) return { targetUrl: this.lastConfirmedTarget(environmentId) };
      return { targetUrl: null };
    }

    const controller = new AbortController();
    const generation = this.generation;
    this.pendingControllers.add(controller);
    const promise = this.performLookup(
      environmentId,
      controller,
      generation,
    ).finally(() => {
      if (this.pending.get(environmentId)?.controller === controller) {
        this.pending.delete(environmentId);
      }
      this.pendingControllers.delete(controller);
      this.resetCapacityWarningIfAvailable();
    });
    const entry: PendingLookup = Object.freeze({ controller, promise });
    this.pending.set(environmentId, entry);
    return await promise;
  }

  /**
   * Forget what is known about one environment, so the next request looks up
   * its current assignment. A lookup already in flight still answers its
   * callers but no longer writes to the cache. A cached server is marked old
   * instead of dropped, so a failing lookup can still use it. A cached "no
   * server" is dropped: the invalidation may mean that one was just assigned.
   */
  invalidate(environmentId: string | undefined): void {
    if (this.closed || environmentId === undefined) return;
    const cached = this.cacheAssignments ? this.cache.get(environmentId) : undefined;
    if (cached?.targetUrl) {
      this.cache.set(environmentId, Object.freeze({ ...cached, expiresAt: 0 }));
    } else this.cache.delete(environmentId);
    this.pending.delete(environmentId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.generation++;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.cache.clear();
    // Abort every lookup still in flight, including one whose environment was
    // invalidated and is no longer listed in `pending`.
    for (const controller of this.pendingControllers) {
      controller.abort(new DOMException("Server resolver closed", "AbortError"));
    }
    this.pending.clear();
    this.pendingControllers.clear();
  }

  private async performLookup(
    environmentId: string,
    controller: AbortController,
    generation: number,
  ): Promise<ServerTarget> {
    try {
      const result = await this.fetchServer(environmentId, controller);
      if (this.closed || generation !== this.generation) {
        if (this.requireAssignment) throw new DedicatedServerLookupUnavailable();
        return { targetUrl: null };
      }
      const current = this.isCurrentLookup(environmentId, controller);
      // "No server" read before an invalidation may be out of date: ask again.
      if (this.cacheAssignments && !current && result.targetUrl === null) {
        this.pendingControllers.delete(controller);
        return await this.lookup(environmentId);
      }
      if (this.usesCache() && current) {
        this.remember(
          environmentId,
          result.targetUrl,
          result.assignedNotRunning ? this.notRunningTtlMs() : this.cacheTtlMs,
        );
      }
      return result;
    } catch (error) {
      if (this.closed || generation !== this.generation) {
        if (this.requireAssignment) throw new DedicatedServerLookupUnavailable();
        return { targetUrl: null };
      }
      if (this.cacheAssignments) {
        const current = this.isCurrentLookup(environmentId, controller);
        if (error instanceof DedicatedServerLookupUnavailable) {
          if (current) this.remember(environmentId, null, this.notRunningTtlMs(), true);
          throw error;
        }
        let targetUrl: string | null;
        try {
          targetUrl = this.lastConfirmedTarget(environmentId);
        } catch (unconfirmed) {
          logger.warn("[ServerResolver] Lookup failed and no assignment is confirmed", {
            environmentId,
            error: getErrorMessage(error),
          });
          if (current) this.remember(environmentId, null, this.notRunningTtlMs(), true);
          throw unconfirmed;
        }
        logger.warn("[ServerResolver] Lookup failed, using the last confirmed assignment", {
          environmentId,
          error: getErrorMessage(error),
        });
        if (current) this.postponeLookup(environmentId);
        return { targetUrl };
      }
      if (this.requireAssignment) throw new DedicatedServerLookupUnavailable();
      logger.warn("[ServerResolver] Transient error, using shared pool", {
        environmentId,
        error: getErrorMessage(error),
      });
      return { targetUrl: null };
    }
  }

  private async fetchServer(
    environmentId: string,
    controller: AbortController,
  ): Promise<LookupResult> {
    const timeout = setTimeout(() => {
      controller.abort(
        new DOMException("Dedicated server lookup timed out", "TimeoutError"),
      );
    }, this.requestTimeoutMs);
    try {
      return await this.fetchServerWithinDeadline(
        environmentId,
        controller,
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private async fetchServerWithinDeadline(
    environmentId: string,
    controller: AbortController,
  ): Promise<LookupResult> {
    const endpoint = new URL(
      "internal/environment-server",
      this.apiEndpointBase,
    );
    endpoint.searchParams.set("environmentId", environmentId);
    const headers = new Headers({ Accept: "application/json" });
    if (this.authorizationHeader) {
      headers.set("Authorization", this.authorizationHeader);
    }

    let response: Response;
    try {
      const request = Promise.resolve().then(() =>
        controller.signal.aborted
          ? Promise.reject(abortReason(controller.signal))
          : this.fetchImpl(endpoint, {
            headers,
            signal: controller.signal,
          })
      );
      this.activeRequests.set(request, controller);
      void request.then(
        async (lateResponse) => {
          if (controller.signal.aborted) {
            await settleProxyResponseBody(lateResponse);
          }
        },
        () => {},
      ).finally(() => {
        this.activeRequests.delete(request);
        this.resetCapacityWarningIfAvailable();
      });
      response = await awaitAbortable(request, controller.signal);
    } catch (error) {
      throw new ServerResolverError(
        "Dedicated server API request failed",
        { cause: error },
      );
    }

    if (!response.ok) {
      await settleProxyResponseBody(response);
      throw new ServerResolverError(
        `Dedicated server API returned HTTP ${response.status}`,
      );
    }
    const contentType = response.headers.get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== "application/json") {
      await settleProxyResponseBody(response);
      // Cached routing refuses every answer it cannot read, like an unknown one.
      if (this.cacheAssignments) throw new DedicatedServerLookupUnavailable();
      throw new ServerResolverError(
        "Dedicated server API returned an invalid content type",
      );
    }

    let body: unknown;
    try {
      body = await readProxyResponseJson(
        response,
        MAX_RESPONSE_BYTES,
        controller.signal,
      );
      return parseResponse(body, this.requireAssignment, this.cacheAssignments);
    } catch (error) {
      if (controller.signal.aborted) throw abortReason(controller.signal);
      // The API answered in full, but not with an assignment this proxy can
      // apply. An answer cut off by the connection is a failed lookup instead.
      const unreadable = error instanceof SyntaxError || error instanceof ProxyResponseBodyError;
      if (
        this.requireAssignment &&
        (body !== undefined || (this.cacheAssignments && unreadable))
      ) {
        throw new DedicatedServerLookupUnavailable();
      }
      throw new ServerResolverError(
        "Dedicated server API returned an invalid response",
        { cause: error },
      );
    }
  }

  private cachedTarget(environmentId: string): ServerTarget | undefined {
    // Strict routing rechecks assignments because a server can be reassigned.
    if (!this.usesCache()) return undefined;
    const cached = this.cache.get(environmentId);
    if (!cached) return undefined;
    if (this.readClock() >= cached.expiresAt) {
      // Retain expired assignments for use if the next lookup fails.
      if (!this.cacheAssignments) this.cache.delete(environmentId);
      return undefined;
    }
    this.cache.delete(environmentId);
    this.cache.set(environmentId, cached);
    if (cached.refused) throw new DedicatedServerLookupUnavailable();
    return { targetUrl: cached.targetUrl };
  }

  private usesCache(): boolean {
    return !this.requireAssignment || this.cacheAssignments;
  }

  private isCurrentLookup(environmentId: string, controller: AbortController): boolean {
    return this.pending.get(environmentId)?.controller === controller;
  }

  private notRunningTtlMs(): number {
    return Math.min(this.cacheTtlMs, NOT_RUNNING_CACHE_TTL_MS);
  }

  /** The last confirmed assignment, for when a lookup cannot answer. */
  private lastConfirmedTarget(environmentId: string): string | null {
    const known = this.cacheAssignments ? this.cache.get(environmentId) : undefined;
    if (!known || known.refused || this.readClock() >= known.reusableUntil) {
      throw new DedicatedServerLookupUnavailable();
    }
    return known.targetUrl;
  }

  /**
   * Serve the last confirmed assignment for another period of its own length, so
   * a slow failing lookup does not delay every request. A server that is about
   * to start is looked up again just as soon as before the failure.
   */
  private postponeLookup(environmentId: string): void {
    const known = this.cache.get(environmentId);
    if (!known) return;
    const expiresAt = Math.min(this.readClock() + known.ttlMs, known.reusableUntil);
    this.cache.set(environmentId, Object.freeze({ ...known, expiresAt }));
  }

  private remember(
    environmentId: string,
    targetUrl: string | null,
    ttlMs: number,
    refused = false,
  ): void {
    if (ttlMs === 0 || this.maxEntries === 0) return;
    const now = this.readClock();
    const expiresAt = now + ttlMs;
    const reusableUntil = now +
      (targetUrl === null ? NO_SERVER_MAX_AGE_MS : LAST_CONFIRMED_MAX_AGE_MS);
    if (!Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(reusableUntil)) {
      throw new RangeError("Server resolver cache expiry is outside the safe range");
    }
    if (
      !this.cache.has(environmentId) &&
      this.cache.size >= this.maxEntries
    ) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.delete(environmentId);
    this.cache.set(
      environmentId,
      Object.freeze({
        targetUrl,
        refused,
        expiresAt,
        ttlMs,
        reusableUntil,
      }),
    );
  }

  private cleanup(): void {
    if (this.closed) return;
    const now = this.readClock();
    for (const [key, entry] of this.cache) {
      const until = this.cacheAssignments ? entry.reusableUntil : entry.expiresAt;
      if (now >= until) this.cache.delete(key);
    }
  }

  private readClock(): number {
    const value = this.now();
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new TypeError("Server resolver clock returned an invalid time");
    }
    return value;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Server resolver is closed");
  }

  private isAtCapacity(): boolean {
    let workCount = this.pendingControllers.size;
    for (const controller of this.activeRequests.values()) {
      if (!this.pendingControllers.has(controller)) workCount++;
      if (workCount >= this.maxInflight) return true;
    }
    return workCount >= this.maxInflight;
  }

  private resetCapacityWarningIfAvailable(): void {
    if (!this.isAtCapacity()) this.capacityWarningEmitted = false;
  }
}
