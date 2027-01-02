import { serverLogger as logger } from "#veryfront/utils";
import { MAX_INTEGRATION_NAME_LENGTH } from "#veryfront/integrations/limits.ts";
import {
  createLocalControlAccessDeniedResponse,
  isTrustedLocalControlRequest,
} from "#veryfront/security/http/local-control-request.ts";
import { INITIALIZATION_ERROR } from "#veryfront/errors";
import { buildLocalhostUrl, LOCALHOST } from "#veryfront/config";
import { basename } from "#veryfront/compat/path";
import type { RuntimeAdapter, Server } from "#veryfront/platform/adapters/base.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { ApiRouteMatcher } from "#veryfront/routing/api/index.ts";
import { ComponentRegistry } from "#veryfront/modules/component-registry/index.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { NodeWebSocketServerProvider } from "#veryfront/extensions/websocket";
import { MiddlewarePipeline } from "#veryfront/middleware/core/pipeline/index.ts";
import { bootstrapDev } from "../bootstrap.ts";
import { recordServedProjects } from "#veryfront/agent/runtime/host-project.ts";
import { isSharedProjectRuntime } from "#veryfront/security/project-locality.ts";
import { ReloadNotifier } from "../reload-notifier.ts";
import { broadcastUpdate } from "../handlers/preview/hmr-message-router.ts";
import { HMRHandler } from "../handlers/preview/hmr.handler.ts";
import type { DevServerHandler, DevServerOptions } from "./types.ts";
import { RequestHandler } from "./request-handler.ts";
import { setupMiddleware } from "./middleware.ts";
import { RouteDiscovery } from "./route-discovery.ts";
import { FileWatchSetup } from "./file-watch-setup.ts";
import {
  enableSSRClientOnlyFetching,
  enableSSRFetchInterception,
  setSSRServerPort,
} from "#veryfront/rendering/ssr-globals.ts";
import { getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { isTruthyEnvValue } from "#veryfront/utils/constants/env.ts";
import { initializeDistributedCaches } from "#veryfront/cache/distributed-cache-init.ts";
import { defaultDistributedCacheInitializers } from "#veryfront/server/distributed-cache-initializers.ts";
import {
  recordHandlerRequestPeer,
  runRequestInterceptor,
} from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { isPersistentLocalCacheEnabled } from "#veryfront/cache/backend.ts";
import { clearTranspileCache, discoverAll } from "#veryfront/discovery";
import type { DiscoveryConfig } from "#veryfront/discovery";
import { resolveDevAgentDirs } from "#veryfront/discovery/project-discovery-config.ts";
import { runWithDevServerCacheDir } from "./cache-context.ts";
import {
  sealIngressCredentials,
  sealInterceptedRequest,
} from "#veryfront/security/http/ingress-credentials.ts";

const rscLog = logger.component("rsc");
const fsAdapterLog = logger.component("fs-adapter");
const devServerLog = logger.component("dev-server");
const devLog = logger.component("dev");
const hmrLog = logger.component("hmr");

/** No project, credentials or redirect URLs cross this boundary. */
async function handleIntegrationConnect(
  req: Request,
  options: DevServerOptions,
): Promise<Response> {
  if (
    req.method !== "POST" || !isTrustedLocalControlRequest(req) ||
    req.headers.get("origin") !== new URL(req.url).origin
  ) return createLocalControlAccessDeniedResponse(req);

  const reply = (status: number) =>
    new Response(null, { status, headers: { "Cache-Control": "no-store" } });
  const integration = req.headers.get("x-veryfront-integration");
  const scope = req.headers.get("x-veryfront-scope");
  if (
    !integration || integration.length > MAX_INTEGRATION_NAME_LENGTH ||
    !/^[a-z0-9][a-z0-9_-]*$/.test(integration) ||
    (scope !== "user" && scope !== "project")
  ) return reply(400);
  if (!options.onIntegrationConnect) return reply(404);

  try {
    const signal = options.signal ? AbortSignal.any([req.signal, options.signal]) : req.signal;
    const confirmed = await options.onIntegrationConnect(integration, scope, signal);
    return reply(confirmed ? 204 : 409);
  } catch {
    // The host error may contain private handoff information.
    return reply(409);
  }
}

function normalizeSlug(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

/**
 * Run one teardown callback, isolating a throw so it cannot strand the teardown
 * steps that follow it. Callers must clear the handle before calling this.
 */
function release(callback: (() => void) | undefined, label: string): void {
  if (!callback) return;
  try {
    callback();
  } catch (error) {
    devServerLog.debug(`${label} cleanup error (non-critical)`, error);
  }
}

function deriveProjectSlug(projectDir: string): string {
  const dirName = basename(projectDir);
  const slug = dirName
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return slug || "local-project";
}

/** Implement dev server. */
export class DevServer {
  private router: ApiRouteMatcher;
  private componentRegistry!: ComponentRegistry;
  private fileWatchSetup?: FileWatchSetup;
  private pipeline: MiddlewarePipeline;
  private adapter!: RuntimeAdapter;
  private server?: Server;
  private appConfig: VeryfrontConfig | undefined;
  private _nodeWebSocketServerProvider?: Readonly<NodeWebSocketServerProvider> | null;
  private requestHandler?: RequestHandler;
  private _handler?: DevServerHandler;
  readonly ready: Promise<void>;
  private _resolveReady!: () => void;
  private _isReady = false;
  private reloadUnsubscribe?: () => void;
  private invalidateUnsubscribe?: () => void;
  private releaseExternalBroadcastSource?: () => void;

  constructor(private options: DevServerOptions) {
    this.ready = new Promise<void>((resolve) => {
      this._resolveReady = resolve;
    });
    this.router = new ApiRouteMatcher();
    this.pipeline = new MiddlewarePipeline();
  }

  private isDebug(): boolean {
    return isTruthyEnvValue(getHostEnv("VERYFRONT_DEBUG"));
  }

  private async logRSCStatus(): Promise<void> {
    try {
      const { isRSCEnabled } = await import("#veryfront/utils/feature-flags.ts");
      const rsc = isRSCEnabled(this.appConfig);
      const stub = this.adapter.env.get("VERYFRONT_FORCE_FLIGHT_STUB") === "1" ? " (stub)" : "";
      rscLog.debug(`${rsc ? "enabled" : "disabled"}${rsc ? stub : ""}`);
    } catch (_) {
      /* expected: optional feature detection for RSC */
    }
  }

  async start(): Promise<void> {
    await runWithDevServerCacheDir(this.options.projectDir, async () => {
      try {
        await this.startAndBind();
      } catch (error) {
        // File watchers and the ReloadNotifier subscriptions are registered
        // before the port is bound, but callers only ever receive the instance
        // *after* start() resolves — startDevServer() awaits start() and returns
        // the server, so a rejection drops the half-built instance with no handle
        // and nobody left to call stop(). Release here or those registrations
        // outlive the process. stop() is null-safe at every step, so it tears
        // down however far start() got, and stays the single teardown path.
        //
        // A cleanup failure must never mask the real reason start() failed —
        // "port already in use" is what the developer needs to see.
        await this.stop().catch((cleanupError: unknown) => {
          devServerLog.debug("Cleanup after failed start errored (non-critical)", cleanupError);
        });
        throw error;
      }
    });
  }

  private async startAndBind(): Promise<void> {
    const baseAdapter = await runtime.get();
    logger.debug(`Using ${baseAdapter.name} runtime adapter`);

    const bootstrap = await bootstrapDev(this.options.projectDir, baseAdapter);
    this.adapter = bootstrap.adapter;
    this.appConfig = bootstrap.config;
    this._nodeWebSocketServerProvider = bootstrap.nodeWebSocketServerProvider;
    if (
      bootstrap.config.fs?.veryfront?.proxyMode !== true &&
      !isSharedProjectRuntime({ adapter: bootstrap.adapter })
    ) recordServedProjects("one");

    // Merge CLI enableHMR flag into config to ensure HMR scripts are disabled when --no-hmr is passed
    if (this.appConfig && this.options.enableHMR === false) {
      this.appConfig = {
        ...this.appConfig,
        dev: {
          ...this.appConfig.dev,
          hmr: false,
        },
      };
    }

    this.options.onConfigResolved?.(this.appConfig);

    if (bootstrap.usingFSAdapter) {
      fsAdapterLog.debug(`Using ${bootstrap.fsAdapterType} backend`);
    }

    logger.debug("Starting dev server", {
      port: this.options.port,
      bindAddress: this.options.bindAddress ?? LOCALHOST.IPV4,
      projectDir: this.options.projectDir,
      hmr: this.options.enableHMR,
      fastRefresh: this.options.enableFastRefresh,
    });

    // Set VERYFRONT_DEV_PORT for ESM module loader HTTP fallback
    // This ensures the correct port is used when fetching modules via localhost
    setEnv("VERYFRONT_DEV_PORT", String(this.options.port));

    // Enable SSR fetch interception for local development
    // This rewrites fetch URLs from project domains to localhost
    setSSRServerPort(this.options.port);
    enableSSRFetchInterception();
    // Enable client-only fetching: API fetches don't complete during SSR,
    // causing React Query to suspend and render fallbacks instead of data.
    // This prevents hydration mismatches between SSR and client.
    enableSSRClientOnlyFetching();

    await this.logRSCStatus();

    // Initialize the on-disk cache so compiled modules survive a restart.
    if (isPersistentLocalCacheEnabled()) {
      void initializeDistributedCaches(defaultDistributedCacheInitializers).catch(
        (error: unknown) => {
          // Warn (not debug): the cache was explicitly configured, so a failure likely
          // indicates a misconfiguration (wrong Redis host/password). Developers need
          // to see this — a debug log is too easy to miss.
          logger.warn(
            "[DevServer] Cache initialization failed, falling back to the in-memory cache. Restarts will be cold. Ensure the project cache directory is writable, and check your distributed-cache configuration if you set one.",
            { error },
          );
        },
      );
    }

    // Auto-discover runtime primitives (tools, agents, workflows, prompts, resources)
    await this.runPrimitiveDiscovery();

    if (this.options.enableHMR) {
      await this.setupFileWatchers();

      // Subscribe to immediate invalidation for cache clearing (fires immediately)
      this.invalidateUnsubscribe = ReloadNotifier.subscribeInvalidate(() => {
        devServerLog.debug("INVALIDATE callback triggered - clearing runtime handler");
        this.requestHandler?.invalidateRuntimeHandler();
      });

      // Subscribe to debounced reload for broadcasting updates to connected HMR clients.
      // This subscription must be eagerly registered here rather than lazily inside
      // HMRHandler.initialize(), because HMRHandler.initialize() only runs when the
      // first /_ws WebSocket request arrives. If that connection fails or hasn't
      // happened yet, file changes are silently lost.
      this.releaseExternalBroadcastSource = HMRHandler.registerExternalBroadcastSource();
      this.reloadUnsubscribe = ReloadNotifier.subscribe((changedPaths, project) => {
        hmrLog.debug("RELOAD callback triggered - broadcasting to HMR clients", {
          changedPaths,
          projectSlug: project?.projectSlug,
        });
        // Broadcast without projectSlug filter so that connectHMR() clients
        // (which are registered without a projectSlug) also receive updates.
        broadcastUpdate(changedPaths);
      });

      hmrLog.debug("ReloadNotifier subscriptions registered (invalidate + reload broadcast)");
    }

    const moduleServerUrl = buildLocalhostUrl(this.options.port);
    const vendorBundleHash = "dev-vendor-bundle";

    this.componentRegistry = new ComponentRegistry({
      projectDir: this.options.projectDir,
      adapter: this.adapter,
      moduleServerUrl,
      vendorBundleHash,
    });

    const routeDiscovery = new RouteDiscovery(
      this.options.projectDir,
      this.adapter,
      this.router,
      this.appConfig,
    );

    const isProxyMode = this.appConfig?.fs?.veryfront?.proxyMode === true;
    if (isProxyMode) {
      devServerLog.debug("Skipping component/route discovery in proxy mode");
    } else {
      await Promise.all([this.componentRegistry.discover(), routeDiscovery.discoverRoutes()]);
    }

    const defaultProjectSlug = await this.resolveDefaultProjectSlug(isProxyMode);
    const localProjects = this.buildLocalProjects(defaultProjectSlug);

    const requestHandler = new RequestHandler(
      this.options.projectDir,
      this.adapter,
      () => this._isReady,
      this.appConfig,
      defaultProjectSlug,
      this.options.defaultProjectId,
      localProjects,
    );
    this.requestHandler = requestHandler;

    await setupMiddleware(
      this.pipeline,
      this.appConfig!,
      (req) => requestHandler.handleRequest(req),
    );

    // NOTE: WebSocket upgrade requests MUST NOT be intercepted because the interceptor
    // creates a new Request object, which breaks Deno.upgradeWebSocket() - it needs
    // the original request to maintain the connection.
    const baseHandler = (req: Request) => this.pipeline.execute(req, this.adapter.env.toObject());
    const interceptor = this.options.requestInterceptor;
    const interceptedHandler = interceptor
      ? async (req: Request) => {
        const isWebSocketUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
        if (isWebSocketUpgrade) return baseHandler(req);

        const interceptedReq = sealInterceptedRequest(
          req,
          await runRequestInterceptor(req, interceptor),
        );
        return baseHandler(interceptedReq);
      }
      : baseHandler;
    const handler = async (req: Request, nativeContext?: unknown) => {
      recordHandlerRequestPeer(req, nativeContext);
      // Before middleware and the interceptor read any header: run credentials
      // must be out of the headers project code could reach.
      const sealed = sealIngressCredentials(req);
      if (new URL(sealed.url).pathname === "/_veryfront/integration-connect") {
        return await handleIntegrationConnect(sealed, this.options);
      }
      return await runWithDevServerCacheDir(
        this.options.projectDir,
        () => interceptedHandler(sealed),
      );
    };

    this._handler = handler;

    if (this.options.handlerOnly) {
      this._isReady = true;
      this._resolveReady();
      return;
    }

    this.server = await this.adapter.serve(handler, {
      port: this.options.port,
      hostname: this.options.bindAddress ?? LOCALHOST.IPV4,
      signal: this.options.signal,
      nodeWebSocketServerProvider: this._nodeWebSocketServerProvider ?? null,
      onListen: ({ port }: { hostname: string; port: number }) => {
        const url = buildLocalhostUrl(port);
        logger.debug(`Dev server running at ${url}`);

        try {
          // _isReady must be set inside onListen — the server is only truly ready
          // to accept connections once this callback fires. Setting it after
          // adapter.serve() returns races with onListen on Deno (where serve is
          // non-blocking) and would mark the server ready before it can accept.
          this._isReady = true;
          this._resolveReady();
        } catch (error) {
          devLog.debug("mark ready failed", error);
        }
      },
    });
  }

  /**
   * Return the request handler for use with external HTTP servers.
   * Pass the native Deno, Node, or Bun request context as the second argument
   * so local-control routes can verify the transport peer.
   */
  get handler(): DevServerHandler {
    if (!this._handler) {
      throw INITIALIZATION_ERROR.create({ detail: "DevServer not started. Call start() first." });
    }
    return this._handler;
  }

  /** Extension-provided Node WebSocket implementation captured with this bootstrap generation. */
  get nodeWebSocketServerProvider(): Readonly<NodeWebSocketServerProvider> | null | undefined {
    return this._nodeWebSocketServerProvider;
  }

  private buildDiscoveryConfig(): DiscoveryConfig {
    const discoveryConfig = this.appConfig?.ai;
    const skillDiscoveryEnabled = discoveryConfig?.skills?.discovery?.enabled ?? true;
    return {
      baseDir: this.options.projectDir,
      toolDirs: discoveryConfig?.tools?.discovery?.paths ?? ["tools"],
      agentDirs: resolveDevAgentDirs(this.appConfig),
      skillDirs: skillDiscoveryEnabled
        ? (discoveryConfig?.skills?.discovery?.paths ?? ["skills"])
        : [],
      resourceDirs: ["resources"],
      promptDirs: ["prompts"],
      workflowDirs: ["workflows"],
      fsAdapter: this.adapter.fs,
      verbose: this.isDebug(),
      allowHostProjectCodeExecution: true,
    };
  }

  private async runPrimitiveDiscovery(): Promise<void> {
    try {
      const config = this.buildDiscoveryConfig();
      const result = await discoverAll(config);
      const total = result.tools.size + result.agents.size + result.skills.size +
        result.workflows.size + result.prompts.size +
        result.resources.size;
      if (total > 0) {
        logger.debug(
          `[Discovery] Registered ${result.tools.size} tools, ${result.agents.size} agents, ` +
            `${result.skills.size} skills, ${result.workflows.size} workflows, ` +
            `${result.prompts.size} prompts, ${result.resources.size} resources`,
        );
      }
    } catch (error) {
      devServerLog.debug("Primitive discovery skipped:", error);
    }
  }

  private async resolveDefaultProjectSlug(isProxyMode: boolean): Promise<string | undefined> {
    const explicitSlug = normalizeSlug(this.options.defaultProjectSlug);
    if (explicitSlug) return explicitSlug;

    const configuredSlug = normalizeSlug(this.appConfig?.fs?.veryfront?.projectSlug);
    if (configuredSlug) return configuredSlug;

    const defaultProjectId = normalizeSlug(this.options.defaultProjectId);
    if (defaultProjectId) return defaultProjectId;

    if (isProxyMode) return undefined;

    // Check if this is a multi-project directory (has projects/ but no direct project files)
    if (await this.isMultiProjectDirectory()) {
      return undefined;
    }

    return deriveProjectSlug(this.options.projectDir);
  }

  private async isMultiProjectDirectory(): Promise<boolean> {
    const projectDir = this.options.projectDir;
    const fs = this.adapter.fs;

    // First check: no direct project files (app/, pages/, or config)
    const [hasApp, hasPages, hasConfigTs, hasConfigJs, hasConfigMjs] = await Promise.all([
      fs.exists(`${projectDir}/app`),
      fs.exists(`${projectDir}/pages`),
      fs.exists(`${projectDir}/veryfront.config.ts`),
      fs.exists(`${projectDir}/veryfront.config.js`),
      fs.exists(`${projectDir}/veryfront.config.mjs`),
    ]);

    // If we have direct project files, this is a single project
    if (hasApp || hasPages || hasConfigTs || hasConfigJs || hasConfigMjs) return false;

    // Second check: has at least one standard project directory with subdirectories
    const standardDirs = ["data/projects", "projects", "examples"];
    for (const dir of standardDirs) {
      const fullPath = `${projectDir}/${dir}`;
      if (await this.hasProjectSubdirectories(fullPath)) {
        return true;
      }
    }

    return false;
  }

  private async hasProjectSubdirectories(dirPath: string): Promise<boolean> {
    try {
      const fs = this.adapter.fs;
      const stat = await fs.stat(dirPath);
      if (!stat.isDirectory) return false;

      // Check if directory has at least one subdirectory (potential project)
      for await (const entry of fs.readDir(dirPath)) {
        if (entry.isDirectory && !entry.name.startsWith(".")) {
          return true;
        }
      }
      return false;
    } catch (_) {
      /* expected: directory may not exist */
      return false;
    }
  }

  private buildLocalProjects(
    defaultProjectSlug: string | undefined,
  ): Record<string, string> | undefined {
    const slugs = new Set<string>();

    if (defaultProjectSlug) slugs.add(defaultProjectSlug);

    const explicitSlug = normalizeSlug(this.options.defaultProjectSlug);
    if (explicitSlug) slugs.add(explicitSlug);

    const configuredSlug = normalizeSlug(this.appConfig?.fs?.veryfront?.projectSlug);
    if (configuredSlug) slugs.add(configuredSlug);

    const defaultProjectId = normalizeSlug(this.options.defaultProjectId);
    if (defaultProjectId) slugs.add(defaultProjectId);

    if (slugs.size === 0) return undefined;

    return Object.fromEntries(
      Array.from(slugs, (slug) => [slug, this.options.projectDir]),
    );
  }

  async rediscoverPrimitives(): Promise<void> {
    try {
      clearTranspileCache();
      const config = this.buildDiscoveryConfig();
      const result = await discoverAll(config);
      logger.debug(
        `[HMR] Re-discovered: ${result.tools.size} tools, ${result.agents.size} agents, ` +
          `${result.skills.size} skills, ${result.workflows.size} workflows, ` +
          `${result.prompts.size} prompts, ${result.resources.size} resources`,
      );
    } catch (error) {
      hmrLog.warn("Primitive re-discovery failed:", error);
    }
  }

  private async setupFileWatchers(): Promise<void> {
    const isProxyMode = this.appConfig?.fs?.veryfront?.proxyMode === true;
    if (isProxyMode) {
      devServerLog.debug("Skipping file watchers in proxy mode");
      return;
    }

    const routeDiscovery = new RouteDiscovery(
      this.options.projectDir,
      this.adapter,
      this.router,
      this.appConfig,
    );

    const debounceMs = this.options.fileWatcherDebounceMs ?? 100;
    const discoveryConfig = this.appConfig?.ai;
    const skillDiscoveryEnabled = discoveryConfig?.skills?.discovery?.enabled ?? true;
    const primitiveDirNames = [
      ...(discoveryConfig?.tools?.discovery?.paths ?? ["tools"]),
      ...(discoveryConfig?.agents?.discovery?.paths ?? ["agents"]),
      ...(skillDiscoveryEnabled ? (discoveryConfig?.skills?.discovery?.paths ?? ["skills"]) : []),
      "resources",
      "prompts",
      "workflows",
    ];
    this.fileWatchSetup = new FileWatchSetup(
      this.options.projectDir,
      this.adapter,
      routeDiscovery,
      debounceMs,
      () => this.requestHandler?.invalidateRuntimeHandler(),
      () => this.rediscoverPrimitives(),
      primitiveDirNames,
    );

    await this.fileWatchSetup.setup();
  }

  getFileWatcherMetrics(): ReturnType<FileWatchSetup["getMetrics"]> | null {
    return this.fileWatchSetup?.getMetrics() ?? null;
  }

  async stop(): Promise<void> {
    logger.debug("Shutting down dev server");

    // Every handle is cleared *before* anything is invoked, so stop() is safe to
    // call twice even if a release throws — a failed start() already tore itself
    // down, and a caller holding the instance may still call stop(). Releasing
    // the broadcast source twice is not harmless: it decrements a process-wide
    // counter, which would suppress HMR broadcasts for an unrelated dev server
    // in the same process.
    const reloadUnsubscribe = this.reloadUnsubscribe;
    const invalidateUnsubscribe = this.invalidateUnsubscribe;
    const releaseExternalBroadcastSource = this.releaseExternalBroadcastSource;
    this.reloadUnsubscribe = undefined;
    this.invalidateUnsubscribe = undefined;
    this.releaseExternalBroadcastSource = undefined;

    release(reloadUnsubscribe, "ReloadNotifier reload subscription");
    release(invalidateUnsubscribe, "ReloadNotifier invalidate subscription");
    release(releaseExternalBroadcastSource, "HMR external broadcast source");

    if (this.fileWatchSetup) {
      const metrics = this.fileWatchSetup.getMetrics();
      if (metrics) {
        hmrLog.debug("Final performance metrics", metrics);
      }
      this.fileWatchSetup.cleanup();
    }

    if (this.server) {
      try {
        await this.server.stop();
      } catch (error) {
        logger.warn("Error stopping server:", error);
      }
    }

    try {
      await this.pipeline.teardown();
    } catch (error) {
      devServerLog.debug("Pipeline teardown error (non-critical)", error);
    }
  }
}
