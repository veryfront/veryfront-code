import { captureLocalReactPeers } from "#veryfront/platform/compat/react-paths.ts";
import { resolveInstalledReactRange } from "#veryfront/platform/compat/react-paths.ts";
/**
 * Module Writer
 *
 * Handles the core async transform and write pipeline for MDX ESM modules.
 * Manages module caching, HTTP bundle verification, framework bundle
 * regeneration, and dynamic import execution.
 *
 * @module build/transforms/mdx/esm-module-loader/module-writer
 */

import { contentSourceDiagnostic } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import { join, toFileUrl } from "#veryfront/compat/path";
import { primordialPromiseCatch } from "#veryfront/platform/compat/primordials/promise.ts";
import React from "react";
import { rendererLogger as logger } from "#veryfront/utils";
import {
  BUILD_FAILED,
  BUNDLE_ERROR,
  CACHE_ERROR,
  IMPORT_RESOLUTION_ERROR,
  INVALID_ARGUMENT,
} from "#veryfront/errors";
import { SpanNames } from "#veryfront/observability";
import { getErrorCollector } from "#veryfront/observability/error-collector.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { ensureCacheNodeModules, getHttpBundleCacheDir } from "#veryfront/utils/cache-dir.ts";
import { Singleflight } from "#veryfront/utils/singleflight.ts";
import { verifyCacheFileExists, writeCacheFile } from "#veryfront/utils/cache-file-ops.ts";
import { loadImportMap } from "#veryfront/modules/import-map/index.ts";
import { cacheHttpImportsToLocal, ensureHttpBundlesExist } from "../../esm/http-cache.ts";
import { ModuleSourceCapture } from "../../esm/module-source-capture.ts";
import { linkRenderModules } from "../../esm/link-render-modules.ts";
import type { RenderArtifactInput, RenderArtifactLimits } from "../../esm/render-artifacts.ts";
import {
  extractAllHttpBundlePathsRecursive,
  extractHttpBundlePaths,
} from "#veryfront/modules/react-loader/ssr-module-loader/http-bundle-helpers.ts";
import { setupSSRGlobals } from "#veryfront/rendering/ssr-globals.ts";
import { LazyJsxImportScope } from "#veryfront/transforms/mdx/esm-module-loader/lazy-jsx-imports.ts";
import type { MDXFrontmatter, MDXModule } from "../types.ts";
import type { ESMLoaderContext, MdxPreparationContext } from "./types.ts";
import type { ImportMapConfig } from "#veryfront/modules/import-map/index.ts";
import { LOG_PREFIX_MDX_LOADER, LOG_PREFIX_MDX_RENDERER } from "./constants.ts";
import { getLocalFs } from "./cache/index.ts";
import { hashString } from "./utils/hash.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { ssrVfModulesPlugin } from "../../pipeline/stages/ssr-vf-modules.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { extractFrameworkBundlePaths } from "../../shared/framework-bundle-paths.ts";
import {
  pinSameOriginSSRModuleImports,
  rewriteMdxBoundaryImports,
  rewriteMdxProjectFileImports,
  rewriteMdxRootDependencyImports,
  rewriteProjectAliasImports,
  transformJsxImports,
  transformReactToLocalPaths,
} from "./import-transformer.ts";
import {
  ensureJsxCacheSweepArmed,
  retainJsxArtifactForWrite,
  retainJsxArtifactsReferencedIn,
  withJsxArtifactLock,
  withJsxArtifactWriteCapacity,
} from "#veryfront/transforms/mdx/esm-module-loader/jsx-cache.ts";
import { buildMdxJsxCacheFileName } from "#veryfront/transforms/mdx/esm-module-loader/cache-format.ts";
import {
  findMissingFrameworkBundles,
  findVfModuleImports,
  initializeCacheDir,
  processVfModuleImports,
  resolveProjectDir,
} from "./loader-helpers.ts";
import { hasUnresolvedImports } from "./module-fetcher/nested-imports.ts";
import { usesServerClientBoundaries } from "#veryfront/rendering/rsc/server-jsx/config.ts";
import { resolveDependencyPinningSnapshot } from "#veryfront/transforms/esm/package-registry.ts";
import { buildServerExternalPackagesIdentity } from "#veryfront/config/server-external-packages.ts";
import { assertLogicalCaptureImports } from "./module-fetcher/captured-module.ts";
import {
  primordialArrayJoin,
  primordialArrayPush,
} from "#veryfront/platform/compat/primordials/array.ts";
import { withImportContextReset } from "#veryfront/platform/compat/import-context.ts";

/** Singleflight for MDX module file writes to prevent race conditions */
const mdxWriteFlight = new Singleflight<void>();
const IntrinsicMap = Map;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicString = String;
const IntrinsicObjectKeys = Object.keys;
const StringPrototypeSlice = String.prototype.slice;
const StringPrototypeLastIndexOf = String.prototype.lastIndexOf;
const StringPrototypeStartsWith = String.prototype.startsWith;
const RegExpPrototypeExec = RegExp.prototype.exec;
const MDX_LAYOUT_DECLARATION_PATTERN = /\bconst\s+MDXLayout\b/;
const MDX_LAYOUT_EXPORT_PATTERN = /export\s+\{[^}]*MDXLayout/;
const MapPrototypeDelete = Map.prototype.delete;
const MapPrototypeForEach = Map.prototype.forEach;
const MapPrototypeGet = Map.prototype.get;
const MapPrototypeHas = Map.prototype.has;
const MapPrototypeSet = Map.prototype.set;

function mapDelete<K, V>(map: Map<K, V>, key: K): boolean {
  return IntrinsicReflectApply(MapPrototypeDelete, map, [key]) as boolean;
}

function stringStartsWith(value: string, search: string): boolean {
  return IntrinsicReflectApply(StringPrototypeStartsWith, value, [search]) as boolean;
}

function stringSlice(value: string, start: number, end?: number): string {
  return IntrinsicReflectApply(StringPrototypeSlice, value, [start, end]) as string;
}

function pathBaseName(value: string): string {
  const slash = IntrinsicReflectApply(StringPrototypeLastIndexOf, value, ["/"]) as number;
  const backslash = IntrinsicReflectApply(StringPrototypeLastIndexOf, value, ["\\"]) as number;
  return stringSlice(value, (slash > backslash ? slash : backslash) + 1);
}

function regexpMatches(pattern: RegExp, value: string): boolean {
  return IntrinsicReflectApply(RegExpPrototypeExec, pattern, [value]) !== null;
}

function mapGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  return IntrinsicReflectApply(MapPrototypeGet, map, [key]) as V | undefined;
}

function mapHas<K, V>(map: Map<K, V>, key: K): boolean {
  return IntrinsicReflectApply(MapPrototypeHas, map, [key]) as boolean;
}

function mapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  IntrinsicReflectApply(MapPrototypeSet, map, [key, value]);
}

function mapValues<K, V>(map: Map<K, V>): V[] {
  const values: V[] = [];
  IntrinsicReflectApply(MapPrototypeForEach, map, [(value: V) => {
    primordialArrayPush(values, value);
  }]);
  return values;
}

function firstValues<T>(values: readonly T[], limit: number): T[] {
  const selected: T[] = [];
  for (let index = 0; index < values.length && index < limit; index++) {
    primordialArrayPush(selected, values[index]!);
  }
  return selected;
}

const temporaryParentReferences = new IntrinsicMap<string, {
  count: number;
  cleanup?: Promise<void>;
  retention: Promise<() => void>;
}>();

async function releaseTemporaryParents(releases: readonly (() => Promise<void>)[]): Promise<void> {
  for (let index = 0; index < releases.length; index++) {
    try {
      await releases[index]!();
    } catch {
      // Remaining files stay discoverable by the quota-accounted root sweep.
      // One cleanup failure must not skip other releases or mask the load error.
      try {
        logger.debug(`${LOG_PREFIX_MDX_LOADER} Temporary parent cleanup deferred`);
      } catch {
        // Project-modified logging must not interrupt the remaining releases.
      }
    }
  }
}

async function retainTemporaryParent(path: string, cacheDir: string): Promise<() => Promise<void>> {
  const entry = mapGet(temporaryParentReferences, path) ?? {
    count: 0,
    retention: retainJsxArtifactForWrite(path),
  };
  mapSet(temporaryParentReferences, path, entry);
  entry.count++;
  // A new evaluation must wait for an already-started removal before writing.
  let releasePin: () => void;
  try {
    await entry.cleanup;
    releasePin = await entry.retention;
  } catch (error) {
    if (--entry.count === 0) mapDelete(temporaryParentReferences, path);
    throw error;
  }
  return async () => {
    if (--entry.count !== 0) return;
    entry.cleanup = primordialPromiseCatch(getLocalFs().remove(path), () => undefined);
    await entry.cleanup;
    if (entry.count === 0) {
      releasePin();
      mapDelete(temporaryParentReferences, path);
    }
    // Parent files share the durable JSX scan and quota. A transient removal
    // failure or process exit leaves a discoverable, age-bounded artifact.
    ensureJsxCacheSweepArmed(cacheDir);
  };
}

export function buildMdxModuleNamespaceKey(
  projectId: string,
  reactVersion: string,
  dependencyPinningCacheKey?: string,
  moduleServerOrigin?: string,
  serverExternalPackages?: readonly string[],
): Promise<string> {
  const pinIdentity = dependencyPinningCacheKey !== undefined &&
      stringStartsWith(dependencyPinningCacheKey, "on:")
    ? `:pins-${dependencyPinningCacheKey}`
    : "";
  const originIdentity = dependencyPinningCacheKey !== undefined &&
      stringStartsWith(dependencyPinningCacheKey, "on:") && moduleServerOrigin
    ? `:origin-${moduleServerOrigin}`
    : "";
  const serverExternalPackagesIdentity = buildServerExternalPackagesIdentity(
    serverExternalPackages,
  );
  const externalIdentity = serverExternalPackagesIdentity
    ? `:server-externals-${serverExternalPackagesIdentity}`
    : "";
  return computeHash(
    `${projectId}:react-${reactVersion}${pinIdentity}${originIdentity}${externalIdentity}`,
  );
}

export async function buildMdxModuleCacheIdentity(
  esmCacheDir: string,
  projectId: string,
  reactVersion: string,
  rewrittenCode: string,
  dependencyPinningCacheKey?: string,
  moduleServerOrigin?: string,
  serverExternalPackages?: readonly string[],
): Promise<{
  namespaceKey: string;
  codeHash: string;
  compositeKey: string;
  namespaceDir: string;
  filePath: string;
  importUrl: string;
}> {
  const namespaceKey = await buildMdxModuleNamespaceKey(
    projectId,
    reactVersion,
    dependencyPinningCacheKey,
    moduleServerOrigin,
    serverExternalPackages,
  );
  const codeHash = hashString(rewrittenCode);
  const namespaceDir = join(esmCacheDir, namespaceKey);
  const filePath = join(namespaceDir, `${codeHash}.mjs`);
  return {
    namespaceKey,
    codeHash,
    compositeKey: `${namespaceDir}:${codeHash}`,
    namespaceDir,
    filePath,
    importUrl: `${toFileUrl(filePath).href}?v=${codeHash}`,
  };
}

/**
 * Cache HTTP imports to local file:// paths for SSR.
 *
 * - Deno runtime: Supports HTTP imports natively, skip caching to avoid
 *   creating pod-specific file:// paths that break distributed caching.
 * - Deno compiled binary: CANNOT dynamically import HTTP URLs at runtime,
 *   so we must cache them to local file:// paths (like Node.js/Bun).
 * - Node.js/Bun: Must cache HTTP imports to local file:// paths.
 *
 * Note: We always cache HTTP imports for consistency between compiled and
 * non-compiled modes, allowing them to share the same cache.
 */
async function cacheHttpImports(
  code: string,
  importMap: ImportMapConfig,
  context: Pick<MdxPreparationContext, "reactVersion" | "serverExternalPackages" | "reactPeers">,
  sourceCapture?: ModuleSourceCapture,
): Promise<string> {
  const result = await cacheHttpImportsToLocal(code, {
    cacheDir: getHttpBundleCacheDir(),
    importMap,
    reactVersion: context.reactVersion,
    reactPeers: context.reactPeers,
    localReact: !sourceCapture,
    serverExternalPackages: context.serverExternalPackages,
  }, sourceCapture);
  return result.code;
}

/**
 * Verify an MDX module cache file, mirroring the SSR loader's handling of the
 * throwing `verifyCacheFileExists`: a genuinely absent file returns `false`,
 * while an operational stat failure (EACCES, EIO, ...) drops the stale
 * in-memory module index entry — so a repaired filesystem cannot keep routing
 * requests to untrusted metadata — and is rethrown inside the CACHE_ERROR
 * taxonomy with the original error attached as `cause`.
 */
async function verifyMdxCacheFile(
  localFs: Parameters<typeof verifyCacheFileExists>[0],
  filePath: string,
  context: Partial<Pick<ESMLoaderContext, "moduleCache">>,
  compositeKey: string,
): Promise<boolean> {
  try {
    return await verifyCacheFileExists(localFs, filePath, "MDX-ESM-LOADER");
  } catch (error) {
    try {
      context.moduleCache?.delete(compositeKey);
    } catch (invalidationError) {
      logger.warn(`${LOG_PREFIX_MDX_LOADER} Failed to invalidate module cache entry`, {
        compositeKey,
        error: invalidationError,
      });
    }
    throw CACHE_ERROR.create({
      detail: "MDX module cache file inspection failed",
      cause: error,
    });
  }
}

/** Internal test seam for cache verification error handling. */
export const __moduleWriterInternals = {
  verifyMdxCacheFile,
  releaseTemporaryParents,
  retainTemporaryParent,
};

/**
 * Final root source and verified cache location, before tenant code is evaluated.
 * The source survives root cache eviction; dependencies are not captured or leased.
 * A generation owner must also capture them before publishing a complete graph.
 */
export interface PreparedMdxModule {
  readonly filePath: string;
  readonly importUrl: string;
  /** Final transformed root bytes, including generated exports and rewritten imports. */
  readonly source: string;
}

/** Prepare an MDX artifact without importing it or consulting cached exports. */
export function prepareModuleESM(
  compiledProgramCode: string,
  context: MdxPreparationContext,
): Promise<PreparedMdxModule> {
  return writeModuleESM(compiledProgramCode, context);
}

/**
 * Prepare a closed, relocatable graph without evaluating tenant code.
 *
 * One owner accounts for the root and scoped project, framework, and HTTP
 * dependencies. Compilation caches retain logical references, which resolve
 * through the scoped source readers on every preparation. Raw file imports
 * are rejected before resolvers emit owned URLs. This does not crawl cache
 * files or fall back to host loading.
 */
export async function prepareModuleGraphESM(
  compiledProgramCode: string,
  context: MdxPreparationContext,
  limits: RenderArtifactLimits,
): Promise<RenderArtifactInput> {
  const budget = { maxEntries: limits.maxEntries, maxBytes: limits.maxBytes };
  const capture = new ModuleSourceCapture(budget);
  try {
    const prepared = await writeModuleESM(compiledProgramCode, { ...context }, undefined, capture);
    const root = toFileUrl(prepared.filePath).href;
    capture.record(root, prepared.source);
    return await linkRenderModules({ modules: capture.take(), entrypoints: [root] }, budget);
  } finally {
    capture.discard();
  }
}

export function doLoadModuleESM(
  compiledProgramCode: string,
  context: ESMLoaderContext,
): Promise<MDXModule> {
  return writeModuleESM(compiledProgramCode, context, context.moduleCache);
}

function writeModuleESM(
  compiledProgramCode: string,
  context: MdxPreparationContext,
  moduleCache?: undefined,
  sourceCapture?: ModuleSourceCapture,
): Promise<PreparedMdxModule>;
function writeModuleESM(
  compiledProgramCode: string,
  context: ESMLoaderContext,
  moduleCache: ESMLoaderContext["moduleCache"],
): Promise<MDXModule>;
async function writeModuleESM(
  compiledProgramCode: string,
  context: MdxPreparationContext,
  moduleCache?: ESMLoaderContext["moduleCache"],
  sourceCapture?: ModuleSourceCapture,
): Promise<PreparedMdxModule | MDXModule> {
  context = {
    ...context,
    reactPeers: sourceCapture ? undefined : context.reactPeers ?? captureLocalReactPeers(),
  };
  const loadStart = performance.now();
  const projectSlug = context.projectSlug || "unknown";

  logger.debug(`${LOG_PREFIX_MDX_LOADER} loadModuleESM START`, { projectSlug });

  /** Releases the JSX artifacts this render pins once its import settles. */
  let releaseJsxArtifacts: (() => void) | undefined;
  const lazyJsxImports = new LazyJsxImportScope();
  const temporaryParentFiles = new IntrinsicMap<string, () => Promise<void>>();

  try {
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: Detect adapter START`, { projectSlug });
    if (!context.adapter) {
      const { runtime } = await import("#veryfront/platform/adapters/detect.ts");
      context.adapter = await runtime.get();
    }
    const adapter = context.adapter;
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: Detect adapter DONE`, { projectSlug });

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: initializeCacheDir START`, { projectSlug });
    const esmCacheDir = await initializeCacheDir(context);
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: initializeCacheDir DONE`, { projectSlug });

    let rewritten = await rewriteProjectAliasImports(compiledProgramCode);

    const projectDir = resolveProjectDir(context);
    const dependencyPinningSource = context.dependencyPinningSource ?? projectDir;
    const dependencySnapshot = await resolveDependencyPinningSnapshot(
      dependencyPinningSource,
      context.dependencyPinningCacheKey,
      context.dependencyPinningDependencies,
      context.dependencyPinningConfiguredVersions,
    );
    const effectiveContext = {
      ...context,
      moduleCache,
      moduleServerOrigin: stringStartsWith(dependencySnapshot.cacheKey, "on:")
        ? context.moduleServerOrigin
        : undefined,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource,
    };
    if (!effectiveContext.projectId) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Missing projectId for MDX module cache (projectSlug: ${effectiveContext.projectSlug})`,
      });
    }
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: loadImportMap START`, { projectSlug });
    const importMap = await loadImportMap(projectDir, adapter);
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: loadImportMap DONE`, { projectSlug });

    if (usesServerClientBoundaries(dependencyPinningSource)) {
      rewritten = await rewriteMdxBoundaryImports(rewritten, projectDir, !sourceCapture);
    }
    if (!sourceCapture && context.isLocalProject) {
      rewritten = await rewriteMdxProjectFileImports(
        rewritten,
        projectDir,
        esmCacheDir,
        adapter,
      );
    }
    const effectiveReactVersion = effectiveContext.reactVersion ??
      effectiveContext.reactPeers?.versions.react ?? resolveInstalledReactRange() ??
      REACT_DEFAULT_VERSION;
    rewritten = await rewriteMdxRootDependencyImports(rewritten, importMap, {
      projectDir,
      projectId: effectiveContext.projectId,
      reactVersion: effectiveReactVersion,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource,
      serverExternalPackages: effectiveContext.serverExternalPackages,
    });
    rewritten = await pinSameOriginSSRModuleImports(
      rewritten,
      dependencySnapshot.cacheKey,
      effectiveContext.moduleServerOrigin,
    );
    if (sourceCapture) await assertLogicalCaptureImports(rewritten, false);

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: processVfModuleImports START`, { projectSlug });
    const vfModuleImports = findVfModuleImports(rewritten);
    const strictMissingModules = effectiveContext.strictMissingModules ?? true;
    rewritten = await withSpan(
      SpanNames.MDX_PROCESS_VF_MODULES,
      () =>
        processVfModuleImports(
          rewritten,
          vfModuleImports,
          effectiveContext,
          projectDir,
          strictMissingModules,
          sourceCapture,
        ),
      { "mdx.vf_module_count": vfModuleImports.length },
    );
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: processVfModuleImports DONE`, { projectSlug });

    // Raw file URLs do not establish source ownership. Capture resolves logical
    // project/framework references above and never invokes this legacy reader.
    if (!sourceCapture) {
      logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: transformJsxImports START`, { projectSlug });
      rewritten = await withSpan(
        SpanNames.MDX_TRANSFORM_JSX,
        () =>
          transformJsxImports(
            rewritten,
            adapter,
            esmCacheDir,
            projectDir,
            effectiveContext.reactPeers,
            effectiveReactVersion,
            context.isLocalProject
              ? (code) =>
                processVfModuleImports(
                  code,
                  findVfModuleImports(code),
                  effectiveContext,
                  projectDir,
                  strictMissingModules,
                )
              : undefined,
          ),
        { "mdx.project_slug": projectSlug },
      );
      logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: transformJsxImports DONE`, { projectSlug });

      // Keep legacy dependencies pinned while transformation and import settle.
      // Captured graphs own their bytes and must not read the host JSX cache.
      releaseJsxArtifacts = await retainJsxArtifactsReferencedIn(rewritten, esmCacheDir, false);
      if (moduleCache) {
        // Only host evaluation consumes this temporary bridge. Preparation
        // returns a root for later use, after this scope has been released.
        rewritten = await lazyJsxImports.rewrite(rewritten, esmCacheDir);
      }
    }

    if (
      regexpMatches(MDX_LAYOUT_DECLARATION_PATTERN, rewritten) &&
      !regexpMatches(MDX_LAYOUT_EXPORT_PATTERN, rewritten)
    ) {
      rewritten += "\nexport { MDXLayout as __vfLayout };\n";
    }

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: cacheHttpImports START`, { projectSlug });
    rewritten = await withSpan(
      SpanNames.MDX_CACHE_HTTP,
      () =>
        cacheHttpImports(
          rewritten,
          importMap,
          effectiveContext,
          sourceCapture,
        ),
      { "mdx.project_slug": projectSlug },
    );
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: cacheHttpImports DONE`, { projectSlug });

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: transformReactToLocalPaths START`, {
      projectSlug,
    });
    if (!sourceCapture) {
      rewritten = await transformReactToLocalPaths(rewritten, effectiveContext.reactPeers);
    }
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: transformReactToLocalPaths DONE`, { projectSlug });

    const cacheIdentity = await buildMdxModuleCacheIdentity(
      esmCacheDir,
      effectiveContext.projectId,
      effectiveReactVersion,
      rewritten,
      dependencySnapshot.cacheKey,
      effectiveContext.moduleServerOrigin,
      effectiveContext.serverExternalPackages,
    );
    let codeHash = cacheIdentity.codeHash;
    let compositeKey = cacheIdentity.compositeKey;

    const cached = moduleCache?.get(compositeKey);
    if (cached) {
      logger.debug(`${LOG_PREFIX_MDX_LOADER} Module cache hit`, { projectSlug, compositeKey });
      return cached as MDXModule;
    }
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Module cache miss`, { projectSlug, compositeKey });

    const unresolved = hasUnresolvedImports(rewritten);
    if (unresolved.count > 0) {
      const errorMsg = `MDX has ${unresolved.count} unresolved module imports: ${
        primordialArrayJoin(firstValues(unresolved.paths, 5), ", ")
      }`;
      logger.error(`${LOG_PREFIX_MDX_RENDERER} ${errorMsg}`);
      throw IMPORT_RESOLUTION_ERROR.create({ detail: errorMsg });
    }

    const nsDir = cacheIdentity.namespaceDir;
    const localFs = getLocalFs();

    const parentFilePath = async (hash: string): Promise<string> => {
      const path = lazyJsxImports.hasRegistrations
        ? join(esmCacheDir, buildMdxJsxCacheFileName(join(nsDir, hash), hash))
        : join(nsDir, `${hash}.mjs`);
      // Bridge identities are host-private, but unchanged modules must reuse
      // their native URL within the host. Retire files after all evaluations.
      if (lazyJsxImports.hasRegistrations && !mapHas(temporaryParentFiles, path)) {
        mapSet(temporaryParentFiles, path, await retainTemporaryParent(path, esmCacheDir));
      }
      return path;
    };
    const writeParentFile = (path: string, code: string): Promise<boolean> => {
      if (!lazyJsxImports.hasRegistrations) {
        return writeCacheFile(localFs, path, code, "MDX-ESM-LOADER");
      }
      return withJsxArtifactWriteCapacity(
        esmCacheDir,
        path,
        (assertQuotaOwned) =>
          withJsxArtifactLock(path, async (assertArtifactOwned) => {
            await assertQuotaOwned();
            await assertArtifactOwned();
            return await writeCacheFile(localFs, path, code, "MDX-ESM-LOADER");
          }),
      );
    };
    let filePath = await parentFilePath(codeHash);

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: mdxWriteFlight START`, { projectSlug, filePath });
    await mdxWriteFlight.do(filePath, async () => {
      // Check if file already exists (written by another request)
      if (await verifyMdxCacheFile(localFs, filePath, effectiveContext, compositeKey)) {
        logger.debug(`${LOG_PREFIX_MDX_LOADER} File exists, skipping write`, {
          projectSlug,
          filePath,
        });
        return;
      }

      logger.debug(`${LOG_PREFIX_MDX_LOADER} Writing module file`, { projectSlug, filePath });
      const written = await writeParentFile(filePath, rewritten);
      if (!written) {
        throw BUILD_FAILED.create({ detail: `Failed to write MDX module cache file: ${filePath}` });
      }
    });
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: mdxWriteFlight DONE`, { projectSlug, filePath });

    if (sourceCapture) {
      // The linker uses captured bytes, not cache file existence. Legacy host
      // import recovery scans may read uncaptured files and do not apply here.
      return Object.freeze({
        filePath,
        importUrl: `${toFileUrl(filePath).href}?v=${codeHash}`,
        source: rewritten,
      });
    }

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: dynamic import START`, {
      projectSlug,
      filePath,
      codePreview: stringSlice(rewritten, 0, 200),
    });

    if (moduleCache) setupSSRGlobals();

    // Ensure bare specifiers (e.g. 'react') resolve from cache dir on Node.js
    await ensureCacheNodeModules();

    // Proactively ensure all HTTP bundles exist before import.
    // All modules now use local file:// paths for consistency between
    // compiled and non-compiled modes (shared cache).
    // We use recursive extraction to find bundles imported by VF modules too.
    {
      // Extract HTTP bundles from MDX code AND any VF modules it imports (recursively)
      const bundlePaths = await extractAllHttpBundlePathsRecursive(rewritten);
      if (bundlePaths.length > 0) {
        logger.debug(`${LOG_PREFIX_MDX_LOADER} Checking HTTP bundles (recursive scan)`, {
          count: bundlePaths.length,
          projectSlug,
        });

        const cacheDir = getHttpBundleCacheDir();
        const failed = await ensureHttpBundlesExist(bundlePaths, cacheDir);

        if (failed.length > 0) {
          // Recovery: re-run HTTP caching to re-fetch expired bundles from esm.sh.
          // This happens when distributed cache entries expire (24h TTL) and the local
          // disk files are missing (pod restart / new deployment).
          logger.warn(
            `${LOG_PREFIX_MDX_LOADER} ${failed.length} HTTP bundle(s) missing, re-fetching from network`,
            {
              failed,
              projectSlug,
            },
          );

          const originalFilePath = filePath;
          const refreshResult = await cacheHttpImportsToLocal(rewritten, {
            cacheDir,
            importMap,
            reactVersion: effectiveContext.reactVersion,
            reactPeers: effectiveContext.reactPeers,
            localReact: !sourceCapture,
            serverExternalPackages: effectiveContext.serverExternalPackages,
          }, sourceCapture);
          rewritten = refreshResult.code;

          // Re-write the module file with refreshed HTTP bundle paths
          const refreshedHash = hashString(rewritten);
          const refreshedPath = await parentFilePath(refreshedHash);
          await mdxWriteFlight.do(refreshedPath, async () => {
            const written = await writeParentFile(refreshedPath, rewritten);
            if (!written) {
              throw BUILD_FAILED.create({
                detail: `Failed to write refreshed MDX module cache file: ${refreshedPath}`,
              });
            }
          });

          filePath = refreshedPath;
          codeHash = refreshedHash;
          compositeKey = `${cacheIdentity.namespaceDir}:${codeHash}`;

          // Clean up orphaned module file if path changed
          if (
            refreshedPath !== originalFilePath && !mapHas(temporaryParentFiles, originalFilePath)
          ) {
            void primordialPromiseCatch(
              getLocalFs().remove(originalFilePath),
              (error) =>
                logger.debug(`${LOG_PREFIX_MDX_LOADER} orphaned module file cleanup failed`, {
                  originalFilePath,
                  error,
                }),
            );
          }

          // Verify bundles exist after re-fetch
          const refreshedBundles = extractHttpBundlePaths(rewritten);
          if (refreshedBundles.length > 0) {
            const stillFailed = await ensureHttpBundlesExist(refreshedBundles, cacheDir);
            if (stillFailed.length > 0) {
              throw BUNDLE_ERROR.create({
                detail: `Failed to recover ${stillFailed.length} HTTP bundle(s) after re-fetch: ${
                  primordialArrayJoin(stillFailed, ", ")
                }`,
              });
            }
          }
        }
      }
    }

    // Check for missing framework bundles (SSR VF modules).
    // These are file:// imports to the framework/ subdirectory that were
    // generated by the SSR VF modules transform. If the distributed cache
    // returns code with stale file:// paths, those files may not exist on this pod.
    const frameworkBundlePaths = extractFrameworkBundlePaths(rewritten);
    if (frameworkBundlePaths.length > 0) {
      const missingBundles = await findMissingFrameworkBundles(frameworkBundlePaths);
      if (missingBundles.length > 0) {
        logger.warn(
          `${LOG_PREFIX_MDX_LOADER} ${missingBundles.length} framework bundle(s) missing, regenerating`,
          {
            projectSlug,
            missing: firstValues(missingBundles, 3),
            total: frameworkBundlePaths.length,
          },
        );

        // Re-run the SSR VF modules transform to regenerate framework bundles.
        // This happens when distributed cache returns code from another pod with different file paths.
        const originalFilePath = filePath;

        // The SSR VF modules plugin only uses a subset of TransformContext fields.
        // We cast to avoid creating unnecessary fields.
        const transformCtx = {
          code: rewritten,
          filePath: filePath,
          projectDir,
          target: "ssr" as const,
          reactPeers: effectiveContext.reactPeers,
          reactVersion: effectiveReactVersion,
        } as Parameters<typeof ssrVfModulesPlugin.transform>[0];

        rewritten = await ssrVfModulesPlugin.transform(transformCtx);

        // Re-write the module file with regenerated framework bundle paths
        const refreshedHash = hashString(rewritten);
        const refreshedPath = await parentFilePath(refreshedHash);
        await mdxWriteFlight.do(refreshedPath, async () => {
          const written = await writeParentFile(refreshedPath, rewritten);
          if (!written) {
            throw BUILD_FAILED.create({
              detail: `Failed to write regenerated MDX module cache file: ${refreshedPath}`,
            });
          }
        });

        filePath = refreshedPath;
        codeHash = refreshedHash;
        compositeKey = `${cacheIdentity.namespaceDir}:${codeHash}`;

        // Clean up orphaned module file if path changed
        if (refreshedPath !== originalFilePath && !mapHas(temporaryParentFiles, originalFilePath)) {
          void primordialPromiseCatch(
            getLocalFs().remove(originalFilePath),
            (error) =>
              logger.debug(`${LOG_PREFIX_MDX_LOADER} orphaned module file cleanup failed`, {
                originalFilePath,
                error,
              }),
          );
        }

        // Verify bundles now exist
        const stillMissing = await findMissingFrameworkBundles(
          extractFrameworkBundlePaths(rewritten),
        );
        if (stillMissing.length > 0) {
          throw BUNDLE_ERROR.create({
            detail: `Failed to regenerate ${stillMissing.length} framework bundle(s): ${
              stillMissing[0]
            }`,
          });
        }

        logger.debug(`${LOG_PREFIX_MDX_LOADER} Framework bundles regenerated successfully`, {
          projectSlug,
          count: missingBundles.length,
        });
      }
    }

    // Verify the cache file exists before attempting dynamic import
    const fileExists = await verifyMdxCacheFile(localFs, filePath, effectiveContext, compositeKey);
    if (!fileExists) {
      throw CACHE_ERROR.create({
        detail: `MDX module cache file missing before import: ${filePath}`,
      });
    }

    const importUrl = `${toFileUrl(filePath).href}?v=${codeHash}`;
    if (!moduleCache) {
      return Object.freeze({ filePath, importUrl, source: rewritten });
    }

    const mod = await withSpan(
      SpanNames.MDX_DYNAMIC_IMPORT,
      () => withImportContextReset(importUrl, (address) => import(address)),
      { "mdx.file_path": pathBaseName(filePath) || filePath },
    ) as Record<string, unknown> & { __vfLayout?: React.ComponentType };

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Step: dynamic import DONE`, {
      projectSlug,
      exports: IntrinsicObjectKeys(mod),
    });

    const result: MDXModule = {
      ...mod,
      default: mod?.default as React.ComponentType<unknown> | undefined,
      MDXContent: mod?.MDXContent as React.ComponentType<unknown> | undefined,
      frontmatter: mod?.frontmatter as MDXFrontmatter | undefined,
      headings: mod?.headings as Array<{ text: string; level: number }> | undefined,
      title: mod?.title as string | undefined,
      description: mod?.description as string | undefined,
      layout: mod?.layout as string | boolean | React.ComponentType | undefined,
      MDXLayout: (mod?.MDXLayout || mod?.__vfLayout) as React.ComponentType<unknown> | undefined,
      MainLayout: mod?.MainLayout as React.ComponentType<unknown> | undefined,
    };

    moduleCache.set(compositeKey, result);

    logger.debug(`${LOG_PREFIX_MDX_LOADER} loadModuleESM completed`, {
      durationMs: (performance.now() - loadStart).toFixed(1),
    });

    return result;
  } catch (error) {
    logger.error(
      `${LOG_PREFIX_MDX_RENDERER} MDX ESM load failed:`,
      contentSourceDiagnostic(error) ?? error,
    );

    // Capture compile error for MCP flywheel
    const errorMsg = error instanceof Error ? error.message : IntrinsicString(error);
    getErrorCollector().addCompileError(errorMsg, context.projectSlug || "mdx");

    throw error;
  } finally {
    releaseJsxArtifacts?.();
    lazyJsxImports.release();
    await releaseTemporaryParents(mapValues(temporaryParentFiles));
  }
}
