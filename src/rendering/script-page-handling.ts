import { getReleaseManifestForPage } from "#veryfront/modules/server/project-browser-modules.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import { awaitAbortable, throwIfAborted } from "#veryfront/utils/abort.ts";
import { pathToFileURL } from "node:url";
import { isBuiltin } from "node:module";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
/**
 * Script Page Handling (TS/JS files)
 *
 * Handles rendering of plain TS/JS script pages that return HTML or Response objects.
 * Supports both local file imports and remote file transpilation via esbuild.
 */

import { DEFAULT_DASHBOARD_PORT, rendererLogger } from "#veryfront/utils";
import { rewriteNpmImports } from "#veryfront/transforms/npm-import-rewrites.ts";
import { dirname, isAbsolute, join, resolve } from "#veryfront/compat/path/index.ts";
import { isPathContainedBy } from "#veryfront/platform/adapters/path-containment.ts";
import { cwd } from "#veryfront/platform/compat/process.ts";
import { createError, RENDER_ERROR, toError } from "#veryfront/errors";
import { flattenRouteParams } from "#veryfront/routing";
import { escapeHtml } from "#veryfront/html/html-escape.ts";
import type {
  ComponentProps,
  EntityInfo,
  MDXFrontmatter,
  PageContext,
  RenderResult,
  ScriptPageModule,
} from "#veryfront/types";
import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { buildImportMapJson, type HTMLGenerationOptions, wrapInHTMLShell } from "#veryfront/html";
import { extractHTMLMetadata, injectHTMLContent, isFullHTMLDocument } from "#veryfront/html";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { getEsbuildLoader } from "#veryfront/utils/path-utils.ts";
import {
  hasImmutableReleaseHydrationRuntime,
  resolveProdHydrationModulePath,
} from "#veryfront/html/hydration-script-builder/prod-runtime-selection.ts";
import { getProdHydrationModulePath } from "#veryfront/html/hydration-script-builder/prod-scripts.ts";
import { computeHash } from "./utils/index.ts";
import { getModuleSourceId } from "#veryfront/modules/environment-source.ts";
import {
  arePackagesSeparate,
  getOwnModuleFolder,
  localScriptAddress,
} from "#veryfront/modules/package-copies.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { withImportContextReset } from "#veryfront/platform/compat/import-context.ts";

const logger = rendererLogger.component("script");

type ScriptModuleOutput =
  | string
  | Response
  | { html: string; frontmatter?: MDXFrontmatter; meta?: MDXFrontmatter }
  | null;

interface ScriptPageOptions {
  signal?: AbortSignal;
  mode: string;
  /** Captured peers for browser imports; local script execution uses the native loader. */
  reactPeers?: LocalReactPeerSnapshot;
  config: VeryfrontConfig;
  projectDir: string;
  /** Without it, the page names no files of its release. */
  projectId?: string;
  /** The release or branch that the page's files come from. */
  contentSourceId?: string;
  adapter: RuntimeAdapter;
  params?: Record<string, string | string[]>;
  url?: URL;
  props?: ComponentProps;
  nonce?: string;
  /** Release that owns the immutable hydration runtime for wrapped output. */
  releaseId?: string;
  /** Immutable dependency snapshot that owns all browser work for this document. */
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
}

const ESBUILD_EXTERNALS = [
  "zod",
  "node:*",
  "veryfront",
  "veryfront/*",
  "@opentelemetry/*",
];

const APP_COMPONENT_EXTENSIONS = [".tsx", ".jsx", ".ts", ".js", ".mdx", ".md"];

async function executeModuleRender(
  mod: ScriptPageModule,
  ctx: PageContext,
): Promise<ScriptModuleOutput> {
  if (typeof mod?.render === "function") return await mod.render(ctx);
  if (typeof mod?.default === "function") return await mod.default(ctx);
  if (typeof mod?.default === "string") return mod.default;
  if (typeof mod?.html === "string") return mod.html;

  throw toError(
    createError({
      type: "render",
      message:
        "Script page must export a 'render(ctx)' function, a default function, or a string HTML",
    }),
  );
}

async function collectModuleMetadata(
  mod: ScriptPageModule,
  ctx: PageContext,
): Promise<Record<string, unknown>> {
  if (typeof mod?.generateMetadata !== "function") return {};

  try {
    const generated = await mod.generateMetadata(ctx);
    return generated && typeof generated === "object" ? (generated as Record<string, unknown>) : {};
  } catch (e) {
    throwIfAborted(ctx.signal);
    const error = e instanceof Error ? e : new Error(String(e));
    logger.warn("generateMetadata threw for TS/JS page", error);

    if (error instanceof ReferenceError || error instanceof SyntaxError) {
      throw error;
    }
    // Fallback for cross-realm errors where instanceof checks fail
    if (error.name === "ReferenceError" || error.name === "SyntaxError") {
      throw error;
    }
    return {};
  }
}

function extractHtmlAndMetadata(output: ScriptModuleOutput): {
  htmlBody: string;
  outputMetadata: Record<string, unknown>;
} {
  if (typeof output === "string") return { htmlBody: output, outputMetadata: {} };

  if (output && typeof output === "object" && "html" in output && typeof output.html === "string") {
    return {
      htmlBody: output.html,
      outputMetadata: output.frontmatter || output.meta || {},
    };
  }

  if (output && typeof output === "object") {
    // HTML-escape the serialized output: object values may contain user-controlled
    // strings with markup (e.g. "<script>"), which would otherwise be injected unescaped.
    return {
      htmlBody: `<pre>${escapeHtml(JSON.stringify(output, null, 2))}</pre>`,
      outputMetadata: {},
    };
  }

  throw toError(
    createError({
      type: "render",
      message: "Unsupported script page return type",
    }),
  );
}

function buildPageContext(
  pageInfo: EntityInfo,
  slug: string,
  params?: Record<string, string | string[]>,
  url?: URL,
): PageContext {
  const flatParams = flattenRouteParams(params);

  return {
    params: flatParams,
    query: url ? Object.fromEntries(url.searchParams) : {},
    slug,
    path: pageInfo.entity.path,
    frontmatter: pageInfo.entity.frontmatter || {},
  };
}

async function resolveAppComponentPath(
  projectDir: string,
  adapter: RuntimeAdapter,
  configured: VeryfrontConfig["app"],
): Promise<string | undefined> {
  if (configured === false) return undefined;
  const paths = configured
    ? [configured]
    : APP_COMPONENT_EXTENSIONS.map((ext) => `components/app${ext}`);
  for (const path of paths) {
    const candidate = isAbsolute(path) ? path : join(projectDir, path);
    if (!isPathContainedBy(candidate, projectDir)) continue;
    if (await adapter.fs.exists(candidate)) return candidate;
  }
  return undefined;
}

function getStringMeta(meta: Record<string, unknown>, key: string): string | undefined {
  const value = meta[key];
  return typeof value === "string" ? value : undefined;
}

export async function handleScriptPage(
  pageInfo: EntityInfo,
  slug: string,
  options: ScriptPageOptions,
): Promise<RenderResult> {
  try {
    logger.debug(`Loading TS/JS page module: ${pageInfo.entity.path}`);

    const { signal } = options;
    throwIfAborted(signal);
    const mod = await awaitAbortable(
      loadScriptModule(
        pageInfo.entity.path,
        options.projectDir,
        options.adapter,
        options.mode,
        {
          projectId: options.projectId ?? options.projectDir,
          contentSourceId: options.contentSourceId?.length ? options.contentSourceId : "default",
        },
        signal,
      ),
      signal,
    );
    const ctx = { ...buildPageContext(pageInfo, slug, options.params, options.url), signal };

    let output = await awaitAbortable(executeModuleRender(mod, ctx), signal);
    const generatedMetadata = await awaitAbortable(collectModuleMetadata(mod, ctx), signal);

    if (output instanceof Response) {
      // Cancelling the pipe also cancels the producer of a streaming response.
      output = signal && output.body
        ? await new Response(output.body.pipeThrough(new TransformStream(), { signal })).text()
        : await output.text();
    }
    throwIfAborted(signal);

    const { htmlBody, outputMetadata } = extractHtmlAndMetadata(output);

    const mergedFrontmatter = {
      ...pageInfo.entity.frontmatter,
      ...outputMetadata,
      ...generatedMetadata,
    } as MDXFrontmatter;

    const appComponentPath = await awaitAbortable(
      resolveAppComponentPath(options.projectDir, options.adapter, options.config?.app),
      signal,
    );

    const fullHtml = await awaitAbortable(
      generateFullHtml(htmlBody, {
        mergedFrontmatter,
        outputMetadata,
        pageInfo,
        slug,
        appComponentPath,
        options,
      }),
      signal,
    );

    const ssrHash = await awaitAbortable(computeHash(fullHtml), signal);

    return {
      html: fullHtml,
      frontmatter: mergedFrontmatter,
      headings: [],
      nodeMap: undefined,
      stream: null,
      ssrHash,
    };
  } catch (error) {
    throwIfAborted(options.signal);
    throw RENDER_ERROR.create({
      detail: `Failed to render TS/JS page: ${
        error instanceof Error ? error.message : String(error)
      }`,
      context: { slug, error },
    });
  }
}

async function generateFullHtml(
  htmlBody: string,
  context: {
    mergedFrontmatter: MDXFrontmatter;
    outputMetadata: Record<string, unknown>;
    pageInfo: EntityInfo;
    slug: string;
    appComponentPath: string | undefined;
    options: ScriptPageOptions;
  },
): Promise<string> {
  const { mergedFrontmatter, outputMetadata, pageInfo, slug, appComponentPath, options } = context;
  const hasEnabledDependencySnapshot =
    options.dependencyPinningCacheKey?.startsWith("on:") === true;
  const releaseHydrationModulePath = options.mode === "production" &&
      hasImmutableReleaseHydrationRuntime(options.releaseId)
    ? await resolveProdHydrationModulePath({
      fs: options.adapter.fs,
      projectDir: options.projectDir,
      buildOutDir: options.config.build?.outDir,
      releaseId: options.releaseId,
    })
    : undefined;

  if (isFullHTMLDocument(htmlBody)) {
    const metadata = extractHTMLMetadata(mergedFrontmatter, undefined);
    const importMapJson = hasEnabledDependencySnapshot || options.reactPeers !== undefined ||
        getRuntimeModuleLoader(options.adapter) !== undefined
      ? await buildImportMapJson({
        adapter: options.adapter,
        reactPeers: options.reactPeers,
        projectDir: options.projectDir,
        config: options.config,
        moduleServerOrigin: options.url?.origin,
        dependencyPinningCacheKey: options.dependencyPinningCacheKey,
        dependencyPinningDependencies: options.dependencyPinningDependencies,
        dependencyPinningConfiguredVersions: options.dependencyPinningConfiguredVersions,
      })
      : undefined;
    return injectHTMLContent(htmlBody, "", metadata, {
      mode: options.mode,
      slug,
      devPort: options.config?.dev?.port ?? DEFAULT_DASHBOARD_PORT,
      pagePath: pageInfo.entity.path,
      projectDir: options.projectDir,
      nonce: options.nonce,
      importMapJson,
      dependencyPinningCacheKey: options.dependencyPinningCacheKey,
      prodHydrationModulePath: releaseHydrationModulePath,
    });
  }

  const prodHydrationModulePath = releaseHydrationModulePath ??
    (options.mode === "production" ? getProdHydrationModulePath() : undefined);

  const htmlOptions: HTMLGenerationOptions & {
    releaseAssetManifest: ReleaseAssetManifest | null;
  } = {
    adapter: options.adapter,
    releaseAssetManifest: await getReleaseManifestForPage(options.releaseId, {
      ...options,
      projectId: options.projectId,
    }),
    reactPeers: options.reactPeers,
    mode: options.mode as "development" | "production",
    config: options.config,
    moduleServerOrigin: options.url?.origin,
    nestedLayouts: [],
    appPath: appComponentPath,
    projectDir: options.projectDir,
    nonce: options.nonce,
    releaseId: options.releaseId,
    prodHydrationModulePath,
    ...(hasEnabledDependencySnapshot
      ? {
        dependencyPinningCacheKey: options.dependencyPinningCacheKey,
        dependencyPinningDependencies: options.dependencyPinningDependencies,
        dependencyPinningConfiguredVersions: options.dependencyPinningConfiguredVersions,
      }
      : {}),
  };

  return wrapInHTMLShell(
    htmlBody,
    {
      title: getStringMeta(outputMetadata, "title") ??
        pageInfo.entity.frontmatter?.title ??
        "Veryfront App",
      description: getStringMeta(outputMetadata, "description") ??
        pageInfo.entity.frontmatter?.description ??
        "",
      slug,
      frontmatter: mergedFrontmatter,
      layoutFrontmatter: undefined,
      ssrHash: undefined,
    },
    htmlOptions,
    options.params,
    options.props,
  );
}

function normalizeModulePath(modulePath: string, projectDir: string): string {
  let normalized = modulePath;

  if (!normalized.startsWith("/") && projectDir) {
    normalized = join(projectDir, normalized);
  }

  if (!normalized.startsWith("/")) {
    normalized = join(cwd(), normalized);
  }

  return normalized;
}

function createFileUrl(path: string, mode: string): string {
  const url = pathToFileURL(path);
  if (mode !== "production") url.searchParams.set("v", String(Date.now()));
  return url.href;
}

async function readFileWithFallback(
  adapter: RuntimeAdapter,
  modulePath: string,
  normalizedPath: string,
): Promise<string> {
  try {
    return await adapter.fs.readFile(modulePath);
  } catch (_) {
    /* expected: original path may not exist, try normalized path */
    try {
      return await adapter.fs.readFile(normalizedPath);
    } catch (_) {
      throw toError(
        createError({
          type: "file",
          message: `Script file not found: ${modulePath} (tried: ${normalizedPath})`,
          context: { path: modulePath },
        }),
      );
    }
  }
}

async function transpileWithEsbuild(
  source: string,
  modulePath: string,
  projectDir: string,
  adapter: RuntimeAdapter,
): Promise<string> {
  const { build } = await import("veryfront/extensions/bundler");
  const { createRelativeFsPlugin } = await import(
    "#veryfront/server/handlers/dev/files/esbuild-plugins.ts"
  );
  const loader = getEsbuildLoader(modulePath);

  const result = await build({
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    jsx: "automatic",
    jsxImportSource: "react",
    resolveExtensions: [".ts", ".tsx", ".js", ".jsx", ".mjs"],
    external: ESBUILD_EXTERNALS,
    plugins: [
      createRelativeFsPlugin(resolve(projectDir), adapter),
      {
        name: "node-builtins",
        setup(build) {
          build.onResolve(
            { filter: /.*/ },
            ({ path }) =>
              isBuiltin(path)
                ? { path: path.startsWith("node:") ? path : `node:${path}`, external: true }
                : undefined,
          );
        },
      },
    ],
    stdin: {
      contents: source,
      loader,
      resolveDir: dirname(modulePath),
      sourcefile: modulePath,
    },
  });

  const firstError = result.errors?.[0]?.text;
  if (firstError) {
    throw toError(
      createError({
        type: "render",
        message: `[Script] Build failed: ${firstError}`,
      }),
    );
  }

  return result.outputFiles?.[0]?.text ?? "export {}";
}

async function importFromTempFile(
  fs: Awaited<ReturnType<typeof createFileSystem>>,
  code: string,
  parent: string | undefined,
): Promise<ScriptPageModule> {
  const tempDir = parent
    ? join(parent, `vf-script-${crypto.randomUUID()}`)
    : await fs.makeTempDir({ prefix: "vf-script-" });
  if (parent) await fs.mkdir(tempDir, { recursive: true });
  const tempFile = join(tempDir, "module.mjs");

  await fs.writeTextFile(tempFile, code);

  try {
    return (await withImportContextReset(
      createFileUrl(tempFile, "production"),
      (address) => import(address),
    )) as ScriptPageModule;
  } finally {
    await fs.remove(tempDir, { recursive: true });
  }
}

async function loadScriptModule(
  modulePath: string,
  projectDir: string,
  adapter: RuntimeAdapter,
  mode: string,
  origin: { projectId: string; contentSourceId: string },
  signal?: AbortSignal,
): Promise<ScriptPageModule> {
  const prepared = getRuntimeModuleLoader(adapter);
  if (prepared) {
    return await prepared.importModule({ kind: "source", path: modulePath }) as ScriptPageModule;
  }
  const fs = createFileSystem();
  const normalizedPath = normalizeModulePath(modulePath, projectDir);
  // In the project's folder, the module gets the project's copy of packages.
  const folder = arePackagesSeparate()
    ? getOwnModuleFolder(
      origin.projectId,
      getModuleSourceId(origin.projectId, origin.contentSourceId),
    )
    : undefined;

  logger.debug(`Checking if file exists locally: ${normalizedPath}`);

  if (await awaitAbortable(fs.exists(normalizedPath), signal)) {
    logger.debug(`File exists locally, using direct import: ${normalizedPath}`);
    const url = createFileUrl(normalizedPath, mode);
    return (await withImportContextReset(
      folder ? localScriptAddress(url, projectDir, folder) : url,
      (address) => import(address),
    )) as ScriptPageModule;
  }

  logger.debug(`File not local, using adapter-based loading: ${modulePath}`);

  const source = await awaitAbortable(
    readFileWithFallback(adapter, modulePath, normalizedPath),
    signal,
  );
  logger.debug(`Read ${source.length} bytes from adapter`);

  const transpiled = await awaitAbortable(
    transpileWithEsbuild(source, normalizedPath, projectDir, adapter),
    signal,
  );
  logger.debug(`Transpiled ${modulePath}`);

  return importFromTempFile(fs, rewriteNpmImports(transpiled, projectDir), folder);
}
