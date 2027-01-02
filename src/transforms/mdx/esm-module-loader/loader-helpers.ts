import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { getSSRReactRuntimeCacheScope } from "#veryfront/transforms/esm/http-cache-helpers.ts";
/**
 * Loader Helpers
 *
 * Helper functions for ESM module loading: cache directory initialization,
 * project directory resolution, framework bundle validation, and VF module
 * import discovery/processing.
 *
 * @module build/transforms/mdx/esm-module-loader/loader-helpers
 */

import { dirname, join, toFileUrl } from "#veryfront/compat/path";
import { rendererLogger as logger } from "#veryfront/utils";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { getMdxEsmCacheDir } from "#veryfront/utils/cache-dir.ts";
import { verifyCacheFileExists, writeCacheFile } from "#veryfront/utils/cache-file-ops.ts";
import { collectFrameworkBundles } from "../../shared/framework-bundle-paths.ts";
import { LOG_PREFIX_MDX_LOADER } from "./constants.ts";
import { getLocalFs } from "./cache/index.ts";
import { createStubModule, type DeferredImportErrorDescriptor } from "./utils/stub-module.ts";
import {
  findDynamicImportSpans,
  findStaticImportFromSpans,
  findStaticSideEffectImportSpans,
  replaceSourceSpans,
  type SourceSpanReplacement,
} from "./utils/source-spans.ts";
import { createModuleFetcherContext, fetchAndCacheModule } from "./module-fetcher/index.ts";
import { buildMissingModuleError } from "./missing-module.ts";
import {
  dynamicDependencyFailure,
  toImportStringLiteral,
} from "./module-fetcher/nested-imports.ts";
import type { MdxPreparationContext } from "./types.ts";
import type { ModuleSourceCapture } from "#veryfront/transforms/esm/module-source-capture.ts";
import { parallelMap } from "#veryfront/utils/parallel.ts";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import {
  assertMdxModuleImportCount,
  MAX_MDX_MODULE_IMPORTS_PER_FILE,
  MAX_MDX_MODULE_TRANSFORM_CONCURRENCY,
} from "./module-fetcher/limits.ts";
import { splitSpecifierSuffix } from "#veryfront/transforms/shared/specifier-suffix.ts";

/** Restore only files generated in this cache, never a path supplied by a module. */
export async function restoreFrameworkBundles(paths: string[]): Promise<string[]> {
  const fs = getLocalFs();
  const frameworkDir = join(getMdxEsmCacheDir(), "framework");
  const results = await parallelMap(
    [...collectFrameworkBundles(paths)],
    async ([path, bundle]) => {
      if (await verifyCacheFileExists(fs, path, "MDX-ESM-LOADER")) return;
      if (!bundle || dirname(path) !== frameworkDir) return path;
      if (!await writeCacheFile(fs, path, bundle.code, "MDX-ESM-LOADER")) return path;
    },
    { concurrency: MAX_MDX_MODULE_TRANSFORM_CONCURRENCY },
  );
  return results.filter((path): path is string => path !== undefined);
}

export function resolveProjectDir(context: MdxPreparationContext): string {
  if (context.projectDir) return context.projectDir;

  const envProjectDir = context.adapter?.env.get("VERYFRONT_PROJECT_DIR") ??
    context.adapter?.env.get("VF_PROJECT_DIR");
  if (envProjectDir) return envProjectDir;

  throw INVALID_ARGUMENT.create({
    detail:
      "[MDX] projectDir is required for import map resolution. Pass it explicitly to loadModuleESM.",
  });
}

/**
 * Initialize the ESM cache directory.
 * Includes contentSourceId in the path to isolate preview vs production caches.
 */
export async function initializeCacheDir(
  context: MdxPreparationContext,
): Promise<string> {
  if (context.esmCacheDir) return context.esmCacheDir;

  if (!context.projectId) {
    throw INVALID_ARGUMENT.create({
      detail: `Missing projectId for MDX ESM cache directory (projectSlug: ${context.projectSlug})`,
    });
  }
  if (!context.contentSourceId) {
    throw INVALID_ARGUMENT.create({
      detail: `Missing contentSourceId for MDX ESM cache directory (project: ${context.projectId})`,
    });
  }

  const localFs = getLocalFs();
  const baseCacheDir = getMdxEsmCacheDir();
  // Use projectId consistently for stable cache keys (won't change if slug is renamed)
  const projectKey = encodeURIComponent(context.projectId);
  const sourceKey = encodeURIComponent(context.contentSourceId);
  const persistentCacheDir = join(baseCacheDir, projectKey, sourceKey);

  try {
    await localFs.mkdir(persistentCacheDir, { recursive: true });
    context.esmCacheDir = persistentCacheDir;
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Using persistent cache dir: ${persistentCacheDir}`);
    return persistentCacheDir;
  } catch (_) {
    /* expected: persistent cache dir may not be writable, fall through to temp dir */
    const tempDir = await localFs.makeTempDir({ prefix: `veryfront-mdx-esm-${projectKey}-` });
    context.esmCacheDir = tempDir;
    return tempDir;
  }
}

/**
 * Find /_vf_modules/ imports in code.
 */
export function findVfModuleImports(
  code: string,
): Array<{
  original: string;
  path: string;
  suffix: string;
  start: number;
  end: number;
  isDynamic?: boolean;
  isSideEffect?: boolean;
}> {
  const matchVfModule = (specifier: string): string | null =>
    specifier.match(/^\/?(_vf_modules\/.+)$/)?.[1] ?? null;
  const staticImports = findStaticImportFromSpans(
    code,
    matchVfModule,
    MAX_MDX_MODULE_IMPORTS_PER_FILE + 1,
  );
  const dynamicImports = findDynamicImportSpans(
    code,
    matchVfModule,
    MAX_MDX_MODULE_IMPORTS_PER_FILE + 1,
  ).map((importSpan) => ({ ...importSpan, isDynamic: true }));

  const sideEffectImports = findStaticSideEffectImportSpans(
    code,
    matchVfModule,
    MAX_MDX_MODULE_IMPORTS_PER_FILE + 1,
  ).map((importSpan) => ({ ...importSpan, isSideEffect: true }));
  return [...staticImports, ...dynamicImports, ...sideEffectImports]
    .map((importSpan) => {
      const { path, suffix } = splitSpecifierSuffix(importSpan.path);
      return { ...importSpan, path, suffix };
    })
    .sort((left, right) => left.start - right.start);
}

/**
 * Process /_vf_modules/ imports and replace them with file:// paths.
 */
export async function processVfModuleImports(
  code: string,
  imports: Array<{
    original: string;
    path: string;
    suffix?: string;
    start: number;
    end: number;
    isDynamic?: boolean;
    isSideEffect?: boolean;
  }>,
  context: MdxPreparationContext,
  projectDir: string,
  strictMissingModules: boolean,
  sourceCapture?: ModuleSourceCapture,
): Promise<string> {
  const projectSlug = context.projectSlug || "unknown";
  const adapter = context.adapter;

  if (!adapter) {
    logger.warn(`${LOG_PREFIX_MDX_LOADER} No adapter available for module fetching`);
    return code;
  }

  logger.debug(`${LOG_PREFIX_MDX_LOADER} processVfModuleImports: found imports`, {
    projectSlug,
    count: imports.length,
    paths: imports.map((i) => i.path).slice(0, 10),
  });

  if (imports.length === 0) {
    logger.debug(`${LOG_PREFIX_MDX_LOADER} processVfModuleImports: no imports to process`, {
      projectSlug,
    });
    return code;
  }
  assertMdxModuleImportCount("compiled MDX entry", imports.length);

  if (!context.projectId) {
    throw INVALID_ARGUMENT.create({
      detail: `Missing projectId for module fetching (projectSlug: ${context.projectSlug})`,
    });
  }

  const fetcherContext = createModuleFetcherContext(
    context.esmCacheDir!,
    adapter,
    projectDir,
    context.projectId,
    {
      sourceCapture,
      contentSourceId: context.contentSourceId,
      isLocalProject: context.isLocalProject,
      // The render mode decides the compile mode for every `/_vf_modules/*`
      // import of this compiled-MDX entry. A context without one compiles for
      // production, so a hosted production render never ships unminified,
      // untree-shaken code carrying an inline sourcemap of the project source.
      dev: context.mode === "development",
      reactVersion: context.reactVersion,
      ...(context.reactPeers
        ? {
          reactRuntimeIdentity: {
            reactVersion: context.reactVersion ?? context.reactPeers.versions.react ??
              REACT_DEFAULT_VERSION,
            peers: context.reactPeers,
            scope: getSSRReactRuntimeCacheScope(context.reactPeers),
          },
        }
        : {}),
      serverExternalPackages: context.serverExternalPackages,
      moduleServerOrigin: context.moduleServerOrigin,
      dependencyPinningCacheKey: context.dependencyPinningCacheKey,
      dependencyPinningDependencies: context.dependencyPinningDependencies,
      dependencyPinningConfiguredVersions: context.dependencyPinningConfiguredVersions,
      dependencyPinningSource: context.dependencyPinningSource,
      projectSlug: context.projectSlug,
      logger: logger.child({
        project_id: context.projectId,
        project_slug: context.projectSlug,
      }),
      strictMissingModules,
      signal: context.signal,
    },
  );

  const fetchStart = performance.now();

  const results = await parallelMap(
    imports,
    async ({ original, path, suffix, start, end, isDynamic, isSideEffect }, index) => {
      return await withSpan(
        SpanNames.MDX_FETCH_MODULE,
        async () => {
          const moduleStart = performance.now();
          logger.debug(`${LOG_PREFIX_MDX_LOADER} Fetching module START`, {
            projectSlug,
            index,
            path,
          });
          let filePath: string | null;
          let deferredError: DeferredImportErrorDescriptor | undefined;
          try {
            filePath = await fetchAndCacheModule(
              sourceCapture ? path + suffix : path,
              fetcherContext,
            );
          } catch (error) {
            // A cancelled load must fail, never defer the import to a stub.
            throwIfAborted(context.signal);
            if (!isDynamic) throw error;
            deferredError = dynamicDependencyFailure(path, error) ?? undefined;
            if (!deferredError) throw error;
            filePath = null;
          }
          logger.debug(`${LOG_PREFIX_MDX_LOADER} Fetching module DONE`, {
            projectSlug,
            index,
            path,
            durationMs: (performance.now() - moduleStart).toFixed(1),
          });
          return {
            original,
            start,
            end,
            filePath,
            path,
            suffix,
            isDynamic,
            isSideEffect,
            deferredError,
          };
        },
        {
          "mdx.module_path": path,
          "mdx.module_index": index,
          "mdx.project_slug": projectSlug,
        },
      );
    },
    { concurrency: MAX_MDX_MODULE_TRANSFORM_CONCURRENCY },
  );

  logger.debug(`${LOG_PREFIX_MDX_LOADER} Module fetch phase completed`, {
    projectSlug,
    moduleCount: imports.length,
    durationMs: (performance.now() - fetchStart).toFixed(1),
  });

  const replacements: SourceSpanReplacement[] = [];
  for (
    const { original, start, end, filePath, path, suffix, isDynamic, isSideEffect, deferredError }
      of results
  ) {
    const staticPrefix = isSideEffect ? "import" : "from";
    if (filePath) {
      const importTarget = toImportStringLiteral(`${toFileUrl(filePath).href}${suffix ?? ""}`);
      replacements.push({
        start,
        end,
        expected: original,
        replacement: isDynamic ? importTarget : `${staticPrefix} ${importTarget}`,
      });
      continue;
    }

    if (isDynamic) {
      const deferredPath = await createStubModule(
        path,
        code,
        original,
        context.esmCacheDir!,
        { failOnImport: strictMissingModules, deferredError, sourceCapture },
      );
      if (deferredPath) {
        replacements.push({
          start,
          end,
          expected: original,
          replacement: toImportStringLiteral(`${toFileUrl(deferredPath).href}${suffix ?? ""}`),
        });
        continue;
      }
    }

    if (strictMissingModules) {
      throw buildMissingModuleError({
        modulePath: path,
        importer: projectSlug,
        importStatement: original,
        code,
        projectSlug,
      });
    }

    const stubPath = await createStubModule(path, code, original, context.esmCacheDir!, {
      sourceCapture,
    });
    if (stubPath) {
      const importTarget = toImportStringLiteral(`${toFileUrl(stubPath).href}${suffix ?? ""}`);
      replacements.push({
        start,
        end,
        expected: original,
        replacement: isDynamic ? importTarget : `${staticPrefix} ${importTarget}`,
      });
    }
  }

  return replaceSourceSpans(code, replacements);
}
