import {
  type HttpHandlerResponse,
  isWebSocketUpgradeResponse,
} from "#veryfront/platform/adapters/base.ts";
/**
 * Veryfront Proxy Server (Split Mode)
 *
 * Standalone proxy server that forwards requests to a separate production server process.
 * Used in production for security isolation of OAuth credentials.
 *
 * For combined mode (single process), use the production server with --proxy flag instead.
 *
 * Environment Variables:
 * - VERYFRONT_PROXY_API_CLIENT_ID: OAuth client ID
 * - VERYFRONT_PROXY_API_CLIENT_SECRET: OAuth client secret
 * - VERYFRONT_PROXY_API_BASE_URL: Veryfront API base URL
 * - VERYFRONT_FRAMEWORK_POOLS: Host-provided JSON pairs of profile digest and renderer origin
 * - VERYFRONT_SERVER_URL: URL of the production server service
 * - VERYFRONT_PROXY_URL: Optional proxy bind URL (e.g. http://0.0.0.0:8080)
 * - LOCAL_PROJECTS: JSON map of slug → filesystem path (for dev)
 * - CACHE_TYPE: "memory" (default) or "extension"
 * - VERYFRONT_PROXY_EXPECTED_REPLICAS: Minimum proxy replicas required to acknowledge routing changes
 * - VERYFRONT_PROXY_ROUTING_INVALIDATION_SECRET: HMAC secret for Redis routing events and acknowledgements
 * - VERYFRONT_PROXY_ROUTED_ASSETS: Exact boolean routed asset handling switch (default false)
 * - VERYFRONT_PROXY_DENY_LEGACY_MANAGED_AGENT_ROUTES: Exact boolean cutover switch (default false)
 * - VERYFRONT_REQUIRE_DEDICATED_ROUTING: "assigned" serves a project that has a dedicated server
 *   from that server or answers 503, once its first server has run; "true" looks up the
 *   assignment on every request and also answers 503 while the first server starts.
 *   By default the shared server answers when a dedicated server cannot be used
 * - VERYFRONT_API_INTERNAL_URL: API URL for internal endpoints (falls back to VERYFRONT_PROXY_API_BASE_URL)
 * - VERYFRONT_API_INTERNAL_USER: Basic auth user for internal API
 * - VERYFRONT_API_INTERNAL_PASS: Basic auth pass for internal API
 * - SHUTDOWN_DRAIN_TIMEOUT_MS: Time to wait for active SSE responses during shutdown
 *   (default 25000, max 600000)
 * - SHUTDOWN_ADMISSION_GRACE_MS: After SIGTERM, keep serving new ordinary requests
 *   (each closing its connection) for this long while the gateway moves off the
 *   draining pod (default 10000, max 600000, 0 disables). It is spent inside
 *   SHUTDOWN_DRAIN_TIMEOUT_MS and capped at it, so in-flight requests get the rest
 *   of the drain budget. SIGINT, WebSocket upgrades and SSE streams get no grace.
 * - SHUTDOWN_CLEANUP_TIMEOUT_MS: Total time allowed for post-drain cleanup
 */

import { filterProjectCookies, projectHost } from "#veryfront/security/http/project-cookies.ts";
import { createProxyHandler, type ProxyConfig } from "./handler.ts";
import {
  LEGACY_MANAGED_AGENT_ROUTE_DENY_ENV,
  parseLegacyManagedAgentRouteDeny,
} from "./legacy-managed-agent-route-denial.ts";
import { createCacheFromEnv } from "./cache/index.ts";
import { acquireExtensionTokenCacheStoreFromEnv } from "./cache/extension-store.ts";
import {
  describeUpstreamErrorCause,
  getReplayableRequestBodies,
  getUpstreamRetryCount,
  isEveryAttemptUnconnected,
  isRefusedRunDispatch,
  shouldRetryUpstreamRequest,
  waitForUpstreamRetryDelay,
} from "./retry.ts";
import {
  authorizeWebSocketRequest,
  buildRendererBridgeRequest,
  closeBridgePeer,
  createProxyClientWebSocketUpgradeOptions,
  getClientWebSocketErrorLogLevel,
  getServerWebSocketErrorLogLevel,
} from "./websocket-bridge.ts";
import { connectUpstreamWebSocket, type UpstreamWebSocket } from "./websocket-client.ts";
import { register } from "../extensions/contracts.ts";
import { importFirstPartyExtensionModule } from "#veryfront/extensions/first-party-import.ts";
import { ENV_VAR_MISSING, INITIALIZATION_ERROR } from "#veryfront/errors";
import type { AuthProvider } from "#veryfront/extensions/auth/index.ts";
import {
  endSpan,
  extractContext,
  initializeOTLPWithApis,
  ProxySpanNames,
  shutdownOTLP,
  startServerSpan,
  withContext,
  withSpan,
} from "./tracing.ts";
import { settleProxyShutdownHooksOrThrow } from "./shutdown-hooks.ts";
import {
  DEFAULT_PROXY_SHUTDOWN_CLEANUP_TIMEOUT_MS,
  parseProxyShutdownCleanupTimeoutMs,
  type ProxyShutdownFailure,
  runProxyShutdownSteps,
} from "./shutdown-lifecycle.ts";
import { proxyLogger, runWithProxyRequestContext } from "./logger.ts";
import { getProxyFailureLogLevel } from "./log-noise.ts";
import { createFrameworkPools, FrameworkPoolUnavailable } from "./framework-pools.ts";
import { createRendererRouterFromEnvironment } from "./renderer-router.ts";
import { DedicatedServerLookupUnavailable, ServerResolver } from "./server-resolver.ts";
import {
  hasDedicatedAssignmentContext,
  parseDedicatedRoutingMode,
  retryDedicatedTarget,
  websocketRendererOrigin,
} from "./dedicated-routing-policy.ts";
import {
  exit,
  getEnv,
  getHostEnvExcludingEnvFile,
  onSignal,
} from "#veryfront/platform/compat/process.ts";
import { isProduction } from "#veryfront/platform/environment.ts";
import { createHttpServer, upgradeWebSocket } from "#veryfront/platform/compat/http/index.ts";
import { createProxyErrorResponse, jsonErrorResponse } from "./error-response.ts";
import { ProxyRequestHostError, resolveProxyRequestHost } from "./request-host.ts";
import { handleRoutedAssetRequest, parseRoutedAssets } from "./routed-asset-handler.ts";
import { handleReleaseAssetRequest, isReleaseAssetPath } from "./asset-handler.ts";
import { type ProxyRequestLifecycle, runProxyRequestLifecycle } from "./request-lifecycle.ts";
import {
  createClientClosedRequestResponse,
  createDedicatedRuntimeUnavailableResponse,
  createUpstreamFailureResponse,
  createUpstreamNotStartedResponse,
  createUpstreamTimeoutResponse,
  DEDICATED_RUNTIME_UNAVAILABLE_STATUS,
  UPSTREAM_FAILURE_STATUS,
  UPSTREAM_NOT_STARTED_STATUS,
  UPSTREAM_TIMEOUT_STATUS,
} from "./upstream-error-response.ts";
import {
  createProxyServerTiming,
  markProxyServerTimingPhase,
  profileProxyServerTimingPhase,
  withProxyServerTimingHeader,
} from "./server-timing.ts";
import {
  removeStickyCookieFromPublicCacheableResponse,
  withSourceSnapshotDisclosure,
} from "./response-headers.ts";
import {
  closeProxyServerWithin,
  createProxyDrainingResponse,
  createProxyReadinessResponse,
  parseProxyDrainTimeoutMs,
  PROXY_READY_PATH,
  ProxyDrainAdmission,
  ProxyRequestDrainTracker,
} from "./request-drain.ts";
import {
  createProxyRoutingInvalidationRejectionThrottle,
  handleProxyRoutingInvalidationRequest,
  PROXY_ROUTING_INVALIDATION_PATH,
} from "./routing-invalidation.ts";
import { startProxyRoutingInvalidationBus } from "./routing-invalidation-redis.ts";
import {
  captureApplicationError,
  flushApplicationErrors,
} from "#veryfront/observability/application-errors.ts";
import { initializeSentryFromEnv } from "#veryfront/observability/sentry.ts";
import { getTraceContext } from "./tracing.ts";
import { closeRunDispatchClient, fetchSplitForwardRequest } from "./split-forward-request.ts";
import { startProxyHttpIsolation } from "./isolated-http.ts";
import { createHostedHttpUnavailableResponse } from "#veryfront/server/isolated-http/hosted-http-ingress.ts";

await initializeSentryFromEnv("veryfront-proxy");

type AuthJwtExtensionModule = {
  createAuthProvider: (options?: Record<string, unknown>) => AuthProvider;
};

function getLocalProjects(): Record<string, string> {
  const raw = getEnv("LOCAL_PROJECTS");
  return raw ? (JSON.parse(raw) as Record<string, string>) : {};
}

// Configuration from environment variables
const routedAssets = parseRoutedAssets(getHostEnvExcludingEnvFile("VERYFRONT_PROXY_ROUTED_ASSETS"));

const apiClientId = getEnv("VERYFRONT_PROXY_API_CLIENT_ID") || "";
const apiClientSecret = getEnv("VERYFRONT_PROXY_API_CLIENT_SECRET") || "";

const config: ProxyConfig = {
  apiBaseUrl: getEnv("VERYFRONT_PROXY_API_BASE_URL") || "https://api.veryfront.com",
  apiClientId,
  apiClientSecret,
  // Preview uses same service account (scopes determine access)
  previewApiClientId: apiClientId,
  previewApiClientSecret: apiClientSecret,
  localProjects: getLocalProjects(),
  denyLegacyManagedAgentRoutes: parseLegacyManagedAgentRouteDeny(
    getEnv(LEGACY_MANAGED_AGENT_ROUTE_DENY_ENV),
  ),
};

function resolveProxyBinding(): { hostname: string; port: number } {
  const proxyUrlRaw = getEnv("VERYFRONT_PROXY_URL");
  if (proxyUrlRaw) {
    const proxyUrl = new URL(proxyUrlRaw);
    const port = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === "https:" ? 443 : 80;
    return { hostname: proxyUrl.hostname, port };
  }

  const port = Number.parseInt(getEnv("PORT") || "8080");
  const hostname = getEnv("HOST") || "0.0.0.0";
  return { hostname, port };
}

const serverUrlFromEnv = getEnv("VERYFRONT_SERVER_URL");
// Fail closed in production: never silently forward to localhost.
if (!serverUrlFromEnv && isProduction()) {
  throw ENV_VAR_MISSING.create({
    detail:
      "VERYFRONT_SERVER_URL is required in production: refusing to fall back to http://localhost:3001.",
  });
}
const PRODUCTION_SERVER_URL = serverUrlFromEnv || "http://localhost:3001";

const rendererRouter = createRendererRouterFromEnvironment(PRODUCTION_SERVER_URL);

// Dedicated server resolver: routes environments to their dedicated server if assigned
const apiInternalUrl = getEnv("VERYFRONT_API_INTERNAL_URL") || config.apiBaseUrl;
const apiInternalUser = getEnv("VERYFRONT_API_INTERNAL_USER") || "";
const apiInternalPass = getEnv("VERYFRONT_API_INTERNAL_PASS") || "";
const dedicatedRoutingMode = parseDedicatedRoutingMode(
  getHostEnvExcludingEnvFile("VERYFRONT_REQUIRE_DEDICATED_ROUTING"),
);
const requireDedicatedRouting = dedicatedRoutingMode !== "off";
const serverResolver = new ServerResolver(
  apiInternalUrl,
  apiInternalUser,
  apiInternalPass,
  undefined,
  {
    requireAssignment: requireDedicatedRouting,
    cacheAssignments: dedicatedRoutingMode === "assigned",
  },
);
const proxyHttpIsolation = await startProxyHttpIsolation({
  requireDedicatedRouting: dedicatedRoutingMode === "strict",
  localProjects: config.localProjects ?? {},
});

const frameworkPools = createFrameworkPools(
  getHostEnvExcludingEnvFile("VERYFRONT_FRAMEWORK_POOLS"),
  dedicatedRoutingMode,
  !!proxyHttpIsolation,
);

const { hostname: HOST, port: PORT } = resolveProxyBinding();
const WS_CONNECT_TIMEOUT_MS = 30_000;
// Timeout for forwarding requests to production server (SSR can take time on cold start)
const DEFAULT_SERVER_REQUEST_TIMEOUT_MS = 90_000;
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 25_000;
const PROXY_SERVER_CLOSE_TIMEOUT_MS = 1_000;
const VERYFRONT_SERVER_REQUEST_TIMEOUT_MS = Number.parseInt(
  getEnv("VERYFRONT_SERVER_REQUEST_TIMEOUT_MS") || String(DEFAULT_SERVER_REQUEST_TIMEOUT_MS),
);
// Retry configuration for transient connection errors
const DEFAULT_SERVER_RETRY_COUNT = 1;
const DEFAULT_SERVER_RETRY_DELAY_MS = 100;
const VERYFRONT_SERVER_RETRY_COUNT = Number.parseInt(
  getEnv("VERYFRONT_SERVER_RETRY_COUNT") || String(DEFAULT_SERVER_RETRY_COUNT),
);
const VERYFRONT_SERVER_RETRY_DELAY_MS = Number.parseInt(
  getEnv("VERYFRONT_SERVER_RETRY_DELAY_MS") || String(DEFAULT_SERVER_RETRY_DELAY_MS),
);
const SHUTDOWN_DRAIN_TIMEOUT_MS = parseProxyDrainTimeoutMs(
  getEnv("SHUTDOWN_DRAIN_TIMEOUT_MS"),
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
);
// New requests are still admitted for this long after SIGTERM (within the
// drain budget) while the gateway moves its pooled connections off this pod.
const DEFAULT_SHUTDOWN_ADMISSION_GRACE_MS = 10_000;
const SHUTDOWN_ADMISSION_GRACE_MS = Math.min(
  parseProxyDrainTimeoutMs(
    getEnv("SHUTDOWN_ADMISSION_GRACE_MS"),
    DEFAULT_SHUTDOWN_ADMISSION_GRACE_MS,
    "SHUTDOWN_ADMISSION_GRACE_MS",
  ),
  SHUTDOWN_DRAIN_TIMEOUT_MS,
);
const SHUTDOWN_CLEANUP_TIMEOUT_MS = parseProxyShutdownCleanupTimeoutMs(
  getEnv("SHUTDOWN_CLEANUP_TIMEOUT_MS"),
  DEFAULT_PROXY_SHUTDOWN_CLEANUP_TIMEOUT_MS,
);
const routingInvalidationSecret = getEnv("VERYFRONT_PROXY_ROUTING_INVALIDATION_SECRET") ?? "";
const routingInvalidationSecretBytes =
  new TextEncoder().encode(routingInvalidationSecret).byteLength;
const expectedReplicasRaw = getEnv("VERYFRONT_PROXY_EXPECTED_REPLICAS");
const expectedReplicas = Number(expectedReplicasRaw);
const hasValidExpectedReplicas = Number.isInteger(expectedReplicas) && expectedReplicas > 0;
if (isProduction() && !hasValidExpectedReplicas) {
  throw new Error("VERYFRONT_PROXY_EXPECTED_REPLICAS must be a positive integer in production");
}
if (isProduction() && routingInvalidationSecretBytes < 32) {
  throw new Error(
    "VERYFRONT_PROXY_ROUTING_INVALIDATION_SECRET must contain at least 32 bytes in production",
  );
}
const proxyRequestDrainTracker = new ProxyRequestDrainTracker();
let shuttingDown = false;
const drainAdmission = new ProxyDrainAdmission(SHUTDOWN_ADMISSION_GRACE_MS);

const { createAuthProvider } = await importFirstPartyExtensionModule<AuthJwtExtensionModule>(
  "ext-auth-jwt",
  "@veryfront/ext-auth-jwt",
).catch((error) => {
  throw INITIALIZATION_ERROR.create({
    detail:
      `The Veryfront proxy requires the ext-auth-jwt extension. In npm deployments install @veryfront/ext-auth-jwt alongside veryfront. ${
        error instanceof Error ? error.message : String(error)
      }`,
    cause: error,
  });
});
register("AuthProvider", createAuthProvider({}));

// Initialize cache and proxy handler
const extensionStore = await acquireExtensionTokenCacheStoreFromEnv();
const cache = await createCacheFromEnv({ extensionStore });
const routingInvalidationLogger = {
  debug: (msg: string, extra?: Record<string, unknown>) => proxyLogger.debug(msg, extra),
  info: (msg: string, extra?: Record<string, unknown>) => proxyLogger.info(msg, extra),
  warn: (msg: string, extra?: Record<string, unknown>) => proxyLogger.warn(msg, extra),
  error: (msg: string, error?: unknown, extra?: Record<string, unknown>) =>
    proxyLogger.error(msg, extra ?? {}, error),
};
const proxyHandler = createProxyHandler({
  requireProfileRouting: frameworkPools.enabled,
  config,
  cache,
  logger: routingInvalidationLogger,
});
const routingInvalidationBus = await startProxyRoutingInvalidationBus({
  expectedReplicas: hasValidExpectedReplicas ? expectedReplicas : undefined,
  integritySecret: routingInvalidationSecret,
  logger: routingInvalidationLogger,
  onInvalidate: (input) => {
    // A deployment activation can follow a new dedicated server assignment;
    // drop the cached server answer so the next request sees it.
    serverResolver.invalidate(input.environmentId);
    return proxyHandler.invalidateAndConfirmRoutingLookup(input);
  },
}).catch((error) => {
  if (isProduction()) {
    throw new Error("Proxy routing invalidation bus failed to start", { cause: error });
  }
  proxyLogger.error(
    "Proxy routing invalidation bus failed; TTL recovery remains active",
    {},
    error instanceof Error ? error : new Error(String(error)),
  );
  return null;
});
if (isProduction() && !routingInvalidationBus) {
  throw new Error(
    "Proxy routing invalidation bus requires REDIS_URL and a valid VERYFRONT_PROXY_ROUTING_INVALIDATION_SECRET in production",
  );
}

// The invalidation endpoint answers on the same public listener as ordinary
// traffic and has no source-IP guard, so anyone can drive its rejection path.
// Coalescing keeps a flood from becoming an equal flood of proxy log writes;
// the first rejection of each class still warns immediately.
const routingInvalidationRejectionThrottle = createProxyRoutingInvalidationRejectionThrottle();

// Validate configuration on startup
const missingCredentials = proxyHandler.validateConfig();
if (missingCredentials.length > 0) {
  proxyLogger.warn("Missing OAuth credentials", { missingCredentials });
  proxyLogger.warn("Proxy will forward requests without authentication");
}

// Log local projects if configured
if (Object.keys(proxyHandler.localProjects).length > 0) {
  proxyLogger.info("Local projects configured", {
    projects: Object.keys(proxyHandler.localProjects),
  });
}

/**
 * Handle WebSocket upgrade requests.
 * Bridges browser WebSocket to server HMR WebSocket endpoint.
 */
async function handleWebSocketUpgrade(req: Request, url: URL): Promise<HttpHandlerResponse> {
  const authorization = await authorizeWebSocketRequest(
    req,
    url,
    proxyHandler.processRequest,
  );
  if (!authorization.allowed) return createProxyErrorResponse(authorization.error);

  const { context } = authorization;
  const host = context.host;
  const scope = context.environment;
  const projectSlug = context.projectSlug;

  let dedicatedWebSocketUrl: string | null = null;
  let poolOrigin: string | undefined;
  try {
    poolOrigin = await frameworkPools.resolve(
      context,
      (id) => serverResolver.resolveFrameworkAssignment(id),
    );
    if (!poolOrigin && requireDedicatedRouting) {
      if (
        !hasDedicatedAssignmentContext(
          context.projectSlug,
          context.environmentId,
          requireDedicatedRouting,
        )
      ) {
        throw new DedicatedServerLookupUnavailable();
      }
      dedicatedWebSocketUrl = await serverResolver.resolve(context.environmentId);
    }
  } catch (error) {
    if (error instanceof FrameworkPoolUnavailable) {
      return jsonErrorResponse(503, { error: error.message });
    }
    // Refuse before the WebSocket upgrade; never bridge an unknown assignment
    // to the shared renderer or reveal the private control-plane error.
    proxyLogger.warn("503 WebSocket dedicated assignment unavailable");
    return createDedicatedRuntimeUnavailableResponse();
  }

  const { url: targetUrl, headers: bridgeHeaders } = buildRendererBridgeRequest(
    req,
    url,
    context,
    websocketRendererOrigin(
      poolOrigin ?? PRODUCTION_SERVER_URL,
      dedicatedWebSocketUrl,
      requireDedicatedRouting,
    ),
  );

  proxyLogger.info("[WebSocket] Upgrade request received", {
    host,
    path: url.pathname,
    projectSlug,
    environment: scope,
    parsedEnvironment: context.parsedDomain.environment,
    targetUrl: targetUrl.toString(),
  });

  const { socket: clientSocket, response } = upgradeWebSocket(
    req,
    createProxyClientWebSocketUpgradeOptions(),
  );

  let serverSocket: UpstreamWebSocket | null = null;
  let connectTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const clearConnectTimeout = (): void => {
    if (!connectTimeoutId) return;
    clearTimeout(connectTimeoutId);
    connectTimeoutId = null;
  };

  clientSocket.onopen = () => {
    proxyLogger.info("[WebSocket] Client connected, bridging to server", {
      targetUrl: targetUrl.toString(),
    });

    try {
      // Headered hop: the renderer's proxy guard requires the same identity
      // every other forwarded request carries, and a bare WebSocket cannot
      // send it.
      serverSocket = connectUpstreamWebSocket(targetUrl, bridgeHeaders);
    } catch (error) {
      proxyLogger.error("[WebSocket] Failed to create server WebSocket", {
        error: error instanceof Error ? error.message : String(error),
        targetUrl: targetUrl.toString(),
      });
      clientSocket.close(1011, "Failed to connect to server");
      return;
    }

    connectTimeoutId = setTimeout(() => {
      timedOut = true;
      proxyLogger.error("[WebSocket] Server connection timeout", {
        targetUrl: targetUrl.toString(),
        timeoutMs: WS_CONNECT_TIMEOUT_MS,
      });
      serverSocket?.close();
      if (clientSocket.readyState === WebSocket.OPEN) {
        clientSocket.close(1001, "Server connection timeout");
      }
    }, WS_CONNECT_TIMEOUT_MS);

    serverSocket.onopen = () => {
      clearConnectTimeout();
      if (timedOut) {
        serverSocket?.close();
        return;
      }
      proxyLogger.info("[WebSocket] Server connected, bridge established", {
        projectSlug,
        environment: scope,
      });
    };

    serverSocket.onmessage = (event) => {
      if (clientSocket.readyState === WebSocket.OPEN) {
        clientSocket.send(event.data);
      }
    };

    serverSocket.onerror = (event) => {
      clearConnectTimeout();
      const error = event instanceof ErrorEvent ? event.message : "Unknown error";
      const logLevel = getServerWebSocketErrorLogLevel(error);
      proxyLogger[logLevel]("[WebSocket] Server connection error", {
        projectSlug,
        environment: scope,
        targetUrl: targetUrl.toString(),
        error,
      });
      closeBridgePeer(clientSocket, 1011, "Server connection error");
      closeBridgePeer(serverSocket, 1011, "Server connection error");
    };

    serverSocket.onclose = (event) => {
      clearConnectTimeout();
      proxyLogger.info("[WebSocket] Server connection closed", {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      });
      if (clientSocket.readyState === WebSocket.OPEN) {
        clientSocket.close(event.code, event.reason);
      }
    };
  };

  clientSocket.onmessage = (event) => {
    if (serverSocket?.readyState === WebSocket.OPEN) {
      serverSocket.send(event.data);
    }
  };

  clientSocket.onerror = (event) => {
    clearConnectTimeout();
    const error = event instanceof ErrorEvent ? event.message : "Unknown error";
    const logLevel = getClientWebSocketErrorLogLevel(error);
    proxyLogger[logLevel]("[WebSocket] Client connection error", {
      error,
    });
  };

  clientSocket.onclose = (event) => {
    clearConnectTimeout();
    proxyLogger.info("[WebSocket] Client connection closed", {
      code: event.code,
      reason: event.reason,
      wasClean: event.wasClean,
    });
    if (serverSocket?.readyState === WebSocket.OPEN) {
      serverSocket.close();
    }
  };

  return response;
}

function forwardToServer(req: Request, url: URL): Promise<Response> {
  const startTime = performance.now();
  const proxyTiming = createProxyServerTiming();
  const withProxyTiming = (response: Response): Response =>
    withProxyServerTimingHeader(response, proxyTiming, performance.now() - startTime);
  const requestId = crypto.randomUUID();
  const host = req.headers.get("host") || "";

  const execute = async (lifecycle: ProxyRequestLifecycle): Promise<Response> => {
    try {
      const ctx = await profileProxyServerTimingPhase(
        proxyTiming,
        "proxy.resolve_request",
        () => proxyHandler.processRequest(req, { url, timing: proxyTiming }),
      );
      lifecycle.setProjectId(ctx.projectId);
      const upstreamResponse = (response: Response) =>
        ctx.isLocalProject || !projectHost(ctx.host) ? response : filterProjectCookies(response);

      // Awaited so the catch below answers a failure inside the request context.
      return await runWithProxyRequestContext(
        {
          requestId,
          projectSlug: ctx.projectSlug,
          projectId: ctx.projectId,
          releaseId: ctx.releaseId,
          branchId: ctx.branchId,
          branchName: ctx.branchName,
          runId: ctx.runId,
          domain: ctx.host || host,
          environment: ctx.environment,
        },
        async () => {
          if (ctx.error) {
            const ms = Math.round(performance.now() - startTime);
            const logLevel = getProxyFailureLogLevel(ctx.error.status, req.method, url.pathname);
            proxyLogger[logLevel](`${ctx.error.status} ${req.method} ${url.pathname}`, { ms });
            lifecycle.end(ctx.error.status);
            return withProxyTiming(createProxyErrorResponse(ctx.error, req));
          }

          const reqLogger = proxyLogger.child({
            ...(ctx.projectSlug && { project: ctx.projectSlug }),
            env: ctx.environment,
          });

          const maxRetries = getUpstreamRetryCount(
            req,
            url.pathname,
            VERYFRONT_SERVER_RETRY_COUNT,
          );
          if (
            !hasDedicatedAssignmentContext(
              ctx.projectSlug,
              ctx.environmentId,
              requireDedicatedRouting,
            )
          ) {
            throw new DedicatedServerLookupUnavailable();
          }
          // Resolve once, before any body is consumed. Retries stay on this profile.
          const poolOrigin = await frameworkPools.resolve(
            ctx,
            (id) => serverResolver.resolveFrameworkAssignment(id),
          );
          let pinnedDedicatedUrl: string | null = null;
          if (proxyHttpIsolation) {
            const route = await proxyHttpIsolation.route(
              req,
              ctx,
              (environmentId) =>
                profileProxyServerTimingPhase(
                  proxyTiming,
                  "proxy.resolve_server",
                  () => serverResolver.resolve(environmentId),
                ),
            );
            if (route.kind === "response") {
              return withProxyTiming(
                withSourceSnapshotDisclosure(
                  removeStickyCookieFromPublicCacheableResponse(upstreamResponse(route.response)),
                  ctx.discloseSourceSnapshot === true,
                ),
              );
            }
            if (route.kind === "assigned") pinnedDedicatedUrl = route.origin;
          }
          const upstreamBodies = getReplayableRequestBodies(req, maxRetries);
          let lastError: Error | null = null;
          // Every attempt's failure, so a not-started answer proves no attempt was delivered.
          const attemptErrors: unknown[] = [];
          let usedSharedServer = false;
          // Required dedicated routing pins the first assigned endpoint for this request. A
          // connection failure may retry that same endpoint, never shared code.
          let skipDedicated = poolOrigin !== undefined;

          for (let attempt = 0; attempt <= maxRetries; attempt++) {
            req.signal.throwIfAborted();
            const dedicatedServerUrl = pinnedDedicatedUrl ??
              (skipDedicated ? null : await profileProxyServerTimingPhase(
                proxyTiming,
                "proxy.resolve_server",
                () => serverResolver.resolve(ctx.environmentId),
              ));
            if (!dedicatedServerUrl) usedSharedServer = true;
            const baseUrl = poolOrigin ?? dedicatedServerUrl ??
              rendererRouter?.resolve(ctx.projectSlug) ??
              PRODUCTION_SERVER_URL;
            // Collapse leading slashes to prevent protocol-relative URL interpretation (e.g. "//cms/..." → hostname "cms")
            const safePath = url.pathname.replace(/^\/\/+/, "/");
            const serverUrl = new URL(safePath + url.search, baseUrl);
            // Delay before retry (not on first attempt)
            if (attempt > 0) {
              proxyLogger.info(
                `[Retry] Attempt ${attempt + 1}/${
                  maxRetries + 1
                } after ${VERYFRONT_SERVER_RETRY_DELAY_MS}ms`,
                {
                  pathname: url.pathname,
                  method: req.method,
                },
              );
              const retryDelayStartedAt = performance.now();
              await waitForUpstreamRetryDelay(VERYFRONT_SERVER_RETRY_DELAY_MS, req.signal);
              markProxyServerTimingPhase(
                proxyTiming,
                "proxy.retry_delay",
                performance.now() - retryDelayStartedAt,
              );
            }

            req.signal.throwIfAborted();
            const abortController = new AbortController();
            const timeoutId = setTimeout(() => {
              abortController.abort();
            }, VERYFRONT_SERVER_REQUEST_TIMEOUT_MS);

            try {
              const response = await profileProxyServerTimingPhase(
                proxyTiming,
                "proxy.upstream",
                () =>
                  withSpan(
                    ProxySpanNames.HTTP_CLIENT_FETCH,
                    () =>
                      fetchSplitForwardRequest(
                        serverUrl,
                        req,
                        ctx,
                        upstreamBodies[attempt] ?? null,
                        abortController.signal,
                      ),
                    {
                      "http.method": req.method,
                      "http.url": serverUrl.toString(),
                      "http.host": serverUrl.host,
                      "proxy.target": "server",
                      "proxy.project_slug": ctx.projectSlug || "",
                      "proxy.timeout_ms": VERYFRONT_SERVER_REQUEST_TIMEOUT_MS,
                      "proxy.retry_attempt": attempt,
                    },
                  ),
              );

              clearTimeout(timeoutId);
              const ms = Math.round(performance.now() - startTime);

              if (attempt > 0) {
                reqLogger.info(
                  `${response.status} ${req.method} ${url.pathname} (retry succeeded)`,
                  { ms, attempt },
                );
              } else {
                reqLogger.info(`${response.status} ${req.method} ${url.pathname}`, { ms });
              }

              return withProxyTiming(
                withSourceSnapshotDisclosure(
                  removeStickyCookieFromPublicCacheableResponse(
                    upstreamResponse(
                      new Response(response.body, {
                        status: response.status,
                        statusText: response.statusText,
                        headers: response.headers,
                      }),
                    ),
                  ),
                  ctx.discloseSourceSnapshot === true,
                ),
              );
            } catch (error) {
              clearTimeout(timeoutId);
              lastError = error as Error;
              attemptErrors.push(error);
              if (req.signal.aborted) throw error;

              if (error instanceof Error && error.name === "AbortError") {
                const ms = Math.round(performance.now() - startTime);
                proxyLogger.error(`${UPSTREAM_TIMEOUT_STATUS} ${req.method} ${url.pathname}`, {
                  ms,
                  timeoutMs: VERYFRONT_SERVER_REQUEST_TIMEOUT_MS,
                });
                lifecycle.end(UPSTREAM_TIMEOUT_STATUS, error);
                return withProxyTiming(
                  createUpstreamTimeoutResponse(VERYFRONT_SERVER_REQUEST_TIMEOUT_MS),
                );
              }

              // Check if this is a retryable error and we have retries left
              if (
                shouldRetryUpstreamRequest(req, url.pathname, error) &&
                attempt < maxRetries
              ) {
                if (dedicatedServerUrl) {
                  const retryTarget = retryDedicatedTarget(
                    dedicatedServerUrl,
                    requireDedicatedRouting,
                  );
                  pinnedDedicatedUrl = retryTarget.pinnedDedicatedUrl;
                  skipDedicated = retryTarget.skipDedicated;
                  proxyLogger.warn(
                    requireDedicatedRouting
                      ? `[Retry] Dedicated server unreachable, retrying same endpoint`
                      : `[Retry] Dedicated server unreachable, falling back to shared pool`,
                    {
                      pathname: url.pathname,
                      dedicatedServerUrl,
                      error: error instanceof Error ? error.message : String(error),
                      ...describeUpstreamErrorCause(error),
                    },
                  );
                } else {
                  proxyLogger.warn(
                    `[Retry] Retryable connection error on attempt ${attempt + 1}`,
                    {
                      pathname: url.pathname,
                      error: error instanceof Error ? error.message : String(error),
                      ...describeUpstreamErrorCause(error),
                    },
                  );
                }
                continue; // Try again
              }

              // No more retries or non-retryable error
              break;
            }
          }

          // All retries exhausted or non-retryable error
          const ms = Math.round(performance.now() - startTime);
          const dedicatedServerRefused = dedicatedRoutingMode === "assigned" &&
            !usedSharedServer && isEveryAttemptUnconnected(attemptErrors);
          if (isRefusedRunDispatch(req, url.pathname, attemptErrors)) {
            // The runtime refused every connection (for example while its pod is
            // being replaced), so neither the run nor its resumed stream started:
            // answer the not-started rejection the dispatcher redispatches
            // instead of a terminal 502.
            proxyLogger.warn(
              `${UPSTREAM_NOT_STARTED_STATUS} ${req.method} ${url.pathname} (runtime refused connection)`,
              {
                ms,
                error: lastError instanceof Error ? lastError.message : String(lastError),
                ...describeUpstreamErrorCause(lastError),
              },
            );
            lifecycle.end(UPSTREAM_NOT_STARTED_STATUS, lastError as Error);
            return withProxyTiming(createUpstreamNotStartedResponse(dedicatedServerRefused));
          }
          if (dedicatedServerRefused) {
            proxyLogger.warn(
              `${DEDICATED_RUNTIME_UNAVAILABLE_STATUS} ${req.method} ${url.pathname} (no connection to the dedicated server)`,
              { ms, ...describeUpstreamErrorCause(lastError) },
            );
            lifecycle.end(DEDICATED_RUNTIME_UNAVAILABLE_STATUS, lastError as Error);
            return withProxyTiming(createDedicatedRuntimeUnavailableResponse());
          }
          const logLevel = getProxyFailureLogLevel(
            UPSTREAM_FAILURE_STATUS,
            req.method,
            url.pathname,
          );
          proxyLogger[logLevel](
            `${UPSTREAM_FAILURE_STATUS} ${req.method} ${url.pathname}`,
            { ms, ...describeUpstreamErrorCause(lastError) },
            lastError as Error,
          );
          lifecycle.end(UPSTREAM_FAILURE_STATUS, lastError as Error);
          return withProxyTiming(createUpstreamFailureResponse(lastError));
        },
      );
    } catch (error) {
      if (req.signal.aborted) throw error;
      const ms = Math.round(performance.now() - startTime);
      if (error instanceof FrameworkPoolUnavailable) {
        lifecycle.end(503, error);
        return withProxyTiming(jsonErrorResponse(503, { error: error.message }));
      }
      if (error instanceof DedicatedServerLookupUnavailable) {
        proxyLogger.warn(`503 ${req.method} ${url.pathname}`, { ms });
        lifecycle.end(503, error);
        return withProxyTiming(createDedicatedRuntimeUnavailableResponse());
      }
      captureApplicationError(error, {
        boundary: "proxy.request",
        method: req.method,
        ...getTraceContext(),
      });
      proxyLogger.error(`500 ${req.method} ${url.pathname}`, { ms }, error as Error);
      lifecycle.end(500, error as Error);
      return withProxyTiming(
        jsonErrorResponse(500, {
          // Real error logged above via proxyLogger.error; keep body generic so
          // internal hostnames/paths in error.message are not leaked to clients.
          error: "Internal Proxy Error",
          message: "Internal Proxy Error",
        }),
      );
    }
  };

  return runProxyRequestLifecycle({
    req,
    url,
    startServerSpan,
    endSpan,
    extractContext,
    withContext,
    handle: execute,
  });
}

/**
 * Handle stats endpoint for monitoring.
 */
async function handleStats(): Promise<Response> {
  const stats = await proxyHandler.getStats();
  return new Response(JSON.stringify(stats, null, 2), {
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Proxy API requests directly to Veryfront API (BFF pattern).
 * Routes: /_vf/api/* -> api.veryfront.com/*
 */
async function handleApiProxy(req: Request, url: URL): Promise<Response> {
  const { token, serviceTokenUnavailable, denied } = await proxyHandler.resolveTokenForApi(req, {
    url,
  });
  if (denied) {
    const refused = jsonErrorResponse(denied.status, { error: denied.message });
    if (denied.status === 503) refused.headers.set("retry-after", "1");
    return refused;
  }
  if (serviceTokenUnavailable) {
    const unavailable = jsonErrorResponse(503, { error: "Proxy service token unavailable; retry" });
    unavailable.headers.set("retry-after", "1");
    return unavailable;
  }
  if (!token) return jsonErrorResponse(401, { error: "No authentication token" });

  const apiPath = url.pathname.replace(/^\/_vf\/api/, "");
  const apiUrl = `${config.apiBaseUrl}${apiPath}${url.search}`;
  const apiUrlObj = new URL(apiUrl);

  try {
    const response = await withSpan(
      ProxySpanNames.HTTP_CLIENT_FETCH,
      () =>
        fetch(apiUrl, {
          method: req.method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": req.headers.get("Content-Type") || "application/json",
          },
          body: req.method !== "GET" && req.method !== "HEAD" ? req.body : undefined,
          signal: req.signal,
        }),
      {
        "http.method": req.method,
        "http.url": apiUrl,
        "http.host": apiUrlObj.host,
        "proxy.target": "api",
        "proxy.api_path": apiPath,
      },
    );

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: {
        "Content-Type": response.headers.get("Content-Type") || "application/json",
        "Cache-Control": "no-cache",
      },
    });
  } catch (error) {
    if (req.signal.aborted) return createClientClosedRequestResponse();
    proxyLogger.error("API proxy error", error as Error);
    // Real error logged above; keep body generic so internal hostnames/paths in
    // error.message are not leaked to clients.
    return jsonErrorResponse(502, {
      error: "Bad Gateway",
    });
  }
}

/**
 * A rejected Host header is untrusted input and may carry a customer domain,
 * private hostname, or secret-like value, so log only its shape — never the
 * verbatim value (AGENTS.md, "Secret and internal-detail safety").
 */
function describeRejectedHostHeader(host: string | null): string {
  if (host === null) return "<missing>";
  if (host.length === 0) return "<empty>";
  return `<redacted, ${host.length} chars>`;
}

/**
 * Main router.
 */
async function router(req: Request): Promise<HttpHandlerResponse> {
  let url: URL;
  try {
    url = new URL(req.url);
    // Deno builds req.url from the request target and the client's Host header
    // verbatim, so a Host that is not a valid URL authority (empty, embedded
    // space, "[", a non-numeric port) yields a req.url the parser rejects —
    // and an absolute-form target with an invalid Host parses fine, so the
    // authority must be validated explicitly too, or host-independent routes
    // (health, stats) would serve requests every other route rejects. Reject
    // both here instead of letting a TypeError escape the handler as Deno's
    // generic 500 with a bare stack line. A missing Host never reaches this
    // point: Deno rejects Host-less HTTP/1.1 requests before the handler.
    resolveProxyRequestHost(req, url);
  } catch {
    proxyLogger.warn(`400 ${req.method} <invalid request target or Host header>`, {
      host: describeRejectedHostHeader(req.headers.get("host")),
    });
    return jsonErrorResponse(400, { error: "Bad Request" });
  }

  if (url.pathname === "/_proxy/health") {
    return Response.json({ service: "veryfront-proxy", status: "ok" });
  }
  if (url.pathname === PROXY_READY_PATH) return createProxyReadinessResponse(shuttingDown);
  // Inside the admission grace window a draining replica still serves ordinary
  // requests; a new WebSocket or SSE stream belongs on a replica that stays.
  if (shuttingDown && !drainAdmission.admits(req, url.pathname)) {
    return createProxyDrainingResponse();
  }

  const admittedDuringDrain = drainAdmission.isDraining();
  const requestId = crypto.randomUUID();
  proxyRequestDrainTracker.start(requestId, req.method, url.pathname);

  try {
    let response: HttpHandlerResponse;
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      response = proxyHttpIsolation
        ? createHostedHttpUnavailableResponse(
          req,
          "WebSocket execution is not qualified under isolation",
        )
        : await handleWebSocketUpgrade(req, url);
    } else if (url.pathname === PROXY_ROUTING_INVALIDATION_PATH) {
      response = await handleProxyRoutingInvalidationRequest(req, {
        logger: proxyLogger,
        publisher: routingInvalidationBus,
        rejectionThrottle: routingInvalidationRejectionThrottle,
      });
    } else if (url.pathname === "/_proxy/stats") {
      response = Object.keys(proxyHandler.localProjects).length === 0
        ? new Response("Forbidden", { status: 403 })
        : await handleStats();
    } else if (url.pathname.startsWith("/_vf/api/")) {
      response = await handleApiProxy(req, url);
    } else if (isReleaseAssetPath(url.pathname)) {
      response = (routedAssets
        ? await handleRoutedAssetRequest(req, url, {
          apiBaseUrl: config.apiBaseUrl,
          resolveContext: proxyHandler.processRequest,
        })
        : await handleReleaseAssetRequest(req, url, { apiBaseUrl: config.apiBaseUrl })) ??
        await forwardToServer(req, url);
    } else {
      response = await forwardToServer(req, url);
    }

    if (isWebSocketUpgradeResponse(response)) {
      proxyRequestDrainTracker.complete(requestId);
      return response;
    }
    // Read after the await: shutdown may have started while this request ran.
    response = drainAdmission.closeIfDraining(req, response, admittedDuringDrain);
    return proxyRequestDrainTracker.completeOnResponseEnd(requestId, req, response);
  } catch (error) {
    proxyRequestDrainTracker.complete(requestId);
    // Error responses close their connection while draining too, so the
    // gateway does not stay pinned to this pod.
    return drainAdmission.closeIfDraining(req, handleRouterError(req, url, error));
  }
}

function handleRouterError(req: Request, url: URL, error: unknown): Response {
  if (error instanceof ProxyRequestHostError) {
    // An absolute-form request target with an empty Host header parses as a
    // URL, but Host validation rejects it downstream ("" is not nullish, so
    // the url.host fallback never fires). Map it to 400 here instead of
    // letting it escape as Deno's generic 500.
    proxyLogger.warn(`400 ${req.method} ${url.pathname}`, {
      host: describeRejectedHostHeader(req.headers.get("host")),
    });
    return jsonErrorResponse(400, { error: "Bad Request" });
  }
  // Outside a drain the server's own error handling owns unexpected failures.
  if (!drainAdmission.isDraining()) throw error;
  captureApplicationError(error, { boundary: "proxy.request", method: req.method });
  proxyLogger.error(`500 ${req.method} ${url.pathname}`, {}, error);
  return jsonErrorResponse(500, { error: "Internal Server Error" });
}

// Create server before signal registration so early SIGTERM/SIGINT can close it safely.
const server = createHttpServer();

// Graceful shutdown
async function shutdown(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  drainAdmission.begin(signal);

  proxyLogger.info(`Received ${signal}, initiating graceful shutdown`, {
    inFlightRequests: proxyRequestDrainTracker.getInFlightCount(),
    drainTimeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
    admissionGraceMs: drainAdmission.getGrantedMs(),
    cleanupTimeoutMs: SHUTDOWN_CLEANUP_TIMEOUT_MS,
  });

  const reportShutdownFailure = ({ step, error, timedOut }: ProxyShutdownFailure): void => {
    try {
      captureApplicationError(error, { boundary: `process.shutdown.${step}` });
    } catch (reportingError) {
      try {
        proxyLogger.error(
          "Failed to capture proxy shutdown error",
          { step },
          reportingError,
        );
      } catch {
        // Diagnostics must never skip later cleanup owners.
      }
    }
    try {
      proxyLogger.error(
        timedOut ? "Proxy shutdown step timed out" : "Proxy shutdown step failed",
        { step, timedOut },
        error,
      );
    } catch {
      // Diagnostics must never skip later cleanup owners.
    }
  };

  let shutdownFailed = false;
  try {
    // New requests are admitted (closing their connections) until the grace
    // window ends, then receive the draining response. Keep this replica
    // subscribed while admitted and already-started responses finish.
    // SIGINT gets no grace window. The wait uses a timer captured before
    // extensions load, so a replaced setTimeout cannot skip cleanup.
    await drainAdmission.waitForWindow();
    let drained = false;
    try {
      drained = await proxyRequestDrainTracker.waitForDrain(
        drainAdmission.remainingDrainBudgetMs(SHUTDOWN_DRAIN_TIMEOUT_MS),
      );
    } catch (error) {
      reportShutdownFailure({ step: "request_drain", error, timedOut: false });
    }
    if (!drained) {
      const now = performance.now();
      proxyLogger.warn("Proxy drain timeout exceeded, forcing shutdown", {
        remainingRequests: proxyRequestDrainTracker.getInFlightRequests().slice(0, 10).map(
          ({ requestId, method, path, startTime }) => ({
            requestId,
            method,
            path,
            elapsedMs: Math.round(now - startTime),
          }),
        ),
      });
    }

    const cleanupFailures = await runProxyShutdownSteps([
      {
        name: "routing_invalidation_bus",
        run: () => routingInvalidationBus?.close(),
      },
      {
        name: "http_server",
        run: async () => {
          const closed = await closeProxyServerWithin(
            () => server.close(),
            PROXY_SERVER_CLOSE_TIMEOUT_MS,
          );
          if (!closed) {
            proxyLogger.warn(
              "Proxy server close timed out; process exit will close remaining connections",
              { closeTimeoutMs: PROXY_SERVER_CLOSE_TIMEOUT_MS },
            );
          }
        },
      },
      { name: "isolated_http", run: () => proxyHttpIsolation?.shutdown() },
      { name: "run_dispatch_client", run: closeRunDispatchClient },
      { name: "renderer_router", run: () => rendererRouter?.close() },
      { name: "server_resolver", run: () => serverResolver.close() },
      { name: "proxy_handler", run: () => proxyHandler.close() },
      {
        name: "extension_owners",
        requires: ["proxy_handler"],
        run: () => settleProxyShutdownHooksOrThrow(),
      },
      { name: "telemetry", run: () => shutdownOTLP() },
      {
        name: "application_error_flush",
        run: async () => {
          await flushApplicationErrors();
        },
      },
    ], {
      timeoutMs: SHUTDOWN_CLEANUP_TIMEOUT_MS,
      onFailure: reportShutdownFailure,
    });
    if (cleanupFailures.length === 0) {
      proxyLogger.info("Closed connections");
    } else {
      shutdownFailed = true;
      proxyLogger.warn("Proxy shutdown completed with cleanup failures", {
        failureCount: cleanupFailures.length,
      });
    }
  } catch (error) {
    shutdownFailed = true;
    captureApplicationError(error, { boundary: "process.shutdown" });
    proxyLogger.error("Error while shutting down proxy", error);
    await flushApplicationErrors();
  } finally {
    exit(shutdownFailed ? 1 : 0);
  }
}

const handleSignal = (signal: "SIGINT" | "SIGTERM"): void => {
  void shutdown(signal).catch((error) => {
    captureApplicationError(error, { boundary: "process.shutdown" });
    proxyLogger.error("Unhandled shutdown error", { signal }, error);
    void flushApplicationErrors().finally(() => exit(1));
  });
};

onSignal("SIGINT", () => handleSignal("SIGINT"));
onSignal("SIGTERM", () => handleSignal("SIGTERM"));

// Wait for sticky-session router to resolve initial target list
await rendererRouter?.ready();

// Initialize tracing and start server
await initializeOTLPWithApis();

proxyLogger.debug("Starting proxy server (split mode)", {
  port: PORT,
  serverUrl: PRODUCTION_SERVER_URL,
  apiBaseUrl: config.apiBaseUrl,
});

// Start the HTTP server
const { WsNodeWebSocketServerProvider } = await importFirstPartyExtensionModule<{
  WsNodeWebSocketServerProvider:
    import("#veryfront/extensions/websocket").NodeWebSocketServerProvider;
}>("ext-node-websocket-ws", "@veryfront/ext-node-websocket-ws");
await server.serve(router, {
  port: PORT,
  hostname: HOST,
  nodeWebSocketServerProvider: WsNodeWebSocketServerProvider,
});
