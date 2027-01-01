import type { HandlerContext, HandlerResult } from "../../types.ts";
import { readPageDataPage } from "../requested-page.ts";
import { isPageAddress, shouldHideRoute } from "../route-visibility-policy.ts";
import { computeEtag, hasMatchingEtag } from "../../utils/etag.ts";
import { ResponseBuilder } from "#veryfront/security/index.ts";
import { getRendererForProject, type RendererAdapter } from "../../../shared/renderer-factory.ts";
import { getWorkerOnlyLimit, isCapacityError } from "#veryfront/rendering/capacity-error.ts";
import { environmentCacheSuffix } from "#veryfront/rendering/environment-cache-suffix.ts";
import { isRequestFailure } from "#veryfront/rendering/query-reads.ts";
import { TimeoutError, withTimeoutThrow } from "#veryfront/rendering/utils/stream-utils.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { markRequestProfilePhase } from "#veryfront/observability";
import { HTTP_GATEWAY_TIMEOUT } from "#veryfront/utils/constants/http.ts";
import { serverLogger } from "#veryfront/utils";
import {
  clientClosedRequestResponse,
  isClientDisconnectedError,
} from "#veryfront/platform/compat/http/client-disconnect.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { Singleflight, waitForSharedPromise } from "#veryfront/utils/singleflight.ts";
import {
  getSharedCacheRequest,
  requestHasCacheSensitiveState,
} from "#veryfront/cache/request-cacheability.ts";
import {
  getPageCacheName,
  type QueryParamCacheOptions,
  sanitizeQueryParamsForCacheKey,
} from "#veryfront/cache/keys.ts";
import type { PageDataResponse, RenderOptions } from "#veryfront/rendering/orchestrator/types.ts";
import {
  pageRenderTargetOf,
  projectExecutionUnavailableDetail,
} from "#veryfront/rendering/ssr-isolation-gate.ts";
import { PROJECT_EXECUTION_UNAVAILABLE } from "#veryfront/errors";
import { resolveSSRControlOutcome } from "#veryfront/rendering/ssr-outcome.ts";
import { isRedirectDestinationAllowed } from "#veryfront/utils/redirect-policy.ts";
import { getEnv } from "#veryfront/platform/compat/process.ts";
import {
  type DependencyPinningSnapshot,
  type DependencyPinningSourceInput,
} from "#veryfront/transforms/esm/package-registry.ts";
import { createHandlerDependencyPinningSource } from "#veryfront/server/handlers/utils/dependency-pinning-source.ts";
import {
  readSnapshotHeader,
  resolveSnapshotForRequest,
  snapshotConflictResponse,
  snapshotStoreFailureResponse,
  stripSnapshotHeader,
  withSnapshotResponseHeaders,
} from "#veryfront/server/handlers/utils/dependency-snapshot-protocol.ts";
import { createApplicationRequestHeaders } from "#veryfront/security/http/application-request.ts";
import { isLayoutDocumentsEnabled } from "#veryfront/rendering/layout-documents-setting.ts";
import { isPageFileListsEnabled } from "#veryfront/release-assets/page-file-lists-setting.ts";
import { getReadyManifestForRenderAsync } from "#veryfront/release-assets/manifest-cache.ts";
import { needsOwnFileLists } from "#veryfront/modules/server/project-browser-modules.ts";

const PAGE_DATA_TIMEOUT_MS = 25_000;
const PAGE_DATA_CACHE_TTL_MS = readPositiveIntegerEnv("VERYFRONT_PAGE_DATA_CACHE_TTL_MS", 60_000);
const PAGE_DATA_CACHE_STALE_MS = readPositiveIntegerEnv(
  "VERYFRONT_PAGE_DATA_CACHE_STALE_MS",
  30 * 60_000,
);
const PAGE_DATA_CACHE_MAX_ENTRIES = readPositiveIntegerEnv(
  "VERYFRONT_PAGE_DATA_CACHE_MAX_ENTRIES",
  500,
);
const PAGE_DATA_CACHE_MAX_AGE_SECONDS = Math.max(0, Math.floor(PAGE_DATA_CACHE_TTL_MS / 1000));
const PAGE_DATA_CACHE_STALE_SECONDS = Math.max(0, Math.floor(PAGE_DATA_CACHE_STALE_MS / 1000));

interface PageDataCachePolicy {
  ttlMs: number;
  staleMs: number;
  maxAgeSeconds: number;
  staleSeconds: number;
  /** Whether page data has to list the files of its page. */
  needsFileList?: () => Promise<boolean>;
  /** Page data without such a list is kept in the server until the release has a manifest. */
  isAwaitingFileList?: boolean;
}

interface PageDataCacheEntry {
  body: string;
  etag: string;
  expiresAt: number;
  staleUntil: number;
  /** False when the payload came from `getServerData`: it must not be reused. */
  cacheable: boolean;
  /** Browsers and proxies don't keep it: its list can follow at any time. */
  isMissingFileList: boolean;
  /** The payload is the same whatever the params are that the key leaves out. */
  ignoresLeftOutParams: boolean;
}

const pageDataCache = new Map<string, PageDataCacheEntry>();
const pageDataFlight = new Singleflight<PageDataCacheEntry>();
/** Pages whose shared data was no use lately: their requests resolve their own. */
const ownDataPages = new LRUCache<string, true>({ maxEntries: 1_000, ttlMs: 60_000 });

const RELEASE_PAGE_DATA_CACHE_POLICY: PageDataCachePolicy = {
  ttlMs: PAGE_DATA_CACHE_TTL_MS,
  staleMs: PAGE_DATA_CACHE_STALE_MS,
  maxAgeSeconds: PAGE_DATA_CACHE_MAX_AGE_SECONDS,
  staleSeconds: PAGE_DATA_CACHE_STALE_SECONDS,
};

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const raw = getEnv(name);
  if (!raw) return fallback;

  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function isPublishedRelease(ctx: HandlerContext): boolean {
  const environment = ctx.resolvedEnvironment ?? ctx.requestContext?.mode ?? "preview";
  return environment === "production" && !!ctx.releaseId;
}

/** Whether a release has no manifest now, for a project whose pages list their own files. */
async function isMissingManifest(ctx: HandlerContext): Promise<boolean> {
  const projectId = ctx.projectId ?? ctx.projectSlug ?? ctx.projectDir;
  if (!isPublishedRelease(ctx) || !isPageFileListsEnabled(projectId)) return false;
  // Asks as often as module requests do, which refuse addresses once there is a manifest.
  return await getReadyManifestForRenderAsync(ctx.releaseId, { refreshCachedNull: true }) === null;
}

/** With `isAwaitingFileList`, the key holds only until the release has a manifest. */
function getPageDataCachePolicy(
  ctx: HandlerContext,
  isAwaitingFileList: boolean,
): PageDataCachePolicy {
  if (isPublishedRelease(ctx)) {
    const { adapter, projectDir, releaseId, config } = ctx;
    const projectId = ctx.projectId ?? ctx.projectSlug ?? projectDir;
    if (!isPageFileListsEnabled(projectId)) return RELEASE_PAGE_DATA_CACHE_POLICY;
    // Without its list, this page data names addresses that close once the list is there.
    return {
      ...RELEASE_PAGE_DATA_CACHE_POLICY,
      isAwaitingFileList,
      needsFileList: () => needsOwnFileLists({ adapter, projectDir, projectId, releaseId, config }),
    };
  }

  return {
    ...RELEASE_PAGE_DATA_CACHE_POLICY,
    staleMs: 0,
    staleSeconds: 0,
  };
}

function isPageDataCacheEnabled(): boolean {
  return PAGE_DATA_CACHE_MAX_ENTRIES > 0;
}

async function resolvePageDataWithinDeadline(
  renderer: RendererAdapter,
  slug: string,
  request: Request,
  url: URL,
  callerSignal: AbortSignal | undefined,
  dependencySnapshot: DependencyPinningSnapshot,
  dependencyPinningSource: DependencyPinningSourceInput,
  applicationIdentity: RenderOptions["applicationIdentity"],
  repeatsFailure: boolean,
): Promise<PageDataResponse> {
  const controller = new AbortController();
  const workRequest = callerSignal ? request : new Request(request, { signal: controller.signal });

  const pageData = await withTimeoutThrow(
    renderer.resolvePageData(slug, {
      request: workRequest,
      url,
      abortSignal: controller.signal,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource,
      applicationIdentity,
      repeatsFailure,
    }),
    PAGE_DATA_TIMEOUT_MS,
    `resolvePageData for ${slug}`,
    {
      signal: callerSignal,
      onAbort: (reason) => controller.abort(reason),
      onTimeout: (error) => controller.abort(error),
    },
  );

  return dependencySnapshot.cacheKey === "off" ? pageData : {
    ...pageData,
    dependencyPinningCacheKey: dependencySnapshot.cacheKey,
  };
}

export function __clearPageDataEndpointCacheForTests(): void {
  pageDataCache.clear();
}

export function handlePageDataEndpoint(
  req: Request,
  pathname: string,
  ctx: HandlerContext,
  createResponseBuilder: (ctx: HandlerContext) => ResponseBuilder,
  respond: (response: Response) => HandlerResult,
  getErrorMessage: (error: unknown) => string,
): Promise<HandlerResult> {
  return withSpan(
    "module.pageData.handle",
    async () => {
      let dependencySnapshot: DependencyPinningSnapshot | undefined;
      const respondPageData = (response: Response): HandlerResult =>
        respond(withSnapshotResponseHeaders(response, dependencySnapshot?.cacheKey));
      try {
        const slug = readPageDataPage(pathname) ?? "";

        // Only the page's own address names it here, and the SSR handler's
        // visibility rule applies.
        if (!isPageAddress(slug) || shouldHideRoute(ctx, slug)) {
          return respondPageData(
            ResponseBuilder.json({ error: "Page not found", status: 404 }, req, {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
              status: 404,
            }),
          );
        }

        const requested = readSnapshotHeader(req.headers);
        const dependencySource = createHandlerDependencyPinningSource(ctx);
        const resolution = await resolveSnapshotForRequest(dependencySource, requested);
        if (resolution.kind === "conflict") {
          return respondPageData(
            snapshotConflictResponse(createResponseBuilder(ctx), req, ctx.securityConfig),
          );
        }
        const resolvedDependencySnapshot = resolution.snapshot;
        dependencySnapshot = resolvedDependencySnapshot;

        const url = new URL(req.url);
        const applicationHeaders = createApplicationRequestHeaders(
          stripSnapshotHeader(req.headers),
          { denyHeaders: ctx.applicationIdentityHeaderNames },
        );
        const applicationRequest = new Request(req, {
          headers: applicationHeaders,
        });
        const renderer = await getRendererForProject(ctx);
        const isSpeculativePrefetch = req.headers.get("x-veryfront-prefetch") === "1";
        // The request reaches server-data hooks, so prefetch work cannot safely
        // populate or join the foreground response cache/singleflight.
        const hasApplicationIdentity = ctx.applicationIdentity != null;
        const canUsePageDataCache = isPageDataCacheEnabled() &&
          !requestHasCacheSensitiveState(applicationRequest) && !isSpeculativePrefetch &&
          !hasApplicationIdentity;
        // An entry holds the data of the address without the params that its key leaves out.
        const sharedAddress = canUsePageDataCache
          ? getSharedCacheRequest(
            applicationRequest,
            url,
            ctx.config?.cache?.queryParams as QueryParamCacheOptions | undefined,
          )
          : null;
        const environmentSuffix = canUsePageDataCache
          ? await environmentCacheSuffix(pageRenderTargetOf(ctx))
          : "";
        const isAwaitingFileList = canUsePageDataCache && await isMissingManifest(ctx);
        const keySuffix = environmentSuffix + (isAwaitingFileList ? "\0no-list" : "");
        const entryKey = canUsePageDataCache
          ? buildPageDataCacheKey(
            ctx,
            slug,
            sharedAddress?.url ?? url,
            resolvedDependencySnapshot.cacheKey,
          ) + keySuffix
          : null;
        const ownPageKey = sharedAddress
          ? buildPageDataCacheKey(ctx, slug, new URL(url.pathname, url.origin)) + keySuffix
          : null;
        const isOwnPage = entryKey !== null && ownPageKey !== null &&
          !(getCachedPageData(entryKey)?.entry.ignoresLeftOutParams ??
            !ownDataPages.has(ownPageKey));
        const cacheKey = isOwnPage ? null : entryKey;
        const cachePolicy = cacheKey ? getPageDataCachePolicy(ctx, isAwaitingFileList) : null;
        const resolveFor = (
          request: Request,
          address: URL,
          signal: AbortSignal | undefined,
          repeatsFailure = false,
        ) =>
          resolvePageDataWithinDeadline(
            renderer,
            slug,
            request,
            address,
            signal,
            resolvedDependencySnapshot,
            dependencySource,
            ctx.applicationIdentity ?? null,
            repeatsFailure,
          );
        let sharedFailed = false;
        const resolveOwn = () =>
          resolveUncachedPageData(() =>
            resolveFor(applicationRequest, url, req.signal, sharedFailed)
          );
        const resolveShared = (key: string) =>
          waitForSharedPromise(
            resolveCachedPageData(
              key,
              (repeatsFailure) =>
                resolveFor(
                  sharedAddress?.request ?? applicationRequest,
                  sharedAddress?.url ?? url,
                  undefined,
                  repeatsFailure,
                ),
              cachePolicy!,
              sharedAddress === null,
            ),
            req.signal,
          );

        let shared = cacheKey === null ? null : await resolveShared(cacheKey).catch((error) => {
          if (!sharedAddress || isCapacityError(error) || req.signal.aborted) throw error;
          sharedFailed = true;
          return null;
        });
        if (
          cacheKey !== null && ownPageKey !== null &&
          !(shared?.cacheable && shared.ignoresLeftOutParams)
        ) {
          ownDataPages.set(ownPageKey, true);
          shared = null;
        }
        const payload = shared ?? await resolveOwn();
        const cacheStrategy = shared?.cacheable && !shared.isMissingFileList &&
            resolvedDependencySnapshot.cacheKey === "off"
          ? {
            maxAge: cachePolicy!.maxAgeSeconds,
            public: true,
            ...(cachePolicy!.staleSeconds > 0
              ? { staleWhileRevalidate: cachePolicy!.staleSeconds }
              : {}),
          }
          : "no-cache";

        const builder = createResponseBuilder(ctx).withCORS(
          req,
          ctx.securityConfig?.cors,
        );

        if (hasMatchingEtag(req, payload.etag)) {
          return respondPageData(builder.notModified(payload.etag));
        }

        return respondPageData(
          builder
            .withSecurity(ctx.securityConfig ?? undefined, req)
            .withCache(cacheStrategy)
            .withETag(payload.etag)
            .withHeaders({ "content-type": "application/json" })
            .build(payload.body, 200),
        );
      } catch (e) {
        if (isClientDisconnectedError(e)) {
          serverLogger.info("[page-data] Stopped: the client disconnected", { pathname });
          return respondPageData(clientClosedRequestResponse());
        }
        const unavailable = snapshotStoreFailureResponse(
          e,
          createResponseBuilder(ctx),
          req,
          ctx.securityConfig,
        );
        if (unavailable) return respondPageData(unavailable);
        if (e instanceof TimeoutError) {
          serverLogger.warn("[page-data] Request timed out", {
            pathname,
            detail: e.message,
          });
          return respondPageData(
            ResponseBuilder.json(
              { error: "Page data request timed out", status: HTTP_GATEWAY_TIMEOUT },
              req,
              {
                securityConfig: ctx.securityConfig,
                corsConfig: ctx.securityConfig?.cors,
                status: HTTP_GATEWAY_TIMEOUT,
              },
            ),
          );
        }

        // The page itself is refused with the same detail.
        const refusal = projectExecutionUnavailableDetail(e);
        if (refusal !== undefined) {
          serverLogger.warn("[page-data] Page data refused", { pathname, detail: refusal });
          const refused = ResponseBuilder.json(
            {
              error: PROJECT_EXECUTION_UNAVAILABLE.title,
              detail: refusal,
              status: PROJECT_EXECUTION_UNAVAILABLE.status,
            },
            req,
            {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
              status: PROJECT_EXECUTION_UNAVAILABLE.status,
            },
          );
          refused.headers.set("cache-control", "no-store");
          return respondPageData(refused);
        }

        // The project's own code went past an execution limit: answer with
        // that error's status and title instead of a generic 500.
        // A page that renders only in its worker answers so for every limit.
        const limit = e instanceof WorkerPoolLimitError && e.budgetOutcome !== undefined
          ? e
          : getWorkerOnlyLimit(e, pageRenderTargetOf(ctx));
        if (limit !== undefined) {
          serverLogger.warn("[page-data] Project code exceeded an execution limit", {
            pathname,
            reason: limit.reason,
            status: limit.status,
          });
          const limited = ResponseBuilder.json(
            { error: limit.title, status: limit.status },
            req,
            {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
              status: limit.status,
            },
          );
          if (limit.retryAfterSeconds !== undefined) {
            limited.headers.set("retry-after", String(limit.retryAfterSeconds));
          }
          limited.headers.set("cache-control", "no-store");
          return respondPageData(limited);
        }

        // The full-page render path turns a control outcome into a 302 or a 404
        // page. The SPA page-data endpoint has to encode the same decision as a
        // payload the client router can act on, rather than as an internal
        // error (which 500s and aborts navigation).
        const control = resolveSSRControlOutcome(e);

        // A destination the client refuses to follow is not a redirect the
        // endpoint can encode, so it falls through to normal error handling.
        if (
          control?.kind === "redirect" &&
          isFollowableRedirect(control.location) &&
          isRedirectDestinationAllowed(
            control.location,
            ctx.requestOrigin === undefined ? req.url : ctx.requestOrigin,
            ctx.securityConfig?.redirects,
          )
        ) {
          return respondPageData(
            ResponseBuilder.json(
              {
                redirect: { destination: control.location, permanent: control.permanent },
                ...(dependencySnapshot?.cacheKey.startsWith("on:")
                  ? { dependencyPinningCacheKey: dependencySnapshot.cacheKey }
                  : {}),
              },
              req,
              {
                securityConfig: ctx.securityConfig,
                corsConfig: ctx.securityConfig?.cors,
                status: 200,
              },
            ),
          );
        }

        const errorMessage = control?.kind === "redirect"
          ? "Redirect destination is not allowed"
          : getErrorMessage(e);
        const isNotFound = control?.kind === "not-found";
        const status = isNotFound ? 404 : 500;

        // Log the full error server-side but return a generic message
        // to avoid leaking internal details (file paths, DB schema, etc.)
        serverLogger.error("[page-data] Failed to resolve page data", {
          pathname,
          error: errorMessage,
          status,
        });

        return respondPageData(
          ResponseBuilder.json(
            { error: isNotFound ? "Page not found" : "Internal server error", status },
            req,
            {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
              status,
            },
          ),
        );
      }
    },
    {
      "module.pageData.pathname": pathname,
      "module.pageData.projectSlug": ctx.projectSlug || "unknown",
    },
  );
}

async function resolveCachedPageData(
  cacheKey: string,
  resolve: (repeatsFailure?: boolean) => Promise<PageDataResponse>,
  cachePolicy: PageDataCachePolicy,
  // False for a request with left-out params: it handles a request-specific payload of a
  // joined flight itself, and it stores only data that doesn't depend on the params.
  isEntryAddress: boolean,
): Promise<PageDataCacheEntry> {
  const cached = getCachedPageData(cacheKey);
  if (cached?.state === "fresh") {
    markRequestProfilePhase("page_data.cache_hit");
    return cached.entry;
  }

  if (cached?.state === "stale") {
    markRequestProfilePhase("page_data.cache_stale");
    refreshStalePageData(cacheKey, resolve, cachePolicy);
    return cached.entry;
  }

  markRequestProfilePhase("page_data.cache_miss");
  const isFollower = pageDataFlight.has(cacheKey);
  const shared = await pageDataFlight.do(cacheKey, async () => {
    const concurrentCached = getCachedPageData(cacheKey);
    if (concurrentCached?.state === "fresh") {
      markRequestProfilePhase("page_data.cache_hit_after_wait");
      return concurrentCached.entry;
    }

    if (concurrentCached?.state === "stale") {
      markRequestProfilePhase("page_data.cache_stale_after_wait");
      refreshStalePageData(cacheKey, resolve, cachePolicy);
      return concurrentCached.entry;
    }

    const payload = await resolveUncachedPageData(resolve, cachePolicy);
    if (isEntryAddress || payload.ignoresLeftOutParams) setCachedPageData(cacheKey, payload);
    return payload;
  }).catch((error) => {
    const isOwn = isFollower && isEntryAddress && isRequestFailure(error);
    if (isOwn && !isCapacityError(error)) return null;
    throw error;
  });
  // A getServerData outcome belongs to the request that produced it; a
  // request that joined that flight resolves its own.
  if (shared === null || (isFollower && isEntryAddress && !shared.cacheable)) {
    return await resolveUncachedPageData(() => resolve(shared === null), cachePolicy);
  }
  return shared;
}

async function resolveUncachedPageData(
  resolve: () => Promise<PageDataResponse>,
  cachePolicy = RELEASE_PAGE_DATA_CACHE_POLICY,
): Promise<PageDataCacheEntry> {
  const startedAt = performance.now();
  const pageData = await resolve();
  markRequestProfilePhase("page_data.resolve", performance.now() - startedAt);

  const bodyStart = performance.now();
  const { serverData, ignoresLeftOutParams, hasPartialFileList, ...clientPageData } = pageData;
  const body = JSON.stringify(clientPageData);
  const etag = computeEtag(body);
  markRequestProfilePhase("page_data.serialize", performance.now() - bodyStart);
  const isMissingFileList = pageData.releaseAssetModules === undefined &&
    await cachePolicy.needsFileList?.() === true;

  return {
    body,
    etag,
    expiresAt: Date.now() + cachePolicy.ttlMs,
    staleUntil: Date.now() + cachePolicy.ttlMs + cachePolicy.staleMs,
    cacheable: serverData !== true && hasPartialFileList !== true &&
      (!isMissingFileList || cachePolicy.isAwaitingFileList === true),
    isMissingFileList,
    ignoresLeftOutParams: ignoresLeftOutParams === true,
  };
}

function getCachedPageData(
  cacheKey: string,
): { entry: PageDataCacheEntry; state: "fresh" | "stale" } | null {
  const entry = pageDataCache.get(cacheKey);
  if (!entry) return null;

  const now = Date.now();
  if (now <= entry.expiresAt) {
    pageDataCache.delete(cacheKey);
    pageDataCache.set(cacheKey, entry);
    return { entry, state: "fresh" };
  }

  if (now <= entry.staleUntil) {
    pageDataCache.delete(cacheKey);
    pageDataCache.set(cacheKey, entry);
    return { entry, state: "stale" };
  }

  pageDataCache.delete(cacheKey);
  markRequestProfilePhase("page_data.cache_expired");
  return null;
}

function setCachedPageData(cacheKey: string, entry: PageDataCacheEntry): void {
  if (!isPageDataCacheEnabled()) return;
  if (!entry.cacheable) {
    // The page now runs getServerData; drop any entry an earlier version left.
    pageDataCache.delete(cacheKey);
    return;
  }

  if (pageDataCache.size >= PAGE_DATA_CACHE_MAX_ENTRIES && !pageDataCache.has(cacheKey)) {
    const oldestKey = pageDataCache.keys().next().value;
    if (oldestKey) pageDataCache.delete(oldestKey);
  }

  pageDataCache.set(cacheKey, entry);
}

function refreshStalePageData(
  cacheKey: string,
  resolve: () => Promise<PageDataResponse>,
  cachePolicy: PageDataCachePolicy,
): void {
  void pageDataFlight.do(cacheKey, async () => {
    const payload = await resolveUncachedPageData(resolve, cachePolicy);
    setCachedPageData(cacheKey, payload);
    return payload;
  }).then(
    () => {
      markRequestProfilePhase("page_data.refresh_background");
    },
    (error) => {
      serverLogger.warn("[page-data] Background refresh failed", {
        detail: error instanceof Error ? error.message : String(error),
      });
      const stale = pageDataCache.get(cacheKey);
      if (stale && Date.now() > stale.staleUntil) {
        pageDataCache.delete(cacheKey);
      }
    },
  );
}

/**
 * Only absolute http(s) or same-origin relative destinations may be encoded for
 * the client to follow. The client follows the destination with
 * `window.location.href`, which would execute a `javascript:` or `data:` URL.
 * Protocol-relative and backslash-normalized cross-origin values are rejected.
 * Blocked destinations fall through to normal error handling.
 */
export function isFollowableRedirect(destination: string): boolean {
  if (!destination || destination.trim() !== destination) return false;
  for (let index = 0; index < destination.length; index++) {
    const codeUnit = destination.charCodeAt(index);
    if (codeUnit <= 0x1f || codeUnit === 0x7f) return false;
  }

  const isAbsoluteHttpUrl = /^https?:\/\//i.test(destination);
  if (/^[a-z][a-z\d+.-]*:/i.test(destination) && !isAbsoluteHttpUrl) return false;

  const base = new URL("https://veryfront.local/current/page");
  try {
    const target = new URL(destination, base);
    if (
      (target.protocol !== "http:" && target.protocol !== "https:") ||
      target.username !== "" ||
      target.password !== ""
    ) {
      return false;
    }
    return isAbsoluteHttpUrl || target.origin === base.origin;
  } catch {
    return false;
  }
}

function buildPageDataCacheKey(
  ctx: HandlerContext,
  slug: string,
  url: URL,
  dependencyPinningCacheKey = "off",
): string {
  const projectKey = ctx.projectId ?? ctx.projectSlug ?? ctx.projectDir;
  const environment = ctx.resolvedEnvironment ?? ctx.requestContext?.mode ?? "preview";
  const contentSource = ctx.enriched?.contentSourceId ??
    (environment === "production"
      ? ctx.releaseId ?? "release"
      : ctx.requestContext?.branch ?? "main");
  const queryParamOptions = ctx.config?.cache?.queryParams as QueryParamCacheOptions | undefined;
  const query = sanitizeQueryParamsForCacheKey(url, queryParamOptions);

  const baseKey = [
    projectKey,
    environment,
    contentSource,
    encodeURIComponent(url.origin),
    getPageCacheName(slug),
    query,
    // Page data from a server with layout documents on asks for document navigations.
    ...(isLayoutDocumentsEnabled() ? ["ld"] : []),
    ...(isPageFileListsEnabled(projectKey) ? ["pf"] : []),
  ].join("|");
  return dependencyPinningCacheKey.startsWith("on:")
    ? `${baseKey}|pins:${dependencyPinningCacheKey}`
    : baseKey;
}
