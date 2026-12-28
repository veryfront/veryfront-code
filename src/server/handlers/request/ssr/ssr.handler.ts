/**
 * Server-Side Rendering Handler
 *
 * Thin orchestration layer for SSR pages and dynamic routes.
 * Delegates business logic to SSRService, handles HTTP concerns.
 *
 * @module server/handlers/request/ssr/ssr-handler
 */

import { BaseHandler } from "../../response/base.ts";
import type {
  HandlerContext,
  HandlerMetadata,
  HandlerPriority,
  HandlerResult,
} from "../../types.ts";
import { PRIORITY_LOW } from "#veryfront/utils/constants/index.ts";
import { generateNonce } from "#veryfront/security/http/response/security-handler.ts";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { shouldUseNoCacheHeadersFromHandler } from "../../../context/enriched-context.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { serverLogger } from "#veryfront/utils";
import { endRequest, startRequest } from "#veryfront/utils";
import { tryNotFoundFallback } from "./not-found-fallback.ts";
import { tryErrorPageFallback } from "./error-page-fallback.ts";
import {
  type SSRRenderResult,
  SSRService,
  type SSRServiceLike,
} from "../../../services/rendering/ssr.service.ts";
import { ErrorPages } from "../../../utils/error-html.ts";
import { isSSRBuildFailure } from "#veryfront/rendering/ssr-outcome.ts";
import { buildSSRResponse } from "./ssr-response-builder.ts";
import { readServedSourceSnapshot, recordServedPreviewSnapshot } from "./served-source-snapshot.ts";
import { SOURCE_SNAPSHOT_HEADER } from "#veryfront/platform/adapters/fs/veryfront/source-snapshot-header.ts";
import {
  type DependencyPinningSnapshot,
  type DependencyPinningSource,
} from "#veryfront/transforms/esm/package-registry.ts";
import { createApplicationRequestHeaders } from "#veryfront/security/http/application-request.ts";
import { createHandlerDependencyPinningSource } from "#veryfront/server/handlers/utils/dependency-pinning-source.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  applySnapshotResponseHeaders,
  readSnapshotHeader,
  resolveSnapshotForRequest,
  snapshotConflictResponse,
  snapshotStoreFailureResponse,
  stripSnapshotHeader,
} from "#veryfront/server/handlers/utils/dependency-snapshot-protocol.ts";
import { isProductionMode, shouldHideRouteInProduction } from "../route-visibility-policy.ts";
import {
  createErrorResponseFromDefinition,
  PROJECT_EXECUTION_UNAVAILABLE,
} from "#veryfront/errors";
import { createSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import { requiresIsolatedProjectRuntime } from "#veryfront/security/project-locality.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  isHostPageRenderingRefused,
  projectExecutionUnavailableDetail,
} from "#veryfront/rendering/ssr-isolation-gate.ts";
import { appendDataResponseMetadata } from "#veryfront/data/response-metadata.ts";
import {
  ensurePreviewDocumentSourceSnapshot,
  finishPreviewDocumentSourceSnapshot,
  type PreviewDocumentSnapshotReclassifier,
  reclassifyPreviewDocumentSourceSnapshotIfChanged,
} from "../source-snapshot-freshness.ts";
import { isDocumentPathnameCandidate, ssrOwnsDocumentPathname } from "./document-ownership.ts";
import { PageResolver } from "#veryfront/rendering/page-resolution/page-resolver.ts";

const logger = serverLogger.component("ssr");
const MAX_DOCUMENT_OWNERSHIP_RECLASSIFICATIONS = 3;

/**
 * SSR Handler - Thin orchestration layer
 *
 * Responsibilities:
 * - Route matching and quick rejections
 * - Multi-project context setup
 * - Response building with headers
 * - Custom fallback handling (not-found, error pages)
 *
 * Business logic is delegated to SSRService.
 */

/**
 * A page refused by the shared worker pool's per-project limits, or stopped
 * because its project's worker was replaced, is a 503 the client may retry.
 * The pool creates the error on the host, so its retry delay is trusted. A
 * page stopped for its own wall-time overrun is a 504 with no retry delay.
 * None of these answers may be cached.
 */
function withWorkerPoolRetryHint(
  result: HandlerResult,
  rendered: SSRRenderResult,
): HandlerResult {
  const failure = rendered.failure;
  if (failure?.kind !== "overloaded" || !(failure.error instanceof WorkerPoolLimitError)) {
    return result;
  }
  if (!result.response) return result;
  if (failure.error.retryAfterSeconds !== undefined) {
    result.response.headers.set("retry-after", String(failure.error.retryAfterSeconds));
  }
  result.response.headers.set("cache-control", "no-store");
  return result;
}

export class SSRHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "SSRHandler",
    priority: PRIORITY_LOW as HandlerPriority,
    patterns: [{ pattern: /^(?!\/_).*/, method: ["GET", "HEAD"] }],
  };

  private ssrService: SSRServiceLike;

  constructor(ssrService?: SSRServiceLike) {
    super();
    this.ssrService = ssrService ?? new SSRService();
  }

  handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    const url = new URL(req.url);
    const pathname = url.pathname;

    // The chain's route pattern excludes /_ infrastructure paths. Dotted
    // candidates are resolved against page metadata inside request context.
    if (!isDocumentPathnameCandidate(pathname)) {
      return Promise.resolve(this.continue());
    }

    const slug = pathname === "/" ? "" : pathname.replace(/^\//, "").replace(/\/$/, "");
    const requestId = `${slug || "index"}-${Date.now()}`;

    if (shouldHideRouteInProduction(ctx, slug)) {
      this.logDebug("Dot path blocked in production", { slug }, ctx);
      return Promise.resolve(this.continue());
    }

    // Another spelling of an address names no page. The proper address is asked
    // for again, so everything that checks a request sees it.
    const ownPathname = pathname.replace(/\/{2,}/g, "/");
    if (ownPathname !== pathname) {
      return Promise.resolve(this.redirectToAddress(req, ctx, ownPathname + url.search));
    }

    // With WORKER_ISOLATION_SSR the page itself renders in the project worker
    // (see rendering/orchestrator/isolated-page-render.ts), and so do custom
    // not-found and error pages.
    if (requiresIsolatedProjectRuntime(ctx)) {
      return Promise.resolve(this.projectExecutionUnavailable(
        req,
        ctx,
        pathname,
        "Shared runtimes require a dedicated isolated project runtime for server rendering",
      ));
    }

    this.logDebug("SSR attempt", { pathname, slug }, ctx);

    // Allocated only once the request is certain to be rendered. `startRequest`
    // registers a timings entry that `endRequest` removes, but `endRequest`
    // returns early when no timer ever ran, so an entry allocated before the
    // guards above would survive on every hidden-route or fail-closed request.
    startRequest(requestId);

    return this.setupContextAndRender(req, ctx, slug, requestId, url).catch((error) => {
      endRequest(requestId);
      const unavailable = snapshotStoreFailureResponse(
        error,
        this.createResponseBuilder(ctx, generateNonce()),
        req,
        ctx.securityConfig,
      );
      if (unavailable) return this.respond(unavailable);
      throw error;
    });
  }

  private redirectToAddress(req: Request, ctx: HandlerContext, location: string): HandlerResult {
    if (req.method !== "GET" && req.method !== "HEAD") return this.continue();
    return this.respond(
      this.createResponseBuilder(ctx)
        .withSecurity(ctx.securityConfig ?? undefined, req)
        .withCache("no-cache")
        .withHeaders({ location })
        .withStatus(308)
        .build(),
    );
  }

  private pageResolver(ctx: HandlerContext): PageResolver {
    return new PageResolver({
      projectDir: ctx.projectDir,
      projectId: ctx.projectId,
      config: ctx.config ?? {},
      adapter: ctx.adapter,
    });
  }

  /** Whether `/index` names the home page, not a page or a dynamic value of its own. */
  private async isHomePageIndex(req: Request, ctx: HandlerContext): Promise<boolean> {
    const resolver = this.pageResolver(ctx);
    const options = { signal: req.signal };
    const fileOf = async (slug: string) =>
      await resolver.pageExists(slug, options)
        ? (await resolver.resolvePage(slug, options)).entity.path
        : null;
    const home = await fileOf("");
    if (home === null || home.includes("[")) return false;
    const index = await fileOf("index");
    return index === null || index === home;
  }

  private setupContextAndRender(
    req: Request,
    ctx: HandlerContext,
    slug: string,
    requestId: string,
    url: URL,
  ): Promise<HandlerResult> {
    try {
      const fsAdapter = ctx.adapter.fs;
      const isExtended = isExtendedFSAdapter(fsAdapter);

      if (ctx.projectSlug && isExtended && fsAdapter.isMultiProjectMode()) {
        const prodMode = isProductionMode(ctx);
        const branch = ctx.requestContext?.branch ?? ctx.parsedDomain?.branch ?? null;
        // Framework-owned token: bypass project env overlay so proxy mode works
        // when a remote project overlay is active.
        const effectiveToken = ctx.proxyToken || getHostEnv("VERYFRONT_API_TOKEN") || "";

        logger.debug("Using multi-project context", {
          projectSlug: ctx.projectSlug,
          productionMode: prodMode,
          slug,
        });

        return fsAdapter.runWithContext(
          ctx.projectSlug,
          effectiveToken,
          () => this.handleWithContext(req, ctx, slug, requestId, url),
          ctx.projectId,
          {
            productionMode: prodMode,
            releaseId: ctx.releaseId,
            branch,
            environmentName: ctx.environmentName,
          },
        );
      }

      if (isExtended && fsAdapter.isContextualMode()) {
        // setRequestToken and setRequestBranch are optional per-request context hints;
        // some adapters may not support them. Swallow those errors gracefully.
        try {
          if (ctx.proxyToken) fsAdapter.setRequestToken(ctx.proxyToken);
          fsAdapter.setRequestBranch(
            ctx.requestContext?.branch ?? ctx.parsedDomain?.branch ?? null,
          );
        } catch (e) {
          logger.warn("Non-critical adapter context setup failed (token/branch)", {
            error: e instanceof Error ? e.message : String(e),
            projectSlug: ctx.projectSlug,
          });
        }

        // setProductionMode is more important than the token/branch hints: if it
        // silently no-ops the request could run in the wrong environment. Adapters
        // that don't implement it may still throw, so keep it non-fatal but surface
        // the failure at warn (rather than swallowing it) so a genuinely broken
        // production-mode setup is visible instead of silently serving draft content.
        try {
          const prodMode = isProductionMode(ctx);
          fsAdapter.setProductionMode(prodMode, ctx.releaseId);
        } catch (e) {
          logger.warn("Adapter setProductionMode failed", {
            error: e instanceof Error ? e.message : String(e),
            projectSlug: ctx.projectSlug,
          });
        }

        const requestProjectSlug = ctx.projectSlug ?? ctx.requestContext?.slug;
        const requestToken = ctx.proxyToken ?? ctx.requestContext?.token;
        if (requestProjectSlug && requestToken !== undefined) {
          return runWithRequestContext(
            {
              projectSlug: requestProjectSlug,
              projectId: ctx.projectId,
              token: requestToken,
              productionMode: isProductionMode(ctx),
              releaseId: ctx.releaseId,
              branch: ctx.requestContext?.branch ?? ctx.parsedDomain?.branch ?? null,
              environmentName: ctx.environmentName,
            },
            () => this.handleWithContext(req, ctx, slug, requestId, url),
          );
        }
      }

      return this.handleWithContext(req, ctx, slug, requestId, url);
    } catch (error) {
      endRequest(requestId);
      logger.error("Context setup failed — request will fall through to 404", {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        projectSlug: ctx.projectSlug,
        projectId: ctx.projectId,
        releaseId: ctx.releaseId,
        hasToken: !!ctx.proxyToken,
        isLocalProject: ctx.isLocalProject,
        slug,
      });
      return Promise.resolve(this.continue());
    }
  }

  private handleWithContext(
    req: Request,
    ctx: HandlerContext,
    slug: string,
    requestId: string,
    url: URL,
  ): Promise<HandlerResult> {
    return withSpan(
      "ssr.handleWithContext",
      async () => {
        if (!ssrOwnsDocumentPathname(url.pathname)) {
          // StaticHandler has already served any existing file. Only a
          // declared page can claim the remaining dotted path; deciding this
          // reads metadata, never executes a page or starts its renderer.
          const reclassified = await this.reclassifyPreviewDocumentUntilStable(
            ctx,
            requestId,
            () => ensurePreviewDocumentSourceSnapshot(ctx),
          );
          if (reclassified) return reclassified;
          if (!await this.pageResolver(ctx).pageExists(slug, { signal: req.signal })) {
            endRequest(requestId);
            return this.continue();
          }
        }

        const memoryStatus = this.ssrService.checkMemoryPressure();
        const dependencySource = createHandlerDependencyPinningSource(ctx);
        if (memoryStatus.shouldReject) {
          return this.rejectBeforeSourceRefresh(
            req,
            ctx,
            slug,
            requestId,
            dependencySource,
          );
        }

        // Establish one current draft generation before route resolution and
        // rendering. If freshness cannot be established, fail the request
        // rather than serving an older SSR snapshot that hydration replaces.
        // maxAgeMs: 0 is what narrows the stale window: a draft edit does not
        // change the snapshot identity, so any reusable lease here would render
        // the pre-edit source. Joining an already in-flight refresh still leaves
        // one source round trip of exposure, but not the whole 30s lease.
        // Sub-resource requests within this page load keep the default lease,
        // so the strict listing happens once per document.
        const reclassified = await this.reclassifyPreviewDocumentUntilStable(
          ctx,
          requestId,
          () => ensurePreviewDocumentSourceSnapshot(ctx),
        );
        if (reclassified) return reclassified;

        if (slug === "index" && await this.isHomePageIndex(req, ctx)) {
          endRequest(requestId);
          return this.redirectToAddress(req, ctx, `/${url.search}`);
        }

        const postRefreshMemoryStatus = this.ssrService.checkMemoryPressure();
        if (postRefreshMemoryStatus.shouldReject) {
          return this.rejectAfterSourceRefresh(
            req,
            ctx,
            slug,
            requestId,
            dependencySource,
          );
        }

        // The document request is where the client learns the current snapshot
        // key, so an unpinned request adopts it instead of conflicting.
        const resolution = await resolveSnapshotForRequest(
          dependencySource,
          readSnapshotHeader(req.headers),
          { unpinnedRequest: "adopt" },
        );
        if (resolution.kind === "conflict") {
          endRequest(requestId);
          return this.handleDependencySnapshotConflict(req, ctx);
        }
        const dependencySnapshot = resolution.snapshot;

        const applicationUrl = new URL(url);
        const applicationHeaders = createApplicationRequestHeaders(
          stripSnapshotHeader(req.headers),
          { denyHeaders: ctx.applicationIdentityHeaderNames },
        );
        const applicationRequest = new Request(applicationUrl, {
          method: req.method,
          headers: applicationHeaders,
          signal: req.signal,
        });

        const nonce = generateNonce();
        const studioEmbed = applicationUrl.searchParams.get("studio_embed") === "true";
        const projectId = ctx.projectId || applicationUrl.searchParams.get("project_id") ||
          ctx.projectSlug || undefined;
        const pageId = applicationUrl.searchParams.get("page_id") || undefined;
        const noHmr = applicationUrl.searchParams.get("noHmr") === "1" ||
          applicationUrl.searchParams.get("no_hmr") === "1";
        const forceProductionScripts =
          applicationUrl.searchParams.get("forceProductionScripts") === "1" ||
          applicationUrl.searchParams.get("force_production_scripts") === "1";
        const useNoCache = shouldUseNoCacheHeadersFromHandler(ctx);

        const result = await this.ssrService.renderPage(ctx, {
          request: applicationRequest,
          url: applicationUrl,
          slug,
          nonce,
          studioEmbed,
          projectId,
          pageId,
          noHmr,
          forceProductionScripts,
          useNoCache,
          dependencyPinningCacheKey: dependencySnapshot.cacheKey,
          dependencyPinningDependencies: dependencySnapshot.dependencies,
          dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
          dependencyPinningSource: dependencySource,
          applicationIdentity: ctx.applicationIdentity ?? null,
        });
        const rendered: SSRRenderResult = {
          ...result,
          dependencyPinningCacheKey: dependencySnapshot.cacheKey,
        };

        const failureResponse = await this.handleRenderedFailure(
          req,
          applicationRequest,
          ctx,
          slug,
          nonce,
          dependencySnapshot,
          rendered,
        );

        // Read while the render's generation marker is still held: the check
        // below then proves the snapshot this names is the one the page used.
        const servedSourceSnapshot = failureResponse
          ? undefined
          : await readServedSourceSnapshot(ctx);

        // Custom not-found and error fallbacks read and render project files
        // too, so keep the pre-render generation marker until that work has
        // finished. Releasing it before fallback handling could combine a
        // newer fallback module with configuration from the older snapshot.
        const postRenderReclassified = await this.reclassifyPreviewDocumentAfterRender(
          ctx,
          requestId,
        );
        if (postRenderReclassified) return postRenderReclassified;

        endRequest(requestId);

        return withWorkerPoolRetryHint(
          failureResponse ??
            await this.buildResponse(req, ctx, rendered, nonce, servedSourceSnapshot),
          rendered,
        );
      },
      { "ssr.slug": slug, "ssr.projectSlug": ctx.projectSlug || "unknown" },
    );
  }

  private async reclassifyPreviewDocumentUntilStable(
    ctx: HandlerContext,
    requestId: string,
    getReclassifier: () => Promise<PreviewDocumentSnapshotReclassifier | undefined>,
  ): Promise<HandlerResult | undefined> {
    try {
      for (
        let attempts = 0;
        attempts <= MAX_DOCUMENT_OWNERSHIP_RECLASSIFICATIONS;
        attempts++
      ) {
        const reclassify = await getReclassifier();
        if (reclassify === undefined) return;
        if (attempts === MAX_DOCUMENT_OWNERSHIP_RECLASSIFICATIONS) {
          throw createSourceSnapshotChangedError(
            `The source snapshot for "${ctx.projectSlug}" changed during document ownership classification ${MAX_DOCUMENT_OWNERSHIP_RECLASSIFICATIONS} times, so this request cannot safely choose between API and page routing.`,
          );
        }
        const reclassified = await reclassify();
        if (reclassified.response || !reclassified.continue) {
          endRequest(requestId);
          return reclassified;
        }
      }
    } catch (error) {
      endRequest(requestId);
      throw error;
    }
  }

  private async reclassifyPreviewDocumentAfterRender(
    ctx: HandlerContext,
    requestId: string,
  ): Promise<HandlerResult | undefined> {
    try {
      const reclassify = await finishPreviewDocumentSourceSnapshot(ctx);
      if (reclassify === undefined) return;

      const reclassified = await reclassify();
      if (reclassified.response || !reclassified.continue) {
        endRequest(requestId);
        return reclassified;
      }

      throw createSourceSnapshotChangedError(
        `The source snapshot for "${ctx.projectSlug}" changed during SSR rendering, so this page request must be retried against one generation.`,
      );
    } catch (error) {
      endRequest(requestId);
      throw error;
    }
  }

  private async rejectBeforeSourceRefresh(
    req: Request,
    ctx: HandlerContext,
    slug: string,
    requestId: string,
    dependencySource: DependencyPinningSource,
  ): Promise<HandlerResult> {
    // A page can become an API route after the wrapper classified it. API
    // routes must not inherit renderer load shedding, so re-run a stale
    // prepared classifier before returning the SSR 503. Unprepared direct SSR
    // requests still take the cheap shed path without refreshing source.
    const reclassified = await this.reclassifyPreviewDocumentUntilStable(
      ctx,
      requestId,
      () => reclassifyPreviewDocumentSourceSnapshotIfChanged(ctx),
    );
    if (reclassified) return reclassified;

    // The shed response still carries the snapshot key that its dependent
    // requests must use, but it must not spend memory refreshing source that it
    // will not render.
    const resolution = await resolveSnapshotForRequest(
      dependencySource,
      readSnapshotHeader(req.headers),
      { unpinnedRequest: "adopt" },
    );
    if (resolution.kind === "conflict") {
      endRequest(requestId);
      return this.handleDependencySnapshotConflict(req, ctx);
    }
    this.logDebug("Rejecting due to memory pressure", { slug }, ctx);
    // The abandoned request must release its timing state: leaving it current
    // keeps later timers attached to it for as long as the overload lasts.
    endRequest(requestId);
    const result = this.ssrService.createMemoryPressureResult(slug);
    return this.buildResponse(
      req,
      ctx,
      { ...result, dependencyPinningCacheKey: resolution.snapshot.cacheKey },
      generateNonce(),
    );
  }

  private async rejectAfterSourceRefresh(
    req: Request,
    ctx: HandlerContext,
    slug: string,
    requestId: string,
    dependencySource: DependencyPinningSource,
  ): Promise<HandlerResult> {
    const refreshedResolution = await resolveSnapshotForRequest(
      dependencySource,
      readSnapshotHeader(req.headers),
      { unpinnedRequest: "adopt" },
    );
    if (refreshedResolution.kind === "conflict") {
      endRequest(requestId);
      return this.handleDependencySnapshotConflict(req, ctx);
    }
    this.logDebug("Rejecting after source refresh due to memory pressure", { slug }, ctx);
    // As above: the shed request is finished, so close out its timing state
    // before returning the 503.
    endRequest(requestId);
    const result = this.ssrService.createMemoryPressureResult(slug);
    return this.buildResponse(
      req,
      ctx,
      {
        ...result,
        dependencyPinningCacheKey: refreshedResolution.snapshot.cacheKey,
      },
      generateNonce(),
    );
  }

  private async handleRenderedFailure(
    req: Request,
    applicationRequest: Request,
    ctx: HandlerContext,
    slug: string,
    nonce: string,
    dependencySnapshot: DependencyPinningSnapshot,
    rendered: SSRRenderResult,
  ): Promise<HandlerResult | undefined> {
    const failure = rendered.failure;
    // A page isolated rendering cannot serve yet: say which feature, never
    // fall back to a host-rendered error page.
    const unavailable =
      failure && failure.kind !== "app-router-error-boundary" && "error" in failure
        ? projectExecutionUnavailableDetail(failure.error)
        : undefined;
    if (unavailable !== undefined) {
      return this.projectExecutionUnavailable(req, ctx, new URL(req.url).pathname, unavailable);
    }
    switch (failure?.kind) {
      case "redirect":
        return this.handleRedirect(req, ctx, rendered, failure.location, nonce);
      case "not-found":
        return this.handleNotFound(
          applicationRequest,
          ctx,
          slug,
          nonce,
          dependencySnapshot,
          rendered,
        );
      case "overloaded":
      case "runtime":
      case "server-error": {
        // Project error pages should beat the dev overlay for runtime errors.
        // Build/import errors stay visible because their overlay is actionable,
        // and only a runtime failure raises one.
        const overlayWins = failure.kind === "runtime" && isSSRBuildFailure(failure.error);
        if (overlayWins) return;
        // The error page would wait for the same worker pool that is out of room.
        if (failure.kind === "overloaded" && isHostPageRenderingRefused()) return;
        return (await this.tryCustomErrorFallback(
          applicationRequest,
          ctx,
          rendered,
          failure.error,
          nonce,
          dependencySnapshot,
        )) ?? undefined;
      }
    }
  }

  private handleRedirect(
    req: Request,
    ctx: HandlerContext,
    result: SSRRenderResult,
    location: string,
    nonce: string,
  ): HandlerResult {
    const builder = this.createSnapshotResponseBuilder(
      ctx,
      nonce,
      result.dependencyPinningCacheKey,
    )
      .withCORS(req, ctx.securityConfig?.cors)
      .withSecurity(ctx.securityConfig ?? undefined, req)
      .withCache(result.cacheStrategy)
      .withHeaders({ Location: location });
    appendDataResponseMetadata(builder.headers, result);
    const response = builder.build(null, result.status);

    return this.respond(response);
  }

  private async handleNotFound(
    req: Request,
    ctx: HandlerContext,
    slug: string,
    nonce: string,
    dependencySnapshot: DependencyPinningSnapshot,
    result: SSRRenderResult,
  ): Promise<HandlerResult> {
    const builder = this.createSnapshotResponseBuilder(
      ctx,
      nonce,
      dependencySnapshot.cacheKey,
    );

    const notFoundResponse = await tryNotFoundFallback(
      req,
      slug,
      ctx,
      builder,
      dependencySnapshot,
    );
    if (notFoundResponse) {
      appendDataResponseMetadata(notFoundResponse.headers, result);
      return this.respond(notFoundResponse);
    }

    const customResponse = await tryErrorPageFallback(req, ctx, builder, {
      statusCode: 404,
      pathname: slug || "/",
    }, dependencySnapshot);
    if (customResponse) {
      appendDataResponseMetadata(customResponse.headers, result);
      return this.respond(customResponse);
    }

    const fallbackResult: SSRRenderResult = {
      status: 404,
      html: ErrorPages.notFound(slug || "/"),
      htmlProvenance: "framework",
      isStreaming: false,
      cacheStrategy: "no-cache",
      failure: { kind: "not-found" },
      slug,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      ...(result.headers ? { headers: result.headers } : {}),
      ...(result.cookies ? { cookies: result.cookies } : {}),
    };

    const response = await buildSSRResponse(req, ctx, fallbackResult, builder);
    return this.respond(response);
  }

  private async tryCustomErrorFallback(
    req: Request,
    ctx: HandlerContext,
    result: SSRRenderResult,
    error: Error,
    nonce: string,
    dependencySnapshot: DependencyPinningSnapshot,
  ): Promise<HandlerResult | null> {
    const builder = this.createSnapshotResponseBuilder(
      ctx,
      nonce,
      result.dependencyPinningCacheKey,
    );
    const customResponse = await tryErrorPageFallback(req, ctx, builder, {
      statusCode: result.status,
      error,
      pathname: result.slug || "/",
    }, dependencySnapshot);

    if (!customResponse) return null;
    appendDataResponseMetadata(customResponse.headers, result);
    return this.respond(customResponse);
  }

  private projectExecutionUnavailable(
    req: Request,
    ctx: HandlerContext,
    pathname: string,
    detail: string,
  ): HandlerResult {
    const problem = createErrorResponseFromDefinition(PROJECT_EXECUTION_UNAVAILABLE, {
      detail,
      instance: pathname,
    });
    const body = req.method === "HEAD" ? null : problem.body;
    const response = this.createResponseBuilder(ctx, generateNonce())
      .withSecurity(ctx.securityConfig ?? undefined, req)
      .withCache("no-store")
      .withHeaders(problem.headers)
      .build(body, problem.status);
    return this.respond(response);
  }

  private async buildResponse(
    req: Request,
    ctx: HandlerContext,
    result: SSRRenderResult,
    nonce: string,
    servedSourceSnapshot?: string,
  ): Promise<HandlerResult> {
    const builder = this.createSnapshotResponseBuilder(
      ctx,
      nonce,
      result.dependencyPinningCacheKey,
    );
    const response = await buildSSRResponse(req, ctx, result, builder);
    if (servedSourceSnapshot) response.headers.set(SOURCE_SNAPSHOT_HEADER, servedSourceSnapshot);
    recordServedPreviewSnapshot(ctx, servedSourceSnapshot);
    return this.respond(response);
  }

  private handleDependencySnapshotConflict(
    req: Request,
    ctx: HandlerContext,
  ): HandlerResult {
    return this.respond(
      snapshotConflictResponse(
        this.createResponseBuilder(ctx, generateNonce()),
        req,
        ctx.securityConfig,
      ),
    );
  }

  private createSnapshotResponseBuilder(
    ctx: HandlerContext,
    nonce: string,
    dependencyPinningCacheKey?: string,
  ) {
    const builder = this.createResponseBuilder(ctx, nonce);
    applySnapshotResponseHeaders(builder.headers, dependencyPinningCacheKey);
    return builder;
  }
}
