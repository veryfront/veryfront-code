import { applyAssetCache } from "../../utils/asset-cache.ts";
import type { HandlerContext, HandlerResult } from "../../types.ts";
import { isPageAddress, shouldHideRoute } from "../route-visibility-policy.ts";
import { computeEtag, hasMatchingEtag } from "../../utils/etag.ts";
import { ResponseBuilder } from "#veryfront/security/index.ts";
import {
  checkPageAddress,
  getBrowserPageCode,
  hasBrowserPageCode,
  isServerRenderedPage,
} from "../../../shared/page-module-source.ts";
import { getRendererForProject } from "../../../shared/renderer-factory.ts";
import { shouldUseNoCacheHeadersFromHandler } from "../../../context/enriched-context.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { serverLogger } from "#veryfront/utils";
import { PROJECT_EXECUTION_UNAVAILABLE, VeryfrontError } from "#veryfront/errors";
import { getWorkerOnlyLimit } from "#veryfront/rendering/capacity-error.ts";
import {
  pageRenderTargetOf,
  projectExecutionUnavailableDetail,
} from "#veryfront/rendering/ssr-isolation-gate.ts";
import { createHandlerDependencyPinningSource } from "#veryfront/server/handlers/utils/dependency-pinning-source.ts";
import {
  readSnapshotQuery,
  resolveSnapshotForRequest,
  snapshotConflictResponse,
  snapshotStoreFailureResponse,
  stripSnapshotQuery,
} from "#veryfront/server/handlers/utils/dependency-snapshot-protocol.ts";

function isPageModuleNotFound(error: unknown): boolean {
  return error instanceof VeryfrontError &&
    (error.status === 404 || error.slug === "file-not-found" || error.slug === "page-not-found");
}

export function handlePageModule(
  req: Request,
  pathname: string,
  ctx: HandlerContext,
  createResponseBuilder: (ctx: HandlerContext) => ResponseBuilder,
  respond: (response: Response) => HandlerResult,
  getErrorMessage: (error: unknown) => string,
): Promise<HandlerResult> {
  return withSpan(
    "module.page.handle",
    async () => {
      try {
        const name = pathname
          .replace("/_veryfront/pages/", "")
          .replace(/\.js$/, "");
        const slug = name.replace(/\/$/, "") || "index";

        // Only the page's own address names it here.
        if (!isPageAddress(name)) {
          return respond(
            ResponseBuilder.error(404, "Module not found", req, {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
            }),
          );
        }

        // Mirrors the SSR handler, which does not render the same slug.
        if (shouldHideRoute(ctx, slug)) {
          return respond(
            ResponseBuilder.error(404, "Module not found", req, {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
            }),
          );
        }

        const requestUrl = new URL(req.url);
        const dependencyPinningSource = createHandlerDependencyPinningSource(ctx);
        const resolution = await resolveSnapshotForRequest(
          dependencyPinningSource,
          readSnapshotQuery(requestUrl),
        );
        if (resolution.kind === "conflict") {
          return respond(
            snapshotConflictResponse(createResponseBuilder(ctx), req, ctx.securityConfig),
          );
        }
        const dependencySnapshot = resolution.snapshot;

        if (
          await isServerRenderedPage(slug, ctx, req.signal) ||
          (ctx.isLocalProject !== true && !await hasBrowserPageCode(slug, ctx, req.signal))
        ) {
          return respond(
            ResponseBuilder.error(404, "Module not found", req, {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
            }),
          );
        }

        const { access, useHashes } = await checkPageAddress(slug, ctx, req.signal);
        if (access === "closed" || access === "unavailable") {
          const isMissing = access === "closed";
          const refused = ResponseBuilder.error(
            isMissing ? 404 : 503,
            isMissing ? "Module not found" : "Module unavailable",
            req,
            { securityConfig: ctx.securityConfig, corsConfig: ctx.securityConfig?.cors },
          );
          if (!isMissing) refused.headers.set("cache-control", "no-store");
          return respond(refused);
        }

        const applicationUrl = stripSnapshotQuery(requestUrl);
        const renderer = await getRendererForProject(ctx);
        const { pageModule } = await renderer.renderPage(slug, {
          params: undefined,
          props: undefined,
          url: applicationUrl,
          dependencyPinningCacheKey: dependencySnapshot.cacheKey,
          dependencyPinningDependencies: dependencySnapshot.dependencies,
          dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
          dependencyPinningSource,
        });

        const pageCode = pageModule && await getBrowserPageCode(pageModule);
        const code = pageCode && useHashes ? await useHashes(pageCode, requestUrl) : pageCode;
        if (!code) {
          return respond(
            ResponseBuilder.error(404, "Module not found", req, {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
            }),
          );
        }

        const etag = computeEtag(code);
        const builder = createResponseBuilder(ctx)
          .withCORS(req, ctx.securityConfig?.cors)
          .withSecurity(ctx.securityConfig ?? undefined, req);

        applyAssetCache(
          builder,
          ctx,
          shouldUseNoCacheHeadersFromHandler(ctx) ? "no-cache" : "short",
        );
        if (hasMatchingEtag(req, etag)) {
          return respond(builder.notModified(etag));
        }

        return respond(builder.withETag(etag).javascript(code, 200));
      } catch (error) {
        const unavailable = snapshotStoreFailureResponse(
          error,
          createResponseBuilder(ctx),
          req,
          ctx.securityConfig,
        );
        if (unavailable) return respond(unavailable);
        if (isPageModuleNotFound(error)) {
          return respond(
            ResponseBuilder.error(404, "Module not found", req, {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
            }),
          );
        }

        // The page itself is refused with the same detail.
        const refusal = projectExecutionUnavailableDetail(error);
        if (refusal !== undefined) {
          serverLogger.warn("[page-module] Page module refused", { pathname, detail: refusal });
          const refused = ResponseBuilder.error(
            PROJECT_EXECUTION_UNAVAILABLE.status,
            PROJECT_EXECUTION_UNAVAILABLE.title,
            req,
            { securityConfig: ctx.securityConfig, corsConfig: ctx.securityConfig?.cors },
          );
          refused.headers.set("cache-control", "no-store");
          return respond(refused);
        }

        const limit = getWorkerOnlyLimit(error, pageRenderTargetOf(ctx));
        if (limit !== undefined) {
          const { title, status, reason, retryAfterSeconds } = limit;
          serverLogger.warn("[page-module] Page module limited", { pathname, reason, status });
          const limited = ResponseBuilder.error(status, title, req, {
            securityConfig: ctx.securityConfig,
            corsConfig: ctx.securityConfig?.cors,
          });
          if (retryAfterSeconds !== undefined) {
            limited.headers.set("retry-after", String(retryAfterSeconds));
          }
          limited.headers.set("cache-control", "no-store");
          return respond(limited);
        }

        // Log the full error server-side but return a generic message
        // to avoid leaking internal details (Babel/TS errors, file paths, etc.)
        serverLogger.error("[page-module] Failed to generate module", {
          pathname,
          error: getErrorMessage(error),
        });

        return respond(
          ResponseBuilder.error(
            500,
            "Failed to generate module",
            req,
            {
              securityConfig: ctx.securityConfig,
              corsConfig: ctx.securityConfig?.cors,
            },
          ),
        );
      }
    },
    {
      "module.page.pathname": pathname,
      "module.page.projectSlug": ctx.projectSlug || "unknown",
    },
  );
}
