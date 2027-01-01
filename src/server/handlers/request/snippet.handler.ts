import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import { serverLogger } from "#veryfront/utils";
import { getProjectRenderStage } from "#veryfront/rendering/project-render-stage.ts";
import { findProjectProcessGap } from "#veryfront/security/project-execution.ts";
import {
  renderIsolatedSnippet,
  renderSnippet,
  type SnippetRenderOptions,
} from "#veryfront/rendering/snippet-renderer.ts";
import {
  isHostPageRenderingRefused,
  pageRenderTargetOf,
  SSR_ISOLATION_UNAVAILABLE_DETAIL,
} from "#veryfront/rendering/ssr-isolation-gate.ts";
import {
  createErrorResponse,
  FILE_NOT_FOUND,
  getErrorMessage,
  SECURITY_VIOLATION,
  VeryfrontError,
} from "#veryfront/errors";
import { isHiddenPath, isSnippetFile } from "./route-visibility-policy.ts";
import { validatePath, ValidationPresets } from "#veryfront/security";
import {
  isHostProjectCodeExecutionAllowed,
  requiresIsolatedProjectRuntime,
} from "#veryfront/security/project-locality.ts";
import {
  createHandlerDependencyPinningSource,
  getHandlerDependencyPinningIdentity,
} from "#veryfront/server/handlers/utils/dependency-pinning-source.ts";
import { buildProjectExecutionUnavailableResponse } from "#veryfront/server/handlers/utils/project-execution-unavailable.ts";
import { snapshotStoreFailureResponse } from "#veryfront/server/handlers/utils/dependency-snapshot-protocol.ts";

const logger = serverLogger.component("snippet-handler");

const PRIORITY_SNIPPET = 450;

export interface SnippetHandlerDeps {
  renderSnippet: typeof renderSnippet;
}

const defaultDeps: SnippetHandlerDeps = { renderSnippet };

export class SnippetHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "SnippetHandler",
    priority: PRIORITY_SNIPPET as HandlerPriority,
    patterns: [{ pattern: /^\/(@\/|@components\/)/, method: "GET" }],
  };

  constructor(private readonly deps: SnippetHandlerDeps = defaultDeps) {
    super();
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    const url = new URL(req.url);
    const { pathname } = url;

    if (!pathname.startsWith("/@/") && !pathname.startsWith("/@components/")) {
      return this.continue();
    }

    const filePath = this.resolveFilePath(pathname);
    if (isHiddenPath(filePath) || !isSnippetFile(filePath, ctx.config)) {
      return this.respondNotFound(ctx, filePath);
    }

    const requiresIsolatedRuntime = requiresIsolatedProjectRuntime(ctx);
    const target = pageRenderTargetOf(ctx);
    const { environment } = target;
    const projectId = ctx.projectId;
    const isolated = !ctx.isLocalProject && projectId && projectId === target.projectId &&
      (environment === "preview" || environment === "production") &&
      getProjectRenderStage(projectId, environment) === "enforced" &&
      findProjectProcessGap() === undefined;
    if (!isolated && (requiresIsolatedRuntime || isHostPageRenderingRefused(target))) {
      return this.respond(
        buildProjectExecutionUnavailableResponse(this.helpers, req, ctx, {
          detail: requiresIsolatedRuntime
            ? "Shared runtimes require a dedicated isolated project runtime for snippet rendering"
            : SSR_ISOLATION_UNAVAILABLE_DETAIL,
          instance: pathname,
        }),
      );
    }

    logger.debug("Handling snippet request", {
      pathname,
      projectSlug: ctx.projectSlug,
    });

    logger.debug("Resolved file path", { filePath });

    return this.withProxyContext(ctx, async () => {
      try {
        const adapter = ctx.adapter;
        const fs = adapter.fs;
        const moduleLoader = getRuntimeModuleLoader(adapter);
        const stableAdapter = {
          fs,
          ...(moduleLoader ? { moduleLoader } : {}),
        } as typeof ctx.adapter;
        const pathResult = await validatePath(filePath, {
          ...ValidationPresets.internal(ctx.projectDir),
          adapter: stableAdapter,
        });

        if (!pathResult.valid || !pathResult.canonicalPath) {
          logger.warn("Path traversal blocked in snippet request", { pathname, filePath });
          const error = SECURITY_VIOLATION.create({
            detail: "Invalid snippet path",
          });
          return { response: createErrorResponse(error) };
        }

        const admittedPath = pathResult.canonicalPath;
        // An exact read: other reads may answer with a file of another extension.
        const content = isExtendedFSAdapter(fs)
          ? await fs.readOptionalTextFile(admittedPath)
          : await fs.readFile(admittedPath);

        if (!content) {
          logger.debug("File not found or empty", { filePath });
          return this.respondNotFound(ctx, filePath);
        }

        const moduleServerUrl = this.getModuleServerUrl(ctx.moduleServerUrl, url);
        const pageId = url.searchParams.get("page_id") ?? undefined;
        const isDev = !!ctx.isLocalProject;
        const dependencyIdentity = getHandlerDependencyPinningIdentity(ctx);

        const options = {
          mode: isDev ? "development" : "production",
          environment: ctx.resolvedEnvironment ?? ctx.requestContext?.mode,
          projectDir: ctx.projectDir,
          adapter: stableAdapter,
          isLocalProject: ctx.isLocalProject,
          allowHostProjectCodeExecution: isHostProjectCodeExecutionAllowed(ctx),
          // The enriched dependency identity can fall back to a slug.
          projectId: ctx.projectId,
          contentSourceId: dependencyIdentity.contentSourceId,
          releaseId: dependencyIdentity.releaseId,
          dependencyPinningSource: createHandlerDependencyPinningSource(ctx),
          filePath: admittedPath,
          moduleServerUrl,
          projectSlug: dependencyIdentity.projectSlug,
          config: ctx.config,
          pageId,
        } satisfies SnippetRenderOptions;
        const result = isolated
          ? await renderIsolatedSnippet(content, {
            ...options,
            projectId,
            environment,
          }, req.signal)
          : await this.deps.renderSnippet(content, options);

        logger.debug("Snippet rendered", {
          htmlLength: result.html.length,
        });

        const builder = this.createResponseBuilder(ctx);

        return this.respond(
          builder
            .withCORS(req, ctx.securityConfig?.cors)
            .withSecurity(ctx.securityConfig ?? undefined, req)
            .withHeaders(
              isDev
                ? {
                  "Cross-Origin-Opener-Policy": "unsafe-none",
                  "Cross-Origin-Resource-Policy": "cross-origin",
                }
                : {},
            )
            .withCache("no-cache")
            .withContentType("text/html; charset=utf-8", result.html, 200),
        );
      } catch (error) {
        const storageFailure = snapshotStoreFailureResponse(
          error,
          this.createResponseBuilder(ctx),
          req,
          ctx.securityConfig,
        );
        if (storageFailure) return this.respond(storageFailure);
        if (isolated) {
          logger.warn("Isolated snippet unavailable", {
            filePath,
            errorName: error instanceof Error ? error.name : typeof error,
          });
          return this.respond(buildProjectExecutionUnavailableResponse(this.helpers, req, ctx, {
            detail: "The project process could not render this snippet",
            instance: pathname,
          }));
        }
        if (
          error instanceof VeryfrontError && error.slug === "api-client-error" &&
          error.status === 404
        ) {
          logger.debug("Snippet file not found", { filePath });
        } else {
          logger.error("Error rendering snippet", {
            filePath,
            error: getErrorMessage(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
        }

        return this.respondNotFound(ctx, filePath);
      }
    });
  }

  private resolveFilePath(pathname: string): string {
    if (!pathname.startsWith("/@components/")) return pathname.replace("/@/", "");

    let filePath = pathname.replace("/@components/", "components/");
    if (!filePath.endsWith(".snippet.mdx")) filePath += ".snippet.mdx";
    return filePath;
  }

  private getModuleServerUrl(moduleServerUrl: string | undefined, url: URL): string {
    const isFullUrl = moduleServerUrl?.startsWith("http://") ||
      moduleServerUrl?.startsWith("https://");
    return isFullUrl ? moduleServerUrl! : `${url.protocol}//${url.host}`;
  }

  private respondNotFound(_ctx: HandlerContext, filePath: string): HandlerResult {
    const error = FILE_NOT_FOUND.create({
      detail: `Snippet file not found: ${filePath}`,
      context: { path: filePath },
    });
    const response = createErrorResponse(error);
    response.headers.set("Cache-Control", "no-cache");
    return { response };
  }
}
