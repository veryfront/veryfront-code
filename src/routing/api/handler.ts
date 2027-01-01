import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { serverLogger } from "#veryfront/utils";
import { join } from "#veryfront/compat/path/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { getConfig } from "#veryfront/config";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import {
  createError,
  createErrorResponse,
  createErrorResponseFromDefinition,
  PROJECT_EXECUTION_UNAVAILABLE,
  toError,
} from "#veryfront/errors";
import { badGateway, internalServerError, notFound } from "#veryfront/http/responses";
import type { CORSConfig } from "#veryfront/security";
import { applyCORSHeaders, DEFAULT_CORS_METHODS, handleCORSPreflight } from "#veryfront/security";
import { type APIContext } from "./context-builder.ts";
import { ApiRouteMatcher, type RouteMatch } from "./api-route-matcher.ts";
import type { APIRoute } from "./module-loader/types.ts";
import {
  loadHandlerModule,
  PreparedHandlerSizeError,
  prepareHandlerModule,
} from "./module-loader/loader.ts";
import { ProjectBuildLimitError } from "./module-loader/source-analysis-pool.ts";
import {
  resolveStaticRouteMethods as resolveStaticRouteMethodsFromSource,
  resolveStaticRouteOptionsCapability,
  type StaticRouteOptionsCapability,
} from "./module-loader/source-capability-analyzer.ts";
import { discoverAppRoutes, discoverPagesRoutes } from "./route-discovery.ts";
import {
  agentsAlreadyRegistered,
  createAPIRouteErrorResponse,
  executeAppRoute,
  executePagesRoute,
  executePreparedAppRoute,
  executePreparedPagesRoute,
  type ExecuteRouteOptions,
  type PrepareAgentHandoff,
  resolvePreparedRouteMethods,
} from "./route-executor.ts";
import { normalizeRouteMethod, resolveExecutableRouteMethods } from "./route-methods.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { withResponseBodyScope } from "#veryfront/utils/response-body-scope.ts";
import type { HandlerContext } from "#veryfront/types";
import type {
  PreparedWorkerModule,
  WorkerHostServices,
} from "#veryfront/security/sandbox/worker-types.ts";
import {
  evictWorkerScopeIfPresent,
  isHostRealmApiExecution,
  isWorkerIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import {
  isIsolatedApiPreparationSupported,
  ISOLATED_API_PREPARATION_UNSUPPORTED_REASON,
} from "#veryfront/security/sandbox/isolation-capability.ts";
import {
  createApplicationRequest,
  getApplicationPreflightHeaders,
} from "#veryfront/security/http/application-request.ts";
import { isHostProjectCodeExecutionAllowed } from "#veryfront/security/project-locality.ts";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import { createApplicationAuthRequestHandler } from "#veryfront/security/application-auth/application-auth-runtime.ts";
import { AuthHandler } from "#veryfront/security/http/auth.ts";
import {
  applyCORSPreflightHeaders,
  isPreflightRequest,
} from "#veryfront/security/http/cors/preflight.ts";

/** Max entries in the loaded-handler LRU cache */
const HANDLER_CACHE_MAX_ENTRIES = 256;

export type { APIContext, APIRoute };

/** Longest sanitised load error a response body carries. */
const MAX_LOAD_ERROR_LENGTH = 300;

/**
 * Roots that only ever identify the machine running the server: home
 * directories and the temp directories bundling writes to.
 */
const MACHINE_PATH_PATTERN =
  /(?:file:\/\/)?\/(?:private\/)?(?:Users|home|root|var\/folders|var\/tmp|tmp)\/\S*/g;

/**
 * Reduce a module load error to something safe to put in a response body.
 *
 * The message is worth returning, since it usually names a syntax or import
 * error the developer can act on. The rest of it is not: a raw load error
 * carries the temp directory the bundle was written to, absolute paths into the
 * framework install, and a full stack trace. A path inside the project survives
 * as a project-relative one, because that is the part that identifies the file
 * to fix.
 */
export function sanitizeLoadErrorForResponse(message: string, projectDir?: string): string {
  // A stack trace is never the actionable part.
  let text = (message.split("\n")[0] ?? "").trim();

  if (projectDir) {
    const root = projectDir.replace(/(?<!\/)\/+$/, "");
    text = text.replaceAll(`file://${root}/`, "").replaceAll(`${root}/`, "");
  }

  text = text.replace(MACHINE_PATH_PATTERN, "<PATH>");

  return text.length > MAX_LOAD_ERROR_LENGTH ? `${text.slice(0, MAX_LOAD_ERROR_LENGTH)}...` : text;
}

/**
 * Injection interface for testing APIRouteHandler dependencies
 */
interface APIRouteHandlerDeps {
  loadHandlerModule?: typeof loadHandlerModule;
  prepareHandlerModule?: typeof prepareHandlerModule;
  resolvePreparedRouteMethods?: typeof resolvePreparedRouteMethods;
  discoverPagesRoutes?: typeof discoverPagesRoutes;
  discoverAppRoutes?: typeof discoverAppRoutes;
  getConfig?: typeof getConfig;
}

let injectedDeps: APIRouteHandlerDeps | null = null;

/**
 * Inject dependencies for testing. Pass null to reset to defaults.
 */
export function __injectDepsForTests(deps: APIRouteHandlerDeps | null): void {
  injectedDeps = deps;
}

function getDeps(): Required<APIRouteHandlerDeps> {
  return {
    loadHandlerModule: injectedDeps?.loadHandlerModule ?? loadHandlerModule,
    prepareHandlerModule: injectedDeps?.prepareHandlerModule ?? prepareHandlerModule,
    resolvePreparedRouteMethods: injectedDeps?.resolvePreparedRouteMethods ??
      resolvePreparedRouteMethods,
    discoverPagesRoutes: injectedDeps?.discoverPagesRoutes ?? discoverPagesRoutes,
    discoverAppRoutes: injectedDeps?.discoverAppRoutes ?? discoverAppRoutes,
    getConfig: injectedDeps?.getConfig ?? getConfig,
  };
}

/** Structured response shape for API route helpers. */
export interface APIResponse {
  body?: unknown;
  status?: number;
  headers?: HeadersInit;
}

export interface APIRouteHandleOptions {
  beforeOptionsDispatch?: () => Promise<void>;
  /**
   * Registers the project's agents for a route of a runner process that hands
   * its request to one. Without it such a route is refused.
   */
  prepareAgentHandoff?: PrepareAgentHandoff;
  mcpDiscoveryService?: WorkerHostServices[string];
}

export type OptionsMiddlewareAdmission =
  | "not-applicable"
  | "continue"
  | "bypass-middleware";

/**
 * Request-scoped auth handoff consumed by handle(). The runtime creates a fresh
 * HandlerContext for every attempt, and the weak key makes an abandoned prepare
 * harmless; handle() deletes the entry as soon as it consumes it.
 */
const preparedOptionsAdmissions = new WeakMap<HandlerContext, Response | null>();

/** Function signature for API route handlers. */
export type APIHandler = (ctx: APIContext) => Promise<Response> | Response;

/**
 * Outcome of one load attempt. The failure travels with the attempt that
 * produced it, so a later route can never report an earlier route's error.
 */
interface LoadAttempt {
  route: LoadedRoute | null;
  errorMessage: string | null;
  /** The project's build limits refused or stopped the build. */
  limitError?: ProjectBuildLimitError;
  sizeError?: PreparedHandlerSizeError;
}

/**
 * The project identity the worker pool counts this request against. A hosted
 * runtime serves many projects from one base directory, so the directory
 * cannot tell them apart; the host-resolved project id can. It matches the
 * key page data and render workers use, so a project has one budget. A slug
 * is namespaced so it can never equal another project's id.
 */
function workerProjectKey(ctx: HandlerContext | undefined): string | undefined {
  if (ctx?.projectId) return ctx.projectId;
  return ctx?.projectSlug ? `slug:${ctx.projectSlug}` : undefined;
}

/** Construction options for {@link APIRouteHandler}. */
export interface APIRouteHandlerOptions {
  /**
   * Host-owned worker scope shared by every handler created for one project
   * context. The handler neither rotates nor evicts a shared scope; its
   * workers retire on the pool's own limits (idle timeout, memory, capacity).
   */
  sharedWorkerScope?: string;
}

type LoadedRoute =
  | { readonly kind: "host"; readonly handler: APIRoute }
  | { readonly kind: "isolated"; readonly module: PreparedWorkerModule };

export class APIRouteHandler {
  private router = new ApiRouteMatcher();
  private routeCache = new LRUCache<string, LoadedRoute>({ maxEntries: HANDLER_CACHE_MAX_ENTRIES });
  /** One load per route at a time: concurrent requests share the build. */
  private inflightLoads = new Map<string, Promise<LoadAttempt>>();
  /** Bumped by clearCache, so a load started before it cannot repopulate the cache. */
  private cacheGeneration = 0;
  private readonly applicationAuth = createApplicationAuthRequestHandler();
  private readonly httpAuth = new AuthHandler();
  /**
   * Worker scope of this handler's isolated routes. By default each handler
   * owns a fresh scope and retires its workers when it is cleared or
   * destroyed. A caller that serves a project through more than one handler
   * supplies the project's shared scope instead, so every handler of the
   * project reuses its warm worker.
   */
  private executionScopeId: string;
  private readonly ownsExecutionScope: boolean;
  private activeRequests = 0;
  private destroyRequested = false;
  private destroyed = false;

  private adapter: RuntimeAdapter | null;
  private adapterPromise: Promise<RuntimeAdapter> | null = null;

  private corsConfig: boolean | CORSConfig | null = null;
  private corsConfigLoaded = false;
  private corsConfigPromise: Promise<void> | null = null;

  private config: Awaited<ReturnType<typeof getConfig>> | null = null;
  private configPromise: Promise<void> | null = null;

  constructor(
    private projectDir: string,
    adapter?: RuntimeAdapter,
    config?: Awaited<ReturnType<typeof getConfig>>,
    options: APIRouteHandlerOptions = {},
  ) {
    this.ownsExecutionScope = options.sharedWorkerScope === undefined;
    this.executionScopeId = options.sharedWorkerScope ?? crypto.randomUUID();
    this.adapter = adapter ?? null;
    this.adapterPromise = adapter ? Promise.resolve(adapter) : null;
    this.config = config ?? null;
    if (config !== undefined) {
      this.corsConfig = config.security?.cors ?? null;
      this.corsConfigLoaded = true;
    }
  }

  initialize(): Promise<void> {
    return withSpan(
      "api.initialize",
      async () => {
        const adapter = await this.ensureAdapter();
        await this.ensureConfig(adapter);

        logger.debug("Initializing route handler", { projectDir: this.projectDir });

        const pagesDir = this.config?.directories?.pages ?? "pages";
        const apiDir = join(this.projectDir, pagesDir, "api");
        const apiDirExists = await routeDirectoryExists(adapter, apiDir);

        logger.debug("Checking API directory", { apiDir, exists: apiDirExists });

        if (apiDirExists) {
          const deps = getDeps();
          await readRouteSource(() =>
            deps.discoverPagesRoutes(this.router, apiDir, "/api", adapter)
          );
          const discoveredRoutes = this.router.listRoutes();
          logger.debug("Discovered Pages API routes", {
            count: discoveredRoutes.length,
            routes: discoveredRoutes.map((r) => ({ pattern: r.pattern, page: r.page })),
          });
        }

        const appDirName = this.config?.directories?.app ?? "app";
        const appDir = join(this.projectDir, appDirName);
        const appDirExists = await routeDirectoryExists(adapter, appDir);

        logger.debug("Checking App directory", { appDir, exists: appDirExists });

        if (appDirExists) {
          const deps = getDeps();
          await readRouteSource(() => deps.discoverAppRoutes(this.router, appDir, "", adapter));
          const allRoutes = this.router.listRoutes();
          logger.debug("All discovered routes after App Router", {
            count: allRoutes.length,
            routes: allRoutes.map((r) => ({ pattern: r.pattern, page: r.page })),
          });
        }

        await this.ensureCorsConfig(adapter);
        logger.debug("Route handler initialized");
      },
      { "api.projectDir": this.projectDir },
    );
  }

  async prepareFrameworkOwnedPreflight(
    request: Request,
    ctx?: HandlerContext,
  ): Promise<{ frameworkOwned: boolean; response?: Response }> {
    if (request.method.toUpperCase() !== "OPTIONS") return { frameworkOwned: false };
    const isBrowserPreflight = isPreflightRequest(request);
    if (resolveProjectExecution(ctx, "api-route") === "refuse") {
      // The denied-execution wrapper creates the public fallback response.
      return { frameworkOwned: isBrowserPreflight };
    }

    const { pathname } = new URL(request.url);
    const match = this.router.match(pathname);
    if (!match) {
      if (!isBrowserPreflight) return { frameworkOwned: false };
      return {
        frameworkOwned: true,
        response: await this.automaticPreflight(request, undefined, ctx),
      };
    }

    const adapter = await this.ensureAdapter();
    let source: string;
    try {
      source = await adapter.fs.readFile(match.route.page);
    } catch {
      return { frameworkOwned: false };
    }

    if (await resolveStaticRouteOptionsCapability(source) !== "absent") {
      return { frameworkOwned: false };
    }

    const response = isBrowserPreflight
      ? await this.automaticPreflight(
        request,
        await resolveStaticRouteMethodsFromSource(
          source,
          this.requestedPreflightMethod(request),
        ),
        ctx,
      )
      : undefined;
    return { frameworkOwned: true, ...(response ? { response } : {}) };
  }

  /**
   * Admit a matched OPTIONS route before project middleware runs.
   *
   * This phase inspects route source without importing the route module. It
   * authenticates only a route that may execute OPTIONS. Automatic fallback
   * stays public and bypasses identity-gated project middleware.
   */
  async prepareOptionsMiddlewareAdmission(
    request: Request,
    ctx: HandlerContext,
  ): Promise<OptionsMiddlewareAdmission> {
    if (request.method.toUpperCase() !== "OPTIONS") return "not-applicable";

    const pathname = new URL(request.url).pathname;
    const match = this.router.match(pathname);
    if (!match) return "not-applicable";

    const adapter = await this.ensureAdapter();
    await this.ensureCorsConfig(adapter);
    if (await this.resolveStaticOptionsCapability(match.route.page, adapter) === "absent") {
      return "bypass-middleware";
    }

    const authResponse = await this.authenticateOptionsRoute(request, ctx);
    preparedOptionsAdmissions.set(ctx, authResponse);
    if (authResponse) return "bypass-middleware";

    return "continue";
  }

  handle(
    request: Request,
    ctx?: HandlerContext,
    options: APIRouteHandleOptions = {},
  ): Promise<Response | null> {
    const { pathname } = new URL(request.url);
    this.activeRequests++;

    // The request stays active while a response body it returned streams.
    return withResponseBodyScope(
      () => this.handleRequest(request, pathname, ctx, options),
      () => this.completeRequest(),
    );
  }

  private handleRequest(
    request: Request,
    pathname: string,
    ctx: HandlerContext | undefined,
    options: APIRouteHandleOptions,
  ): Promise<Response | null> {
    return withSpan(
      "api.handle",
      async () => {
        const adapter = await this.ensureAdapter();

        logger.debug("Handling request", {
          pathname,
          method: request.method,
          registeredRouteCount: this.router.listRoutes().length,
        });

        await this.ensureCorsConfig(adapter);

        const method = request.method.toUpperCase();
        const isApiPath = pathname === "/api" || pathname.startsWith("/api/");
        const execution = resolveProjectExecution(ctx, "api-route");
        if (
          method === "OPTIONS" &&
          isApiPath &&
          execution === "refuse"
        ) {
          return this.automaticPreflight(request, undefined, ctx);
        }

        const match = this.router.match(pathname);
        if (!match) {
          logger.debug("No route match", {
            pathname,
            isApiPath,
            availableRoutes: this.router.listRoutes().map((r) => r.pattern),
          });

          if (method === "OPTIONS" && isApiPath) {
            return this.automaticPreflight(request, undefined, ctx);
          }
          if (isApiPath) return notFound();
          return null;
        }

        logger.debug("Route matched", {
          pathname,
          pattern: match.route.pattern,
          page: match.route.page,
          params: match.params,
        });

        if (method === "OPTIONS") {
          const hasPreparedAdmission = ctx ? preparedOptionsAdmissions.has(ctx) : false;
          const preparedAuthResponse = ctx && hasPreparedAdmission
            ? preparedOptionsAdmissions.get(ctx) ?? null
            : null;
          if (ctx && hasPreparedAdmission) preparedOptionsAdmissions.delete(ctx);
          if (
            !isPreflightRequest(request) &&
            await this.resolveStaticOptionsCapability(match.route.page, adapter) === "absent"
          ) {
            return this.automaticPreflight(request, undefined, ctx);
          }

          const authResponse = hasPreparedAdmission
            ? preparedAuthResponse
            : await this.authenticateOptionsRoute(request, ctx);
          if (authResponse) {
            if (isPreflightRequest(request)) {
              return this.automaticPreflight(
                request,
                await this.resolveStaticRouteMethods(
                  match.route.page,
                  adapter,
                  this.requestedPreflightMethod(request),
                ),
                ctx,
              );
            }
            return await applyCORSHeaders({
              request,
              response: authResponse,
              config: this.corsConfig ?? undefined,
            }) ?? authResponse;
          }
          await options.beforeOptionsDispatch?.();
        }

        const isLocalProject = ctx?.isLocalProject === true;
        const allowHostProjectCodeExecution = isHostProjectCodeExecutionAllowed(ctx);
        if (execution === "refuse") {
          const unavailable = createErrorResponseFromDefinition(
            PROJECT_EXECUTION_UNAVAILABLE,
            {
              detail:
                "Shared runtimes require a dedicated isolated project runtime for API execution",
              instance: pathname,
            },
          );
          unavailable.headers.set("cache-control", "no-store");
          return await applyCORSHeaders({
            request,
            response: unavailable,
            config: this.corsConfig ?? undefined,
          }) ?? unavailable;
        }
        const useHostRealm = isHostRealmApiExecution(allowHostProjectCodeExecution);

        // Only the isolated path is left and this build cannot prepare a module
        // for it, so every continuation dead-ends in loadRoute and is flattened
        // to "Handler not found" below. Name the flag instead. Gated on
        // !useHostRealm so a dedicated-but-ungranted runtime, which skips the
        // shared-runtime 503 above, also gets a typed answer.
        if (!useHostRealm && !isIsolatedApiPreparationSupported()) {
          const isolationRequested = isWorkerIsolationEnabled();
          logger.error("API route unservable under the configured execution posture", {
            pathname,
            reason: ISOLATED_API_PREPARATION_UNSUPPORTED_REASON,
            workerIsolationApi: isolationRequested,
            allowHostProjectCodeExecution,
          });
          const unservable = createErrorResponseFromDefinition(
            PROJECT_EXECUTION_UNAVAILABLE,
            {
              detail: isolationRequested
                ? "WORKER_ISOLATION_API is set but this runtime cannot prepare isolated API route source"
                : "Host project code execution is not granted and this runtime cannot prepare isolated API route source",
              instance: pathname,
            },
          );
          unservable.headers.set("cache-control", "no-store");
          return await applyCORSHeaders({
            request,
            response: unservable,
            config: this.corsConfig ?? undefined,
          }) ?? unservable;
        }

        const { route, errorMessage, limitError, sizeError } = await this.loadRoute(
          match,
          useHostRealm,
        );
        if (sizeError) {
          // A shared load can serve multiple requests. Decide visibility here, using
          // only the registered pattern and the size diagnostic, never raw build errors.
          const detail = `Route ${match.route.pattern}. ${sizeError.message}`;
          logger.error(detail);
          const showDetail = isLocalProject
            ? ctx?.resolvedEnvironment !== "production"
            : ctx?.resolvedEnvironment === "preview" && ctx.requestContext?.mode !== "production";
          return internalServerError(showDetail ? detail : "Handler not found", {
            headers: { "cache-control": "no-store" },
          });
        }
        if (limitError) {
          logger.warn("API route build refused by its project's build limits", {
            pathname,
            reason: limitError.message,
          });
          const overloaded = createErrorResponse(limitError);
          overloaded.headers.set("cache-control", "no-store");
          overloaded.headers.set("retry-after", "5");
          return await applyCORSHeaders({
            request,
            response: overloaded,
            config: this.corsConfig ?? undefined,
          }) ?? overloaded;
        }
        if (!route) {
          const msg = errorMessage ?? "Handler not found";

          try {
            // The full detail, paths and all, belongs in the log.
            logger.error(`handler module failed to load: ${match.route.page}`, { reason: msg });
          } catch (e) {
            logger.warn("API error log failed", e);
          }

          if (msg.includes("Remote import blocked by allow-list")) return badGateway(msg);

          // The reason the module failed to load is the only useful thing here.
          // Reporting a flat "Handler not found" for what is usually a syntax or
          // import error sends people hunting for a routing problem that does
          // not exist. Local development only, and sanitised: a raw load error
          // carries temp directories, absolute paths and a stack trace, none of
          // which belong in a response body.
          return internalServerError(
            ctx?.isLocalProject
              ? sanitizeLoadErrorForResponse(msg, this.projectDir)
              : "Handler not found",
          );
        }

        // App Router routes are always named route.ts/js/tsx/jsx
        // Pages Router routes have descriptive names like articles.ts
        // Note: Cannot use path-based detection (/app/) as projectDir may be '/app' in production
        const isAppRoute = /\/route\.(ts|js|tsx|jsx)$/.test(match.route.page);

        const isolationOptions: ExecuteRouteOptions = {
          modulePath: match.route.page,
          projectDir: this.projectDir,
          isLocalProject,
          allowHostProjectCodeExecution: useHostRealm,
        };

        let executableOptionsMethods: readonly string[] | undefined;
        if (method === "OPTIONS") {
          try {
            const requestedMethod = this.requestedPreflightMethod(request);
            executableOptionsMethods = route.kind === "isolated"
              ? await this.resolveIsolatedRouteMethods(
                match.route.page,
                route.module,
                requestedMethod,
                workerProjectKey(ctx),
              )
              : resolveExecutableRouteMethods(route.handler, requestedMethod, {
                includeFrameworkOptions: false,
              });
          } catch (error) {
            return createAPIRouteErrorResponse(error, pathname, isLocalProject);
          }

          if (!executableOptionsMethods.includes("OPTIONS")) {
            return this.automaticPreflight(request, executableOptionsMethods, ctx);
          }
        }

        const applicationRequest = createApplicationRequest(request, {
          denyHeaders: ctx?.applicationIdentityHeaderNames,
        });
        const applicationIdentity = ctx?.applicationIdentity ?? null;
        let response: Response;
        if (route.kind === "isolated") {
          const preparedOptions = {
            executionScopeId: this.executionScopeId,
            module: route.module,
            modulePath: match.route.page,
            projectDir: this.projectDir,
            isLocalProject,
            applicationIdentity,
            projectKey: workerProjectKey(ctx),
            prepareAgentHandoff: execution === "host"
              ? agentsAlreadyRegistered
              : options.prepareAgentHandoff,
            mcpDiscoveryService: options.mcpDiscoveryService,
          };
          response = isAppRoute
            ? await executePreparedAppRoute(applicationRequest, match, pathname, preparedOptions)
            : await executePreparedPagesRoute(
              applicationRequest,
              match,
              pathname,
              preparedOptions,
              adapter.fs,
            );
        } else if (isAppRoute) {
          response = await executeAppRoute(
            route.handler,
            applicationRequest,
            match,
            pathname,
            adapter,
            { ...isolationOptions, applicationIdentity },
          );
        } else {
          response = await executePagesRoute(
            route.handler,
            applicationRequest,
            match,
            pathname,
            adapter,
            this.projectDir,
            { ...isolationOptions, applicationIdentity },
          );
        }

        const corsResponse = method === "OPTIONS" &&
            executableOptionsMethods &&
            isPreflightRequest(request)
          ? await this.applyExplicitOptionsPreflightPolicy(
            request,
            response,
            executableOptionsMethods,
            ctx,
          )
          : await applyCORSHeaders({
            request,
            response,
            config: this.corsConfig ?? undefined,
          });

        return corsResponse ?? response;
      },
      { "http.method": request.method, "http.path": pathname },
    );
  }

  private loadRoute(match: RouteMatch, useHostRealm: boolean): Promise<LoadAttempt> {
    const cacheKey = `${useHostRealm ? "host" : "isolated"}:${match.route.page}`;
    const inflight = this.inflightLoads.get(cacheKey);
    if (inflight) return inflight;

    const attempt = this.loadRouteOnce(match, useHostRealm, cacheKey, this.cacheGeneration)
      .finally(() => {
        if (this.inflightLoads.get(cacheKey) === attempt) this.inflightLoads.delete(cacheKey);
      });
    this.inflightLoads.set(cacheKey, attempt);
    return attempt;
  }

  private loadRouteOnce(
    match: RouteMatch,
    useHostRealm: boolean,
    cacheKey: string,
    generation: number,
  ): Promise<LoadAttempt> {
    const modulePath = match.route.page;

    return withSpan(
      "api.loadRoute",
      async () => {
        const adapter = await this.ensureAdapter();
        await this.ensureConfig(adapter);

        const cached = this.routeCache.get(cacheKey);
        if (cached) return { route: cached, errorMessage: null };

        try {
          const deps = getDeps();
          if (!useHostRealm) {
            const module = await deps.prepareHandlerModule({
              projectDir: this.projectDir,
              modulePath,
              adapter,
              config: this.config ?? undefined,
            }, { reportSizeError: true });
            const prepared: LoadedRoute = Object.freeze({ kind: "isolated", module });
            if (generation === this.cacheGeneration) this.routeCache.set(cacheKey, prepared);
            return { route: prepared, errorMessage: null };
          }

          const handler = await deps.loadHandlerModule({
            projectDir: this.projectDir,
            modulePath,
            adapter,
            config: this.config ?? undefined,
            allowHostProjectCodeExecution: true,
          });

          // Only cache handlers that export at least one HTTP method.
          // Empty objects ({}) from failed imports are truthy but useless —
          // caching them would prevent retry after the user fixes the import.
          const usable = handler && Object.keys(handler).length > 0
            ? Object.freeze({ kind: "host", handler }) satisfies LoadedRoute
            : null;
          if (usable && generation === this.cacheGeneration) {
            this.routeCache.set(cacheKey, usable);
          }

          return { route: usable, errorMessage: null };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (!useHostRealm && error instanceof PreparedHandlerSizeError) {
            return { route: null, errorMessage: msg, sizeError: error };
          }
          if (error instanceof ProjectBuildLimitError) {
            return { route: null, errorMessage: msg, limitError: error };
          }
          logger.error(`[API] Failed to load handler for ${modulePath}: ${msg}`);
          return { route: null, errorMessage: msg };
        }
      },
      { "api.modulePath": modulePath },
    );
  }

  private async resolveIsolatedRouteMethods(
    modulePath: string,
    module: PreparedWorkerModule,
    requestedMethod: string | undefined,
    projectKey: string | undefined,
  ): Promise<readonly string[]> {
    return await getDeps().resolvePreparedRouteMethods(requestedMethod, {
      executionScopeId: this.executionScopeId,
      module,
      modulePath,
      projectDir: this.projectDir,
      projectKey,
    }, { includeFrameworkOptions: false });
  }

  private requestedPreflightMethod(request: Request): string | undefined {
    try {
      return normalizeRouteMethod(
        request.headers.get("access-control-request-method"),
      ) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveStaticOptionsCapability(
    modulePath: string,
    adapter: RuntimeAdapter,
  ): Promise<StaticRouteOptionsCapability> {
    try {
      const source = await adapter.fs.readFile(modulePath);
      return await resolveStaticRouteOptionsCapability(source);
    } catch {
      // Static inspection is an optimization for plain OPTIONS only. If the
      // source cannot be read or parsed, retain the safe auth-before-evaluation
      // fallback and let the canonical route path decide after admission.
      return "unknown";
    }
  }

  private async resolveStaticRouteMethods(
    modulePath: string,
    adapter: RuntimeAdapter,
    requestedMethod?: string,
  ): Promise<readonly string[] | undefined> {
    try {
      const source = await adapter.fs.readFile(modulePath);
      return await resolveStaticRouteMethodsFromSource(source, requestedMethod);
    } catch {
      return undefined;
    }
  }

  private async automaticPreflight(
    request: Request,
    executableMethods?: readonly string[],
    ctx?: HandlerContext,
  ): Promise<Response> {
    const allowMethods = executableMethods
      ? (executableMethods.includes("OPTIONS")
        ? executableMethods
        : [...executableMethods, "OPTIONS"]).join(", ")
      : DEFAULT_CORS_METHODS.join(", ");
    const response = await handleCORSPreflight({
      request,
      config: this.corsConfig ?? ctx?.config?.security?.cors ?? undefined,
      allowMethods,
      allowHeaders: getApplicationPreflightHeaders(request, {
        denyHeaders: ctx?.applicationIdentityHeaderNames,
      }),
    });
    response.headers.set("Allow", allowMethods);
    return response;
  }

  private async authenticateOptionsRoute(
    request: Request,
    ctx: HandlerContext | undefined,
  ): Promise<Response | null> {
    if (!ctx) return null;

    const applicationAuth = ctx?.applicationAuthResult === undefined
      ? await this.applicationAuth(request, ctx)
      : ctx.applicationAuthResult;
    if (applicationAuth?.response) return applicationAuth.response;
    if (applicationAuth) {
      ctx.applicationIdentity = applicationAuth.metadata?.applicationIdentity ?? null;
      ctx.applicationIdentityHeaderNames =
        applicationAuth.metadata?.applicationIdentityHeaderNames ?? [];
    }

    const httpAuth = await this.httpAuth.handleExplicitOptions(request, ctx);
    return httpAuth.response ?? null;
  }

  private async applyExplicitOptionsPreflightPolicy(
    request: Request,
    response: Response,
    executableMethods: readonly string[],
    ctx?: HandlerContext,
  ): Promise<Response> {
    return await applyCORSPreflightHeaders({
      request,
      response,
      config: this.corsConfig ?? undefined,
      allowMethods: executableMethods.join(", "),
      allowHeaders: getApplicationPreflightHeaders(request, {
        denyHeaders: ctx?.applicationIdentityHeaderNames,
      }),
    });
  }

  clearCache(): void {
    // A shared scope outlives this handler: prepared route modules are
    // content-addressed in the worker, so changed source never reuses a stale
    // module, and other handlers of the project may be using the worker now.
    if (this.ownsExecutionScope) {
      const previousScopeId = this.executionScopeId;
      this.executionScopeId = crypto.randomUUID();
      evictWorkerScopeIfPresent(previousScopeId);
    }
    this.cacheGeneration++;
    this.inflightLoads.clear();
    this.routeCache.clear();
    this.router.clearCache();
  }

  destroy(): void {
    if (this.destroyed || this.destroyRequested) return;

    if (this.activeRequests > 0) {
      this.destroyRequested = true;
      return;
    }

    this.destroyNow();
  }

  private completeRequest(): void {
    this.activeRequests--;
    if (this.activeRequests === 0 && this.destroyRequested) this.destroyNow();
  }

  private destroyNow(): void {
    if (this.destroyed) return;

    this.destroyed = true;
    if (this.ownsExecutionScope) evictWorkerScopeIfPresent(this.executionScopeId);
    this.routeCache.destroy();
    this.router.destroy();
  }

  private async ensureAdapter(): Promise<RuntimeAdapter> {
    if (this.adapter) return this.adapter;

    if (!this.adapterPromise) {
      const { runtime } = await import("#veryfront/platform/adapters/detect.ts");
      this.adapterPromise = runtime.get();
    }

    this.adapter = await this.adapterPromise;

    if (!this.adapter) {
      throw toError(
        createError({
          type: "api",
          message: "Failed to initialize runtime adapter",
        }),
      );
    }

    return this.adapter;
  }

  private async ensureCorsConfig(adapter: RuntimeAdapter): Promise<void> {
    if (this.corsConfigLoaded) return;

    this.corsConfigPromise ??= this.loadCorsConfig(adapter);
    await this.corsConfigPromise;
  }

  private async loadCorsConfig(adapter: RuntimeAdapter): Promise<void> {
    try {
      const deps = getDeps();
      const config = await deps.getConfig(this.projectDir, adapter);
      this.corsConfig = config.security?.cors ?? null;
    } catch (error) {
      this.corsConfig = null;
      logger.warn("Failed to load CORS configuration", error);
    } finally {
      this.corsConfigLoaded = true;
      this.corsConfigPromise = null;
    }
  }

  private async ensureConfig(adapter: RuntimeAdapter): Promise<void> {
    if (this.config) return;

    this.configPromise ??= this.loadFullConfig(adapter);
    await this.configPromise;
  }

  private async loadFullConfig(adapter: RuntimeAdapter): Promise<void> {
    try {
      const deps = getDeps();
      this.config = await deps.getConfig(this.projectDir, adapter);
    } catch (error) {
      this.config = null;
      logger.warn("Failed to load config", error);
    } finally {
      this.configPromise = null;
    }
  }
}

export {
  badRequest,
  forbidden,
  internalServerError as serverError,
  jsonResponse as json,
  notFound,
  redirectResponse as redirect,
  unauthorized,
} from "#veryfront/http/responses";

const logger = serverLogger.component("api");

async function readRouteSource<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw new DiscoveryUnavailableError("API route source could not be read", { cause: error });
  }
}

async function routeDirectoryExists(adapter: RuntimeAdapter, path: string): Promise<boolean> {
  return await readRouteSource(async () => {
    try {
      await adapter.fs.stat(path);
      return true;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  });
}
