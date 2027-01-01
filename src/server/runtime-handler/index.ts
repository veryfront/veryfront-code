import type {
  RunHostWrite,
  RunStopTransport,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { BrokerIngressError } from "#veryfront/agent/service/broker-ingress.ts";
import type { ConfirmProjectRunExecution } from "#veryfront/agent/service/canonical-capabilities.ts";
import {
  type ExecutorProjectRunInstall,
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { isManagedAgentBrokerRequest } from "#veryfront/agent/service/managed-broker-route.ts";
import {
  createManagedAgentBrokerIngress,
  type ManagedAgentBrokerIngressOptions,
} from "#veryfront/agent/service/managed-broker-ingress.ts";
import {
  createHostedHttpIngress,
  type HostedHttpIngressOptions,
  isHostedHttpApplicationRequest,
} from "../isolated-http/hosted-http-ingress.ts";
/**
 * Veryfront Core HTTP Handler - Composition Root
 *
 * Runtime-agnostic HTTP handler using modular architecture.
 * This file orchestrates the extracted modules for request handling.
 *
 * @module server/runtime-handler
 */

import { getBaseLogger, type RequestContext, runWithRequestContextAsync } from "#veryfront/utils";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isAbsolute } from "#veryfront/compat/path";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import {
  type InstalledProjectHttpBinding,
  snapshotInstalledProjectHttpBinding,
} from "./installed-project.ts";
import { inheritRequestPeerProvenance } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import {
  inheritIngressCredentials,
  readIngressHeader,
  sealIngressCredentials,
} from "#veryfront/security/http/ingress-credentials.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { getConfig } from "#veryfront/config/loader.ts";
import { isSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import {
  createErrorResponseFromDefinition,
  errorToRFC9457Response,
  getErrorMessage,
  PROJECT_EXECUTION_UNAVAILABLE,
  UNKNOWN_ERROR,
} from "#veryfront/errors";
import { RouteRegistry } from "#veryfront/routing/registry/index.ts";
import type { OptionsMiddlewareAdmission as ApiOptionsMiddlewareAdmission } from "#veryfront/routing/api/handler.ts";
import type { Handler } from "#veryfront/types";
import { SecurityConfigLoader } from "#veryfront/security/http/config.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { isTruthyEnvValue } from "#veryfront/utils/constants/env.ts";
import {
  isConfigOptionalControlPlaneRequest,
  isSignedChannelDispatch,
  isSignedControlPlaneDispatch,
} from "#veryfront/channels/control-plane.ts";
import {
  type ApplicationAuthHandlerResult,
  createApplicationAuthRequestHandler,
} from "#veryfront/security/application-auth/application-auth-runtime.ts";
import { applyCORSHeaders } from "#veryfront/security/http/cors/headers.ts";
import { isCspReportRequest } from "#veryfront/security/http/csp-report-endpoint.ts";
import { isPreflightRequest } from "#veryfront/security/http/cors/preflight.ts";
import { ErrorPages } from "../utils/error-html.ts";
import { getEffectiveRequestOrigin, requestAtOrigin } from "../utils/request-host.ts";

// Re-export is at the bottom of the file
import type { HandlerContext as _HandlerContext } from "../handlers/types.ts";

// Handler imports
import { AuthHandler } from "#veryfront/security/http/auth.ts";
import { isPlatformLivenessProbe } from "#veryfront/security/http/platform-liveness-probe.ts";
import { isServerShuttingDown } from "../shutdown-state.ts";
import { runProjectHttpTracing } from "#veryfront/observability/tracing/project-http-tracing.ts";
import { buildRuntimeShuttingDownResponse } from "../handlers/request/runtime-shutdown-response.ts";
import { CsrfHandler } from "#veryfront/security/http/csrf/csrf-handler.ts";
import { CorsHandler } from "../handlers/response/cors.ts";
import { HealthHandler, setServerInitialized } from "../handlers/monitoring/health.handler.ts";
import { MetricsHandler } from "../handlers/monitoring/metrics.handler.ts";
import {
  finalizeRequestProfiling,
  runWithRequestProfiling,
  updateRequestProfileContext,
  withServerTimingHeader,
} from "#veryfront/observability/request-profiler.ts";
import { profilePhase } from "#veryfront/observability";
import { captureApplicationError } from "#veryfront/observability/application-errors.ts";
import { ClientLogHandler } from "../handlers/monitoring/client-log.handler.ts";
import { MemoryDebugHandler } from "../handlers/monitoring/memory.handler.ts";
import { DevEndpointsHandler } from "../handlers/dev/endpoints.handler.ts";
import { DevFileHandler } from "../handlers/dev/files/index.ts";
import { DebugContextHandler } from "../handlers/dev/debug-context.handler.ts";
import { DevToolApprovalHandler } from "../handlers/dev/dev-tool-approval.handler.ts";
import { StylesCSSHandler } from "../handlers/dev/styles-css.handler.ts";
import { StudioBridgeModulesHandler } from "../handlers/studio/bridge-modules.handler.ts";
import { CspReportHandler } from "../handlers/request/csp-report.handler.ts";
import { StaticHandler } from "../handlers/request/static.handler.ts";
import { SnippetHandler } from "../handlers/request/snippet.handler.ts";
import { LibModulesHandler } from "../handlers/request/lib-modules.handler.ts";
import { ProdHydrationModuleHandler } from "../handlers/request/prod-hydration-module.handler.ts";
import { CSSHandler } from "../handlers/request/css.handler.ts";
import { RSCHandler } from "../handlers/request/rsc/index.ts";
import { ModuleHandler } from "../handlers/request/module/index.ts";
import { ApiHandlerWrapper, withApiHandler } from "#veryfront/server/handlers/request/api/index.ts";
import { SSRHandler } from "../handlers/request/ssr/index.ts";
import { NotFoundHandler } from "../handlers/response/not-found.ts";
import { HMRHandler } from "../handlers/preview/hmr.handler.ts";
import { MarkdownPreviewHandler } from "../handlers/preview/markdown-preview.handler.ts";
import { OpenAPIHandler } from "../handlers/request/openapi.handler.ts";
import { OpenAPIDocsHandler } from "../handlers/request/openapi-docs.handler.ts";
import { RuntimeCapabilitiesHandler } from "../handlers/request/runtime-capabilities.handler.ts";
import { ProjectToolRunHandler } from "../handlers/request/project-tool-run.handler.ts";
import { InternalAgentsListHandler } from "../handlers/request/internal-agents-list.handler.ts";
import { PublicAgentMetadataHandler } from "../handlers/request/public-agent-metadata.handler.ts";
import { PublicAgentsListHandler } from "../handlers/request/public-agents-list.handler.ts";
import { AgentStreamHandler } from "../handlers/request/agent-stream.handler.ts";
import { AgentRunResumeHandler } from "../handlers/request/agent-run-resume.handler.ts";
import { AgentRunCancelHandler } from "../handlers/request/agent-run-cancel.handler.ts";
import { ProjectRunExecuteHandler } from "../handlers/request/project-run-execute.handler.ts";
import { ChannelInvokeHandler } from "../handlers/request/channel-invoke.handler.ts";
import { DevDashboardHandler } from "../handlers/dev/dashboard/index.ts";
import { ProjectsHandler } from "../handlers/dev/projects/index.ts";
import { tryResolve } from "veryfront/extensions";
import {
  type DevUiAssetProvider,
  DevUiAssetProviderName,
  snapshotDevUiAssetProvider,
} from "#veryfront/extensions/dev-ui";

// Extracted modules
import {
  endRequestTracing,
  executeWithTracingContext,
  getRequestTraceContext,
  setProjectAttributes,
  setRequestAttributes,
  SpanNames,
  startRequestTracing,
  withSpan,
} from "./tracing.ts";
import {
  completeRequestTracking,
  completeRequestTrackingOnResponseEnd,
  endContentMetrics,
  endRequestLifecycle,
  incrementRequestMetrics,
  startContentMetrics,
  startRequestLifecycle,
  startRequestTracking,
  timeAsync,
} from "./request-lifecycle.ts";
import {
  checkRequestIsolation,
  completeIsolatedRequestOnSettlement,
  createIsolationErrorResponse,
  startIsolatedRequest,
} from "./isolation.ts";
import { defaultDiscoveryCache } from "./local-project-discovery.ts";
import { buildMinimalContext } from "./handler-context-builder.ts";
import { handleProjectsRequest, shouldHandleProjectsUI } from "./projects-handler.ts";
import {
  HTTP_GATEWAY_TIMEOUT,
  isHMRWebSocketUpgrade,
  isLightweightPath,
  isMonitoringPath,
} from "./request-utils.ts";
import { withRequestTimeout } from "./timeout-manager.ts";
import {
  EnvironmentVariableCache,
  fetchProjectEnvVars,
  filterRuntimeProjectEnv,
  getProjectEnvSnapshot,
  runWithProjectEnv,
} from "../project-env/index.ts";
import { markProjectEnvUnavailable } from "#veryfront/platform/compat/process/project-env-contract.ts";
import { claimCacheSpaces } from "#veryfront/security/cache-storage.ts";
import { runWithTrustedProjectEnv } from "../project-env/storage.ts";
import { SCANNER_PATH_PATTERN } from "#veryfront/utils/constants/security.ts";
import { projectMiddlewareRuntime, runInProjectFilesystemContext } from "./project-middleware.ts";
import {
  prepareProjectRequest,
  resolveProjectIdentity,
  resolveProjectRuntimeContext,
} from "./project-runtime-context.ts";
import { runWithRetainedPreviewDocumentSourceSnapshot } from "#veryfront/server/handlers/request/source-snapshot-freshness.ts";
import { normalizeIdentityLabel, parseIdentityLabelHeader } from "./project-resolution.ts";
import { keepOutOfCaches, readPageDataRequest } from "./page-data-request.ts";
import { parseProxyEnvironment } from "./proxy-environment.ts";
import { isSharedProjectRuntime } from "#veryfront/security/project-locality.ts";
import {
  type HostProjectAssignment,
  isAssignedToHost,
} from "#veryfront/security/host-execution-policy.ts";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";

const cacheSpaces = claimCacheSpaces();

// Re-export from dedicated module for lightweight imports
export { parseProxyEnvironment, type ProxyEnvironment } from "./proxy-environment.ts";

const baseLogger = getBaseLogger("SERVER");

const logger = baseLogger.component("runtime-handler");

// A cold saved project may receive more than one delayed source invalidation.
const SOURCE_SNAPSHOT_FRESHNESS_RETRY_LIMIT = 2;

type RuntimeOptionsMiddlewareAdmission =
  | ApiOptionsMiddlewareAdmission
  | "bypass-middleware-retained";

type ProjectEnvironmentRunner = <T>(operation: () => T) => T;

/** @internal Exported for the runtime admission regression tests. */
export async function prepareOptionsBeforeProjectMiddleware(input: {
  request: Request;
  ctx: _HandlerContext;
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  runInFilesystemContext: <T>(operation: () => Promise<T>) => Promise<T>;
  runInRequestProjectEnv: ProjectEnvironmentRunner;
}): Promise<RuntimeOptionsMiddlewareAdmission> {
  if (input.request.method !== "OPTIONS") return "not-applicable";
  if (resolveProjectExecution(input.ctx, "api-route") === "refuse") return "bypass-middleware";

  const prepareApiAdmission = () =>
    withApiHandler(
      input.ctx,
      (api) => api.prepareOptionsMiddlewareAdmission(input.request, input.ctx),
      { sourceSnapshotReady: true },
    );
  const prepareInProjectEnv = () => input.runInRequestProjectEnv(prepareApiAdmission);
  const prepareWithSourcePolicy = () =>
    runWithExactSourceIntegrationPolicy(
      input.sourceIntegrationPolicy,
      prepareInProjectEnv,
    );

  const admission = await input.runInFilesystemContext(() =>
    runWithRetainedPreviewDocumentSourceSnapshot(
      input.ctx,
      prepareWithSourcePolicy,
      {
        retainAfterOperation: () => true,
        runDeferredOperation: input.runInFilesystemContext,
      },
    )
  );
  return admission === "bypass-middleware" ? "bypass-middleware-retained" : admission;
}

/** Whether a request can be replayed before project middleware has started. */
export function shouldRetrySourceSnapshotFreshness(
  request: Request,
  error: unknown,
  retries: number,
  projectMiddlewareStarted: boolean,
  isFrameworkOwnedPreflight = false,
): boolean {
  const methodCanRetry = request.method === "GET" || request.method === "HEAD" ||
    (request.method === "OPTIONS" && isFrameworkOwnedPreflight);
  return retries < SOURCE_SNAPSHOT_FRESHNESS_RETRY_LIMIT &&
    !projectMiddlewareStarted &&
    methodCanRetry &&
    isSourceSnapshotChangedError(error);
}

function skipsApplicationAuth(
  request: Request,
  pathname: string,
  isFrameworkOwnedPreflight = false,
): boolean {
  return (request.method === "OPTIONS" && isFrameworkOwnedPreflight) ||
    isCspReportRequest(request.method, pathname) ||
    isSignedControlPlaneDispatch(request) ||
    isSignedChannelDispatch(request) ||
    isConfigOptionalControlPlaneRequest(request.method, pathname);
}

function applyApplicationAuthResult(
  authResult: ApplicationAuthHandlerResult | Response | null,
  ctx: _HandlerContext,
  isOptionsRequest: boolean,
  isBrowserPreflight: boolean,
): { response: Response | null; skipProjectMiddleware: boolean } {
  if (authResult instanceof Response) {
    if (!isBrowserPreflight) return { response: authResult, skipProjectMiddleware: false };
    ctx.applicationAuthResult = { response: authResult };
    return { response: null, skipProjectMiddleware: true };
  }

  if (isOptionsRequest) ctx.applicationAuthResult = authResult;
  ctx.applicationIdentity = authResult?.metadata?.applicationIdentity ?? null;
  ctx.applicationIdentityHeaderNames = authResult?.metadata?.applicationIdentityHeaderNames ?? [];
  return { response: null, skipProjectMiddleware: false };
}

interface ProjectApplicationRequestInput {
  request: Request;
  url: URL;
  ctx: _HandlerContext;
  apiHandler: ApiHandlerWrapper;
  handleApplicationAuthRequest: ReturnType<typeof createApplicationAuthRequestHandler>;
  registry: RouteRegistry;
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest;
  isProxyMode: boolean;
  projectSlug: string | undefined;
  runInFilesystemContext: <T>(operation: () => Promise<T>) => Promise<T>;
  runInRequestProjectEnv: ProjectEnvironmentRunner;
  onFrameworkOwnedPreflight: (value: boolean) => void;
  onMiddlewareStart: () => void;
  logDebug: (message: string, extra?: Record<string, unknown>) => void;
}

async function executeProjectApplicationRequest(
  input: ProjectApplicationRequestInput,
): Promise<Response> {
  const {
    request,
    url,
    ctx,
    apiHandler,
    handleApplicationAuthRequest,
    registry,
    sourceIntegrationPolicy,
    isProxyMode,
    projectSlug,
    runInFilesystemContext,
    runInRequestProjectEnv,
    onFrameworkOwnedPreflight,
    onMiddlewareStart,
    logDebug,
  } = input;
  // This parser-only inspection intentionally precedes application
  // auth: it never evaluates project code and keeps framework-owned
  // automatic preflight public without widening authored-route access.
  const isFrameworkOwnedPreflight = await apiHandler.prepareFrameworkOwnedPreflight(
    request,
    ctx,
  );
  onFrameworkOwnedPreflight(isFrameworkOwnedPreflight);
  const isOptionsRequest = request.method.toUpperCase() === "OPTIONS";
  const isBrowserPreflight = isOptionsRequest && isPreflightRequest(request);
  let skipProjectMiddleware = false;
  if (!skipsApplicationAuth(request, url.pathname, isFrameworkOwnedPreflight)) {
    const authResult = await runInFilesystemContext(
      () =>
        runWithRetainedPreviewDocumentSourceSnapshot(
          ctx,
          async () => {
            const result = await runInRequestProjectEnv(() =>
              handleApplicationAuthRequest(request, ctx)
            );
            if (result?.response) {
              const terminalResponse = result.response;
              const response = await runInRequestProjectEnv(() =>
                applyCORSHeaders({
                  request,
                  response: terminalResponse,
                  config: ctx.securityConfig?.cors,
                })
              );
              return response ?? terminalResponse;
            }
            return result;
          },
          {
            retainAfterOperation: (result) => !(result instanceof Response),
            runDeferredOperation: runInFilesystemContext,
          },
        ),
    );
    const authOutcome = applyApplicationAuthResult(
      authResult,
      ctx,
      isOptionsRequest,
      isBrowserPreflight,
    );
    if (authOutcome.response) return authOutcome.response;
    skipProjectMiddleware = authOutcome.skipProjectMiddleware;
  }

  const optionsAdmission = isFrameworkOwnedPreflight
    ? "not-applicable"
    : await prepareOptionsBeforeProjectMiddleware({
      request,
      ctx,
      sourceIntegrationPolicy,
      runInFilesystemContext,
      runInRequestProjectEnv,
    });

  const executeRegistry = async () =>
    (await registry.execute(request, ctx, { propagateSourceSnapshotChanges: true })) ??
      undefined;
  const executeRegistryWithRetainedSnapshot = () =>
    runInFilesystemContext(() =>
      runWithRetainedPreviewDocumentSourceSnapshot(
        ctx,
        executeRegistry,
        { runDeferredOperation: runInFilesystemContext },
      )
    );
  const executeProjectRoute = () => {
    if (optionsAdmission === "bypass-middleware") return executeRegistry();
    if (optionsAdmission === "bypass-middleware-retained") {
      return executeRegistryWithRetainedSnapshot();
    }
    return projectMiddlewareRuntime.execute({
      request,
      handlerContext: ctx,
      isSharedProxy: isProxyMode,
      isFrameworkOwnedPreflight,
      skipProjectMiddleware,
      next: executeRegistry,
      onMiddlewareStart: onMiddlewareStart,
    });
  };
  const executeRoute = () =>
    runWithExactSourceIntegrationPolicy(
      sourceIntegrationPolicy,
      executeProjectRoute,
    );
  const response = await withSpan(
    SpanNames.HANDLER_EXECUTE,
    () =>
      profilePhase("handler.execute", () => {
        return runInRequestProjectEnv(executeRoute);
      }),
    {
      "handler.project_slug": projectSlug || "unknown",
      "handler.path": url.pathname,
      "handler.method": request.method,
    },
  );

  if (response) return response;

  logDebug("[runtime-handler] No handler produced response (unexpected)", {
    path: url.pathname,
  });
  // RFC 9457 error response for no handler case (env-aware filtering)
  const noHandlerError = UNKNOWN_ERROR.create({
    detail: "No handler available to process this request",
    instance: url.pathname,
  });
  return errorToRFC9457Response(noHandlerError, ctx, request);
}

function monitoringNeedsApplicationAuth(
  req: Request,
  url: URL,
  isFrameworkOwnedMonitoringPreflight: boolean,
): boolean {
  return !isPlatformLivenessProbe(req.method, url.pathname) &&
    !skipsApplicationAuth(req, url.pathname, isFrameworkOwnedMonitoringPreflight);
}

function requestProfileCategory(url: URL): string {
  if (url.pathname.startsWith("/_vf_styles/")) return "css";
  if (url.pathname.startsWith("/_vf_modules/")) return "module";
  if (url.pathname.startsWith("/api/")) return "api";
  return "html";
}

/** Handler names in registration order. */
export const HANDLER_NAMES = [
  "AuthHandler",
  "CsrfHandler",
  "HMRHandler",
  "CorsHandler",
  "HealthHandler",
  "MetricsHandler",
  "MemoryDebugHandler",
  "ClientLogHandler",
  "DevEndpointsHandler",
  "StylesCSSHandler",
  "DebugContextHandler",
  "DevToolApprovalHandler",
  "OpenAPIHandler",
  "OpenAPIDocsHandler",
  "InternalAgentsListHandler",
  "ProjectToolRunHandler",
  "RuntimeCapabilitiesHandler",
  "PublicAgentsListHandler",
  "PublicAgentMetadataHandler",
  "AgentStreamHandler",
  "AgentRunResumeHandler",
  "AgentRunCancelHandler",
  "ProjectRunExecuteHandler",
  "ChannelInvokeHandler",
  "DevDashboardHandler",
  "ProjectsHandler",
  "StudioBridgeModulesHandler",
  "ProdHydrationModuleHandler",
  "CSSHandler",
  "DevFileHandler",
  "SnippetHandler",
  "CspReportHandler",
  "StaticHandler",
  "LibModulesHandler",
  "RSCHandler",
  "ModuleHandler",
  "ApiHandlerWrapper",
  "MarkdownPreviewHandler",
  "SSRHandler",
  "NotFoundHandler",
] as const;

/** Union of all registered handler names. */
export type HandlerName = (typeof HANDLER_NAMES)[number];

/**
 * Dependencies for handler registry creation.
 * All fields are optional — when omitted, the real handler implementation is used.
 * This allows tests to inject mock handlers for specific slots.
 */
export interface HandlerDependencies {
  /** Override any handler by its typed name. */
  overrides?: Partial<Record<HandlerName, Handler>>;
  /** When true, log handler registration details. */
  debug?: boolean;
}

/**
 * Resolve the registered development UI asset provider, if an extension
 * provided one during bootstrap. Handlers degrade gracefully (fail closed)
 * when no provider is registered, e.g. in tests without extension setup.
 *
 * The snapshot is taken once at handler-registry construction and is not
 * refreshed across bootstrap regenerations; a provider registered by a later
 * extension generation is only picked up by a new registry.
 */
function resolveDevUiAssetProvider(): Readonly<DevUiAssetProvider> | undefined {
  const provider = tryResolve<unknown>(DevUiAssetProviderName);
  return provider === undefined ? undefined : snapshotDevUiAssetProvider(provider);
}

/** Factory for each handler. Only called when no override is provided (lazy instantiation). */
const handlerFactories: Record<
  HandlerName,
  (projectDir: string, adapter: RuntimeAdapter) => Handler
> = {
  AuthHandler: () => new AuthHandler(),
  CsrfHandler: () => new CsrfHandler(),
  HMRHandler: () => new HMRHandler(),
  CorsHandler: () => new CorsHandler(),
  HealthHandler: () => new HealthHandler(),
  MetricsHandler: () => new MetricsHandler(),
  MemoryDebugHandler: () => new MemoryDebugHandler(),
  ClientLogHandler: () => new ClientLogHandler(),
  DevEndpointsHandler: () => new DevEndpointsHandler(),
  StylesCSSHandler: () => new StylesCSSHandler(),
  DebugContextHandler: () => new DebugContextHandler(),
  DevToolApprovalHandler: () => new DevToolApprovalHandler(),
  OpenAPIHandler: () => new OpenAPIHandler(),
  OpenAPIDocsHandler: () => new OpenAPIDocsHandler(),
  InternalAgentsListHandler: () => new InternalAgentsListHandler(),
  ProjectToolRunHandler: () => new ProjectToolRunHandler(),
  RuntimeCapabilitiesHandler: () => new RuntimeCapabilitiesHandler(),
  PublicAgentsListHandler: () => new PublicAgentsListHandler(),
  PublicAgentMetadataHandler: () => new PublicAgentMetadataHandler(),
  AgentStreamHandler: () => new AgentStreamHandler(),
  AgentRunResumeHandler: () => new AgentRunResumeHandler(),
  AgentRunCancelHandler: () => new AgentRunCancelHandler(),
  ProjectRunExecuteHandler: () => new ProjectRunExecuteHandler(),
  ChannelInvokeHandler: () => new ChannelInvokeHandler(),
  DevDashboardHandler: () => new DevDashboardHandler(resolveDevUiAssetProvider()),
  ProjectsHandler: () => new ProjectsHandler(resolveDevUiAssetProvider()),
  StudioBridgeModulesHandler: () => new StudioBridgeModulesHandler(),
  ProdHydrationModuleHandler: () => new ProdHydrationModuleHandler(),
  CSSHandler: () => new CSSHandler(),
  DevFileHandler: () => new DevFileHandler(),
  SnippetHandler: () => new SnippetHandler(),
  CspReportHandler: () => new CspReportHandler(),
  StaticHandler: () => new StaticHandler(),
  LibModulesHandler: () => new LibModulesHandler(),
  RSCHandler: () => new RSCHandler(),
  ModuleHandler: () => new ModuleHandler(),
  ApiHandlerWrapper: (projectDir, adapter) => new ApiHandlerWrapper(projectDir, adapter),
  MarkdownPreviewHandler: () => new MarkdownPreviewHandler(),
  SSRHandler: () => new SSRHandler(),
  NotFoundHandler: () => new NotFoundHandler(),
};

/**
 * Creates a RouteRegistry populated with the standard handler chain.
 *
 * Handlers are instantiated lazily — overridden slots skip construction
 * of the default handler entirely.
 *
 * @param projectDir - Root project directory
 * @param adapter - Runtime adapter for environment access
 * @param deps - Optional dependency overrides for testing
 * @returns Object containing the registry and the api handler (for initialization)
 */
export function createHandlerRegistry(
  projectDir: string,
  adapter: RuntimeAdapter,
  deps: HandlerDependencies = {},
): { registry: RouteRegistry; apiHandler: ApiHandlerWrapper } {
  const registry = new RouteRegistry({
    debug: deps.debug,
    enableMetrics: true,
  });

  const overrides = deps.overrides ?? {};

  // Create the ApiHandlerWrapper first — it's special because callers need
  // the returned instance for initialization regardless of overrides.
  const apiHandler = overrides.ApiHandlerWrapper
    ? (overrides.ApiHandlerWrapper as ApiHandlerWrapper)
    : new ApiHandlerWrapper(projectDir, adapter);

  const handlers = HANDLER_NAMES.map((name) => {
    if (name === "ApiHandlerWrapper") return apiHandler;
    if (overrides[name]) return overrides[name]!;
    return handlerFactories[name](projectDir, adapter);
  });

  registry.registerAll(handlers);

  return { registry, apiHandler };
}

export interface RuntimeHandlerOptions {
  /** Host-owned signed task/workflow broker, absent by default; never project configuration. */
  projectRuns?: {
    confirmProjectRunExecution?: ConfirmProjectRunExecution;
    capabilities?: { handle(request: Request): Promise<Response> };
    handle(
      request: Request,
      context: Pick<_HandlerContext, "adapter" | "projectSlug" | "projectId">,
    ): Promise<Response>;
    close(): Promise<void>;
  };

  /** Deployment-owned agent execution; absent by default, never loaded from project configuration. */
  managedAgents?: ManagedAgentBrokerIngressOptions;
  /** Host-owned immutable-release ingress, admitted before project adapter/configuration loading. */
  hostedHttp?: HostedHttpIngressOptions;
  projectDir: string;
  /** Image-owned immutable release identity; never derived from request metadata. */
  installedProject?: InstalledProjectHttpBinding;
  /** Executor-owned grant for a single signed canonical attempt; never project configuration. */
  installedProjectRun?: ExecutorProjectRunInstall;
  /** Stop operations bound to that installed attempt by the executor. */
  installedRunStop?: RunStopTransport;
  installedRunAppend?: RunHostWrite;
  /** When true, expose additional debug logging. */
  debug?: boolean;
  /** Module server URL for ESM imports (e.g., 'http://localhost:8765') */
  moduleServerUrl?: string;
  /** Pre-loaded config (avoids re-loading via FSAdapter) */
  config?: VeryfrontConfig;
  /** Map of local project slugs to their filesystem paths (for unified dev server) */
  localProjects?: Record<string, string>;
  /** Default project slug when not provided via proxy headers (for tests/local mode) */
  defaultProjectSlug?: string;
  /** Default project ID when not provided via proxy headers (for tests/local mode) */
  defaultProjectId?: string;
  /** Default release ID when not provided via proxy headers (for standalone production mode) */
  defaultReleaseId?: string;
  /** Default environment for standalone mode (preview or production). Defaults to preview for safety. */
  defaultEnvironment?: "preview" | "production";
  /** Host-owned capability for dedicated single-project runtime execution. */
  allowHostProjectCodeExecution?: boolean;
  /** Project the operator pinned this runtime to, fixed when the server starts. */
  dedicatedProjectId?: string;
  /** Projects the operator limited this runtime to. Requests for others are refused. */
  projectAssignment?: HostProjectAssignment;
  /** Operator opt-in for shared account agents on an unpinned runtime, fixed when the server starts. */
  sharedAccountAgents?: boolean;
}

/** The refusal for a project that is not assigned to this server, if any. */
function refuseUnassignedProject(
  assignment: HostProjectAssignment | undefined,
  project: { projectId?: string; projectSlug?: string } | undefined,
  requested: { projectId?: string; projectSlug?: string; environmentId?: string } | undefined,
): { detail: string; response: Response } | undefined {
  if (!assignment) return undefined;
  // The id is checked and the slug selects the source, so both must stay as requested.
  const isRequested = project?.projectId === requested?.projectId &&
    project?.projectSlug === requested?.projectSlug;
  if (
    requested?.projectSlug && isRequested &&
    isAssignedToHost(assignment, requested.projectId, requested.environmentId)
  ) return undefined;
  const detail = "This server does not serve the requested project";
  const response = createErrorResponseFromDefinition(PROJECT_EXECUTION_UNAVAILABLE, { detail });
  response.headers.set("cache-control", "no-store");
  return { detail, response };
}

export function createVeryfrontHandler(
  projectDir: string,
  adapter: RuntimeAdapter,
  opts: RuntimeHandlerOptions = { projectDir },
): ((req: Request) => Promise<Response>) & { ready?: Promise<void>; close(): Promise<void> } {
  const dedicatedProjectId = opts.dedicatedProjectId;
  const projectAssignment = opts.projectAssignment;
  const installedProjectRun = opts.installedProjectRun === undefined
    ? undefined
    : parseExecutorInstallation(getExecutorProjectRunInstallSchema(), opts.installedProjectRun);
  const installedProject = opts.installedProject === undefined
    ? undefined
    : snapshotInstalledProjectHttpBinding(opts.installedProject);
  if (
    installedProjectRun && (!installedProject || opts.allowHostProjectCodeExecution !== true ||
      installedProjectRun.owner.scopeKind !== "project" ||
      installedProjectRun.source.type !== "release" ||
      installedProjectRun.owner.projectId !== installedProject.projectId ||
      installedProjectRun.source.releaseId !== installedProject.releaseId ||
      installedProjectRun.runtimeConfiguration.environmentId !== installedProject.environmentId)
  ) {
    throw new TypeError("Installed project run requires its fixed project source");
  }
  if (
    installedProject && (
      !isAbsolute(projectDir) || isExtendedFSAdapter(adapter.fs) ||
      isSharedProjectRuntime({ adapter }) ||
      opts.localProjects !== undefined || opts.config?.fs?.veryfront?.proxyMode === true ||
      (opts.config?.fs?.type !== undefined && opts.config.fs.type !== "local")
    )
  ) {
    throw new TypeError("Installed projects require one fixed local source");
  }
  if (
    opts.hostedHttp && (
      installedProject || opts.config?.fs?.veryfront?.proxyMode !== true ||
      opts.localProjects !== undefined || opts.allowHostProjectCodeExecution === true
    )
  ) throw new TypeError("Hosted HTTP ingress requires a proxy without host project execution");
  if (
    opts.managedAgents && (
      installedProject || opts.config?.fs?.veryfront?.proxyMode !== true ||
      opts.localProjects !== undefined || opts.allowHostProjectCodeExecution === true
    )
  ) throw new TypeError("Managed agents require a proxy without host project execution");
  if (
    opts.projectRuns && (
      installedProject || opts.config?.fs?.veryfront?.proxyMode !== true ||
      opts.localProjects !== undefined || opts.allowHostProjectCodeExecution === true ||
      typeof opts.projectRuns.handle !== "function" || typeof opts.projectRuns.close !== "function"
    )
  ) throw new TypeError("Project run broker requires a proxy without host project execution");
  if (projectAssignment && (opts.managedAgents || opts.projectRuns)) {
    // Their routes answer before a request's project is known.
    throw new TypeError("A runtime limited to assigned projects cannot serve as a broker");
  }
  const projectRunHandle = opts.projectRuns?.handle.bind(opts.projectRuns);
  const projectRunClose = opts.projectRuns?.close.bind(opts.projectRuns);
  const projectRunCapabilities = opts.projectRuns?.capabilities?.handle.bind(
    opts.projectRuns.capabilities,
  );
  let managedOptions = opts.managedAgents;
  if (managedOptions && opts.projectRuns) {
    const capabilities = managedOptions.handlers.capabilities;
    const confirm = opts.projectRuns.confirmProjectRunExecution;
    if (!capabilities?.withProjectRunExecution || typeof confirm !== "function") {
      throw new TypeError("Combined brokers require composable project run capabilities");
    }
    managedOptions = {
      ...managedOptions,
      handlers: {
        ...managedOptions.handlers,
        capabilities: capabilities.withProjectRunExecution(confirm.bind(opts.projectRuns)),
      },
    };
  }
  const managedAgents = managedOptions
    ? createManagedAgentBrokerIngress(managedOptions)
    : undefined;
  const hostedHttp = opts.hostedHttp ? createHostedHttpIngress(opts.hostedHttp) : undefined;
  const handleApplicationAuthRequest = createApplicationAuthRequestHandler();
  const isDebugEnabled = (): boolean => {
    if (opts.debug) return true;

    const hostDebug = getHostEnv("VERYFRONT_DEBUG");
    if (hostDebug !== undefined) return isTruthyEnvValue(hostDebug);

    const hasBindingBackedEnv = adapter.id === "cloudflare" || adapter.id === "memory";
    return hasBindingBackedEnv && isTruthyEnvValue(adapter.env.get("VERYFRONT_DEBUG"));
  };

  function logDebug(message: string, extra?: Record<string, unknown>): void {
    if (!isDebugEnabled()) return;
    if (extra) {
      logger.debug(message, extra);
      return;
    }
    logger.debug(message);
  }

  logDebug("[runtime-handler] handler initialized", { projectDir });

  // Seed local project cache from explicit mappings (for tests and capability injection)
  if (opts.localProjects) {
    for (const [slug, path] of Object.entries(opts.localProjects)) {
      defaultDiscoveryCache.projects.set(slug, path);
    }
    logDebug("[runtime-handler] Seeded local project cache", {
      projects: Object.keys(opts.localProjects),
    });
  }

  const securityLoader = new SecurityConfigLoader(
    projectDir,
    adapter,
    opts.config,
    installedProject !== undefined || opts.defaultEnvironment === "production",
  );

  // Per-project environment variable cache (fetches from API, caches with 60s TTL)
  const apiBaseUrl = adapter.env.get("VERYFRONT_API_BASE_URL") ?? "https://api.veryfront.com/api";
  const envVarCache = new EnvironmentVariableCache(
    ({ environmentId, token, projectToken, projectSlug }, signal) =>
      fetchProjectEnvVars(apiBaseUrl, projectSlug, environmentId, token, signal, projectToken),
  );

  let config: VeryfrontConfig | undefined = opts.config;
  const configPromise = (async () => {
    const c = opts.config ? opts.config : await getConfig(projectDir, adapter);
    config = c;
    return c;
  })();

  const { registry, apiHandler } = createHandlerRegistry(projectDir, adapter, {
    debug: Boolean(opts.debug),
    ...(installedProjectRun
      ? {
        overrides: {
          ProjectRunExecuteHandler: new ProjectRunExecuteHandler(
            undefined,
            undefined,
            undefined,
            installedProjectRun,
            opts.installedRunStop,
            opts.installedRunAppend,
          ),
        },
      }
      : {}),
  });

  const isProxyMode = opts.config?.fs?.veryfront?.proxyMode === true;
  const shutdownProbeHandler = new HealthHandler();

  // Report the initial startup result to the server. Later requests join the
  // wrapper's current build so a failed route lookup can recover.
  const ensureReady = () => isProxyMode ? Promise.resolve() : apiHandler.initialize();
  const readyPromise = ensureReady();
  void readyPromise.catch((error) => {
    logger.error("API handler initialization failed", {
      error: getErrorMessage(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  });

  if (isProxyMode) {
    logger.debug("Running in proxy mode - lazy initialization enabled");
  }

  const loadSecurity = () =>
    profilePhase("runtime.security_load", async () => {
      if (isProxyMode) return;
      await securityLoader.ensureLoaded();
    });
  const loadConfiguration = () =>
    profilePhase("runtime.config_load", async () => {
      await configPromise;
    });

  const handler = async (incoming: Request): Promise<Response> => {
    // First, before any header read: project code sharing this isolate may
    // have replaced Headers.prototype methods, and every later read on a
    // request that still carries run credentials would expose them.
    const req = sealIngressCredentials(incoming);
    // Read here when the server is limited to assigned projects: project code can
    // change the headers, and every value derived from them, from the next call on.
    const requested = projectAssignment && {
      projectId: readIngressHeader(req, "x-project-id"),
      projectSlug: normalizeIdentityLabel(readIngressHeader(req, "x-project-slug")),
      releaseId: readIngressHeader(req, "x-release-id"),
      environmentId: readIngressHeader(req, "x-environment-id"),
      environmentName: parseIdentityLabelHeader(readIngressHeader(req, "x-environment-name")),
    };
    const url = new URL(req.url);
    // Stop admission before project resolution can load more tenant code.
    // Existing response bodies keep draining; kubelet probes remain reachable.
    if (isServerShuttingDown()) {
      if (!isPlatformLivenessProbe(req.method, url.pathname)) {
        return buildRuntimeShuttingDownResponse();
      }

      // Shutdown probes must not join API or security initialization: those
      // promises may still be pending when a signal arrives. Force readiness
      // down, then use the framework health handler for its fixed responses.
      setServerInitialized(false);
      const result = await shutdownProbeHandler.handle(
        req,
        buildMinimalContext(projectDir, adapter, null, isDebugEnabled(), config),
      );
      return result.response ?? buildRuntimeShuttingDownResponse();
    }
    const lifecycle = startRequestLifecycle(req, url.pathname, isLightweightPath(url.pathname));

    // Fast path for monitoring endpoints
    if (isMonitoringPath(url.pathname)) {
      try {
        await ensureReady();
        if (!isProxyMode) await securityLoader.ensureLoaded();

        if (url.pathname === "/readyz" && managedAgents && req.method !== "OPTIONS") {
          let ready = false;
          try {
            ready = await managedAgents.readiness();
          } catch (error) {
            logger.warn("Managed broker readiness failed", { error: getErrorMessage(error) });
          }
          if (!ready) return new Response("not-ready", { status: 503 });
        }

        // Monitoring endpoints are always framework-owned; their browser
        // preflights stay public without project or application auth.
        const isFrameworkOwnedMonitoringPreflight = req.method.toUpperCase() === "OPTIONS" &&
          isPreflightRequest(req);
        const requiresApplicationAuth = monitoringNeedsApplicationAuth(
          req,
          url,
          isFrameworkOwnedMonitoringPreflight,
        );
        let requestOrigin: string | null | undefined;
        if (requiresApplicationAuth) {
          const preparedMonitoringRequest = await prepareProjectRequest({
            installedProject,
            defaultEnvironment: opts.defaultEnvironment,
            req,
            url,
            isProxyMode,
          });
          const trustProxyHeaders = preparedMonitoringRequest.proxyTrust.proxyTrusted ??
            getHostEnv("VERYFRONT_TRUST_FORWARDED_HEADERS") === "1";
          requestOrigin = getEffectiveRequestOrigin(req, url, trustProxyHeaders);
        }

        const minimalCtx = buildMinimalContext(
          projectDir,
          adapter,
          securityLoader.getSecurityConfig(),
          isDebugEnabled(),
          config,
          requestOrigin,
        );

        if (requiresApplicationAuth) {
          const authResult = await handleApplicationAuthRequest(req, minimalCtx);
          if (authResult?.response) {
            const terminalResponse = authResult.response;
            const response = await applyCORSHeaders({
              request: req,
              response: terminalResponse,
              config: minimalCtx.securityConfig?.cors,
            });
            return response ?? terminalResponse;
          }
          minimalCtx.applicationIdentity = authResult?.metadata?.applicationIdentity ?? null;
          minimalCtx.applicationIdentityHeaderNames =
            authResult?.metadata?.applicationIdentityHeaderNames ?? [];
        }

        const response = await registry.execute(req, minimalCtx);
        return response ?? new Response("Not Found", { status: 404 });
      } finally {
        endRequestLifecycle(lifecycle);
      }
    }

    if (
      !managedAgents && projectRunCapabilities && req.method === "POST" &&
      url.pathname === "/api/control-plane/runtime/capabilities"
    ) {
      try {
        const response = await projectRunCapabilities(req);
        if (!(response instanceof Response)) {
          throw new TypeError("Invalid project run capabilities response");
        }
        return response;
      } catch {
        return Response.json({ errorCode: "BROKER_UNAVAILABLE" }, {
          status: 503,
          headers: { "cache-control": "no-store" },
        });
      } finally {
        endRequestLifecycle(lifecycle);
      }
    }

    // Agent authority is carried by its authenticated admission, not the application
    // proxy's source credential. Never resolve a project or borrow x-token here.
    if (managedAgents && isManagedAgentBrokerRequest(req.method, url.pathname)) {
      const trackingKey = startRequestTracking(
        lifecycle.requestId,
        undefined,
        url.pathname,
        req.method,
        undefined,
        undefined,
        opts.defaultEnvironment === "production",
      );
      const spanInfo = startRequestTracing(req, url.pathname);
      let response: Response;
      try {
        await ensureReady();
        response = isServerShuttingDown()
          ? buildRuntimeShuttingDownResponse()
          : await managedAgents(req) ??
            Response.json({ errorCode: "BROKER_UNAVAILABLE" }, { status: 503 });
      } catch {
        // Do not expose handler/credential details or fall through to project code.
        logger.error("Managed agent ingress failed");
        response = Response.json({ errorCode: "BROKER_UNAVAILABLE" }, { status: 503 });
      } finally {
        endRequestLifecycle(lifecycle);
      }
      endRequestTracing(spanInfo.span, response.status);
      return completeRequestTrackingOnResponseEnd(
        trackingKey,
        response,
        false,
        undefined,
        undefined,
        true,
      );
    }

    const preparedRequest = await prepareProjectRequest({
      installedProject,
      defaultEnvironment: opts.defaultEnvironment,
      req,
      url,
      isProxyMode,
    });
    // Shutdown may begin while identity preparation is awaiting I/O. Do not
    // admit that request after the drain has already inspected the tracker.
    if (isServerShuttingDown()) {
      endRequestLifecycle(lifecycle);
      return buildRuntimeShuttingDownResponse();
    }
    // The request runs with the identity that is checked, not with a later reading of it.
    const headers = { ...preparedRequest.headers, ...requested };
    const reqCtx = requested
      ? { ...preparedRequest.requestContext, slug: requested.projectSlug ?? "" }
      : preparedRequest.requestContext;
    const { proxyTrusted } = preparedRequest.proxyTrust;

    const loggerContext: RequestContext = {
      logger: logger.child({
        requestId: lifecycle.requestId,
        request_url: req.url,
        domain: preparedRequest.loggerFacts.domain,
        environment: preparedRequest.loggerFacts.environment,
        project_slug: preparedRequest.loggerFacts.projectSlug,
        project_id: preparedRequest.loggerFacts.projectId,
        release_id: preparedRequest.loggerFacts.releaseId,
        branch_id: preparedRequest.loggerFacts.branchId,
        branch_name: preparedRequest.loggerFacts.branchName,
        pathname: preparedRequest.loggerFacts.pathname,
      }),
      requestId: lifecycle.requestId,
      projectSlug: preparedRequest.loggerFacts.projectSlug,
      projectId: preparedRequest.loggerFacts.projectId,
      domain: preparedRequest.loggerFacts.domain,
    };

    return runWithRequestContextAsync(loggerContext, async () => {
      const spanInfo = startRequestTracing(req, url.pathname);
      setRequestAttributes(
        spanInfo.span,
        req,
        url,
        preparedRequest.proxyTrust.forwardedHeadersTrusted,
      );

      // Reject untrusted/malformed proxy identity before any project-keyed
      // accounting is touched. In particular, isolation creates per-slug
      // state on first access; admitting attacker-controlled slugs there would
      // let rejected requests grow shared-process state indefinitely.
      const refusal = preparedRequest.proxyGuard ??
        refuseUnassignedProject(projectAssignment, requested, requested);
      if (refusal) {
        try {
          logger.warn(refusal.detail, {
            pathname: url.pathname,
            domain: preparedRequest.loggerFacts.domain,
            projectSlug: headers.projectSlug,
            host: req.headers.get("host"),
            forwardedHost: req.headers.get("x-forwarded-host"),
          });
          endRequestTracing(spanInfo.span, refusal.response.status);
          return refusal.response;
        } finally {
          endRequestLifecycle(lifecycle);
        }
      }

      if (
        projectRunHandle && req.method === "POST" &&
        /^\/api\/control-plane\/runs\/[^/]+\/execute$/.test(url.pathname)
      ) {
        // Exact signed execution terminates here, before adapter/configuration discovery.
        // A refused broker call must never fall back to project code on this host.
        const trackingKey = startRequestTracking(
          lifecycle.requestId,
          preparedRequest.trackingFacts.projectSlug,
          url.pathname,
          req.method,
          preparedRequest.trackingFacts.environment,
          preparedRequest.trackingFacts.releaseId,
          opts.defaultEnvironment === "production",
        );
        const complete = (response: Response) => {
          endRequestTracing(spanInfo.span, response.status);
          return completeRequestTrackingOnResponseEnd(
            trackingKey,
            response,
            false,
            undefined,
            undefined,
            true,
          );
        };
        try {
          if (
            !headers.projectId || !headers.projectSlug ||
            preparedRequest.proxyTrust.identityHeadersTrusted !== true
          ) {
            return complete(Response.json({ errorCode: "BROKER_INGRESS_SCOPE_DENIED" }, {
              status: 403,
              headers: { "cache-control": "no-store" },
            }));
          }
          const response = await projectRunHandle(req, {
            adapter,
            projectId: headers.projectId,
            projectSlug: headers.projectSlug,
          });
          if (!(response instanceof Response)) {
            throw new TypeError("Invalid project run broker response");
          }
          return complete(response);
        } catch (error) {
          const response = Response.json({
            errorCode: error instanceof BrokerIngressError ? error.errorCode : "BROKER_UNAVAILABLE",
          }, {
            status: error instanceof BrokerIngressError ? error.status : 503,
            headers: { "cache-control": "no-store" },
          });
          return complete(response);
        } finally {
          endRequestLifecycle(lifecycle);
        }
      }

      const trackingKey = startRequestTracking(
        lifecycle.requestId,
        preparedRequest.trackingFacts.projectSlug,
        preparedRequest.trackingFacts.pathname,
        preparedRequest.trackingFacts.method,
        preparedRequest.trackingFacts.environment,
        preparedRequest.trackingFacts.releaseId,
        opts.defaultEnvironment === "production",
      );

      startContentMetrics();

      // Check isolation
      const isolationCheck = checkRequestIsolation(
        headers.projectSlug,
        lifecycle.shouldCheckIsolation,
      );

      if (!isolationCheck.allowed) {
        endContentMetrics({
          requestId: lifecycle.requestId,
          pathname: url.pathname,
          mode: "isolation",
        });
        completeRequestTracking(trackingKey, 503, false);
        const response = createIsolationErrorResponse(isolationCheck);
        endRequestTracing(spanInfo.span, response.status);
        return response;
      }

      startIsolatedRequest(headers.projectSlug, lifecycle.shouldCheckIsolation);

      try {
        const profileCategory = requestProfileCategory(url);
        let requestProfileRecord: ReturnType<typeof finalizeRequestProfiling> = null;

        let requestMetricsIncremented = false;
        let projectMiddlewareStarted = false;
        let isFrameworkOwnedPreflightForRetry = false;
        let retries = 0;
        const markProjectMiddlewareStarted = () => {
          projectMiddlewareStarted = true;
        };
        const markFrameworkOwnedPreflight = (value: boolean) => {
          isFrameworkOwnedPreflightForRetry = value;
        };
        const executeHandlerAttempt = async (request: Request): Promise<Response> => {
          isFrameworkOwnedPreflightForRetry = false;
          // Fast rejection of vulnerability scanner probes before any async work
          if (SCANNER_PATH_PATTERN.test(url.pathname)) {
            return new Response("Not Found", { status: 404 });
          }

          await profilePhase("runtime.ready", ensureReady);

          await timeAsync("security:load", loadSecurity);

          await timeAsync("config:load", loadConfiguration);

          // Browser-controlled WebSocket query parameters cannot select tenant
          // identity. Local development uses the configured default project;
          // hosted requests use the edge-derived header or routed host.
          const wsSlugOverride = undefined;

          // Hosted application requests must be admitted before legacy domain
          // release lookup. Missing release/environment identity is an ingress
          // refusal, not permission to resolve a mutable release on the host.
          if (hostedHttp && isHostedHttpApplicationRequest(request)) {
            setProjectAttributes(
              spanInfo.span,
              headers.projectSlug,
              parseProxyEnvironment(headers.environment ?? null),
              preparedRequest.loggerFacts.environment,
            );
            if (!requestMetricsIncremented) {
              await incrementRequestMetrics();
              requestMetricsIncremented = true;
            }
            return hostedHttp(request, {
              projectId: headers.projectId,
              projectSlug: headers.projectSlug,
              releaseId: headers.releaseId,
              environmentId: headers.environmentId,
              environmentName: headers.environmentName,
              mode: parseProxyEnvironment(headers.environment ?? null),
              hostMode: reqCtx.mode,
              proxyTrusted,
              sourceToken: reqCtx.token,
            });
          }

          // Resolve project from various sources
          const projectRes = await profilePhase(
            "runtime.resolve_project",
            () =>
              resolveProjectIdentity({
                installedProject,
                req: request,
                url,
                headers,
                config,
                requestContext: reqCtx,
                defaultProjectSlug: opts.defaultProjectSlug,
                defaultProjectId: opts.defaultProjectId,
                defaultReleaseId: opts.defaultReleaseId,
                wsSlugOverride,
                proxyTrust: { proxyTrusted },
              }),
          );
          updateRequestProfileContext({ projectSlug: projectRes.projectSlug });
          // A domain lookup can name a different project than the headers did.
          const refusal = refuseUnassignedProject(projectAssignment, projectRes, requested);
          if (refusal) {
            logger.warn(refusal.detail, {
              pathname: url.pathname,
              requestedProjectId: requested?.projectId,
              resolvedProjectId: projectRes.projectId,
            });
            return refusal.response;
          }
          // Only the proxy checks the IDs and access, so no project may answer without it.
          if (projectRes.isUnknownEnvironmentAddress) {
            return new Response(ErrorPages.notFound(undefined, { branded: true }), {
              status: 404,
              headers: {
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-store",
              },
            });
          }

          setProjectAttributes(
            spanInfo.span,
            projectRes.projectSlug,
            isProxyMode ? projectRes.proxyEnv : undefined,
            preparedRequest.loggerFacts.environment,
          );

          // Handle projects discovery UI
          if (
            shouldHandleProjectsUI(
              request,
              url.pathname,
              projectRes.projectSlug,
              projectRes.parsedDomain,
            )
          ) {
            const response = await handleProjectsRequest(
              request,
              url,
              buildMinimalContext(
                projectDir,
                adapter,
                securityLoader.getSecurityConfig(),
                isDebugEnabled(),
                config,
              ),
            );
            if (response) return response;
          }

          const runtimeContext = await resolveProjectRuntimeContext({
            installedProject,
            req: request,
            url,
            projectDir,
            adapter,
            config,
            projectIdentity: projectRes,
            headers,
            requestContext: reqCtx,
            isProxyMode,
            allowHostProjectCodeExecution: opts.allowHostProjectCodeExecution,
            dedicatedProjectId,
            sharedAccountAgents: opts.sharedAccountAgents === true,
            proxyTrust: { proxyTrusted },
            securityConfig: securityLoader.getSecurityConfig(),
            debug: isDebugEnabled(),
            routeRegistry: registry,
            moduleServerUrl: opts.moduleServerUrl,
            defaultEnvironment: opts.defaultEnvironment,
            envVarCache,
            profileAdapter: (operation) => profilePhase("runtime.resolve_adapter", operation),
            profileEnvVars: (operation) => profilePhase("runtime.load_env_vars", operation),
            onEnvironmentResolved: (envRes) => {
              updateRequestProfileContext({ requestMode: envRes.resolvedEnvironment });
              loggerContext.logger = loggerContext.logger.child({
                environment: envRes.resolvedEnvironment,
              });
              setProjectAttributes(
                spanInfo.span,
                projectRes.projectSlug,
                envRes.resolvedEnvironment,
              );
            },
            logDebug,
          });
          const adapterRes = runtimeContext.adapter;
          const envRes = runtimeContext.environment;

          if (envRes.errorResponse) {
            return envRes.errorResponse;
          }

          const ctx = runtimeContext.handlerContext!;
          const envVarsForRequest = runtimeContext.rawEnvVars;
          // Only activate env isolation in proxy mode (multi-tenant).
          // reqCtx.token indicates the request came through the proxy with auth.
          // Without it (standalone / test), host env must remain accessible.
          const shouldIsolateEnv = !adapterRes.isLocalProject && !!reqCtx.token;
          const isolatedEnvForRequest = shouldIsolateEnv
            ? filterRuntimeProjectEnv(envVarsForRequest)
            : undefined;
          const trustedProjectEnvIdentity = ctx.projectId || ctx.projectSlug || ctx.environmentId
            ? {
              projectId: ctx.projectId,
              projectSlug: ctx.projectSlug,
              environmentId: ctx.environmentId,
            }
            : undefined;
          const runInRequestProjectEnv = <T>(operation: () => T): T => {
            if (isolatedEnvForRequest === undefined) return operation();
            const run = () => {
              // The proxy names the environment of every request that it passes on.
              const snapshot = getProjectEnvSnapshot();
              if (isProxyMode && !ctx.environmentId && snapshot) {
                markProjectEnvUnavailable(snapshot);
              }
              return operation();
            };
            if (trustedProjectEnvIdentity) {
              return runWithTrustedProjectEnv(
                isolatedEnvForRequest,
                trustedProjectEnvIdentity,
                run,
              );
            }
            return runWithProjectEnv(isolatedEnvForRequest, run);
          };

          const runInFilesystemContext = <T>(operation: () => Promise<T>) =>
            runInProjectFilesystemContext(ctx, isProxyMode, operation);
          const sourceIntegrationPolicy = runtimeContext.sourceIntegrationPolicy;

          if (!requestMetricsIncremented) {
            await incrementRequestMetrics();
            requestMetricsIncremented = true;
          }

          // The project that this server is for keeps the caches of the process.
          const folderOwner = ctx.projectDir === projectDir
            ? { own: true }
            : { projectDir: ctx.projectDir };
          const cacheOwner = cacheSpaces.requiresProject()
            ? {
              projectId: ctx.projectId,
              projectSlug: ctx.projectSlug,
              environmentId: ctx.environmentId,
              environmentName: ctx.environmentName,
              mode: envRes.resolvedEnvironment,
              branch: reqCtx.branch,
            }
            : folderOwner;

          return runProjectHttpTracing(
            runtimeContext.projectTraceConfig,
            { projectId: ctx.projectId, environmentId: ctx.environmentId },
            request,
            () =>
              cacheSpaces.answer(cacheOwner, () =>
                executeProjectApplicationRequest({
                  request,
                  url,
                  ctx,
                  apiHandler,
                  handleApplicationAuthRequest,
                  registry,
                  sourceIntegrationPolicy,
                  isProxyMode,
                  projectSlug: projectRes.projectSlug,
                  runInFilesystemContext,
                  runInRequestProjectEnv,
                  onFrameworkOwnedPreflight: markFrameworkOwnedPreflight,
                  onMiddlewareStart: markProjectMiddlewareStarted,
                  logDebug,
                })),
          );
        };

        const executeHandler = async (request: Request): Promise<Response> => {
          while (true) {
            try {
              return await executeHandlerAttempt(request);
            } catch (error) {
              if (
                !shouldRetrySourceSnapshotFreshness(
                  request,
                  error,
                  retries,
                  projectMiddlewareStarted,
                  isFrameworkOwnedPreflightForRetry,
                )
              ) throw error;
              retries++;
              // Info, not debug: a retried request is indistinguishable from a
              // first-attempt success in the response, so this line is the only
              // way to confirm in staging that the retry is carrying the load.
              logger.info("Retrying request after source snapshot freshness failure", {
                pathname: url.pathname,
                method: request.method,
                retry: retries,
              });
            }
          }
        };

        const executeProfiledHandler = async (request: Request): Promise<Response> => {
          let profiledResponse: Response | undefined;
          try {
            profiledResponse = await executeWithTracingContext(
              spanInfo,
              () => executeHandler(request),
            );
            return profiledResponse;
          } finally {
            requestProfileRecord = finalizeRequestProfiling(profiledResponse?.status);
          }
        };

        const { response, error, settled } = await withRequestTimeout(
          (signal) => {
            // Deno.upgradeWebSocket requires the exact Request received by
            // Deno.serve. Cloning it to attach the timeout signal lets the
            // handshake return 101, but the upgraded connection immediately
            // closes with an unexpected EOF.
            const keepNativeRequest = isHMRWebSocketUpgrade(req, url.pathname);
            // The isolated ingress builds its own public request after admission.
            // Signed dispatch and direct requests keep their transport address.
            const origin = !keepNativeRequest && !hostedHttp &&
                preparedRequest.proxyTrust.forwardedHeadersTrusted &&
                req.headers.has("x-forwarded-host") && isHostedHttpApplicationRequest(req)
              ? getEffectiveRequestOrigin(req, url, true)
              : undefined;
            if (origin === null) {
              return Promise.resolve(new Response("Invalid request origin", { status: 400 }));
            }
            let timeoutRequest = req;
            if (!keepNativeRequest) {
              // The timeout manager detaches its parent listener when headers
              // arrive. Hosted executor streams still own the inbound abort.
              const requestSignal = hostedHttp ? AbortSignal.any([req.signal, signal]) : signal;
              const request = origin
                ? requestAtOrigin(req, origin, requestSignal)
                : new Request(req, { signal: requestSignal });
              timeoutRequest = inheritIngressCredentials(
                req,
                inheritRequestPeerProvenance(req, request),
              );
            }
            return runWithRequestProfiling(
              {
                category: profileCategory,
                method: req.method,
                pathname: url.pathname,
                projectSlug: headers.projectSlug,
                requestMode: headers.environment,
              },
              () => executeProfiledHandler(timeoutRequest),
            );
          },
          url.pathname,
          req.method,
          { signal: req.signal, settleResponseBody: hostedHttp !== undefined },
        );

        if (error) {
          if (isSourceSnapshotChangedError(error)) {
            // Report the replay disposition alongside the HTTP outcome. A
            // middleware invocation may have side effects even on a GET.
            let reason = "method-not-replayable";
            if (projectMiddlewareStarted) {
              reason = "project-middleware-started";
            } else if (retries >= SOURCE_SNAPSHOT_FRESHNESS_RETRY_LIMIT) {
              reason = "retry-limit-reached";
            }
            logger.warn("Request rejected because source snapshot changed", {
              pathname: url.pathname,
              method: req.method,
              retries,
              reason,
              projectMiddlewareStarted,
              requestId: lifecycle.requestId,
              ...getRequestTraceContext(spanInfo.span),
            });
          }
          captureApplicationError(error, {
            boundary: "renderer.request",
            method: req.method,
            requestId: lifecycle.requestId,
            ...getRequestTraceContext(spanInfo.span),
          });
        }

        endRequestTracing(spanInfo.span, response.status, error);

        endContentMetrics({
          requestId: lifecycle.requestId,
          pathname: url.pathname,
          mode: headers.environment || "unknown",
        });

        const isTimeout = response.status === HTTP_GATEWAY_TIMEOUT;

        completeIsolatedRequestOnSettlement(
          headers.projectSlug,
          lifecycle.shouldCheckIsolation,
          isTimeout,
          settled,
        );

        return completeRequestTrackingOnResponseEnd(
          trackingKey,
          withServerTimingHeader(response, requestProfileRecord),
          isTimeout,
          requestProfileRecord,
          settled,
          hostedHttp !== undefined,
        );
      } finally {
        endRequestLifecycle(lifecycle);
      }
    });
  };

  const pageDataHandler = async (incoming: Request): Promise<Response> => {
    // Before any header read, as in the handler itself.
    const sealed = sealIngressCredentials(incoming);
    // A separate project server reads the address itself.
    const request = opts.hostedHttp ? sealed : readPageDataRequest(sealed);
    // Nothing of an earlier request may name the project of this one.
    const response = await cacheSpaces.run({}, () => handler(request));
    return request === sealed ? response : keepOutOfCaches(response);
  };

  pageDataHandler.ready = readyPromise;
  let closing: Promise<void> | undefined;
  pageDataHandler.close = () =>
    closing ??= (async () => {
      const results = await Promise.allSettled([
        ...(managedAgents ? [Promise.resolve().then(() => managedAgents.close())] : []),
        ...(projectRunClose ? [Promise.resolve().then(projectRunClose)] : []),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : []
      );
      if (failures.length) throw new AggregateError(failures, "Runtime broker retirement failed");
    })();

  return pageDataHandler;
}

// Re-export types and utilities for backward compatibility
export type { HandlerContext } from "../handlers/types.ts";
export { RouteRegistry } from "#veryfront/routing/registry/index.ts";
export { BaseHandler } from "../handlers/response/base.ts";
