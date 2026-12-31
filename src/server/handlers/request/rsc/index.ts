/**
 * Request - Rsc
 *
 * @module server/handlers/request/rsc
 */

import { BaseHandler } from "../../response/base.ts";
import type {
  HandlerContext,
  HandlerMetadata,
  HandlerPriority,
  HandlerResult,
} from "../../types.ts";
import { isRSCEnabled } from "#veryfront/utils";
import { handleRSCEndpoint } from "../../../services/rsc/endpoints/index.ts";
import { readRscPage } from "../requested-page.ts";
import { isPageAddress, shouldHideRoute } from "../route-visibility-policy.ts";
import { applySecurityHeadersWithNonce } from "../api/security-headers.ts";
import { applyCORSHeaders } from "#veryfront/security";
import { HTTP_NOT_FOUND, PRIORITY_MEDIUM } from "#veryfront/utils/constants/index.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { generateNonce } from "#veryfront/security/http/response/security-handler.ts";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import {
  createHandlerDependencyPinningSource,
  getHandlerDependencyPinningIdentity,
} from "#veryfront/server/handlers/utils/dependency-pinning-source.ts";
import { pageRenderTargetOf } from "#veryfront/rendering/ssr-isolation-gate.ts";
import { isHostProjectCodeExecutionAllowed } from "#veryfront/security/project-locality.ts";

export class RSCHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "RSCHandler",
    priority: PRIORITY_MEDIUM as HandlerPriority,
    patterns: [{ pattern: "/_veryfront/rsc/", prefix: true }],
  };

  handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    const { pathname, searchParams } = new URL(req.url);

    if (!pathname.startsWith("/_veryfront/rsc/")) {
      return Promise.resolve(this.continue());
    }

    const endpoint = pathname.slice("/_veryfront/rsc/".length);

    return withSpan(
      "rsc.handle",
      async () => {
        const isHydrationScript = endpoint === "client.js" || endpoint === "dom.js";
        const isClientModuleEndpoint = endpoint === "module";
        const isDeprecatedEndpoint = endpoint === "flight_page";

        if (
          !isRSCEnabled(ctx.config) &&
          !isHydrationScript &&
          !isClientModuleEndpoint &&
          !isDeprecatedEndpoint
        ) {
          return this.respond(new Response("Not Found", { status: HTTP_NOT_FOUND }));
        }

        // Only the page's own address names it here, and the SSR handler's
        // visibility rule applies.
        const page = readRscPage(endpoint, searchParams) ?? "";
        if (!isPageAddress(page) || shouldHideRoute(ctx, page)) {
          return this.respond(new Response("Not Found", { status: HTTP_NOT_FOUND }));
        }

        const nonce = generateNonce();
        const isLocalProject = ctx.isLocalProject === true;
        const dependencyPinningIdentity = getHandlerDependencyPinningIdentity(ctx);
        const dependencyPinningSource = createHandlerDependencyPinningSource(ctx);
        const execute = () =>
          handleRSCEndpoint({
            req,
            pathname,
            projectDir: ctx.projectDir,
            ...dependencyPinningIdentity,
            renderTarget: pageRenderTargetOf(ctx),
            dependencyPinningSource,
            adapter: ctx.adapter,
            config: ctx.config,
            isLocalProject,
            allowHostProjectCodeExecution: isHostProjectCodeExecutionAllowed(ctx),
            mode: isRSCProductionMode(ctx) ? "production" : "development",
            nonce,
            applicationIdentityHeaderNames: ctx.applicationIdentityHeaderNames,
            applicationIdentity: ctx.applicationIdentity ?? null,
          });
        const fsAdapter = ctx.adapter.fs;
        const isMultiProject = dependencyPinningIdentity.projectSlug &&
          isExtendedFSAdapter(fsAdapter) &&
          fsAdapter.isMultiProjectMode();

        const res = isMultiProject
          ? await fsAdapter.runWithContext(
            dependencyPinningIdentity.projectSlug!,
            ctx.proxyToken || getHostEnv("VERYFRONT_API_TOKEN") || "",
            execute,
            dependencyPinningIdentity.projectId,
            {
              productionMode: isRSCProductionMode(ctx),
              releaseId: dependencyPinningIdentity.releaseId,
              branch: dependencyPinningIdentity.branch ?? null,
              environmentName: ctx.environmentName,
            },
          )
          : await execute();

        if (!res) {
          return this.continue();
        }

        const headers = new Headers(res.headers);
        await applyCORSHeaders({
          request: req,
          headers,
          config: ctx.securityConfig?.cors,
        });
        applySecurityHeadersWithNonce(headers, ctx, nonce, req);

        return this.respond(
          new Response(res.body, {
            status: res.status,
            statusText: res.statusText,
            headers,
          }),
        );
      },
      { "rsc.pathname": pathname, "rsc.endpoint": endpoint },
    );
  }
}

function isRSCProductionMode(ctx: HandlerContext): boolean {
  if (ctx.config?.fs?.veryfront?.productionMode === true) return true;
  return (ctx.resolvedEnvironment ?? ctx.requestContext?.mode) === "production";
}
