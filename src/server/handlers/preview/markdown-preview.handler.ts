/**
 * Markdown Preview Handler
 *
 * Serves standalone markdown files (*.md) with GitHub-style preview rendering.
 * Only active in preview/local dev mode. Files in pages/ or app/ are excluded,
 * and hidden files are not previewed.
 *
 * The document is compiled to sanitized HTML and never imported, so a preview
 * needs no project code execution. Only a custom 404 page does.
 *
 * @module server/handlers/preview/markdown-preview-handler
 */

import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import { serverLogger } from "#veryfront/utils";
import { HTTP_OK } from "#veryfront/utils/constants/index.ts";
import { contentSourceDiagnostic } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import { compileMarkdownRuntime } from "#veryfront/transforms/md/compiler/md-compiler.ts";
import { extract } from "#std/front-matter/yaml.ts";
import { tryNotFoundFallback } from "../request/ssr/not-found-fallback.ts";
import { NotFoundHandler } from "../response/not-found.ts";
import { generateMarkdownHtml } from "./markdown-html-generator.ts";
import { validateLexicalPath, validatePath, ValidationPresets } from "#veryfront/security";
import { isPageFileOf } from "#veryfront/utils/route-path-utils.ts";
import { requiresIsolatedProjectRuntime } from "#veryfront/security/project-locality.ts";
import { createSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import { isHiddenPath, isInPageDirectory } from "../request/route-visibility-policy.ts";
import { markdownPreviewOwnsDocumentPathname } from "../request/ssr/document-ownership.ts";
import {
  ensurePreviewDocumentSourceSnapshot,
  finishPreviewDocumentSourceSnapshot,
} from "../request/source-snapshot-freshness.ts";
import { PageResolver } from "#veryfront/rendering/page-resolution/page-resolver.ts";

const logger = serverLogger.component("markdown-preview-handler");

// Priority 900: between MEDIUM (600) and LOW/SSR (1000)
const PRIORITY_MARKDOWN_PREVIEW = 900 as HandlerPriority;
const MAX_DOCUMENT_OWNERSHIP_RECLASSIFICATIONS = 3;

export class MarkdownPreviewHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "MarkdownPreviewHandler",
    priority: PRIORITY_MARKDOWN_PREVIEW,
    patterns: [{ pattern: /\.md$/, method: "GET" }],
    enabled: (ctx) => ctx.isLocalProject || ctx.requestContext?.mode === "preview",
  };

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    const result = await this.preview(req, ctx);
    const { pathname } = new URL(req.url);
    // A hidden Markdown file is never a page, as on released sites. This handler
    // sees every request, so leave other addresses alone.
    const hidden = /\.md\/*$/.test(pathname) && !pathname.startsWith("/_") &&
      isHiddenPath(pathname);
    return result.continue && hidden ? await new NotFoundHandler().handle(req, ctx) : result;
  }

  private async preview(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    const url = new URL(req.url);
    const pathname = url.pathname;

    if (!markdownPreviewOwnsDocumentPathname(pathname)) {
      logger.debug("Skipping - not a standalone Markdown document", { pathname });
      return this.continue();
    }

    const filePath = pathname.replace(/^\//, "");
    if (isInPageDirectory(filePath, ctx.config)) return this.continue();

    const pathResult = validateLexicalPath(filePath, {
      baseDir: ctx.projectDir,
    });

    if (!pathResult.valid) {
      logger.warn("Path traversal blocked in markdown preview", { pathname, filePath });
      return this.continue();
    }

    logger.debug("Attempting to serve", {
      pathname,
      filePath,
      projectDir: ctx.projectDir,
      projectSlug: ctx.projectSlug,
    });

    return await this.withProxyContext(
      ctx,
      () => this.renderCurrentMarkdown(req, ctx, filePath, url),
      { requireToken: true },
    );
  }

  private async renderCurrentMarkdown(
    req: Request,
    ctx: HandlerContext,
    filePath: string,
    url: URL,
  ): Promise<HandlerResult> {
    for (
      let attempts = 0;
      attempts <= MAX_DOCUMENT_OWNERSHIP_RECLASSIFICATIONS;
      attempts++
    ) {
      let reclassify = await ensurePreviewDocumentSourceSnapshot(ctx);
      if (reclassify === undefined) {
        const rendered = await this.renderMarkdown(req, ctx, filePath, url);
        // Rendering can cross an edit after the pre-render freshness check.
        // Validate the retained generation outside renderMarkdown's error-to-
        // continue catch so a mixed-generation document fails closed.
        reclassify = await finishPreviewDocumentSourceSnapshot(ctx);
        if (reclassify === undefined) return rendered;
      }
      if (attempts === MAX_DOCUMENT_OWNERSHIP_RECLASSIFICATIONS) {
        throw createSourceSnapshotChangedError(
          `The source snapshot for "${ctx.projectSlug}" changed during Markdown document ownership classification or rendering ${MAX_DOCUMENT_OWNERSHIP_RECLASSIFICATIONS} times, so this request cannot safely render it.`,
        );
      }
      const reclassified = await reclassify();
      if (reclassified.response || !reclassified.continue) return reclassified;
    }

    throw createSourceSnapshotChangedError(
      `The source snapshot for "${ctx.projectSlug}" could not be stabilized.`,
    );
  }

  private async renderMarkdown(
    req: Request,
    ctx: HandlerContext,
    filePath: string,
    url: URL,
  ): Promise<HandlerResult> {
    try {
      const fs = ctx.adapter.fs;
      const stableAdapter = { fs } as typeof ctx.adapter;
      const resolveFile = fs.resolveFile;
      const resolvedPath = resolveFile ? await resolveFile.call(fs, filePath) : null;

      if (resolveFile) {
        logger.debug("resolveFile result", { filePath, resolvedPath });
      }

      const admittedPath = resolvedPath ?? filePath;
      const pathResult = await validatePath(admittedPath, {
        ...ValidationPresets.internal(ctx.projectDir),
        adapter: stableAdapter,
      });
      if (!pathResult.valid || !pathResult.canonicalPath) {
        logger.warn("Physical path validation blocked markdown preview", {
          filePath,
          resolvedPath,
        });
        return this.continue();
      }

      // An adapter may answer with a page, which has an address of its own.
      const isOtherFile = resolvedPath !== null &&
        !(resolvedPath.endsWith(".md") &&
          isPageFileOf(resolvedPath, filePath.replace(/\.md$/, ""), ctx.projectDir));
      const hidden = isOtherFile || isHiddenPath(filePath) || isHiddenPath(admittedPath);

      let content: string | undefined;
      try {
        if (!hidden) content = await fs.readFile(pathResult.canonicalPath);
      } catch (_) {
        /* expected: markdown file may not exist */
      }
      if (content === undefined) {
        logger.debug("File not found", { filePath, resolvedPath });

        // A dotted pathname can still be a declared dynamic page (for
        // example /items/readme.md). Let SSR resolve that page before this
        // handler emits a custom 404 fallback.
        const pageResolver = new PageResolver({
          projectDir: ctx.projectDir,
          projectId: ctx.projectId,
          config: ctx.config ?? {},
          adapter: ctx.adapter,
        });
        if (!hidden && await pageResolver.pageExists(filePath, { signal: req.signal })) {
          return this.continue();
        }

        // A custom 404 page is project code, so serve the framework's own page
        // when this runtime may not run it.
        if (requiresIsolatedProjectRuntime(ctx)) {
          return await new NotFoundHandler().handle(req, ctx);
        }

        const builder = this.createResponseBuilder(ctx);
        const notFoundResponse = await tryNotFoundFallback(req, filePath, ctx, builder);
        if (notFoundResponse) return this.respond(notFoundResponse);

        return this.continue();
      }

      let frontmatter: Record<string, unknown> = {};
      let body = content;

      try {
        const extracted = extract(content);
        frontmatter = extracted.attrs as Record<string, unknown>;
        body = extracted.body;
      } catch (_) {
        /* expected: no frontmatter or malformed YAML */
      }

      if (frontmatter.prose === false) {
        logger.debug("Skipping - prose: false", { filePath });
        return this.continue();
      }

      const bundle = await compileMarkdownRuntime(
        "development",
        ctx.projectDir,
        body,
        frontmatter,
        filePath,
        "server",
      );

      const responseBuilder = this.createResponseBuilder(ctx);
      const html = generateMarkdownHtml({
        rawHtml: bundle.rawHtml || "",
        title: frontmatter.title != null ? String(frontmatter.title) : filePath,
        description: frontmatter.description != null ? String(frontmatter.description) : "",
        request: req,
        url,
        projectId: ctx.projectSlug || ctx.projectId || "markdown-preview",
        filePath,
        nonce: responseBuilder.nonce,
      });

      responseBuilder
        .withCache("no-cache")
        .withSecurity(ctx.securityConfig ?? undefined, req);
      const response = responseBuilder.withContentType("text/html; charset=utf-8", html, HTTP_OK);

      logger.debug("Serving markdown preview", {
        filePath,
        htmlLength: html.length,
      });

      return this.respond(response);
    } catch (error) {
      logger.error("Error rendering markdown", contentSourceDiagnostic(error) ?? error);
      return this.continue();
    }
  }
}
