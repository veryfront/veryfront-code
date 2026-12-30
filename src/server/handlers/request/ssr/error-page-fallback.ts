import { nameNoCopy } from "#veryfront/modules/environment-source.ts";
import { isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import {
  captureLocalReactPeers,
  type LocalReactPeerSnapshot,
} from "#veryfront/platform/compat/react-paths.ts";
import type * as React from "react";
import type { HandlerContext } from "../../types.ts";
import type { ResponseBuilder } from "#veryfront/security/index.ts";
import type { CacheRepository } from "#veryfront/repositories/types.ts";
import { join as joinPath } from "#veryfront/compat/path/index.ts";
import { isNotFoundError } from "#veryfront/compat/fs.ts";
import { serverLogger } from "#veryfront/utils";
import { buildErrorPageCacheKey } from "#veryfront/cache";
import { computeContentSourceId } from "#veryfront/cache/keys.ts";
import { generateErrorHtml } from "../../../utils/error-html.ts";
import { LRUCacheAdapter } from "#veryfront/utils/cache/stores/memory/lru-cache-adapter.ts";
import {
  type DependencyPinningSnapshot,
  type DependencyPinningSourceInput,
  resolveDependencyPinningSnapshot,
  resolveProjectReactVersion,
} from "#veryfront/transforms/esm/package-registry.ts";
import { createHandlerDependencyPinningSource } from "#veryfront/server/handlers/utils/dependency-pinning-source.ts";
import { runWithHeadCollector } from "#veryfront/react/head-collector.ts";
import { addNonceToHtmlTags } from "#veryfront/html/nonce-injection.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { isHostPageRenderingRefused } from "#veryfront/rendering/ssr-isolation-gate.ts";
import { createIsolatedFallbackRender } from "./isolated-fallback-render.ts";
import { extractComponent } from "#veryfront/modules/react-loader/extract-component.ts";

const logger = serverLogger.component("error-page-fallback");

type ErrorPageType = "404" | "500" | "_error";

/** The statuses with a page of their own; `_error` serves the others. */
const STATUS_PAGES: ReadonlyMap<number, ErrorPageType> = new Map([[404, "404"], [500, "500"]]);
type ComponentLoaderModule = typeof import("#veryfront/modules/react-loader/component-loader.ts");
type ComponentSourceLoader = ComponentLoaderModule["loadComponentFromSource"];

interface ErrorPageOptions {
  statusCode: number;
  error?: Error;
  pathname?: string;
}

/** Injected cache repository for testing */
let injectedCacheRepo: CacheRepository<string> | null = null;
let injectedComponentSourceLoader: ComponentSourceLoader | null = null;

/**
 * Inject a CacheRepository for testing.
 * Call with null to restore default Map-based caching.
 */
export function __injectCacheForTests(
  cacheRepo: CacheRepository<string> | null,
): void {
  injectedCacheRepo = cacheRepo;
}

export function __setComponentSourceLoaderForTests(
  loader: ComponentSourceLoader | null,
): void {
  injectedComponentSourceLoader = loader;
}

export async function tryErrorPageFallback(
  req: Request,
  ctx: HandlerContext,
  builder: ResponseBuilder,
  options: ErrorPageOptions,
  requestedDependencySnapshot?: DependencyPinningSnapshot,
): Promise<Response | null> {
  const { statusCode, error, pathname } = options;

  try {
    nameNoCopy(error);
    const reactPeers = (isNode || isBun) && !getRuntimeModuleLoader(ctx.adapter)
      ? captureLocalReactPeers()
      : undefined;
    const dependencyPinningSource = createHandlerDependencyPinningSource(ctx);
    const dependencySnapshot = await resolveDependencyPinningSnapshot(
      dependencyPinningSource,
      requestedDependencySnapshot?.cacheKey,
      requestedDependencySnapshot?.dependencies,
      requestedDependencySnapshot?.configuredVersions,
    );
    const pagesDir = joinPath(
      ctx.projectDir,
      ctx.config?.directories?.pages ?? "pages",
    );

    try {
      const st = await ctx.adapter.fs.stat(pagesDir);
      if (!st.isDirectory) return null;
    } catch (_) {
      // expected: pages directory doesn't exist
      return null;
    }

    const specificPage = STATUS_PAGES.get(statusCode) ?? null;

    if (isHostPageRenderingRefused()) {
      const render = createIsolatedFallbackRender(req, ctx, {
        dependencySnapshot,
        nonce: builder.nonce,
      });
      // The worker accepts no undefined values.
      const props = { statusCode, ...(pathname === undefined ? {} : { pathname }) };
      // A page that is missing or fails to render leaves the generic page.
      for (
        const pageType of specificPage ? [specificPage, "_error" as const] : ["_error" as const]
      ) {
        const file = await resolveErrorPage(
          pagesDir,
          pageType,
          ctx,
          async (path) => (await ctx.adapter.fs.stat(path)).isFile ? path : null,
        );
        const inner = file && await render(file, props, error);
        if (inner !== null) return errorPageResponse(req, ctx, builder, statusCode, inner);
      }
      return null;
    }

    const reactVersion = await resolveProjectReactVersion({
      adapter: ctx.adapter,
      reactPeers,
      projectDir: ctx.projectDir,
      config: ctx.config,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource,
    });

    const loadComponent = (path: string) =>
      loadErrorComponent(
        path,
        ctx,
        reactVersion,
        dependencySnapshot,
        dependencyPinningSource,
        new URL(req.url).origin,
        reactPeers,
      );

    if (specificPage) {
      const ErrorComponent = await resolveErrorPage(pagesDir, specificPage, ctx, loadComponent);
      if (ErrorComponent) {
        logger.debug(`Found pages/${specificPage}.tsx`);
        return renderErrorPage(
          req,
          ctx,
          builder,
          ErrorComponent,
          statusCode,
          error,
          pathname,
          reactVersion,
          reactPeers,
        );
      }
    }

    const GenericErrorComponent = await resolveErrorPage(pagesDir, "_error", ctx, loadComponent);
    if (!GenericErrorComponent) return null;

    logger.debug("Found pages/_error.tsx");
    return renderErrorPage(
      req,
      ctx,
      builder,
      GenericErrorComponent,
      statusCode,
      error,
      pathname,
      reactVersion,
      reactPeers,
    );
  } catch (e) {
    // The user's custom error page failed to compile/load. Surface at warn so
    // they learn it's broken, before falling back to the default error output.
    logger.warn("Failed to load custom error page; falling back to default", {
      errorName: e instanceof Error ? e.name : typeof e,
    });
    return null;
  }
}

const ERROR_PAGE_EXTENSIONS = [".tsx", ".jsx", ".ts", ".js"] as const;
/** Special value to indicate "not found" in cache (distinguishes from cache miss) */
const CACHE_NOT_FOUND = "__NOT_FOUND__";

const errorPagePathCache = new LRUCacheAdapter({ maxEntries: 1000 });

async function getCachedPath(
  cacheKey: string,
): Promise<string | null | undefined> {
  if (!injectedCacheRepo) return errorPagePathCache.get<string | null>(cacheKey);

  const cached = await injectedCacheRepo.get(cacheKey);
  if (cached === CACHE_NOT_FOUND) return null;
  return cached || undefined;
}

async function setCachedPath(cacheKey: string, path: string | null): Promise<void> {
  if (injectedCacheRepo) {
    await injectedCacheRepo.set(cacheKey, path ?? CACHE_NOT_FOUND);
    return;
  }
  errorPagePathCache.set(cacheKey, path);
}

/**
 * Whether a "this project has no error page" answer may be cached.
 *
 * In dev it may not. Nothing invalidates this cache when the filesystem
 * changes, so caching the miss means a project that adds `pages/500.tsx` while
 * the server is running keeps getting the dev overlay until restart, with no
 * indication why. A miss costs one file probe on an error render, which is not
 * a path worth optimising in dev.
 */
function canCacheMiss(ctx: HandlerContext): boolean {
  return !ctx.isLocalProject;
}

async function setCachedMiss(cacheKey: string, ctx: HandlerContext): Promise<void> {
  if (!canCacheMiss(ctx)) return;
  await setCachedPath(cacheKey, null);
}

async function deleteCachedPath(cacheKey: string): Promise<void> {
  if (injectedCacheRepo) {
    await injectedCacheRepo.delete(cacheKey);
    return;
  }
  errorPagePathCache.delete(cacheKey);
}

type ErrorPageLoader<T> = (path: string) => Promise<T | null>;

/** Find the project's page of this type and load it; remembers where it is. */
async function resolveErrorPage<T>(
  pagesDir: string,
  pageType: ErrorPageType,
  ctx: HandlerContext,
  load: ErrorPageLoader<T>,
): Promise<T | null> {
  const cacheKey = buildErrorPageCacheKey(
    ctx.projectId ?? ctx.projectSlug,
    ctx.projectDir,
    pageType,
  );

  const cachedPath = await getCachedPath(cacheKey);
  if (cachedPath !== undefined) {
    if (!cachedPath) return null;

    try {
      return await load(cachedPath);
    } catch (_) {
      // expected: cached path no longer valid, clear and re-resolve
      await deleteCachedPath(cacheKey);
    }
  }

  const basePath = joinPath(pagesDir, pageType);
  return ctx.adapter.fs.resolveFile
    ? await loadResolvedErrorPage(basePath, cacheKey, ctx, load)
    : await loadProbedErrorPage(basePath, cacheKey, ctx, load);
}

/** Load the page the adapter resolves for a path without an extension. */
async function loadResolvedErrorPage<T>(
  basePath: string,
  cacheKey: string,
  ctx: HandlerContext,
  load: ErrorPageLoader<T>,
): Promise<T | null> {
  try {
    const resolvedPath = await ctx.adapter.fs.resolveFile?.(basePath);
    if (!resolvedPath) {
      await setCachedMiss(cacheKey, ctx);
      return null;
    }

    const fullPath = joinPath(ctx.projectDir, resolvedPath);
    const page = await load(fullPath);
    if (page) await setCachedPath(cacheKey, fullPath);
    return page;
  } catch {
    // A resolution or load failure does not establish that the page is absent.
    return null;
  }
}

/** Try each extension in turn, for an adapter that cannot resolve one. */
async function loadProbedErrorPage<T>(
  basePath: string,
  cacheKey: string,
  ctx: HandlerContext,
  load: ErrorPageLoader<T>,
): Promise<T | null> {
  let confirmedMissing = true;
  for (const ext of ERROR_PAGE_EXTENSIONS) {
    const filePath = `${basePath}${ext}`;
    try {
      const stat = await ctx.adapter.fs.stat(filePath);
      if (!stat.isFile) continue;
      // Keep an existing page retryable even if reading or importing it fails.
      confirmedMissing = false;

      const page = await load(filePath);
      if (page) {
        await setCachedPath(cacheKey, filePath);
        return page;
      }
    } catch (error) {
      if (!isNotFoundError(error)) confirmedMissing = false;
    }
  }

  if (confirmedMissing) await setCachedMiss(cacheKey, ctx);
  return null;
}

async function loadErrorComponent(
  filePath: string,
  ctx: HandlerContext,
  reactVersion: string,
  dependencySnapshot: DependencyPinningSnapshot,
  dependencyPinningSource: DependencyPinningSourceInput,
  moduleServerOrigin?: string,
  reactPeers?: LocalReactPeerSnapshot,
): Promise<React.ComponentType<unknown> | null> {
  const prepared = getRuntimeModuleLoader(ctx.adapter);
  if (prepared) {
    const Component = extractComponent(
      await prepared.importModule({ kind: "source", path: filePath }),
      filePath,
    );
    return typeof Component === "function" ? (Component as React.ComponentType<unknown>) : null;
  }
  const src = await ctx.adapter.fs.readFile(filePath);
  const loadComponentFromSource = injectedComponentSourceLoader ??
    (await import(
      "#veryfront/modules/react-loader/component-loader.ts"
    )).loadComponentFromSource;

  const isLocal = !!ctx.isLocalProject;
  const environment = ctx.resolvedEnvironment ?? ctx.requestContext?.mode ?? "preview";
  const contentSourceId = ctx.enriched?.contentSourceId ??
    computeContentSourceId(
      isLocal,
      environment,
      ctx.requestContext?.branch ?? null,
      ctx.releaseId,
    );

  const Component = await loadComponentFromSource(
    src,
    filePath,
    ctx.projectDir,
    ctx.adapter,
    {
      projectId: ctx.projectId ?? ctx.projectDir,
      dev: isLocal,
      contentSourceId,
      reactVersion,
      reactPeers,
      serverExternalPackages: ctx.config?.build?.serverExternalPackages,
      moduleServerOrigin,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource,
      mode: environment,
    },
  );

  return typeof Component === "function" ? (Component as React.ComponentType<unknown>) : null;
}

function errorPageResponse(
  req: Request,
  ctx: HandlerContext,
  builder: ResponseBuilder,
  statusCode: number,
  inner: string,
): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${statusCode} Error</title>
</head>
<body>${inner}</body>
</html>`;

  return builder
    .withCORS(req, ctx.securityConfig?.cors)
    .withSecurity(ctx.securityConfig ?? undefined, req)
    .withCache("no-cache")
    .html(html, statusCode);
}

async function renderErrorPage(
  req: Request,
  ctx: HandlerContext,
  builder: ResponseBuilder,
  ErrorComponent: React.ComponentType<unknown>,
  statusCode: number,
  error?: Error,
  pathname?: string,
  reactVersion?: string,
  reactPeers?: LocalReactPeerSnapshot,
): Promise<Response> {
  const { getProjectReact, renderToStringAdapter } = await import(
    "#veryfront/react/compat/ssr-adapter/index.ts"
  );
  const React = await getProjectReact(reactVersion, ctx.adapter, reactPeers);

  const errorProps = { statusCode, err: error, pathname };

  const element = React.createElement(
    ErrorComponent as React.ComponentType<typeof errorProps>,
    errorProps,
  );

  try {
    const { result: inner } = await runWithHeadCollector(
      (renderContext) =>
        renderToStringAdapter(element as React.ReactElement, {
          nonce: builder.nonce,
          renderContext,
          reactVersion,
          reactPeers,
        }, ctx.adapter),
      { nonce: builder.nonce },
    );

    return errorPageResponse(req, ctx, builder, statusCode, inner);
  } catch (renderError) {
    logger.debug("Failed to render error component", {
      error: renderError,
    });

    const title = statusCode === 404 ? "Not Found" : "Server Error";
    let message = "An unexpected error occurred.";
    if (statusCode === 404) {
      message = pathname ? `The page "${pathname}" could not be found.` : "Page not found.";
    }

    const fallbackHtml = generateErrorHtml({
      statusCode,
      title,
      message,
      minimal: true,
    });

    return builder
      .withCORS(req, ctx.securityConfig?.cors)
      .withSecurity(ctx.securityConfig ?? undefined, req)
      .withCache("no-cache")
      .html(addNonceToHtmlTags(fallbackHtml, builder.nonce), statusCode);
  }
}
