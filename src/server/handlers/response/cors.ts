import { BaseHandler } from "./base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import { ResponseBuilder } from "#veryfront/security/index.ts";
import { getConfig } from "#veryfront/config";
import { PRIORITY_VERY_HIGH } from "#veryfront/utils/constants/index.ts";
import { resolveAppRouteFile } from "../request/api/app-router-resolver.ts";
import { isSharedProjectRuntime } from "#veryfront/security/project-locality.ts";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import { getApplicationPreflightHeaders } from "#veryfront/security/http/application-request.ts";
import { ensurePreviewSourceSnapshotFresh } from "../request/source-snapshot-freshness.ts";

type AppRouteResolver = typeof resolveAppRouteFile;
type FsWrapper = {
  isContextualMode?: () => boolean;
  isMultiProjectMode?: () => boolean;
  runWithContext?: <T>(
    slug: string,
    token: string,
    fn: () => Promise<T>,
    projectId?: string,
    options?: {
      productionMode?: boolean;
      releaseId?: string | null;
      branch?: string | null;
      environmentName?: string | null;
    },
  ) => Promise<T>;
};

export interface CorsHandlerDependencies {
  resolveAppRouteFile?: AppRouteResolver;
}

export class CorsHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "CorsHandler",
    priority: PRIORITY_VERY_HIGH as HandlerPriority,
    patterns: [{ pattern: /.*/, method: "OPTIONS" }],
  };

  private static readonly DEFAULT_METHODS = "GET,POST,PUT,PATCH,DELETE,OPTIONS";
  private readonly resolveAppRouteFile: AppRouteResolver;

  constructor(dependencies: CorsHandlerDependencies = {}) {
    super();
    this.resolveAppRouteFile = dependencies.resolveAppRouteFile ?? resolveAppRouteFile;
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (req.method.toUpperCase() !== "OPTIONS") return this.continue();

    const pathname = new URL(req.url).pathname;
    const isSharedRuntime = isSharedProjectRuntime(ctx);
    const mustAvoidProjectCode = resolveProjectExecution(ctx, "api-route") === "refuse";
    const isApiPath = pathname === "/api" || pathname.startsWith("/api/");
    const fsWrapper = ctx.adapter.fs as FsWrapper;
    const hasContextualFilesystem = fsWrapper.isContextualMode?.() === true;
    const hasAtomicSharedRuntimeContext = isSharedRuntime &&
      !!ctx.projectSlug &&
      fsWrapper.isMultiProjectMode?.() === true &&
      typeof fsWrapper.runWithContext === "function";
    const shouldUseAutomaticPreflight = mustAvoidProjectCode ||
      (hasContextualFilesystem && !hasAtomicSharedRuntimeContext);
    if (!shouldUseAutomaticPreflight && isApiPath) {
      return this.continue();
    }

    if (!shouldUseAutomaticPreflight && !isApiPath) {
      const resolveMatchedRoute = async (): Promise<boolean> => {
        await ensurePreviewSourceSnapshotFresh(ctx);
        return this.hasMatchedAppRoute(pathname, ctx);
      };
      const hasMatchedAppRoute = hasAtomicSharedRuntimeContext
        ? await fsWrapper.runWithContext!(
          ctx.projectSlug!,
          ctx.proxyToken ?? "",
          resolveMatchedRoute,
          ctx.projectId,
          {
            productionMode: ctx.requestContext?.mode === "production",
            releaseId: ctx.releaseId,
            branch: ctx.requestContext?.mode === "production"
              ? null
              : ctx.requestContext?.branch ?? ctx.parsedDomain?.branch ?? null,
            environmentName: ctx.environmentName,
          },
        )
        : await resolveMatchedRoute();
      if (hasMatchedAppRoute) return this.continue();
    }

    let corsConfig = ctx.securityConfig?.cors;
    if (!isSharedRuntime) {
      try {
        const cfg = await getConfig(ctx.projectDir, ctx.adapter);
        corsConfig = cfg?.security?.cors ?? corsConfig;
      } catch (error) {
        // Falling back to ctx.securityConfig?.cors (set at request time). If that is
        // also absent, ResponseBuilder.preflight will use its own restrictive defaults.
        // Verify the fallback is not more permissive than the config-file value intended.
        this.logWarn(
          "Failed to load CORS config — falling back to security-context defaults",
          { error },
        );
      }
    }

    const response = ResponseBuilder.preflight(req, {
      allowMethods: CorsHandler.DEFAULT_METHODS,
      allowHeaders: getApplicationPreflightHeaders(req, {
        denyHeaders: ctx.applicationIdentityHeaderNames,
      }),
      securityConfig: ctx.securityConfig ?? undefined,
      corsConfig,
    });

    return this.respond(response);
  }

  private async hasMatchedAppRoute(
    pathname: string,
    ctx: HandlerContext,
  ): Promise<boolean> {
    try {
      const match = await this.resolveAppRouteFile(pathname, ctx);
      return match !== null;
    } catch (error) {
      this.logWarn("Failed to resolve route for CORS", { error, pathname });
      return false;
    }
  }
}
