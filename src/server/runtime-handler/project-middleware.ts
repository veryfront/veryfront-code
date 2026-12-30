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
import { composeProjectMiddleware } from "#veryfront/middleware/core/pipeline/composer.ts";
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
  getIndexHomeUrl,
  getRequestedPageUrl,
  isPageDataRequest,
  isRscRequest,
} from "../handlers/request/requested-page.ts";
import {
  hasPage,
  hasPageComponent,
  isHomeComponentIndex,
  isHomePageIndex,
  opensAsDocument,
} from "../handlers/request/home-page-index.ts";
import { getStaticPageAddress } from "../handlers/request/static.handler.ts";
import {
  addsSlash,
  getPageAddress,
  leadsToRequest,
  refusePageData,
  sendToPageAddress,
  toPageDataAnswer,
} from "./middleware-address.ts";
import { markMiddlewareRequest } from "../handlers/utils/asset-cache.ts";
import { isAtPageAddress } from "./page-data-request.ts";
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

type NextStep = () => Promise<Response | undefined>;
/** Run the project's middleware for an address. Undefined stands for the requested one. */
type AskMiddleware = (
  url: string | undefined,
  openPage: NextStep,
) => Promise<Response | undefined>;

/** The normal address for middleware, and what opens if middleware lets the visitor through. */
async function readNormalAddress(
  ctx: HandlerContext,
  request: Request,
  openPage: NextStep,
): Promise<{ url: string; open: NextStep }> {
  const url = new URL(request.url);
  const unchanged = getPageAddress(url.href);
  // Some servers pass on a method as the visitor wrote it, such as `get`.
  if (!["GET", "HEAD"].includes(request.method.toUpperCase())) {
    return { url: unchanged, open: openPage };
  }
  try {
    const address = await getStaticPageAddress(ctx, url.pathname);
    if (address === undefined) return { url: unchanged, open: openPage };
    if (address === null) {
      const headers = { "cache-control": "no-store" };
      const notFound = () => Promise.resolve(new Response("Not Found", { status: 404, headers }));
      return { url: unchanged, open: notFound };
    }
    url.pathname = address;
    return { url: getPageAddress(url.href), open: openPage };
  } catch (error) {
    // Middleware can still answer, but the file must not open without its own address.
    return {
      url: unchanged,
      open: () => {
        throw error;
      },
    };
  }
}

/** Asks middleware about the address of a page. */
async function askForPage(
  ask: AskMiddleware,
  isNormalized: boolean,
  address: string,
  openPage: NextStep,
): Promise<{ answer: Response | undefined; isFromPage: boolean }> {
  let hasContinued = false;
  let pageStatus: number | undefined;
  const answer = await ask(isNormalized ? getPageAddress(address) : address, async () => {
    hasContinued = true;
    const response = await openPage();
    pageStatus = response?.status;
    return response;
  });
  // Middleware can also refuse after the page was opened.
  const isRefused = answer !== undefined && answer.status >= 300 && answer.status !== 304 &&
    answer.status !== pageStatus;
  return { answer, isFromPage: hasContinued && !isRefused };
}

/** Asks middleware whether a page opens, without opening it. */
async function checkPage(
  ask: AskMiddleware,
  isNormalized: boolean,
  address: string,
): Promise<{ answer: Response | undefined; isOpen: boolean }> {
  const headers = { "content-type": "text/html; charset=utf-8" };
  const { answer, isFromPage } = await askForPage(
    ask,
    isNormalized,
    address,
    () => Promise.resolve(new Response("", { headers })),
  );
  return { answer, isOpen: isFromPage };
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

  /** Middleware is asked about the page whose data is requested, as for the page itself. */
  async #askForPageData(
    ctx: HandlerContext,
    request: Request,
    pageUrl: string,
    next: NextStep,
    ask: AskMiddleware,
  ): Promise<Response | undefined> {
    // The browser loads the document anyway, and middleware should only run for that.
    const name = new URL(pageUrl).pathname.slice(1);
    if (isPageDataRequest(request.url) && await opensAsDocument(ctx, name, request)) {
      return refusePageData(request.method);
    }
    const isNormalized = isUrlNormalizationEnabled(ctx.config);
    const homeUrl = getIndexHomeUrl(request.url);
    const namesHome = isRscRequest(request.url) ? isHomeComponentIndex : isHomePageIndex;
    if (homeUrl !== undefined && await namesHome(ctx, request.signal)) {
      // The page itself redirects to the home page.
      if (isPageDataRequest(request.url)) return refusePageData(request.method);
      const { isOpen } = await checkPage(ask, isNormalized, homeUrl);
      if (!isOpen) return refusePageData(request.method);
    }
    const { answer, isFromPage } = await askForPage(ask, isNormalized, pageUrl, next);
    return toPageDataAnswer(answer, isFromPage, request, pageUrl);
  }

  #hasPage(ctx: HandlerContext, request: Request, pageUrl: string): Promise<boolean> {
    const findPage = isRscRequest(request.url) ? hasPageComponent : hasPage;
    return findPage(ctx, new URL(pageUrl).pathname.slice(1), request.signal);
  }

  /** Middleware runs for the requested address, or for the page whose data is requested. */
  async #askMiddleware(
    ctx: HandlerContext,
    request: Request,
    next: NextStep,
    ask: AskMiddleware,
  ): Promise<Response | undefined> {
    const pageUrl = getRequestedPageUrl(request.url);
    const isPageData = isPageDataRequest(request.url);
    if (!isPageData && pageUrl === undefined) {
      return await this.#askForAddress(ctx, request, next, ask);
    }
    if (isPageData && !isAtPageAddress(request)) return sendToPageAddress(request.method);
    // The visitor hasn't opened the page yet, and middleware may do more than answer.
    if (request.headers.get("x-veryfront-prefetch") === "1") return refusePageData(request.method);
    if (pageUrl !== undefined && await this.#hasPage(ctx, request, pageUrl)) {
      return await this.#askForPageData(ctx, request, pageUrl, next, ask);
    }
    // Without a page there is no data, and the browser loads the address instead.
    if (isPageData) return refusePageData(request.method);
    const openPage = async () => {
      const response = await next();
      return response === undefined || response.status >= 400
        ? response
        : refusePageData(request.method);
    };
    return await this.#askForAddress(ctx, request, openPage, ask);
  }

  /** Middleware runs for the requested address, or for the page's own if the project says so. */
  async #askForAddress(
    ctx: HandlerContext,
    request: Request,
    openPage: NextStep,
    ask: AskMiddleware,
  ): Promise<Response | undefined> {
    const isNormalized = isUrlNormalizationEnabled(ctx.config);
    if (!isNormalized) return await ask(undefined, openPage);
    let pageLocation: string | null | undefined;
    const { url, open } = await readNormalAddress(ctx, request, openPage);
    const isIndexFile = url !== getPageAddress(request.url);
    const answer = await ask(url, async () => {
      const response = await open();
      pageLocation = response?.headers.get("location");
      return response;
    });
    const isFromPage = Boolean(pageLocation) && answer?.headers.get("location") === pageLocation;
    if (!isFromPage && addsSlash(answer, request.url)) {
      this.#warnAboutRedirect(
        ctx,
        new URL(getPageAddress(request.url)).pathname,
        "Middleware adds a slash that middleware.normalizeUrl leaves out, so the redirect repeats",
      );
    } else if (!isFromPage && isIndexFile && leadsToRequest(answer, request.url)) {
      this.#warnAboutRedirect(
        ctx,
        new URL(request.url).pathname,
        "Middleware redirects to a file that has its folder's address with " +
          "middleware.normalizeUrl, so the redirect repeats",
      );
    }
    return answer;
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

    const requestedUrl = isAtPageAddress(request)
      ? getRequestedPageUrl(request.url) ?? request.url
      : request.url;
    const environment = resolvedEnvironment(ctx);
    const branch = resolvedBranch(ctx);
    const allowHostProjectCodeExecution = isHostProjectCodeExecutionAllowed(ctx);
    const executeWorkerMiddleware = async (): Promise<Response | undefined> => {
      try {
        const sourceFile = await this.#findWorkerFile(ctx, environment, branch, isSharedProxy);
        if (sourceFile === undefined) return await next();
        const run = await this.#prepareWorkerMiddleware(ctx, sourceFile);
        onMiddlewareStart?.();
        return await this.#askMiddleware(
          ctx,
          request,
          next,
          (url, openPage) =>
            runMiddlewareInWorker({
              run,
              sourceFile,
              request,
              url,
              requestedUrl,
              denyHeaders: ctx.applicationIdentityHeaderNames,
              identity: ctx.applicationIdentity ?? null,
              next: openPage,
              onMiddlewareMatch: () => markMiddlewareRequest(ctx),
            }),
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

      const composed = composeProjectMiddleware(
        pipeline.compose(),
        () => markMiddlewareRequest(ctx),
      );
      return await this.#askMiddleware(ctx, request, next, async (url, openPage) => {
        const middlewareContext = new MiddlewareContext(
          createApplicationRequest(request, {
            denyHeaders: ctx.applicationIdentityHeaderNames,
            url: url === request.url ? undefined : url,
          }),
          getProjectEnvSnapshot() ?? {},
          undefined,
          ctx.applicationIdentity ?? null,
        );
        if (url !== undefined) middlewareContext.set(ORIGINAL_URL_KEY, requestedUrl);
        return await composed(middlewareContext, openPage);
      });
    };
    const executeWithPreparedSnapshot = () =>
      runWithRetainedPreviewDocumentSourceSnapshot(ctx, executeMiddleware, {
        runDeferredOperation: runInFilesystemContext,
      });

    return await runInFilesystemContext(executeWithPreparedSnapshot);
  }

  /** Once for each project and path. The query can hold personal data, so it stays out. */
  #warnAboutRedirect(ctx: HandlerContext, fullPath: string, message: string): void {
    const path = fullPath.slice(0, MAX_WARNING_PATH_LENGTH);
    const project = ctx.projectId ?? ctx.projectSlug ?? ctx.projectDir;
    const paths = this.#redirectWarnings.get(project) ?? new Set();
    if (paths.has(path) || paths.size >= MAX_WARNINGS_PER_PROJECT) return;
    this.#redirectWarnings.set(project, paths.add(path));
    logger.warn(
      message,
      {
        projectSlug: ctx.projectSlug,
        projectId: ctx.projectId,
        releaseId: ctx.releaseId,
        path,
      },
    );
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
