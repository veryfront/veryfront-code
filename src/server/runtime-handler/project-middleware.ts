import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { registerLRUCache } from "#veryfront/cache";
import {
  isConfigOptionalControlPlaneRequest,
  isSignedChannelDispatch,
  isSignedControlPlaneDispatch,
} from "#veryfront/channels/control-plane.ts";
import { validateVeryfrontConfig } from "#veryfront/config/schemas/index.ts";
import { MiddlewareContext, ORIGINAL_URL_KEY } from "#veryfront/middleware/core/context.ts";
import { MiddlewarePipeline } from "#veryfront/middleware/core/pipeline/index.ts";
import { getProjectEnvSnapshot } from "#veryfront/server/project-env";
import {
  findMiddlewareFile,
  loadMiddlewareFile,
  type MiddlewareFunction,
  ProjectMiddlewareHostExecutionDeniedError,
} from "#veryfront/server/dev-server/middleware.ts";
import {
  createErrorResponseFromDefinition,
  PROJECT_EXECUTION_UNAVAILABLE,
} from "#veryfront/errors";
import { isSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import type { HandlerContext } from "#veryfront/types";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { serverLogger } from "#veryfront/utils";
import { isWebSocketPath } from "#veryfront/server/runtime-handler/request-utils.ts";
import { isHostProjectCodeExecutionAllowed } from "#veryfront/security/project-locality.ts";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import { createApplicationRequest } from "#veryfront/security/http/application-request.ts";
import { runWithRetainedPreviewDocumentSourceSnapshot } from "../handlers/request/source-snapshot-freshness.ts";

import type { RunProjectWork } from "../handlers/request/api/project-work-runner.ts";
import {
  askForPageAddress,
  normalizeReferer,
  type SlashRedirectChange,
} from "./middleware-address.ts";
import { ProjectMiddlewareUnavailableError, runMiddlewareInWorker } from "./worker-middleware.ts";

const DEFAULT_MAX_ENTRIES = 100;
const MAX_WARNING_PROJECTS = 1_000;
const MAX_WARNINGS_PER_PROJECT = 50;
const MAX_WARNING_PATH_LENGTH = 200;
const logger = serverLogger.component("project-middleware");

/** Config passed in code was not validated yet, and an invalid value must not mean "off". */
function isUrlNormalizationEnabled(config: HandlerContext["config"]): boolean {
  const value: unknown = config?.middleware?.normalizeUrl;
  if (value === undefined || typeof value === "boolean") return value === true;
  return validateVeryfrontConfig({ middleware: { normalizeUrl: value } }).middleware
    ?.normalizeUrl === true;
}

type MiddlewareLoader = (
  projectDir: string,
  adapter: RuntimeAdapter,
  allowHostProjectCodeExecution: boolean,
) => Promise<MiddlewareFunction[]>;

type WorkerMiddlewarePreparer = (
  ctx: HandlerContext,
  sourceFile: string,
) => Promise<RunProjectWork>;

/** Prepare the file for the project worker, without evaluating it here. */
const prepareWorkerMiddleware: WorkerMiddlewarePreparer = async (ctx, sourceFile) => {
  const [{ getProjectWorkerScope }, { isProjectWorkOverload }, { prepareProjectWork }] =
    await Promise.all([
      import("../handlers/request/api/project-discovery.ts"),
      import("../handlers/request/api/project-worker-discovery.ts"),
      import("../handlers/request/api/project-work-runner.ts"),
    ]);
  try {
    return await prepareProjectWork(ctx, {
      kind: "middleware",
      scopeId: getProjectWorkerScope(ctx, "middleware"),
      file: sourceFile,
    });
  } catch (error) {
    throw isProjectWorkOverload(error) ? new ProjectMiddlewareUnavailableError(error) : error;
  }
};

interface ProjectMiddlewareRuntimeOptions {
  maxEntries?: number;
  loadMiddleware?: MiddlewareLoader;
  prepareWorkerMiddleware?: WorkerMiddlewarePreparer;
  registryName?: string;
}

export interface ProjectMiddlewareRuntimeContext {
  request: Request;
  handlerContext: HandlerContext;
  isSharedProxy: boolean;
  next: () => Promise<Response | undefined>;
  /** Signals before project middleware can perform request-scoped side effects. */
  onMiddlewareStart?: () => void;
  /** True only when route inspection proved the response is framework-owned. */
  isFrameworkOwnedPreflight?: boolean;
  /** True when a preflight auth response should flow to the API fallback. */
  skipProjectMiddleware?: boolean;
}

function cacheSegment(value: string): string {
  return encodeURIComponent(value);
}

function resolvedEnvironment(ctx: HandlerContext): "production" | "preview" {
  return ctx.resolvedEnvironment ?? ctx.requestContext?.mode ?? "preview";
}

function resolvedBranch(ctx: HandlerContext): string | null {
  return ctx.requestContext?.branch ?? ctx.parsedDomain?.branch ?? null;
}

function createUnavailableResponse(request: Request, pathname: string, detail: string): Response {
  const unavailable = createErrorResponseFromDefinition(PROJECT_EXECUTION_UNAVAILABLE, {
    detail,
    instance: pathname,
  });
  unavailable.headers.set("cache-control", "no-store");
  if (request.method !== "HEAD") return unavailable;

  return new Response(null, {
    status: unavailable.status,
    statusText: unavailable.statusText,
    headers: unavailable.headers,
  });
}

/** Run one request phase inside the filesystem's authenticated tenant context. */
export async function runInProjectFilesystemContext<T>(
  ctx: HandlerContext,
  isSharedProxy: boolean,
  operation: () => Promise<T>,
): Promise<T> {
  const fs = ctx.adapter.fs;
  const effectiveProxyToken = ctx.proxyToken ?? ctx.requestContext?.token;
  if (
    !isSharedProxy || ctx.isLocalProject || !ctx.projectSlug || !effectiveProxyToken ||
    !isExtendedFSAdapter(fs) || !fs.isMultiProjectMode()
  ) {
    return await operation();
  }

  return await fs.runWithContext(
    ctx.projectSlug,
    effectiveProxyToken,
    operation,
    ctx.projectId,
    {
      productionMode: resolvedEnvironment(ctx) === "production",
      releaseId: ctx.releaseId ?? null,
      branch: resolvedBranch(ctx),
      environmentName: ctx.environmentName ?? null,
    },
  );
}

/** Request-scoped root middleware loader for every project runtime. */
export class ProjectMiddlewareRuntime {
  readonly #cache: LRUCache<string, Promise<readonly MiddlewareFunction[]>>;
  /** Middleware file of a release, or undefined for none. */
  readonly #workerFiles: LRUCache<string, { sourceFile: string | undefined }>;
  /** Paths of each project that were already logged by `#warnAboutRedirect`. */
  readonly #redirectWarnings = new LRUCache<string, Set<string>>({
    maxEntries: MAX_WARNING_PROJECTS,
  });
  readonly #loadMiddleware: MiddlewareLoader;
  readonly #prepareWorkerMiddleware: WorkerMiddlewarePreparer;

  constructor(options: ProjectMiddlewareRuntimeOptions = {}) {
    this.#cache = new LRUCache({
      maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    });
    this.#workerFiles = new LRUCache({
      maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    });
    this.#prepareWorkerMiddleware = options.prepareWorkerMiddleware ?? prepareWorkerMiddleware;
    this.#loadMiddleware = options.loadMiddleware ??
      ((projectDir, adapter, allowHostProjectCodeExecution) =>
        loadMiddlewareFile(projectDir, adapter, {
          throwOnError: true,
          allowHostProjectCodeExecution,
        }));

    if (options.registryName) {
      registerLRUCache(options.registryName, this.#cache);
      registerLRUCache(`${options.registryName}-files`, this.#workerFiles);
    }
  }

  get size(): number {
    return this.#cache.size;
  }

  invalidateProject(projectIdentity: string): number {
    const expectedProject = cacheSegment(projectIdentity);
    let deleted = 0;

    for (const cache of [this.#cache, this.#workerFiles]) {
      for (const key of Array.from(cache.keys())) {
        if (key.split(":", 1)[0] !== expectedProject) continue;
        if (cache.delete(key)) deleted++;
      }
    }

    return deleted;
  }

  clear(): void {
    this.#cache.clear();
    this.#workerFiles.clear();
  }

  async execute(input: ProjectMiddlewareRuntimeContext): Promise<Response | undefined> {
    const {
      handlerContext: ctx,
      isFrameworkOwnedPreflight,
      isSharedProxy,
      next,
      onMiddlewareStart,
      request,
      skipProjectMiddleware,
    } = input;
    const pathname = new URL(request.url).pathname;
    const runInFilesystemContext = <T>(operation: () => Promise<T>) =>
      runInProjectFilesystemContext(ctx, isSharedProxy, operation);

    if (isWebSocketPath(pathname)) {
      return next();
    }

    // Browser preflight is framework-owned only after route inspection
    // prepared the response from the same source snapshot. Keep middleware on
    // every ambiguous or authored route shape. The auth-terminal bypass above
    // is the separate browser-preflight path and is mutually exclusive.
    if (skipProjectMiddleware || isFrameworkOwnedPreflight) {
      return await runInFilesystemContext(() =>
        runWithRetainedPreviewDocumentSourceSnapshot(ctx, next, {
          runDeferredOperation: runInFilesystemContext,
        })
      );
    }

    // A control-plane dispatch is not the project's traffic. It addresses a
    // platform handler in the reserved control-plane namespace, carries a
    // signed operation envelope rather than a user session, and asks the
    // runtime to perform internal work such as building the release asset
    // manifest for the project's own deploy.
    //
    // Project middleware cannot authorize such a request even in principle:
    // `createApplicationRequest` withholds every `x-veryfront-*` header from
    // project code, so the signature the receiving handler authenticates with
    // is invisible to middleware. A root `middleware.ts` that gates requests
    // therefore has no choice but to reject its own deploy, which surfaces
    // only as `deploy` timing out with `last state: missing`.
    //
    // The bypass is keyed on a registered surface, not on a path shape:
    // `isSignedControlPlaneDispatch` requires both a method/path pair a
    // control-plane handler owns and the signature header that handler
    // verifies. The predicate cannot tell a genuine dispatch from a set header
    // and does not try to; it concedes nothing to an unauthenticated caller
    // because the only routes it can reach are owned by handlers registered
    // ahead of `ApiHandlerWrapper`, which answer 401 without a valid envelope
    // and never fall through to project code. Every other request, including
    // an unsigned one to the same path and a project route that merely sits
    // inside the reserved namespace, still traverses project middleware.
    if (isSignedControlPlaneDispatch(request)) {
      return next();
    }

    // A platform channel dispatch is not the project's traffic either. It
    // addresses `ChannelInvokeHandler`, carries a signed dispatch envelope
    // rather than a user session, and asks the runtime to run one of the
    // project's own agents on a message that arrived from Slack, Discord or a
    // sibling runtime instance that owns the run.
    //
    // The same impossibility applies: `createApplicationRequest` withholds
    // every `x-veryfront-*` header from project code, so the dispatch signature
    // is invisible to middleware, and a root `middleware.ts` that gates
    // requests has no choice but to reject the project's own channels. The
    // symptom is that the channel simply goes quiet.
    //
    // Two predicates, not one: a channel dispatch is verified by
    // `verifyDispatchJws` against the dispatch id, platform, project id and
    // body hash, not by `verifyControlPlaneJws` against a method and path. What
    // is shared is the set of gates each dispatch kind is exempt from. See
    // `security/http/dispatch-exemption-matrix.test.ts`. The bypass concedes
    // nothing: `POST /channels/invoke` without a valid envelope answers 401 at
    // the handler and never falls through to project code, and an unsigned
    // request to the same path still traverses project middleware.
    if (isSignedChannelDispatch(request)) {
      return next();
    }

    if (
      isConfigOptionalControlPlaneRequest(
        request.method,
        pathname,
      )
    ) {
      return next();
    }

    const environment = resolvedEnvironment(ctx);
    const branch = resolvedBranch(ctx);
    const allowHostProjectCodeExecution = isHostProjectCodeExecutionAllowed(ctx);
    const normalizesUrl = isUrlNormalizationEnabled(ctx.config);
    /** Runs middleware for the requested address, or for the page's own if the project says so. */
    const askMiddleware = (
      ask: (url: string | undefined, next: () => Promise<Response | undefined>) => Promise<
        Response | undefined
      >,
    ): Promise<Response | undefined> => {
      if (!normalizesUrl) return ask(undefined, next);
      return askForPageAddress(
        request,
        ask,
        next,
        (path, changes) => this.#warnAboutRedirect(ctx, path, changes),
      );
    };
    const executeWorkerMiddleware = async (): Promise<Response | undefined> => {
      try {
        const sourceFile = await this.#findWorkerFile(ctx, environment, branch, isSharedProxy);
        if (sourceFile === undefined) return await next();
        const run = await this.#prepareWorkerMiddleware(ctx, sourceFile);
        onMiddlewareStart?.();
        return await askMiddleware((url, next) =>
          runMiddlewareInWorker({
            run,
            sourceFile,
            request,
            url,
            denyHeaders: ctx.applicationIdentityHeaderNames,
            identity: ctx.applicationIdentity ?? null,
            next,
          })
        );
      } catch (error) {
        if (!(error instanceof ProjectMiddlewareUnavailableError)) throw error;
        // Middleware may decide who can see a page, so no answer never means "continue".
        logger.warn("Project middleware gave no answer", {
          projectSlug: ctx.projectSlug,
          projectId: ctx.projectId,
          releaseId: ctx.releaseId,
          error: error.cause instanceof Error ? error.cause.message : String(error.cause),
        });
        return createUnavailableResponse(request, pathname, "Project middleware gave no answer");
      }
    };
    const executeMiddleware = async (): Promise<Response | undefined> => {
      if (
        !allowHostProjectCodeExecution && resolveProjectExecution(ctx, "middleware") === "runner"
      ) return await executeWorkerMiddleware();

      let middleware: readonly MiddlewareFunction[];
      try {
        middleware = await this.#getMiddleware(
          ctx,
          environment,
          branch,
          isSharedProxy,
          allowHostProjectCodeExecution,
        );
      } catch (error) {
        if (!(error instanceof ProjectMiddlewareHostExecutionDeniedError)) throw error;

        return createUnavailableResponse(
          request,
          pathname,
          "Shared runtimes require a dedicated isolated project runtime for project middleware",
        );
      }
      if (middleware.length === 0) return next();
      onMiddlewareStart?.();

      const pipeline = new MiddlewarePipeline();
      for (const handler of middleware) pipeline.use(handler);

      const composed = pipeline.compose();
      return await askMiddleware(async (url, next) => {
        const isRequested = url === undefined || url === request.url;
        const applicationRequest = createApplicationRequest(request, {
          denyHeaders: ctx.applicationIdentityHeaderNames,
          url: isRequested ? undefined : url,
        });
        if (!isRequested) normalizeReferer(applicationRequest.headers);
        const middlewareContext = new MiddlewareContext(
          applicationRequest,
          getProjectEnvSnapshot() ?? {},
          undefined,
          ctx.applicationIdentity ?? null,
        );
        if (url !== undefined) middlewareContext.set(ORIGINAL_URL_KEY, request.url);
        return await composed(middlewareContext, next);
      });
    };
    const executeWithPreparedSnapshot = () =>
      runWithRetainedPreviewDocumentSourceSnapshot(ctx, executeMiddleware, {
        runDeferredOperation: runInFilesystemContext,
      });

    return await runInFilesystemContext(executeWithPreparedSnapshot);
  }

  /** Once for each project and path. The query can hold personal data, so it stays out. */
  #warnAboutRedirect(
    ctx: HandlerContext,
    fullPath: string,
    changes: SlashRedirectChange[],
  ): void {
    const path = fullPath.slice(0, MAX_WARNING_PATH_LENGTH);
    const project = ctx.projectId ?? ctx.projectSlug ?? ctx.projectDir;
    const paths = this.#redirectWarnings.get(project) ?? new Set();
    if (paths.has(path) || paths.size >= MAX_WARNINGS_PER_PROJECT) return;
    this.#redirectWarnings.set(project, paths.add(path));
    logger.warn("Middleware adds a slash to the address and changes the rest of it", {
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
      releaseId: ctx.releaseId,
      path,
      changes: changes.join(","),
    });
  }

  async #findWorkerFile(
    ctx: HandlerContext,
    environment: "production" | "preview",
    branch: string | null,
    isSharedProxy: boolean,
  ): Promise<string | undefined> {
    // A config that is only data cannot hold middleware functions. Never drop one silently.
    if (ctx.config?.middleware?.custom?.length) {
      throw new ProjectMiddlewareUnavailableError(
        new TypeError("Middleware in the project config cannot run in the project worker"),
      );
    }
    const key = this.#buildCacheKey(ctx, environment, branch, isSharedProxy, false);
    const known = key ? this.#workerFiles.get(key) : undefined;
    if (known) return known.sourceFile;
    let sourceFile: string | undefined;
    try {
      sourceFile = await findMiddlewareFile(ctx.projectDir, ctx.adapter);
    } catch (error) {
      if (isSourceSnapshotChangedError(error)) throw error;
      throw new ProjectMiddlewareUnavailableError(error);
    }
    if (key) this.#workerFiles.set(key, { sourceFile });
    return sourceFile;
  }

  async #getMiddleware(
    ctx: HandlerContext,
    environment: "production" | "preview",
    branch: string | null,
    isSharedProxy: boolean,
    allowHostProjectCodeExecution: boolean,
  ): Promise<readonly MiddlewareFunction[]> {
    const key = this.#buildCacheKey(
      ctx,
      environment,
      branch,
      isSharedProxy,
      allowHostProjectCodeExecution,
    );
    if (!key) return this.#load(ctx, allowHostProjectCodeExecution);

    let pending = this.#cache.get(key);
    if (!pending) {
      pending = Promise.resolve().then(() => this.#load(ctx, allowHostProjectCodeExecution));
      this.#cache.set(key, pending);
    }

    try {
      return await pending;
    } catch (error) {
      if (this.#cache.get(key) === pending) this.#cache.delete(key);
      throw error;
    }
  }

  #buildCacheKey(
    ctx: HandlerContext,
    environment: "production" | "preview",
    _branch: string | null,
    isSharedProxy: boolean,
    allowHostProjectCodeExecution: boolean,
  ): string | null {
    // A branch name identifies a mutable pointer, not a source generation. Do
    // not retain preview middleware across requests until the adapter exposes a
    // verified content digest. Production release IDs are immutable snapshots.
    if (environment !== "production" || !ctx.releaseId) return null;

    // Shared caches require the canonical ID resolved at an authenticated
    // boundary. A tenant-selected slug alone must never be cache authority.
    if (isSharedProxy && (!ctx.projectId || !ctx.projectSlug)) return null;

    const projectIdentity = ctx.projectId ?? ctx.projectSlug;
    if (!projectIdentity) return null;

    const environmentIdentity = ctx.environmentId ?? ctx.environmentName ?? "default";
    return [
      cacheSegment(projectIdentity),
      cacheSegment(ctx.projectSlug ?? ""),
      allowHostProjectCodeExecution ? "host" : "isolated",
      environment,
      cacheSegment(ctx.releaseId),
      cacheSegment(environmentIdentity),
    ].join(":");
  }

  async #load(
    ctx: HandlerContext,
    allowHostProjectCodeExecution: boolean,
  ): Promise<readonly MiddlewareFunction[]> {
    try {
      const fileMiddleware = await this.#loadMiddleware(
        ctx.projectDir,
        ctx.adapter,
        allowHostProjectCodeExecution,
      );
      return [...fileMiddleware, ...(ctx.config?.middleware?.custom ?? [])];
    } catch (error) {
      if (!(error instanceof ProjectMiddlewareHostExecutionDeniedError)) {
        logger.error("Failed to load project middleware", {
          projectSlug: ctx.projectSlug,
          projectId: ctx.projectId,
          releaseId: ctx.releaseId,
          branch: resolvedBranch(ctx),
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }
}

export const projectMiddlewareRuntime = new ProjectMiddlewareRuntime({
  registryName: "project-middleware-cache",
});

export function invalidateProjectMiddlewareCache(
  projectSlug: string,
  projectId?: string,
): number {
  const identities = new Set([projectSlug, projectId].filter((value): value is string => !!value));
  let deleted = 0;
  for (const identity of identities) {
    deleted += projectMiddlewareRuntime.invalidateProject(identity);
  }
  return deleted;
}
