/**
 * Static File Handler
 *
 * Thin orchestration layer for static file serving.
 * Delegates business logic to StaticFileService, handles HTTP concerns.
 *
 * Security: Uses secure filesystem wrapper to prevent path traversal attacks
 *
 * @module server/handlers/request/static-handler
 */

import { applyAssetCache } from "../utils/asset-cache.ts";
import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import { hasMatchingEtag } from "../utils/etag.ts";
import {
  HTTP_NOT_FOUND,
  HTTP_OK,
  PRIORITY_MEDIUM_STATIC,
} from "#veryfront/utils/constants/index.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { type StaticFileOptions, StaticFileService } from "../../services/static/index.ts";
import { addNonceToHtmlTags } from "#veryfront/html/nonce-injection.ts";
import { isVirtualFilesystem } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { normalizePath } from "#veryfront/utils/path-utils.ts";
import { computeEtag } from "../utils/etag.ts";
import { isVersionedProdHydrationModulePath } from "#veryfront/html/hydration-script-builder/prod-scripts.ts";

function isHtmlResponse(contentType: string): boolean {
  return /\btext\/html\b/i.test(contentType);
}

function isProductionBuildAssetPath(pathname: string): boolean {
  return pathname === "/_veryfront/app.js" ||
    pathname === "/_veryfront/client.js" ||
    pathname === "/_veryfront/router.js" ||
    pathname === "/_veryfront/prefetch.js" ||
    pathname === "/_veryfront/hydration-runtime.js" ||
    isVersionedProdHydrationModulePath(pathname) ||
    pathname === "/_veryfront/manifest.json" ||
    pathname.startsWith("/_veryfront/chunks/") ||
    pathname.startsWith("/_veryfront/pages/") ||
    pathname.startsWith("/_veryfront/data/") ||
    pathname.startsWith("/_vf/assets/");
}

function isDynamicBuildFallbackPath(pathname: string): boolean {
  return pathname.startsWith("/_veryfront/pages/") ||
    pathname.startsWith("/_veryfront/data/");
}

/** Whether static files answer at an address. */
function servesStaticFiles(pathname: string): boolean {
  if (pathname.startsWith("/_") && !isProductionBuildAssetPath(pathname)) return false;
  // Documents redirect a doubled slash to the file's own address.
  return !pathname.includes("//");
}

function getStaticFileOptions(ctx: HandlerContext): StaticFileOptions {
  const isLocalProject = !!ctx.isLocalProject;
  return {
    projectDir: ctx.projectDir,
    adapter: ctx.adapter,
    isPreviewMode: ctx.requestContext?.mode === "preview" && !isLocalProject,
    isLocalProject,
    buildOutDir: ctx.config?.build?.outDir,
  };
}

const INDEX_FILE = "/index.html";
/** A name of an HTML file, also with the endings that Windows ignores. */
const HTML_NAME = /\.html?\.*(?::[^/]*)?$/i;

/** Whether every name in an address is written as in the file system, letter case included. */
async function hasExactNames(
  ctx: HandlerContext,
  pathname: string,
  filePath: string,
): Promise<boolean> {
  const names = normalizePath(pathname).replace(/\/$/, "");
  const opened = filePath.endsWith(names) ? names : names + INDEX_FILE;
  if (!filePath.endsWith(opened)) return false;
  let directory = filePath.slice(0, -opened.length);
  for (const name of names.split("/").filter(Boolean)) {
    let isListed = false;
    for await (const entry of ctx.adapter.fs.readDir(directory)) {
      isListed = entry.name === name;
      if (isListed) break;
    }
    if (!isListed) return false;
    directory += `/${name}`;
  }
  return true;
}

/**
 * The one address of static HTML: that of the folder for an `index.html`. Undefined if the
 * address opens no static HTML or is the only one, and null for another way to write the
 * names, which a file system that ignores letter case accepts.
 */
export async function getStaticPageAddress(
  ctx: HandlerContext,
  pathname: string,
): Promise<string | null | undefined> {
  if (!servesStaticFiles(pathname)) return undefined;
  const service = new StaticFileService();
  const folder = /^(.*)\/index\.html$/i.exec(pathname)?.[1];
  // A project that isn't on a disk is stored with exact names.
  const hasLooseNames = !isVirtualFilesystem(ctx.adapter.fs);
  const isHtmlName = HTML_NAME.test(pathname);
  const mayBeLoose = hasLooseNames && (isHtmlName || service.shouldProbeIndexPage(pathname));
  if (folder === undefined && !mayBeLoose) return undefined;

  // A file can't be told apart from another one after a failed read.
  const options = { ...getStaticFileOptions(ctx), failOnAnyError: true };
  const file = await service.resolveFile(pathname, options);
  if (!file) return undefined;
  if (!isHtmlName && !isHtmlResponse(file.contentType)) return undefined;
  if (hasLooseNames && !await hasExactNames(ctx, pathname, file.path)) return null;
  if (folder === undefined) return undefined;

  const address = folder || "/";
  const index = await service.resolveFile(address, options);
  if (!index) return undefined;
  if (index.path === file.path) return address;
  if (!hasLooseNames || index.path.toLowerCase() !== file.path.toLowerCase()) return undefined;
  // The same file under its own name, unless the folder has both names.
  return await hasExactNames(ctx, folder + INDEX_FILE, index.path) ? undefined : address;
}

export class StaticHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "StaticHandler",
    priority: PRIORITY_MEDIUM_STATIC as HandlerPriority,
    patterns: [
      { pattern: /^\/[^_].*/, method: "GET" },
      { pattern: /^\/[^_].*/, method: "HEAD" },
    ],
  };

  private staticService = new StaticFileService();

  handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    const method = req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") return Promise.resolve(this.continue());

    const url = new URL(req.url);
    const { pathname } = url;
    if (!servesStaticFiles(pathname)) return Promise.resolve(this.continue());

    return this.withProxyContext(ctx, async () => {
      const response = await this.tryServeStatic(req, url, ctx);
      return response ? this.respond(response) : this.continue();
    });
  }

  private tryServeStatic(
    req: Request,
    url: URL,
    ctx: HandlerContext,
  ): Promise<Response | null> {
    const { pathname } = url;
    return withSpan(
      "static.tryServeStatic",
      async () => {
        const method = req.method.toUpperCase();
        const isHead = method === "HEAD";
        const builder = this.createResponseBuilder(ctx)
          .withCORS(req, ctx.securityConfig?.cors);
        const resolveOptions = getStaticFileOptions(ctx);

        const result = await this.staticService.resolveFile(pathname, resolveOptions);

        if (!result) {
          if (
            pathname === "/favicon.ico" &&
            await this.staticService.resolveFile("/favicon.svg", resolveOptions)
          ) {
            return builder
              .withSecurity(ctx.securityConfig ?? undefined, req)
              .withCache("no-cache")
              .withHeaders({ location: new URL("/favicon.svg", req.url).toString() })
              .withStatus(307)
              .build();
          }

          if (isDynamicBuildFallbackPath(pathname)) return null;
          // A dotted application URL may be an API route or a page parameter.
          // Existing static bytes still win above, but a miss must reach route
          // discovery before it can become a 404. Reserved build assets have
          // no application route fallback.
          if (!isProductionBuildAssetPath(pathname)) return null;
          if (!this.staticService.isAssetRequest(pathname)) return null;

          return builder
            .withSecurity(ctx.securityConfig ?? undefined, req)
            .withCache("no-cache")
            .withContentType(
              "text/plain; charset=utf-8",
              isHead ? null : "Not Found",
              HTTP_NOT_FOUND,
            );
        }

        // The address of a built page is its folder.
        if (result.source === "dist" && pathname.endsWith("/index.html")) {
          return builder
            .withSecurity(ctx.securityConfig ?? undefined, req)
            .withCache("no-cache")
            .withHeaders({ location: pathname.slice(0, -"index.html".length) + url.search })
            .withStatus(308)
            .build();
        }

        // Static HTML is an explicitly source-authored document. Rebind its
        // inline tags to the per-response nonce so build output remains usable
        // under the CSP header emitted for this response.
        const responseData = isHtmlResponse(result.contentType)
          ? new TextEncoder().encode(
            addNonceToHtmlTags(new TextDecoder().decode(result.data), builder.nonce),
          )
          : result.data;
        const etag = computeEtag(responseData);

        applyAssetCache(builder, ctx, result.cacheStrategy);
        if (hasMatchingEtag(req, etag)) {
          return builder
            .withSecurity(ctx.securityConfig ?? undefined, req)
            .notModified(etag);
        }

        const body: BodyInit | null = isHead ? null : responseData.slice();
        const response = builder
          .withSecurity(ctx.securityConfig ?? undefined, req)
          .withETag(etag)
          .withContentType(result.contentType, body, HTTP_OK);

        this.logDebug(
          `Served static file: ${result.path}`,
          {
            contentType: result.contentType,
            cacheStrategy: result.cacheStrategy,
            size: result.data.byteLength,
            source: result.source,
          },
          ctx,
        );

        return response;
      },
      { "static.pathname": pathname, "static.projectSlug": ctx.projectSlug || "unknown" },
    );
  }
}
