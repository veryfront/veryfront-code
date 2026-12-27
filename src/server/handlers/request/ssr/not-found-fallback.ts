import { isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import { captureLocalReactPeers } from "#veryfront/platform/compat/react-paths.ts";
import type { HandlerContext } from "../../types.ts";
import type { ResponseBuilder } from "#veryfront/security/index.ts";
import { join as joinPath } from "#veryfront/compat/path/index.ts";
import { computeContentSourceId } from "#veryfront/cache/keys.ts";
import {
  type DependencyPinningSnapshot,
  resolveDependencyPinningSnapshot,
  resolveProjectReactVersion,
} from "#veryfront/transforms/esm/package-registry.ts";
import { createHandlerDependencyPinningSource } from "#veryfront/server/handlers/utils/dependency-pinning-source.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { runWithHeadCollector } from "#veryfront/react/head-collector.ts";
import { isHostPageRenderingRefused } from "#veryfront/rendering/ssr-isolation-gate.ts";
import { isNotFoundError } from "#veryfront/compat/fs.ts";
import { createIsolatedFallbackRender } from "./isolated-fallback-render.ts";

type AppReservedModule = typeof import("../../../../rendering/app-reserved.ts");
type ReservedComponentLoader = AppReservedModule["tryLoadReservedInDirs"];

let injectedReservedComponentLoader: ReservedComponentLoader | null = null;

export function __setReservedComponentLoaderForTests(
  loader: ReservedComponentLoader | null,
): void {
  injectedReservedComponentLoader = loader;
}

const NOT_FOUND_FILES = ["not-found.tsx", "not-found.jsx"] as const;

/** The nearest not-found file, looked up without loading it. */
async function findNotFoundFile(ctx: HandlerContext, dirs: string[]): Promise<string | null> {
  for (const dir of dirs) {
    for (const name of NOT_FOUND_FILES) {
      const file = joinPath(dir, name);
      try {
        if ((await ctx.adapter.fs.stat(file)).isFile) return file;
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    }
  }
  return null;
}

function notFoundResponse(
  req: Request,
  ctx: HandlerContext,
  builder: ResponseBuilder,
  inner: string,
): Response {
  const html =
    `<!DOCTYPE html><html><head><meta charset="utf-8"/><title>404 Not Found</title></head><body>${inner}</body></html>`;

  return builder
    .withCORS(req, ctx.securityConfig?.cors)
    .withSecurity(ctx.securityConfig ?? undefined, req)
    .withCache("no-cache")
    .html(html, 404);
}

export async function tryNotFoundFallback(
  req: Request,
  slug: string,
  ctx: HandlerContext,
  builder: ResponseBuilder,
  requestedDependencySnapshot?: DependencyPinningSnapshot,
): Promise<Response | null> {
  try {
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
    const appRoot = joinPath(
      ctx.projectDir,
      ctx.config?.directories?.app ?? "app",
    );

    try {
      const st = await ctx.adapter.fs.stat(appRoot);
      if (!st.isDirectory) return null;
    } catch (_) {
      /* expected: app directory may not exist */
      return null;
    }

    const searchBase = slug ? joinPath(appRoot, slug) : appRoot;

    const { collectAncestorDirs, tryLoadReservedInDirs } = await import(
      "../../../../rendering/app-reserved.ts"
    );
    const loadReservedComponent = injectedReservedComponentLoader ??
      tryLoadReservedInDirs;

    const dirs = await collectAncestorDirs(searchBase, appRoot);
    if (isHostPageRenderingRefused()) {
      const file = await findNotFoundFile(ctx, dirs);
      if (!file) return null;
      const markup = await createIsolatedFallbackRender(ctx, {
        dependencyPinningCacheKey: dependencySnapshot.cacheKey,
        nonce: builder.nonce,
        signal: req.signal,
      })(file, {});
      return markup === null ? null : notFoundResponse(req, ctx, builder, markup);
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
    // Server-trusted request environment. `resolvedEnvironment` and
    // `requestContext.mode` are both settled before the handler runs and are
    // never taken from a client-supplied header or query parameter, so reading
    // them here cannot let a caller force preview instrumentation onto a
    // production render (VULN-SRV-1 / VULN-SRV-2).
    //
    // One value drives both the content source and the instrumentation, so a
    // cache entry can never disagree with how it was built. The "preview" tail
    // is the platform-wide convention for an unresolved environment, the same
    // one that already picks the cache strategy and the no-cache headers.
    const environment = ctx.resolvedEnvironment ?? ctx.requestContext?.mode ??
      "preview";
    const contentSourceId = ctx.enriched?.contentSourceId ??
      computeContentSourceId(
        !!ctx.isLocalProject,
        environment,
        ctx.requestContext?.branch ?? null,
        ctx.releaseId,
      );

    const NotFoundComp = await loadReservedComponent(
      dirs,
      "notFound",
      ctx.projectDir,
      {
        compileMode: ctx.isLocalProject ? "development" : "production",
        environment,
      },
      ctx.adapter,
      ctx.projectId,
      contentSourceId,
      reactVersion,
      dependencySnapshot.cacheKey,
      dependencySnapshot.dependencies,
      dependencyPinningSource,
      new URL(req.url).origin,
      ctx.config?.build?.serverExternalPackages,
      undefined,
      undefined,
      dependencySnapshot.configuredVersions,
      reactPeers,
    );

    if (!NotFoundComp) return null;

    const { getProjectReact, renderToStringAdapter } = await import(
      "#veryfront/react/compat/ssr-adapter/index.ts"
    );
    const React = await getProjectReact(reactVersion, ctx.adapter, reactPeers);

    const element = React.createElement(NotFoundComp, {});
    let inner: string;

    try {
      const rendered = await runWithHeadCollector(
        (renderContext) =>
          renderToStringAdapter(element, {
            nonce: builder.nonce,
            renderContext,
            reactVersion,
            reactPeers,
          }, ctx.adapter),
        { nonce: builder.nonce },
      );
      inner = rendered.result;
    } catch (_) {
      /* A failed component may have rejected authorization or other application conditions. */
      inner = "<p>Not Found</p>";
    }

    return notFoundResponse(req, ctx, builder, inner);
  } catch (_) {
    /* expected: entire not-found fallback may fail gracefully */
    return null;
  }
}
