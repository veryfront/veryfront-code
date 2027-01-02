import type { TransformOptions as PipelineOptions } from "#veryfront/transforms/pipeline/types.ts";
import { projectUsesExperimentalDecorators } from "#veryfront/transforms/shared/decorator-options.ts";
import {
  serverClientBoundaryCacheScope,
  serverClientBoundaryScope,
  usesServerClientBoundaries,
} from "#veryfront/rendering/rsc/server-jsx/config.ts";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import { resolveInstalledReactRange } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import {
  captureSSRReactRuntimeIdentity,
  getSSRReactRuntimeCacheScope,
} from "#veryfront/transforms/esm/http-cache-helpers.ts";
/**
 * Transform-cache and retry phase for the SSR module loader.
 *
 * @module rendering/orchestrator/module-loader/module-transform-cache
 */

import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { rendererLogger } from "#veryfront/utils";
import { hashCodeHex } from "#veryfront/utils/hash-utils.ts";
import { transformToESM } from "#veryfront/transforms/esm-transform.ts";
import {
  generateCacheKey as generateTransformCacheKey,
  getOrComputeTransform,
  initializeTransformCache,
  setCachedTransformAsync,
  toServerTransformKey,
  type TransformCachedEntryValidator,
} from "#veryfront/transforms/esm/transform-cache.ts";
import { validateCachedBundlesByManifestOrCode } from "#veryfront/transforms/esm/cached-bundle-validation.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { findMissingFrameworkBundlePaths } from "#veryfront/transforms/shared/framework-bundle-paths.ts";
import { getHttpBundleCacheDir } from "#veryfront/utils/cache-dir.ts";
import { TRANSFORM_DISTRIBUTED_TTL_SEC } from "#veryfront/utils/constants/cache.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import type { TransformProgressListener } from "#veryfront/transforms/progress.ts";
import type { DependencyPinningSourceInput } from "#veryfront/transforms/esm/package-registry.ts";
import {
  type DependencyResolutionObservation,
  validateDependencyResolutionObservations,
} from "#veryfront/transforms/import-rewriter/dependency-resolution.ts";
import { replaySSRDependencyResolutionObservations } from "#veryfront/transforms/import-rewriter/ssr-adapter.ts";
import { buildDependencyPinningCacheVariant } from "#veryfront/cache/keys/dependency-pinning.ts";
import { buildServerExternalPackagesIdentity } from "#veryfront/config/server-external-packages.ts";
import { withModuleTransformPermit } from "./transform-permit.ts";

const logger = rendererLogger.component("module-loader");

/** Pattern to detect unresolved /_vf_modules/ imports that will fail at runtime. */
export const UNRESOLVED_VF_MODULES_RE = /from\s*["']((?:file:\/\/)?\/?\/?_vf_modules\/[^"']+)["']/;

export interface ModuleTransformCacheResult {
  code: string;
  cacheKey: string;
  contentHash: string;
}

interface TransformCacheResult {
  code: string;
  cacheHit: boolean;
  bundleManifestId?: string;
  dependencyResolutionObservations?: ReadonlyArray<DependencyResolutionObservation>;
}

interface BundleValidationResult {
  valid: boolean;
  failedHashes: string[];
  reason?: string;
  source: string;
}

export type DependencyScan = Required<Pick<PipelineOptions, "readFile" | "dependencyHashCache">>;

interface TransformOptions extends Partial<DependencyScan> {
  importMapAdapter?: RuntimeAdapter;
  reactPeers?: LocalReactPeerSnapshot;
  projectId: string;
  dev: boolean;
  ssr: boolean;
  serverOnly?: boolean;
  reactVersion?: string;
  moduleServerOrigin?: string;
  serverExternalPackages?: readonly string[];
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  dependencyPinningSource?: DependencyPinningSourceInput;
  onDependencyResolutionObserved?: (
    observation: DependencyResolutionObservation,
  ) => void;
  onProgress?: TransformProgressListener;
  abortSignal?: AbortSignal;
}

interface PipelineResult {
  code: string;
}

export interface ModuleTransformCacheDeps {
  initializeTransformCache: typeof initializeTransformCache;
  getOrComputeTransform: (
    key: string,
    compute: (
      reportProgress?: TransformProgressListener,
      abortSignal?: AbortSignal,
    ) => Promise<string>,
    ttlSeconds: number,
    onProgress?: TransformProgressListener,
    signal?: AbortSignal,
    validateCachedEntry?: TransformCachedEntryValidator,
    getDependencyResolutionObservations?: () => ReadonlyArray<DependencyResolutionObservation>,
  ) => Promise<TransformCacheResult>;
  transformToESM: (
    code: string,
    filePath: string,
    projectDir: string,
    adapter: RuntimeAdapter,
    options: TransformOptions,
  ) => Promise<string>;
  validateCachedBundlesByManifestOrCode: (
    code: string,
    bundleManifestId: string | undefined,
    cacheDir: string,
  ) => Promise<BundleValidationResult>;
  findMissingFrameworkBundlePaths: (code: string) => Promise<string[]>;
  getHttpBundleCacheDir: typeof getHttpBundleCacheDir;
  setCachedTransformAsync: typeof setCachedTransformAsync;
  runPipeline: (
    code: string,
    filePath: string,
    projectDir: string,
    options: TransformOptions,
  ) => Promise<PipelineResult>;
}

const defaultDeps: ModuleTransformCacheDeps = {
  initializeTransformCache,
  getOrComputeTransform,
  transformToESM,
  validateCachedBundlesByManifestOrCode,
  findMissingFrameworkBundlePaths: (code) =>
    findMissingFrameworkBundlePaths(code, exists, {
      requireKnownImports: true,
      onError: (path, error) => {
        logger.error("Framework bundle validation error", {
          path,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    }),
  getHttpBundleCacheDir,
  setCachedTransformAsync,
  runPipeline: async (code, filePath, projectDir, options) => {
    const { runPipeline } = await import("#veryfront/transforms/pipeline/index.ts");
    return await runPipeline(code, filePath, projectDir, options);
  },
};

export interface TransformModuleCodeWithCacheInput {
  /** React peer scope captured once by the enclosing module graph. */
  runtimeScope?: string;
  reactPeers?: LocalReactPeerSnapshot;
  dependencyScan?: DependencyScan;
  fileContent: string;
  filePath: string;
  projectDir: string;
  effectiveProjectId: string;
  mode: "development" | "production";
  adapter: RuntimeAdapter;
  reactVersion?: string;
  moduleServerOrigin?: string;
  serverExternalPackages?: readonly string[];
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  dependencyPinningSource?: DependencyPinningSourceInput;
  ttlSeconds?: number;
  /** Whether the code belongs to this server only, so that no other one gets it. */
  serverOnly?: boolean;
  onProgress?: TransformProgressListener;
  signal?: AbortSignal;
  deps?: ModuleTransformCacheDeps;
}

function createCachedTransformValidator(
  filePath: string,
  deps: ModuleTransformCacheDeps,
  dependencyPinningCacheKey?: string,
  dependencyPinningDependencies?: Readonly<Record<string, string>>,
): TransformCachedEntryValidator {
  return async (entry) => {
    const [httpValidation, missingFrameworkBundles] = await Promise.all([
      deps.validateCachedBundlesByManifestOrCode(
        entry.code,
        entry.bundleManifestId,
        deps.getHttpBundleCacheDir(),
      ),
      deps.findMissingFrameworkBundlePaths(entry.code),
    ]);

    if (!httpValidation.valid || missingFrameworkBundles.length > 0) {
      logger.warn("Cached transform dependency validation failed, re-transforming", {
        filePath,
        manifestId: entry.bundleManifestId?.slice(0, 12),
        failedHashes: httpValidation.failedHashes,
        reason: httpValidation.valid ? "framework_bundle_missing" : httpValidation.reason,
        source: httpValidation.valid ? "framework-bundles" : httpValidation.source,
        missingFrameworkBundleCount: missingFrameworkBundles.length,
        firstMissingFrameworkBundle: missingFrameworkBundles[0]?.split("/").pop(),
      });
      return false;
    }

    if (
      dependencyPinningCacheKey?.startsWith("on:") &&
      validateDependencyResolutionObservations(
          entry.dependencyResolutionObservations,
          dependencyPinningDependencies,
        ) === null
    ) {
      logger.warn("Cached transform dependency metadata is missing or inconsistent", {
        filePath,
      });
      return false;
    }

    return true;
  };
}

/** Transform module source through the shared cache and stale-cache retry checks. */
export async function transformModuleCodeWithCache(
  input: TransformModuleCodeWithCacheInput,
): Promise<ModuleTransformCacheResult> {
  const deps = input.deps ?? defaultDeps;
  const ttlSeconds = input.ttlSeconds ?? TRANSFORM_DISTRIBUTED_TTL_SEC;
  const contentHash = hashCodeHex(input.fileContent);
  const scopedPath = `${input.effectiveProjectId}:${input.filePath}`;
  const captured = input.reactPeers ? undefined : captureSSRReactRuntimeIdentity();
  const capturedScope = captured ? await captured.scope : undefined;
  const capturedRuntimeScope = capturedScope === undefined
    ? input.runtimeScope ?? await getSSRReactRuntimeCacheScope(input.reactPeers!)
    : [input.runtimeScope, capturedScope].filter((value) => value !== undefined).join("\0");
  const reactPeers = input.reactPeers ?? captured!.peers;
  const reactVersion = input.reactVersion ?? reactPeers.versions.react ??
    resolveInstalledReactRange() ?? REACT_DEFAULT_VERSION;
  const clientBoundaries = usesServerClientBoundaries(input.dependencyPinningSource);
  const runtimeScope = serverClientBoundaryCacheScope(capturedRuntimeScope, clientBoundaries);
  const cacheVariant = buildDependencyPinningCacheVariant(
    input.dependencyPinningCacheKey,
    input.moduleServerOrigin,
  );
  const moduleServerOrigin = cacheVariant ? input.moduleServerOrigin : undefined;
  const legacyConfig = [
    input.projectDir,
    input.mode,
    reactVersion,
    runtimeScope,
    ...(await projectUsesExperimentalDecorators(input.projectDir, input.adapter)
      ? ["experimental-decorators"]
      : []),
    // Compiled code embeds the boundary scope its client registrations belong to.
    ...(clientBoundaries
      ? [serverClientBoundaryScope(input.dependencyPinningSource, input.effectiveProjectId)]
      : []),
  ];
  const serverExternalPackagesIdentity = buildServerExternalPackagesIdentity(
    input.serverExternalPackages,
  );
  const extendedConfig = serverExternalPackagesIdentity
    ? [...legacyConfig, `server-externals:${serverExternalPackagesIdentity}`]
    : legacyConfig;
  const configHash = hashCodeHex(JSON.stringify(
    cacheVariant ? [...extendedConfig, cacheVariant] : extendedConfig,
  ));
  const sharedKey = generateTransformCacheKey(
    scopedPath,
    contentHash,
    true,
    false,
    { configHash },
  );
  const cacheKey = input.serverOnly ? toServerTransformKey(sharedKey) : sharedKey;
  const dependencyResolutionObservations = new Map<
    string,
    DependencyResolutionObservation
  >();
  const transformOptions: TransformOptions = {
    ...input.dependencyScan,
    importMapAdapter: input.adapter,
    projectId: input.effectiveProjectId,
    dev: input.mode === "development",
    ssr: true,
    serverOnly: input.serverOnly,
    reactVersion,
    reactPeers,
    moduleServerOrigin,
    serverExternalPackages: input.serverExternalPackages,
    dependencyPinningCacheKey: input.dependencyPinningCacheKey,
    dependencyPinningDependencies: input.dependencyPinningDependencies,
    dependencyPinningConfiguredVersions: input.dependencyPinningConfiguredVersions,
    dependencyPinningSource: input.dependencyPinningSource,
    onDependencyResolutionObserved: (observation: DependencyResolutionObservation) => {
      dependencyResolutionObservations.set(observation.packageName, observation);
    },
    onProgress: input.onProgress,
  };

  await deps.initializeTransformCache();

  const transformResult = await deps.getOrComputeTransform(
    cacheKey,
    // The concurrency permit is acquired inside the compute callback — after
    // singleflight dedupe and the cache-hit check — so cache hits and followers
    // of an in-flight compute never consume transform capacity while waiting.
    // The flight's abort signal releases a queued waiter the moment its last
    // caller detaches.
    (reportProgress, abortSignal) =>
      withModuleTransformPermit({
        projectId: input.effectiveProjectId,
        dev: input.mode === "development",
        signal: abortSignal ?? input.signal,
        ownerDeadlineSignal: input.signal,
      }, (reportPermitProgress) => {
        logger.debug("Transform cache miss, transforming", { filePath: input.filePath });
        const forwardProgress = reportProgress ?? input.onProgress;
        return deps.transformToESM(
          input.fileContent,
          input.filePath,
          input.projectDir,
          input.adapter,
          {
            ...transformOptions,
            abortSignal: abortSignal ?? input.signal,
            onProgress: (event) => {
              reportPermitProgress();
              forwardProgress?.(event);
            },
          },
        );
      }),
    ttlSeconds,
    input.onProgress,
    input.signal,
    createCachedTransformValidator(
      input.filePath,
      deps,
      input.dependencyPinningCacheKey,
      input.dependencyPinningDependencies,
    ),
    () =>
      [...dependencyResolutionObservations.values()].sort((left, right) =>
        left.packageName.localeCompare(right.packageName)
      ),
  );

  input.signal?.throwIfAborted();

  const cachedDependencyResolutionObservations = input.dependencyPinningCacheKey?.startsWith("on:")
    ? validateDependencyResolutionObservations(
      transformResult.dependencyResolutionObservations,
      input.dependencyPinningDependencies,
    )
    : [];
  if (cachedDependencyResolutionObservations === null) {
    throw new Error("Computed transform dependency metadata is unavailable");
  }
  for (const observation of cachedDependencyResolutionObservations) {
    dependencyResolutionObservations.set(observation.packageName, observation);
  }
  replaySSRDependencyResolutionObservations(
    cachedDependencyResolutionObservations,
    {
      projectDir: input.projectDir,
      projectId: input.effectiveProjectId,
      dependencyPinningCacheKey: input.dependencyPinningCacheKey,
      dependencyPinningDependencies: input.dependencyPinningDependencies,
      dependencyPinningConfiguredVersions: input.dependencyPinningConfiguredVersions,
      dependencyPinningSource: input.dependencyPinningSource,
    },
  );

  let transformedCode = transformResult.code;

  // CRITICAL: Validate that no unresolved /_vf_modules/ imports remain after transform.
  // These imports should have been resolved to file:// paths by ssrVfModulesPlugin.
  // If they're still present, retry the transform bypassing all caches.
  if (UNRESOLVED_VF_MODULES_RE.test(transformedCode)) {
    const match = transformedCode.match(UNRESOLVED_VF_MODULES_RE);
    const unresolvedImport = match?.[1] || "unknown";
    logger.warn(
      "[ModuleLoader] Transform has unresolved _vf_modules import, retrying without cache",
      {
        filePath: input.filePath.slice(-60),
        unresolvedImport: unresolvedImport.slice(0, 80),
        cacheHit: transformResult.cacheHit,
      },
    );

    // This retry recomputes outside the singleflight, so it is transform work
    // in its own right and must hold a permit like any other transform. The
    // compute permit above was already released when the flight settled, so
    // this never nests acquisitions.
    const pipelineResult = await withModuleTransformPermit(
      {
        projectId: input.effectiveProjectId,
        dev: input.mode === "development",
        signal: input.signal,
        ownerDeadlineSignal: input.signal,
      },
      (reportPermitProgress) =>
        deps.runPipeline(
          input.fileContent,
          input.filePath,
          input.projectDir,
          {
            ...transformOptions,
            abortSignal: input.signal,
            onProgress: (event) => {
              reportPermitProgress();
              input.onProgress?.(event);
            },
          },
        ),
    );
    transformedCode = pipelineResult.code;

    if (UNRESOLVED_VF_MODULES_RE.test(transformedCode)) {
      const retryMatch = transformedCode.match(UNRESOLVED_VF_MODULES_RE);
      logger.error("Transform still has unresolved _vf_modules after retry", {
        filePath: input.filePath.slice(-60),
        unresolvedImport: retryMatch?.[1]?.slice(0, 80) || "unknown",
        hint:
          "Check that framework sources exist in dist/framework-src/ and ssrVfModulesPlugin is running",
      });
    } else {
      deps.setCachedTransformAsync(
        cacheKey,
        transformedCode,
        hashCodeHex(transformedCode).slice(0, 16),
        ttlSeconds,
        undefined,
        [...dependencyResolutionObservations.values()],
      ).catch((error) => {
        logger.debug("Failed to update cache after retry", {
          filePath: input.filePath,
          error,
        });
      });
    }
  }

  return { code: transformedCode, cacheKey, contentHash };
}
