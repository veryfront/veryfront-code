import { SERVER_JSX_IMPORT_SOURCE } from "#veryfront/rendering/rsc/server-jsx/source.ts";
import { serverClientBoundaryScope } from "#veryfront/rendering/rsc/server-jsx/config.ts";
import { usesExperimentalDecorators } from "../shared/decorator-options.ts";
import { DEFAULT_REACT_VERSION } from "../esm/react-cdn.ts";
import { captureLocalReactPeers } from "#veryfront/platform/compat/react-paths.ts";
/**
 * Transforms Pipeline
 *
 * @module transforms/pipeline
 */

import {
  generateCacheKey,
  getCachedTransformAsync,
  setCachedTransformAsync,
  toServerTransformKey,
} from "../esm/transform-cache.ts";
import { rendererLogger } from "#veryfront/utils";
import { createTransformContext, formatTimingLog, recordStageTiming } from "./context.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { computeDepsHash } from "#veryfront/cache/dependency-graph.ts";
import type {
  PipelineConfig,
  TransformOptions,
  TransformPlugin,
  TransformResult,
} from "./types.ts";
import {
  browserNodeBuiltinImportsPlugin,
  browserServerExportsStripPlugin,
  compilePlugin,
  cssStripPlugin,
  finalizePlugin,
  parsePlugin,
  resolveImportsPlugin,
  ssrHttpCachePlugin,
  ssrHttpStubPlugin,
  ssrVfModulesPlugin,
} from "./stages/index.ts";
import {
  createFileSystem,
  exists,
  realPath as nativeRealPath,
} from "#veryfront/platform/compat/fs.ts";
import { getHttpBundleCacheDir } from "#veryfront/utils/cache-dir.ts";
import { validateCachedBundlesByManifestOrCode } from "../esm/cached-bundle-validation.ts";
import { findMissingFrameworkBundlePaths } from "../shared/framework-bundle-paths.ts";
import { resolveDependencyPinningSnapshot } from "../esm/package-registry.ts";
import {
  type DependencyResolutionObservation,
  resolveDependencyPinForImport,
  validateDependencyResolutionObservations,
} from "../import-rewriter/dependency-resolution.ts";
import { getDependencyResolutionObservations } from "./stages/resolve-imports.ts";
import { loadImportMap, preloadImportMap } from "#veryfront/modules/import-map/index.ts";
import type { ImportMapConfig } from "#veryfront/modules/import-map/types.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { resolve } from "#veryfront/compat/path/index.ts";
import { isFrameworkSourcePath } from "#veryfront/platform/compat/framework-source-resolver.ts";
import { isWithinDirectory } from "#veryfront/utils/path-utils.ts";
import {
  computePipelineConfigIdentity,
  fingerprintPipelineImportMap,
  getCustomPluginCacheIdentity,
} from "./cache-identity.ts";
import {
  primordialArrayPush,
  primordialArraySort,
} from "#veryfront/platform/compat/primordials/array.ts";

const SSR_PIPELINE: TransformPlugin[] = [
  parsePlugin,
  compilePlugin,
  cssStripPlugin, // Strip CSS imports before they hit import resolution
  resolveImportsPlugin, // Unified import resolution
  ssrVfModulesPlugin, // Resolve /_vf_modules/ to framework files with React transforms
  ssrHttpStubPlugin,
  ssrHttpCachePlugin,
  finalizePlugin,
];

// Capture resolves these logical references through the project-scoped module
// resolver. Do not materialize host file URLs or validate their cache files.
const SSR_REFERENCE_PIPELINE: TransformPlugin[] = [
  parsePlugin,
  compilePlugin,
  cssStripPlugin,
  resolveImportsPlugin,
  ssrHttpStubPlugin,
];

const BROWSER_PIPELINE: TransformPlugin[] = [
  parsePlugin,
  browserServerExportsStripPlugin, // Drop server-only hooks + their now-unused imports
  compilePlugin,
  cssStripPlugin, // Strip CSS imports before they hit import resolution
  browserNodeBuiltinImportsPlugin, // node:* named imports -> namespace + destructure
  resolveImportsPlugin, // Unified import resolution
  finalizePlugin,
];

/**
 * Pattern to detect unresolved /_vf_modules/_veryfront/ imports in code.
 * These should have been transformed to file:// paths by ssrVfModulesPlugin.
 * If they're still present, the cache is stale/corrupted.
 *
 * Handles multiple cases:
 * - from "/_vf_modules/_veryfront/..."
 * - from "_vf_modules/_veryfront/..."
 * - from "file:///_vf_modules/_veryfront/..." (Deno adds file:// prefix to raw paths)
 */
const UNRESOLVED_VF_MODULES_PATTERN =
  /from\s*["']((?:file:\/\/)?\/?\/?_vf_modules\/_veryfront\/[^"']+)["']/;

/**
 * Validate that framework bundles referenced in cached code exist locally.
 * Also validates that there are no unresolved /_vf_modules/ imports.
 * Returns true if all bundles exist, false if any are missing or unresolved.
 */
async function validateFrameworkBundles(
  code: string,
  cacheKey: string,
): Promise<boolean> {
  // First, check for unresolved /_vf_modules/_veryfront/ imports.
  // These should have been transformed to file:// paths.
  // If they're still present, the cache is stale from a failed transform.
  if (UNRESOLVED_VF_MODULES_PATTERN.test(code)) {
    const match = code.match(UNRESOLVED_VF_MODULES_PATTERN);
    logger.warn("Cache contains unresolved _vf_modules import, invalidating", {
      cacheKey: cacheKey.slice(-40),
      unresolvedImport: match?.[1]?.slice(0, 60),
    });
    return false;
  }

  const missing = await findMissingFrameworkBundlePaths(code, exists, {
    requireKnownImports: true,
    onError: (path, error) => {
      logger.error("Framework bundle validation error", {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });

  if (missing.length === 0) return true;

  logger.debug("Framework bundle validation failed", {
    cacheKey: cacheKey.slice(-40),
    failedCount: missing.length,
    firstMissing: missing[0]?.split("/").pop(),
  });
  return false;
}

/**
 * Validate that HTTP bundles referenced in cached code exist locally.
 * If bundles are missing, try to recover them from distributed cache.
 * Returns true if all bundles are valid/recovered, false if cache should be invalidated.
 */
async function validateCachedBundles(
  code: string,
  bundleManifestId: string | undefined,
  cacheKey: string,
): Promise<boolean> {
  const cacheDir = getHttpBundleCacheDir();
  const validation = await validateCachedBundlesByManifestOrCode(code, bundleManifestId, cacheDir);
  if (validation.valid) return true;

  logger.debug("Cached HTTP bundle validation failed", {
    cacheKey: cacheKey.slice(-40),
    manifestId: bundleManifestId?.slice(0, 12),
    failedCount: validation.failedHashes.length,
    reason: validation.reason,
    source: validation.source,
  });
  return false;
}

/**
 * Pin-on entries created before observation metadata existed are deliberately
 * invalid. Recomputing once records the unresolved imports needed for future
 * scheduler retries without rerunning every transform stage.
 */
function validateCachedDependencyResolutionObservations(
  cached: Awaited<ReturnType<typeof getCachedTransformAsync>>,
  ctx: Awaited<ReturnType<typeof createTransformContext>>,
): readonly DependencyResolutionObservation[] | null {
  if (!ctx.dependencyPinningCacheKey?.startsWith("on:")) return [];

  return validateDependencyResolutionObservations(
    cached?.dependencyResolutionObservations,
    ctx.dependencyPinningDependencies,
  );
}

function replayDependencyResolutionObservations(
  observations: readonly DependencyResolutionObservation[],
  ctx: Awaited<ReturnType<typeof createTransformContext>>,
): void {
  for (const observation of observations) {
    // The cached value is inert evidence only. The shared resolver re-evaluates
    // current source authority and scheduler retry TTLs before any write-back.
    resolveDependencyPinForImport(observation.packageName, {
      ...ctx,
      // SSR scheduling belongs to the post-pipeline adapter. Still replay the
      // observation callback so an outer cache can persist the inner hit.
      dependencyResolutionObservationOnly: ctx.target === "ssr",
    });
  }
}

export function runPipeline(
  source: string,
  filePath: string,
  projectDir: string,
  options: TransformOptions,
  config?: PipelineConfig,
): Promise<TransformResult> {
  const fileName = filePath.split("/").pop() || filePath;
  const ssrImports = config?.ssrImports ?? "files";
  if (ssrImports !== "files" && ssrImports !== "references") {
    throw new TypeError("SSR imports must be files or references");
  }
  if (ssrImports === "references" && !options.ssr) {
    throw new TypeError("Logical SSR references require an SSR transform");
  }

  options = {
    ...options,
    reactVersion: options.reactVersion ??
      (ssrImports === "references" ? DEFAULT_REACT_VERSION : undefined),
    reactPeers: options.reactPeers ??
      (options.ssr && ssrImports === "files" ? captureLocalReactPeers() : undefined),
  };
  return withSpan(
    "transform.pipeline",
    async () => {
      const transformStart = performance.now();
      // Snapshot executable custom-plugin fields before the first await. The
      // same immutable view must supply both cache identity and execution.
      const pluginCacheIdentity = getCustomPluginCacheIdentity(config?.plugins);

      const dependencySnapshot = await resolveDependencyPinningSnapshot(
        options.dependencyPinningSource ?? projectDir,
        options.dependencyPinningCacheKey,
        options.dependencyPinningDependencies,
        options.dependencyPinningConfiguredVersions,
      );
      const dependencyPinningCacheKey = dependencySnapshot.cacheKey;
      // Keep the cache key and dependency map atomic for every later stage and
      // post-transform rewrite in this request without mutating caller-owned
      // options (which may be frozen or shared by concurrent transforms).
      const effectiveOptions: TransformOptions = {
        ...options,
        dependencyPinningCacheKey,
        dependencyPinningDependencies: dependencySnapshot.dependencies,
        dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      };

      const ctx = await createTransformContext(source, filePath, projectDir, effectiveOptions);
      if (ssrImports === "references") ctx.ssrImports = ssrImports;
      const experimentalDecorators = await usesExperimentalDecorators(
        source,
        filePath,
        projectDir,
        effectiveOptions.importMapAdapter,
        effectiveOptions.dependencyHashCache,
      );
      ctx.metadata.set("experimentalDecorators", experimentalDecorators);
      ctx.debug = config?.debug ?? false;
      ctx.onProgress?.({ phase: "pipeline:context", filePath });

      let importMapFingerprint: string | undefined;
      if (effectiveOptions.ssr) {
        const importMap = await resolvePipelineImportMap(projectDir, effectiveOptions);
        importMapFingerprint = await fingerprintPipelineImportMap(importMap);
        ctx.metadata.set("importMap", importMap);
        ctx.metadata.set("importMapFingerprint", importMapFingerprint);
      }

      let cacheKey: string | undefined;
      if (pluginCacheIdentity.cacheable) {
        const [configHash, depsHash] = await Promise.all([
          computePipelineConfigIdentity({
            experimentalDecorators,
            ssrImports,
            reactVersion: ctx.reactVersion,
            reactPeers: ctx.reactPeers,
            jsxImportSource: ctx.jsxImportSource,
            clientBoundaryScope:
              ctx.jsxImportSource === SERVER_JSX_IMPORT_SOURCE && effectiveOptions.ssr
                ? serverClientBoundaryScope(ctx.dependencyPinningSource, ctx.projectId)
                : undefined,
            moduleServerUrl: ctx.moduleServerUrl,
            moduleServerOrigin: ctx.moduleServerOrigin,
            vendorBundleHash: ctx.vendorBundleHash,
            apiBaseUrl: ctx.apiBaseUrl,
            studioEmbed: ctx.studioEmbed ?? false,
            dev: ctx.dev,
            ssr: effectiveOptions.ssr ?? false,
            projectDir,
            importMapFingerprint,
            dependencyPinningCacheKey,
            serverExternalPackages: ctx.serverExternalPackages,
            customPlugins: pluginCacheIdentity.identity,
          }),
          computeDepsHashSafe(
            filePath,
            projectDir,
            effectiveOptions.readFile,
            effectiveOptions.dependencyHashCache,
            effectiveOptions.importMapAdapter,
          ),
        ]);
        // An incomplete dependency scan cannot safely identify reusable output.
        if (!effectiveOptions.readFile || depsHash !== undefined) {
          cacheKey = generateCacheKey(
            filePath,
            ctx.contentHash,
            effectiveOptions.ssr ?? false,
            effectiveOptions.studioEmbed ?? false,
            { depsHash, configHash, projectId: effectiveOptions.projectId },
          );
          if (effectiveOptions.serverOnly) cacheKey = toServerTransformKey(cacheKey);
        }
      }

      const cached = cacheKey ? await getCachedTransformAsync(cacheKey) : undefined;
      if (cached && cacheKey) {
        const dependencyResolutionObservations = validateCachedDependencyResolutionObservations(
          cached,
          ctx,
        );
        if (dependencyResolutionObservations === null) {
          logger.debug("Cache invalidated due to missing or inconsistent dependency metadata", {
            file: filePath.slice(-60),
          });
          // Fall through to re-run the pipeline.
        } else if (effectiveOptions.ssr && ssrImports === "files") {
          // For SSR transforms, validate bundles exist before returning cached code.
          const httpBundlesValid = await validateCachedBundles(
            cached.code,
            cached.bundleManifestId,
            cacheKey,
          );

          // Also validate framework bundles (SSR VF modules) exist locally.
          // These are pod-local files that won't exist after pod restart/migration.
          const frameworkBundlesValid = await validateFrameworkBundles(
            cached.code,
            cacheKey,
          );

          if (!httpBundlesValid) {
            logger.debug("Cache invalidated due to missing HTTP bundles", {
              file: filePath.slice(-60),
            });
            // Fall through to re-run the pipeline
          } else if (!frameworkBundlesValid) {
            logger.debug("Cache invalidated due to missing framework bundles", {
              file: filePath.slice(-60),
            });
            // Fall through to re-run the pipeline
          } else {
            replayDependencyResolutionObservations(
              dependencyResolutionObservations,
              ctx,
            );
            ctx.onProgress?.({ phase: "pipeline:cache-hit", filePath });
            return {
              code: cached.code,
              contentHash: ctx.contentHash,
              timing: new Map(),
              totalMs: performance.now() - transformStart,
              cached: true,
            };
          }
        } else {
          replayDependencyResolutionObservations(
            dependencyResolutionObservations,
            ctx,
          );
          ctx.onProgress?.({ phase: "pipeline:cache-hit", filePath });
          return {
            code: cached.code,
            contentHash: ctx.contentHash,
            timing: new Map(),
            totalMs: performance.now() - transformStart,
            cached: true,
          };
        }
      }

      const basePipeline = effectiveOptions.ssr
        ? ssrImports === "references" ? SSR_REFERENCE_PIPELINE : SSR_PIPELINE
        : BROWSER_PIPELINE;
      let pipeline: readonly TransformPlugin[] = basePipeline;
      if (pluginCacheIdentity.plugins.length > 0) {
        const sortedPipeline: TransformPlugin[] = [];
        for (let index = 0; index < basePipeline.length; index++) {
          primordialArrayPush(sortedPipeline, basePipeline[index]);
        }
        for (let index = 0; index < pluginCacheIdentity.plugins.length; index++) {
          primordialArrayPush(sortedPipeline, pluginCacheIdentity.plugins[index]);
        }
        pipeline = primordialArraySort(
          sortedPipeline,
          (left, right) => left.stage - right.stage,
        );
      }

      for (let index = 0; index < pipeline.length; index++) {
        const plugin = pipeline[index]!;
        if (plugin.condition?.(ctx) === false) continue;

        const stageStart = performance.now();

        try {
          ctx.code = await withSpan(
            `transform.stage.${plugin.name}`,
            async () => plugin.transform(ctx),
            { "transform.stage": plugin.name, "transform.stage_order": plugin.stage },
          );
        } catch (error) {
          // The content compilers already log this failure. Their caller-facing
          // errors can contain source excerpts and the full project path.
          if (plugin === parsePlugin) throw error;
          logger.error(`[PIPELINE:${plugin.name}] Stage failed`, {
            file: filePath.slice(-60),
            stage: plugin.name,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }

        recordStageTiming(ctx, plugin.stage, stageStart);
        ctx.onProgress?.({ phase: `pipeline:${plugin.name}`, filePath });
      }

      // Store the bundleManifestId from ssrHttpCachePlugin for future cache validation
      const bundleManifestId = ctx.metadata.get("bundleManifestId") as string | undefined;
      const dependencyResolutionObservations = getDependencyResolutionObservations(ctx);
      if (cacheKey) {
        setCachedTransformAsync(
          cacheKey,
          ctx.code,
          ctx.contentHash,
          undefined,
          bundleManifestId,
          dependencyResolutionObservations,
        )
          .catch(
            (error) => {
              logger.debug("Failed to cache transform", { error });
            },
          );
      }

      const totalMs = performance.now() - transformStart;

      if (ctx.debug) {
        logger.debug("Transform complete", formatTimingLog(ctx));
      }

      ctx.onProgress?.({ phase: "pipeline:complete", filePath });

      return {
        code: ctx.code,
        contentHash: ctx.contentHash,
        timing: ctx.timing,
        totalMs,
        cached: false,
      };
    },
    {
      "transform.file": fileName,
      "transform.target": options.ssr ? "ssr" : "browser",
      "transform.studio_embed": options.studioEmbed ?? false,
    },
  );
}

async function computeDepsHashSafe(
  filePath: string,
  projectDir: string,
  readFile?: (path: string) => Promise<string>,
  dependencyHashCache?: TransformOptions["dependencyHashCache"],
  importMapAdapter?: RuntimeAdapter,
): Promise<string | undefined> {
  if (!readFile) return undefined;

  try {
    return await computeDepsHash(
      filePath,
      readFile,
      projectDir,
      dependencyHashCache,
      importMapAdapter,
    );
  } catch (err) {
    logger.debug("depsHash computation failed, skipping", {
      file: filePath.slice(-60),
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

export async function transformToESM(
  source: string,
  filePath: string,
  projectDir: string,
  adapter: unknown,
  options: TransformOptions,
): Promise<string> {
  if (filePath.endsWith(".css") || filePath.endsWith(".json")) return source;

  const importMapAdapter = options.importMapAdapter ??
    (adapter ? adapter as RuntimeAdapter : undefined);
  const enrichedOptions: TransformOptions = {
    ...options,
    ...(options.readFile ? {} : { readFile: buildReadFile(adapter, projectDir) }),
    ...(importMapAdapter ? { importMapAdapter } : {}),
  };

  const { code } = await runPipeline(source, filePath, projectDir, enrichedOptions);
  return code;
}

async function resolvePipelineImportMap(
  projectDir: string,
  options: TransformOptions,
): Promise<ImportMapConfig> {
  if (options.preloadedImportMap) return options.preloadedImportMap;
  if (options.importMapAdapter) {
    return await preloadImportMap(
      projectDir,
      options.importMapAdapter,
      options.projectId,
      options.importMapPreloadContext,
    );
  }
  return await loadImportMap(projectDir);
}

/** Extract readFile from adapter if available, for dependency hash computation. */
function extractReadFile(adapter: unknown): ((path: string) => Promise<string>) | undefined {
  const a = adapter as { fs?: { readFile?: (path: string) => Promise<string> } } | null;
  const readFile = a?.fs?.readFile;
  if (typeof readFile !== "function") return undefined;
  return (path: string) => readFile.call(a!.fs, path);
}

function extractRealPath(adapter: unknown): ((path: string) => Promise<string>) | undefined {
  const a = adapter as { fs?: { realPath?: (path: string) => Promise<string> } } | null;
  const realPath = a?.fs?.realPath;
  if (typeof realPath !== "function") return undefined;
  return (path: string) => realPath.call(a!.fs, path);
}

function hasSymlinkFreeSemantics(adapter: unknown): boolean {
  const fs = (adapter as { fs?: object } | null)?.fs;
  if (!fs) return false;
  const descriptor = Object.getOwnPropertyDescriptor(fs, "symlinkSemantics");
  return descriptor !== undefined && "value" in descriptor && descriptor.value === "none";
}

/**
 * Build a readFile helper that avoids routing local framework paths
 * through the remote adapter.
 *
 * Project dependencies must remain inside `projectDir`. Verified framework
 * source roots are the only native-read exception. Every other outside path
 * rejects before either filesystem can inspect it.
 */
export function buildReadFile(
  adapter: unknown,
  projectDir: string,
  plannedSources?: ReadonlyMap<string, string>,
): (path: string) => Promise<string> {
  const adapterRead = extractReadFile(adapter);
  const adapterRealPath = extractRealPath(adapter);
  const adapterIsSymlinkFree = hasSymlinkFreeSemantics(adapter);
  const fs = createFileSystem();
  const projectRoot = resolve(projectDir);
  let canonicalProjectRoot: Promise<string> | undefined;

  const rejectOutsideProject = (): never => {
    throw new Error("Transform dependency path is outside project root");
  };

  const canonicalizeProjectPath = async (candidatePath: string): Promise<string> => {
    if (adapterIsSymlinkFree) return candidatePath;
    const canonicalize = adapterRead ? adapterRealPath : nativeRealPath;
    if (!canonicalize) {
      throw new Error("Transform dependency reader cannot verify project containment");
    }
    let canonicalRoot: string;
    let canonicalCandidate: string;
    try {
      canonicalProjectRoot ??= canonicalize(projectRoot);
      [canonicalRoot, canonicalCandidate] = await Promise.all([
        canonicalProjectRoot,
        canonicalize(candidatePath),
      ]);
    } catch (cause) {
      throw new Error("Transform dependency reader cannot verify project containment", { cause });
    }
    if (!isWithinDirectory(canonicalRoot, canonicalCandidate)) rejectOutsideProject();
    return canonicalCandidate;
  };

  return async (path: string): Promise<string> => {
    const normalizedPath = path.startsWith("file://") ? path.slice("file://".length) : path;
    const candidatePath = resolve(projectRoot, normalizedPath);
    if (!isWithinDirectory(projectRoot, candidatePath)) {
      if (isFrameworkSourcePath(candidatePath)) {
        try {
          const canonicalFrameworkPath = await nativeRealPath(candidatePath);
          if (isFrameworkSourcePath(canonicalFrameworkPath)) {
            return await fs.readTextFile(canonicalFrameworkPath);
          }
        } catch {
          // Treat an unverifiable framework path like every other external path.
        }
      }
      rejectOutsideProject();
    }
    const readPath = await canonicalizeProjectPath(candidatePath);
    // Hash the same bytes the module loader resolved, but only after the
    // dependency passes the same containment checks as a fresh read.
    const planned = plannedSources?.get(candidatePath);
    if (planned !== undefined) return planned;
    if (adapterRead) return adapterRead(adapterIsSymlinkFree ? normalizedPath : readPath);
    return fs.readTextFile(readPath);
  };
}

/** @internal Test seams for transform dependency read routing. */
export const pipelineInternals = Object.freeze({ buildReadFile });

export type {
  PipelineConfig,
  TransformContext,
  TransformOptions,
  TransformPlugin,
  TransformResult,
  TransformTarget,
} from "./types.ts";

export { TransformStage } from "./types.ts";

export {
  createTransformContext,
  createTransformContextSync,
  isBrowser,
  isMDX,
  isSSR,
  isTypeScript,
} from "./context.ts";

const logger = rendererLogger.component("pipeline");
