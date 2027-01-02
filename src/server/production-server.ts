import { sealPlatformRemoteMCPToolSourceFactory } from "#veryfront/tool/platform-source-claim.ts";
import { recordServedProjects } from "#veryfront/agent/runtime/host-project.ts";
import type { ManagedAgentBrokerIngressOptions } from "#veryfront/agent/service/managed-broker-ingress.ts";
import type { HostedHttpIngressOptions } from "./isolated-http/hosted-http-ingress.ts";
import {
  HOSTED_HTTP_ISOLATION_ENV,
  isHostedHttpIsolationEnabled,
} from "./isolated-http/hosted-http-flag.ts";
import { serverLogger as logger } from "#veryfront/utils";
import { installUnhandledRejectionGuard } from "#veryfront/server/unhandled-rejection-guard.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { createVeryfrontHandler, type RuntimeHandlerOptions } from "./runtime-handler/index.ts";
import { bootstrapProd, type BootstrapResult, isLocalCliProxyMode } from "./bootstrap.ts";
import { cwd, exit, getEnv, onGlobalError, onSignal } from "#veryfront/platform/compat/process.ts";
import { isDebugEnabled } from "#veryfront/utils/constants/env.ts";
import { initializeOTLPWithApis, withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import {
  getMemoryRecycleConfig,
  type MemoryRecycleEvent,
  startConfiguredMemoryMonitoring,
  stopMemoryMonitoring,
} from "#veryfront/utils/memory/index.ts";
import { startProcessEventLoopStallDetector } from "#veryfront/observability/event-loop-stall-detector.ts";
import { requestTracker } from "./runtime-handler/request-tracker.ts";
import { initializeDistributedCaches } from "#veryfront/cache/distributed-cache-init.ts";
import { defaultDistributedCacheInitializers } from "#veryfront/server/distributed-cache-initializers.ts";
import { getConfig } from "#veryfront/config";
import { resolveStyleContentVersion } from "#veryfront/html/styles-builder/content-version.ts";
import {
  buildPreparedCSSArtifactFromFiles,
  collectLocalProjectSourceFiles,
  readLocalProjectStylesheet,
} from "#veryfront/html/styles-builder/css-pregeneration.ts";
import { createStyleScopeProfile } from "#veryfront/html/styles-builder/style-scope-profile.ts";
import { setServerInitialized } from "./handlers/monitoring/health.handler.ts";
import {
  gracefullyShutdownProductionServer,
  parseShutdownCleanupTimeoutMs,
  parseShutdownDrainTimeoutMs,
} from "./graceful-shutdown.ts";
import {
  enableSSRClientOnlyFetching,
  enableSSRFetchInterception,
  setSSRServerPort,
} from "#veryfront/rendering/ssr-globals.ts";
import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";
import { snapshotNodeWebSocketServerProvider } from "#veryfront/extensions/websocket";
import {
  HOST_DEDICATED_PROJECT_ENV,
  HOST_LINKED_ENVIRONMENTS_ENV,
  HOST_PROJECT_EXECUTION_OVERRIDE_ENV,
  HOST_SHARED_ACCOUNT_AGENTS_ENV,
  isHostProjectExecutionOverrideEnabled,
  readHostDedicatedProjectId,
  readHostProjectAssignment,
  resolveHostSharedAccountAgents,
} from "#veryfront/security/host-execution-policy.ts";
import {
  type CacheSpaceOwner,
  claimCacheSpaces,
  separateCacheStorage,
} from "#veryfront/security/cache-storage.ts";
import { installModuleLoadGuard } from "#veryfront/security/module-load-guard.ts";
import { isSharedProjectRuntime } from "#veryfront/security/project-locality.ts";
import { requireProjectProcess } from "#veryfront/security/project-process-requirement.ts";
import { getIsolationPosture } from "#veryfront/security/sandbox/worker-pool.ts";
import { logProjectRenderStages } from "#veryfront/rendering/ssr-isolation-gate.ts";
import { runStartupDiscovery } from "./startup-discovery.ts";
import { prepareStarterModules } from "./starter-module-preparation.ts";
import { runRequestInterceptor } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import {
  awaitBeforeDeadline,
  runProductionProcessOwner,
} from "./production-shutdown-coordinator.ts";
import { isServerShuttingDown } from "./shutdown-state.ts";
import {
  hostedWorkflowRetentionRedisUrl,
  startWorkflowRetentionTimer,
} from "./handlers/request/workflow-run-retention.ts";
import {
  sealIngressCredentials,
  sealInterceptedRequest,
} from "#veryfront/security/http/ingress-credentials.ts";

const cacheSpaces = claimCacheSpaces();

const serverLog = logger.component("server");
const globalLog = logger.component("global");

/** Default port when PORT / VERYFRONT_PORT env vars are not set */
const DEFAULT_SERVER_PORT = 3_000;

/** The server's own project keeps the caches of the process. */
function configCacheOwner(projectDir: string, ownProjectDir: string): CacheSpaceOwner {
  return projectDir === ownProjectDir ? { own: true } : { projectDir };
}

async function prewarmLocalProductionCSSArtifacts(
  adapter: RuntimeAdapter,
  options: Pick<
    StartProductionServerOptions,
    | "projectDir"
    | "defaultProjectSlug"
    | "defaultProjectId"
    | "defaultEnvironment"
    | "localProjects"
  >,
): Promise<void> {
  if (options.defaultEnvironment !== "production") return;

  const projectsToWarm = new Map<string, string>();

  if (options.localProjects) {
    for (const [projectSlug, projectDir] of Object.entries(options.localProjects)) {
      projectsToWarm.set(projectSlug, projectDir);
    }
  }

  if (options.defaultProjectSlug && options.projectDir) {
    projectsToWarm.set(options.defaultProjectSlug, options.projectDir);
  } else if (projectsToWarm.size === 0 && options.defaultProjectId && options.projectDir) {
    projectsToWarm.set(options.defaultProjectId, options.projectDir);
  }

  if (projectsToWarm.size === 0) return;

  await Promise.all([...projectsToWarm.entries()].map(async ([projectSlug, projectDir]) => {
    try {
      const config = await cacheSpaces.run(
        configCacheOwner(projectDir, options.projectDir),
        () => getConfig(projectDir, adapter, { cacheKey: projectSlug }),
      );
      const styleProfile = createStyleScopeProfile(config);
      const files = await collectLocalProjectSourceFiles({
        projectDir,
        styleProfile,
      });
      const stylesheet = await readLocalProjectStylesheet(projectDir, config?.tailwind?.stylesheet);

      const result = await buildPreparedCSSArtifactFromFiles({
        projectSlug,
        projectVersion: resolveStyleContentVersion(null),
        projectDir,
        files,
        styleProfile,
        stylesheet,
        stylesheetPath: config?.tailwind?.stylesheet,
        minify: true,
        environment: "preview",
        buildMode: "production",
      });

      serverLog.debug("Prewarmed local production CSS artifact", {
        projectSlug,
        projectDir,
        fileCount: files.length,
        fromCache: result.fromCache,
      });
    } catch (error) {
      serverLog.debug("Skipping local production CSS prewarm", {
        projectSlug,
        projectDir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }));
}

/** Configuration for AI primitives discovery during server startup */
export interface DiscoveryOptions {
  baseDir: string;
  fsAdapter?: FileSystemAdapter;
  /** For multi-project proxy mode: project slug for context scoping */
  projectSlug?: string;
  /** For multi-project proxy mode: API token for context scoping */
  apiToken?: string;
  verbose?: boolean;
}

interface ServerOptions {
  projectDir: string;
  port: number;
  /** 0.0.0.0 = all interfaces, 127.0.0.1 = localhost only */
  bindAddress?: string;
  signal?: AbortSignal;
  /** Default project slug when not provided via proxy headers (for tests/local mode) */
  defaultProjectSlug?: string;
  /** Default project ID when not provided via proxy headers (for tests/local mode) */
  defaultProjectId?: string;
  /** Default release ID when not provided via proxy headers (for standalone production mode) */
  defaultReleaseId?: string;
  /** Default environment for standalone mode (preview or production). Defaults to preview for safety. */
  defaultEnvironment?: "preview" | "production";
  /**
   * Optional request interceptor for combined mode.
   * Transforms requests before they're processed by the core request handler.
   * Used by proxy middleware to inject context headers in combined mode.
   */
  requestInterceptor?: (req: Request) => Request | Promise<Request>;
  /** Discovery configuration for AI primitives. Runs discoverAll() before serving. */
  discoveryConfig?: DiscoveryOptions;
  /** Map of project slugs to their filesystem paths (seeds local project discovery). */
  localProjects?: Record<string, string>;
}

/** Public API contract for server handle. */
export interface ServerHandle {
  ready: Promise<void>;
  stop: () => Promise<void>;
}

/** Options accepted by start production server. */
export interface StartProductionServerOptions extends ServerOptions {
  /** Host-owned signed project-run broker; runtime shutdown owns its close hook. */
  projectRuns?: RuntimeHandlerOptions["projectRuns"];
  /** Host-owned managed agent routes. Requires proxy isolation; caller owns broker shutdown. */
  managedAgents?: ManagedAgentBrokerIngressOptions;
  /** Host-owned immutable-release ingress. Requires proxy mode without a shared host-execution grant; the caller owns broker shutdown. */
  hostedHttp?: HostedHttpIngressOptions;
  debug?: boolean;
  adapter?: RuntimeAdapter;
  /** Pre-computed bootstrap result to skip internal bootstrap (avoids double initialization) */
  bootstrapResult?: BootstrapResult;
  /**
   * Contain unhandled promise rejections instead of letting them terminate the
   * process. Defaults to true.
   *
   * The hosted runtime serves many projects per process, where one project's
   * dropped promise otherwise takes down every other project on the pod. Set
   * this to false when embedding the server in a process you own and would
   * rather have a rejection stay fatal, so a bug outside the server is not
   * masked. Rejections are reported at error level either way.
   */
  unhandledRejectionGuard?: boolean;
  /**
   * Process-owner callback for an explicitly enabled RSS recycle policy.
   * Embedded callers must omit this so the server never terminates its host.
   */
  onMemoryRecycle?: (event: MemoryRecycleEvent) => void | Promise<void>;
}

interface DirectProductionServerDependencies {
  /** Host isolation flag reader; defaults to the host environment. */
  isHostedHttpIsolationEnabled?: () => boolean;
  flush: () => Promise<unknown>;
  captureError: (error: unknown, context: { boundary: string }) => void;
  initializeErrorReporting?: () => Promise<unknown>;
  initializeRuntime?: () => Promise<void>;
  getAdapter?: () => Promise<RuntimeAdapter>;
  bootstrap?: typeof bootstrapProd;
  startServer?: typeof startProductionServer;
  gracefullyShutdown?: typeof gracefullyShutdownProductionServer;
  exit?: (code: number) => void;
  registerSignals?: (
    handler: (signal: "SIGINT" | "SIGTERM") => void | Promise<void>,
  ) => void | (() => void);
}

interface StartProductionServerDependencies {
  bootstrap: typeof bootstrapProd;
  /** Whether the CLI's local `start` command set this process up; defaults to the env marker. */
  isLocalCliProxyMode?: () => boolean;
  /** Compiles the starter's shared modules before a hosted server reports ready. */
  prepareStarterModules?: typeof prepareStarterModules;
}

/** Starts production server. */
export function startProductionServer(
  options: StartProductionServerOptions,
): Promise<ServerHandle> {
  return startProductionServerWithDependencies(options, {
    bootstrap: bootstrapProd,
    prepareStarterModules,
  });
}

/** @internal Starts a production server with explicit lifecycle dependencies. */
export function startProductionServerWithDependencies(
  options: StartProductionServerOptions,
  dependencies: StartProductionServerDependencies,
): Promise<ServerHandle> {
  // Close the platform MCP source claim before any project code can load.
  sealPlatformRemoteMCPToolSourceFactory();
  separateCacheStorage();
  const suppliedBootstrap = options.bootstrapResult;
  let runtimeOwnsProjectRuns = false;
  let projectRunRetirement: Promise<void> | undefined;
  const retireUnownedProjectRuns = () =>
    projectRunRetirement ??= Promise.resolve().then(() => options.projectRuns?.close());
  let ownedBootstrap: BootstrapResult | undefined;
  let ownedBootstrapDisposal: Promise<void> | undefined;
  const disposeOwnedBootstrap = (): Promise<void> => {
    if (!ownedBootstrap) return Promise.resolve();
    ownedBootstrapDisposal ??= Promise.resolve().then(() => ownedBootstrap?.dispose?.());
    return ownedBootstrapDisposal;
  };

  return withSpan(
    "server.startProductionServer",
    async () => {
      const suppliedProviderSource = suppliedBootstrap?.nodeWebSocketServerProvider;
      const suppliedNodeWebSocketServerProvider = suppliedProviderSource == null
        ? suppliedProviderSource
        : snapshotNodeWebSocketServerProvider(suppliedProviderSource);

      const {
        projectDir,
        port,
        bindAddress = "0.0.0.0",
        signal,
        debug,
        defaultProjectSlug,
        defaultProjectId,
        defaultReleaseId,
        defaultEnvironment,
        requestInterceptor,
        discoveryConfig,
        localProjects,
      } = options;

      // The interceptor is the CLI's in-process proxy (`veryfront start`),
      // which writes the resolved x-token onto a request in the isolate
      // project code shares. That is acceptable for a developer's own token on
      // their machine only. A deployed runtime (hosted proxy mode without the
      // local CLI marker) gets its credentials from a separate proxy hop.
      // Checked again after bootstrap, which can load PROXY_MODE from the
      // project environment.
      // Read once, before bootstrap loads project code that could set the
      // marker. A supplied bootstrap has already evaluated project code, so
      // the environment marker proves nothing then; only an explicit
      // attestation from the caller counts.
      const localCliProxyMode = dependencies.isLocalCliProxyMode
        ? dependencies.isLocalCliProxyMode()
        : suppliedBootstrap === undefined && isLocalCliProxyMode();
      const refuseHostedInterceptor = (hostedProxyConfig = false) => {
        if (
          requestInterceptor && (hostedProxyConfig || getEnv("PROXY_MODE") === "1") &&
          !localCliProxyMode
        ) {
          throw new TypeError(
            "requestInterceptor (combined mode) is for local development only and is refused " +
              "in hosted proxy mode",
          );
        }
      };
      refuseHostedInterceptor();

      const baseAdapter = suppliedBootstrap?.adapter ?? options.adapter ?? (await runtime.get());
      let initialOnRecycle = options.onMemoryRecycle;
      if (!suppliedBootstrap && initialOnRecycle) {
        try {
          getMemoryRecycleConfig(baseAdapter.env);
        } catch (error) {
          if (!(error instanceof VeryfrontError) || error.slug !== "invalid-argument") throw error;
          // Project .env may complete the parent policy. Validate it again
          // after bootstrap, before opening a listener; do not recycle yet.
          initialOnRecycle = undefined;
        }
      }
      const memoryMonitoringConfig = startConfiguredMemoryMonitoring(baseAdapter.env, {
        onRecycle: initialOnRecycle,
      });
      let ownsMemoryMonitoring = memoryMonitoringConfig.enabled;
      // Probe timeouts and hard request timeouts on a blocked loop look like
      // network faults. Name the block and the requests that were running.
      const eventLoopStallDetector = startProcessEventLoopStallDetector({
        getInFlightRequests: (sinceMs) => [
          ...requestTracker.getInFlightRequests(),
          ...requestTracker.getRecentlyCompletedRequests(sinceMs),
        ],
      });
      // Installed before bootstrap so a rejection during startup is contained
      // too. This process serves every project on the pod, so one dropped
      // promise must not take the others down with it. Embedders that own the
      // process can opt out and keep rejections fatal.
      const rejectionGuard = options.unhandledRejectionGuard === false
        ? undefined
        : installUnhandledRejectionGuard();

      let closeRuntimeHandler: (() => Promise<void>) | undefined;
      try {
        // Use pre-computed bootstrap result if provided, otherwise bootstrap here
        const bootstrap = suppliedBootstrap ??
          await cacheSpaces.run(
            { own: true },
            () => dependencies.bootstrap(projectDir, baseAdapter),
          );
        if (!suppliedBootstrap) {
          ownedBootstrap = bootstrap;
          // Bootstrap loads the project's .env. Keep parent-env monitoring active
          // during startup, then validate and adopt the final project policy.
          const config = startConfiguredMemoryMonitoring(bootstrap.adapter.env, {
            onRecycle: options.onMemoryRecycle,
          });
          if (ownsMemoryMonitoring && !config.enabled) stopMemoryMonitoring();
          ownsMemoryMonitoring = config.enabled;
        }
        // After ownership is recorded, so a refusal still disposes the bootstrap.
        refuseHostedInterceptor(bootstrap.config.fs?.veryfront?.proxyMode === true);
        const adapter = bootstrap.adapter;
        const nodeWebSocketServerProvider = suppliedBootstrap === undefined
          ? bootstrap.nodeWebSocketServerProvider
          : suppliedNodeWebSocketServerProvider;

        if (bootstrap.usingFSAdapter) {
          logger.debug("FSAdapter initialized", { type: bootstrap.fsAdapterType });
        }

        if (
          (options.hostedHttp || options.managedAgents || options.projectRuns) && (
            bootstrap.config.fs?.veryfront?.proxyMode !== true ||
            isHostProjectExecutionOverrideEnabled() || options.localProjects !== undefined ||
            options.discoveryConfig !== undefined
          )
        ) {
          throw new TypeError(
            "Hosted HTTP ingress requires a proxy without host project execution",
          );
        }

        if (!options.hostedHttp && !options.managedAgents && !options.projectRuns) {
          await prewarmLocalProductionCSSArtifacts(bootstrap.adapter, {
            projectDir,
            defaultProjectSlug,
            defaultProjectId,
            defaultEnvironment,
            localProjects,
          });
        }

        // Enable SSR fetch interception to handle relative URLs during SSR
        setSSRServerPort(port);
        enableSSRFetchInterception();

        // Enable client-only fetching for /api/* routes in production.
        // This returns empty mock responses during SSR (instead of failing with
        // "Invalid URL" or "Connection refused"). React Query will refetch
        // the actual data client-side after hydration.
        enableSSRClientOnlyFetching();

        // A dedicated single-project runtime carries the capability implicitly.
        // A shared runtime intended to be the executor must be granted it by an
        // operator, deliberately and visibly.
        //
        // Computed before discovery so startup and request handling share one
        // value. They once disagreed: discovery hardcoded a
        // grant while the handler computed the real posture.
        const isolatedRuntimeGrant = bootstrap.config.fs?.veryfront?.proxyMode !== true &&
          !isSharedProjectRuntime({ adapter });
        const operatorGrant = isHostProjectExecutionOverrideEnabled();
        // Read before discovery can run project code, then fixed for the process.
        const dedicatedProjectId = readHostDedicatedProjectId();
        // `veryfront start` serves the developer's own projects, so it counts as neither.
        if (isolatedRuntimeGrant || !localCliProxyMode) {
          recordServedProjects(isolatedRuntimeGrant ? "one" : "many", dedicatedProjectId);
        }
        const projectAssignment = readHostProjectAssignment(
          bootstrap.config.fs?.veryfront?.proxyMode === true,
        );
        const allowHostProjectCodeExecution = isolatedRuntimeGrant || operatorGrant;
        const sharedAccountAgentsPosture = resolveHostSharedAccountAgents(
          allowHostProjectCodeExecution,
          !isolatedRuntimeGrant,
        );
        const sharedAccountAgents = sharedAccountAgentsPosture === "enabled";

        const serverRunsProjectCode = isolatedRuntimeGrant || operatorGrant;
        // Resolving the isolation flags here also puts them in the startup log,
        // including the warning for a master switch that enables no surface.
        requireProjectProcess({
          serverRunsProjectCode,
          isolationInForce: getIsolationPosture().inForce,
        });
        logProjectRenderStages(serverRunsProjectCode);
        // Config and extensions are loaded, so only release modules remain.
        await installModuleLoadGuard(serverRunsProjectCode);
        if (!isolatedRuntimeGrant) cacheSpaces.requireProject();

        // Run primitive discovery before serving (registries must be populated before first request)
        if (discoveryConfig) {
          try {
            const { discoverAll } = await import("#veryfront/discovery");
            const { isExtendedFSAdapter } = await import(
              "#veryfront/platform/adapters/fs/wrapper.ts"
            );

            const discover = () =>
              runStartupDiscovery({
                config: discoveryConfig,
                allowHostProjectCodeExecution,
                discoverAll,
                isExtendedFSAdapter,
              });
            const outcome = await cacheSpaces.run(
              isolatedRuntimeGrant ? { own: true } : {
                projectId: defaultProjectId,
                projectSlug: discoveryConfig.projectSlug ?? defaultProjectSlug,
                mode: defaultEnvironment ?? "preview",
              },
              discover,
            );

            if (!outcome.ran) {
              serverLog.info("Primitive discovery skipped", { reason: outcome.reason });
            }
          } catch (error) {
            serverLog.error("Primitive discovery failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        logger.info("Starting production server", { projectDir, port, bindAddress });

        if (operatorGrant && !isolatedRuntimeGrant) {
          logger.warn("Shared runtime is executing tenant project code by operator grant", {
            overrideEnv: HOST_PROJECT_EXECUTION_OVERRIDE_ENV,
            proxyMode: bootstrap.config.fs?.veryfront?.proxyMode === true,
          });
        }

        if (sharedAccountAgents) {
          logger.warn("Shared runtime is opted in to account agent publications", {
            sharedAccountAgentsEnv: HOST_SHARED_ACCOUNT_AGENTS_ENV,
            proxyMode: bootstrap.config.fs?.veryfront?.proxyMode === true,
          });
        } else if (sharedAccountAgentsPosture !== "off") {
          logger.warn("Ignoring the shared account agents opt-in", {
            sharedAccountAgentsEnv: HOST_SHARED_ACCOUNT_AGENTS_ENV,
            reason: sharedAccountAgentsPosture,
          });
        }

        if (projectAssignment?.ignoredEnvironments) {
          logger.warn("Ignoring malformed entries in the list of linked environments", {
            linkedEnvironmentsEnv: HOST_LINKED_ENVIRONMENTS_ENV,
            ignored: projectAssignment.ignoredEnvironments,
          });
        }
        if (dedicatedProjectId) {
          logger.info("Runtime is pinned to one tenant project", {
            dedicatedProjectId,
            dedicatedProjectEnv: HOST_DEDICATED_PROJECT_ENV,
            refusesOtherProjects: projectAssignment !== undefined,
            linkedEnvironments: projectAssignment?.environmentIds.length,
            proxyMode: bootstrap.config.fs?.veryfront?.proxyMode === true,
          });
        }

        const baseHandler = createVeryfrontHandler(projectDir, adapter, {
          projectDir,
          debug,
          config: bootstrap.config,
          defaultProjectSlug,
          defaultProjectId,
          defaultReleaseId,
          defaultEnvironment,
          localProjects,
          allowHostProjectCodeExecution,
          dedicatedProjectId,
          projectAssignment,
          sharedAccountAgents,
          hostedHttp: options.hostedHttp,
          managedAgents: options.managedAgents,
          projectRuns: options.projectRuns,
        });

        const coreHandler = baseHandler;
        closeRuntimeHandler = coreHandler.close.bind(coreHandler);
        runtimeOwnsProjectRuns = true;

        // Wrap handler with interceptor if provided (for combined mode)
        // WebSocket upgrade requests MUST NOT be intercepted because the interceptor
        // creates a new Request object, which breaks Deno.upgradeWebSocket()
        const handler = requestInterceptor
          ? Object.assign(
            async (req: Request) => {
              // Admission closes before caller-owned interception so a draining
              // process cannot start more proxy I/O or allocate transformed
              // request state. The core handler still owns the fixed probe
              // responses and the standard shutdown response.
              if (isServerShuttingDown()) return coreHandler(req);
              // Before the header read below and the caller-owned interceptor:
              // run credentials must be out of the headers project code could
              // reach. The core handler then finds the request already sealed.
              const sealed = sealIngressCredentials(req);
              const isWebSocketUpgrade =
                sealed.headers.get("upgrade")?.toLowerCase() === "websocket";
              if (isWebSocketUpgrade) return coreHandler(sealed);
              return coreHandler(
                sealInterceptedRequest(
                  sealed,
                  await runRequestInterceptor(sealed, requestInterceptor),
                ),
              );
            },
            { ready: coreHandler.ready },
          )
          : coreHandler;

        let resolveListenReady: (() => void) | undefined;
        const listenReady = new Promise<void>((resolve) => {
          resolveListenReady = resolve;
        });

        // Only a hosted server renders new projects. Health checks answer while
        // this runs; a failure or timeout resolves too, so it cannot keep the
        // server from becoming ready.
        const preparationStop = new AbortController();
        const starterModulesReady =
          bootstrap.config.fs?.veryfront?.proxyMode === true && !localCliProxyMode
            ? dependencies.prepareStarterModules?.({
              projectDir,
              config: bootstrap.config,
              signal: preparationStop.signal,
            })
            : undefined;

        const ready = (async () => {
          await Promise.all([
            listenReady,
            handler.ready ?? Promise.resolve(),
            starterModulesReady,
          ]);
          // Readiness can settle after a signal or memory-pressure shutdown has
          // already entered lame-duck mode. Never publish ready again then.
          if (!signal?.aborted && !isServerShuttingDown()) {
            setServerInitialized(true);
          }
        })();

        const server = await adapter.serve(handler, {
          port,
          hostname: bindAddress, // Deno uses "hostname" for bind address
          signal,
          nodeWebSocketServerProvider,
          onListen: (params) => {
            resolveListenReady?.();
            logger.info("Production server listening", params);
          },
        });

        // Idle servers must still delete finished workflow runs from the shared store.
        const retentionRedisUrl = hostedWorkflowRetentionRedisUrl(
          bootstrap.config.fs?.veryfront?.proxyMode === true,
        );
        const workflowRetention = retentionRedisUrl
          ? startWorkflowRetentionTimer(retentionRedisUrl)
          : undefined;

        let stopping: Promise<void> | undefined;
        const stop = (): Promise<void> =>
          stopping ??= (async () => {
            setServerInitialized(false);
            preparationStop.abort();
            if (ownsMemoryMonitoring) stopMemoryMonitoring();
            eventLoopStallDetector.stop();
            workflowRetention?.stop();
            rejectionGuard?.dispose();
            // Stop managed admission and join detached work as well as HTTP requests.
            const results = await Promise.allSettled([
              Promise.resolve().then(() => server.stop()),
              coreHandler.close(),
            ]);
            const errors = results.flatMap((result) =>
              result.status === "rejected" ? [result.reason] : []
            );
            try {
              await disposeOwnedBootstrap();
            } catch (error) {
              errors.push(error);
            }
            if (errors.length === 1) throw errors[0];
            if (errors.length > 1) {
              throw new AggregateError(errors, "Production server retirement failed");
            }
          })();

        return { ready, stop };
      } catch (error) {
        try {
          await awaitBeforeDeadline(
            closeRuntimeHandler ? closeRuntimeHandler() : retireUnownedProjectRuns(),
            Date.now() +
              parseShutdownCleanupTimeoutMs(baseAdapter.env.get("SHUTDOWN_CLEANUP_TIMEOUT_MS")),
          );
        } catch (closeError) {
          logger.warn("Failed to retire managed handlers after startup error", {
            error: closeError,
          });
        }
        if (ownsMemoryMonitoring) stopMemoryMonitoring();
        eventLoopStallDetector.stop();
        rejectionGuard?.dispose();
        try {
          await awaitBeforeDeadline(
            disposeOwnedBootstrap(),
            Date.now() + parseShutdownCleanupTimeoutMs(
              baseAdapter.env.get("SHUTDOWN_CLEANUP_TIMEOUT_MS"),
            ),
          );
        } catch (disposeError) {
          logger.warn("Failed to dispose production bootstrap after startup error", {
            error: disposeError,
          });
        }
        throw error;
      }
    },
    { "server.port": options.port, "server.bindAddress": options.bindAddress ?? "0.0.0.0" },
  ).catch(async (error) => {
    if (!runtimeOwnsProjectRuns && projectRunRetirement === undefined) {
      try {
        await awaitBeforeDeadline(
          retireUnownedProjectRuns(),
          Date.now() + parseShutdownCleanupTimeoutMs(undefined),
        );
      } catch (closeError) {
        logger.warn("Failed to retire project broker before startup ownership", {
          error: closeError,
        });
      }
    }
    throw error;
  });
}

/** Own the direct production entry from initialization through process exit. */
export async function runDirectProductionServer(
  dependencies: DirectProductionServerDependencies,
): Promise<void> {
  let bootstrap: BootstrapResult | undefined;
  let bootstrapAtShutdownStart: BootstrapResult | undefined;
  let finalizedLateBootstrap: BootstrapResult | undefined;
  let bootstrapDisposal: Promise<void> | undefined;
  let adapterEnv: RuntimeAdapter["env"] | undefined;
  let shutdownTimeouts: {
    drainTimeoutMs: number;
    cleanupTimeoutMs: number;
  } | undefined;
  // Snapshot one pair at the first shutdown request. Adapter/bootstrap state
  // may arrive later, but it must not extend or repartition that deadline.
  const resolveShutdownTimeouts = (): {
    drainTimeoutMs: number;
    cleanupTimeoutMs: number;
  } =>
    shutdownTimeouts ??= {
      drainTimeoutMs: parseShutdownDrainTimeoutMs(
        adapterEnv
          ? adapterEnv.get("SHUTDOWN_DRAIN_TIMEOUT_MS")
          : getEnv("SHUTDOWN_DRAIN_TIMEOUT_MS"),
      ),
      cleanupTimeoutMs: parseShutdownCleanupTimeoutMs(
        adapterEnv
          ? adapterEnv.get("SHUTDOWN_CLEANUP_TIMEOUT_MS")
          : getEnv("SHUTDOWN_CLEANUP_TIMEOUT_MS"),
      ),
    };
  const disposeBootstrap = (): Promise<void> => {
    if (!bootstrap) return Promise.resolve();
    bootstrapDisposal ??= Promise.resolve().then(() => bootstrap?.dispose?.());
    return bootstrapDisposal;
  };

  await runProductionProcessOwner({
    start: async ({ signal, onMemoryRecycle }) => {
      // This entry has no hosted HTTP composition. Refuse the flag rather than
      // serve without the isolation the operator asked for.
      if ((dependencies.isHostedHttpIsolationEnabled ?? isHostedHttpIsolationEnabled)()) {
        throw new TypeError(
          `${HOSTED_HTTP_ISOLATION_ENV} is supported only by veryfront serve; unset it for this entry`,
        );
      }
      separateCacheStorage();
      await dependencies.initializeErrorReporting?.();
      if (dependencies.initializeRuntime) {
        await dependencies.initializeRuntime();
      } else {
        const [otlpResult, cacheResult] = await Promise.allSettled([
          initializeOTLPWithApis(),
          initializeDistributedCaches(defaultDistributedCacheInitializers),
        ]);

        if (otlpResult.status === "rejected") {
          logger.warn("OTLP initialization failed, continuing without tracing", {
            error: otlpResult.reason,
          });
        }
        if (cacheResult.status === "rejected") {
          logger.warn("Distributed cache initialization failed, using memory fallback", {
            error: cacheResult.reason,
          });
        }
      }

      const adapter = await (dependencies.getAdapter ? dependencies.getAdapter() : runtime.get());
      adapterEnv = adapter.env;
      const projectDir = cwd();
      const port = Number(
        adapter.env.get("PORT") ?? adapter.env.get("VERYFRONT_PORT") ?? DEFAULT_SERVER_PORT,
      );
      const bindAddress = adapter.env.get("BIND_ADDRESS") ?? "0.0.0.0";
      bootstrap = await cacheSpaces.run(
        { own: true },
        () => (dependencies.bootstrap ?? bootstrapProd)(projectDir, adapter),
      );
      adapterEnv = bootstrap.adapter.env;
      if (signal.aborted) {
        // Begin releasing a bootstrap acquired after shutdown, but leave the
        // process owner to join it only within the remaining shutdown budget.
        void disposeBootstrap().catch(() => {});
        signal.throwIfAborted();
      }
      try {
        const server = await (dependencies.startServer ?? startProductionServer)({
          projectDir,
          port,
          bindAddress,
          debug: isDebugEnabled(adapter.env),
          adapter,
          bootstrapResult: bootstrap,
          signal,
          onMemoryRecycle,
        });
        return {
          ready: server.ready,
          stop: async () => {
            let didStopFail = false;
            let stopError: unknown;
            try {
              await server.stop();
            } catch (error) {
              didStopFail = true;
              stopError = error;
            }
            try {
              await disposeBootstrap();
            } catch (error) {
              if (!didStopFail) throw error;
            }
            if (didStopFail) throw stopError;
          },
        };
      } catch (error) {
        try {
          await awaitBeforeDeadline(
            disposeBootstrap(),
            Date.now() + resolveShutdownTimeouts().cleanupTimeoutMs,
          );
        } catch {
          // Preserve the server startup failure as the process-owner result.
        }
        throw error;
      }
    },
    shutdownTimeoutMs: () => {
      const { drainTimeoutMs, cleanupTimeoutMs } = resolveShutdownTimeouts();
      return drainTimeoutMs + cleanupTimeoutMs;
    },
    shutdown: async (reason, server, abort) => {
      bootstrapAtShutdownStart = bootstrap;
      const { drainTimeoutMs, cleanupTimeoutMs } = resolveShutdownTimeouts();
      await (dependencies.gracefullyShutdown ?? gracefullyShutdownProductionServer)({
        signal: reason,
        drainTimeoutMs,
        cleanupTimeoutMs,
        abort,
        dispose: disposeBootstrap,
        stop: server?.stop ?? (() => Promise.resolve()),
        logger,
      });
      // A bootstrap acquired after this snapshot is joined by the process
      // owner's deadline-aware pre-exit finalization.
    },
    flush: dependencies.flush,
    beforeExit: () =>
      bootstrap && bootstrap !== bootstrapAtShutdownStart ? disposeBootstrap() : Promise.resolve(),
    finalizeBeforeExit: () => {
      if (
        !bootstrap || bootstrap === bootstrapAtShutdownStart ||
        bootstrap === finalizedLateBootstrap
      ) return undefined;
      finalizedLateBootstrap = bootstrap;
      return disposeBootstrap();
    },
    exit: dependencies.exit ?? exit,
    registerSignals: dependencies.registerSignals ?? ((handler) => {
      const disposeInterrupt = onSignal("SIGINT", () => handler("SIGINT"));
      try {
        const disposeTerminate = onSignal("SIGTERM", () => handler("SIGTERM"));
        return () => {
          disposeInterrupt();
          disposeTerminate();
        };
      } catch (error) {
        disposeInterrupt();
        throw error;
      }
    }),
    onReady: () => logger.info("Server fully initialized, ready to accept traffic"),
    onError: (error, reason) => {
      dependencies.captureError(error, { boundary: "process.shutdown" });
      logger.warn("Unhandled error while shutting down production server", { reason, error });
    },
  });
}

if (import.meta.main) {
  const {
    captureApplicationError,
    flushApplicationErrors,
  } = await import("#veryfront/observability/application-errors.ts");
  const { initializeSentryFromEnv } = await import("#veryfront/observability/sentry.ts");

  // Register global error handlers FIRST to prevent process crashes from application errors
  // This ensures the renderer stays up even if user code throws unhandled exceptions
  onGlobalError((error, type) => {
    // Fatal errors that indicate corrupted process state — let the process crash
    // so the orchestrator (k8s) can restart it cleanly
    // Stack overflow can be detected reliably via error.name + message.
    const isStackOverflow = error.name === "RangeError" &&
      error.message.includes("Maximum call stack");

    // OOM detection relies on V8/Deno message strings which are engine implementation
    // details (not standardized) and may change between versions. Treat as a best-effort
    // heuristic: if these strings change, OOM errors will be absorbed as non-fatal until
    // updated here. The OS / k8s OOMKiller will eventually terminate the process anyway.
    const isOOM = error.message.includes("out of memory") ||
      error.message.includes("allocation failed");

    const isFatal = isStackOverflow || isOOM;

    captureApplicationError(error, {
      boundary: `process.${type}`,
    });

    globalLog.error(`${type}: Application error caught`, {
      message: error.message,
      stack: error.stack,
      type,
      fatal: isFatal,
    });

    if (isFatal) {
      globalLog.error("Fatal error detected, allowing process exit for clean restart");
      return false;
    }

    // Non-fatal: prevent process exit — individual requests may fail but service stays up
    return true;
  });

  try {
    await runDirectProductionServer({
      flush: flushApplicationErrors,
      captureError: captureApplicationError,
      initializeErrorReporting: initializeSentryFromEnv,
    });
  } catch (e) {
    captureApplicationError(e, { boundary: "process.startup" });
    logger.error("Failed to start production server:", e);
    await flushApplicationErrors();
    // Re-throw so the process exits with a non-zero code. A running process with no HTTP
    // listener causes K8s readiness probes to fail eventually, but crashing immediately
    // signals the orchestrator to restart the pod faster.
    throw e;
  }
}
