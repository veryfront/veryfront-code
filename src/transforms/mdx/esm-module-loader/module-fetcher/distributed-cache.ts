/****
 * Distributed transform cache read/write operations.
 *
 * Handles reading from and writing to the distributed (Redis/API) transform cache,
 * including validation of cached entries for the current environment.
 *
 * @module transforms/mdx/esm-module-loader/module-fetcher/distributed-cache
 */

import type { Logger } from "#veryfront/utils";
import { basename, fromFileUrl, join, resolve } from "#veryfront/compat/path/index.ts";
import { detokenizeAllCachePaths, tokenizeAllVeryFrontPaths } from "#veryfront/cache/paths.ts";
import { isPathContainedBy } from "#veryfront/platform/adapters/path-containment.ts";
import { cacheHttpImportsToLocal } from "../../../esm/http-cache.ts";
import { loadImportMap } from "#veryfront/modules/import-map/index.ts";
import { extractHttpBundlePaths } from "#veryfront/modules/react-loader/ssr-module-loader/http-bundle-helpers.ts";
import { createBundleManifest, storeBundleManifest } from "../../../esm/bundle-manifest.ts";
import { validateCachedBundlesByManifestOrCode } from "../../../esm/cached-bundle-validation.ts";
import { getHttpBundleCacheDir, getMdxEsmCacheDir } from "#veryfront/utils/cache-dir.ts";
import { FRAMEWORK_ROOT, LOG_PREFIX_MDX_LOADER } from "../constants.ts";
import {
  getDistributedTransformBackend,
  readRawTransformCache,
} from "#veryfront/transforms/esm/transform-cache.ts";
import { TRANSFORM_DISTRIBUTED_TTL_SEC } from "#veryfront/utils/constants/cache.ts";
import { hasUnresolvedImports } from "./nested-imports.ts";
import {
  findMissingFileDependenciesInCode,
  hasIncompatibleFrameworkPaths,
} from "./framework-validator.ts";
import { ensureMdxModuleDependencies } from "./dependency-recovery.ts";
import { buildMdxEsmModuleFileName, buildMdxEsmModuleRecoveryCacheKey } from "../cache-format.ts";
import { hashString } from "../utils/hash.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { getLocalFs } from "../cache/local-fs.ts";
import { parseImports } from "#veryfront/transforms/esm/lexer.ts";

/** TTL for cached transforms (uses centralized config) */
const TRANSFORM_CACHE_TTL_SECONDS = TRANSFORM_DISTRIBUTED_TTL_SEC;
const DISTRIBUTED_TRANSFORM_CACHE_PREFIX = "transform";
const API_CACHE_KEY_MAX_LENGTH = 512;
const API_CACHE_KEY_PATTERN = /^[a-zA-Z0-9_:.\-/]+$/;
const SHA256_CACHE_KEY_PREFIX = "sha256:";

function getFullyPrefixedTransformCacheKey(cacheKey: string): string {
  return `${DISTRIBUTED_TRANSFORM_CACHE_PREFIX}:${cacheKey}`;
}

function isValidApiTransformCacheKey(cacheKey: string): boolean {
  const fullyPrefixedKey = getFullyPrefixedTransformCacheKey(cacheKey);
  return fullyPrefixedKey.length <= API_CACHE_KEY_MAX_LENGTH &&
    API_CACHE_KEY_PATTERN.test(fullyPrefixedKey);
}

/**
 * Bound keys against the final API representation, including the transform
 * backend prefix and allowed charset. The complete identity is retained in the
 * SHA-256 input.
 */
export async function resolveMdxDistributedTransformCacheKey(
  cacheKey: string,
): Promise<string> {
  const fullyPrefixedKey = getFullyPrefixedTransformCacheKey(cacheKey);
  if (isValidApiTransformCacheKey(cacheKey)) return cacheKey;

  return `${SHA256_CACHE_KEY_PREFIX}${await computeHash(fullyPrefixedKey)}`;
}

function setDistributedTransformCacheEntry(
  distributedCache: DistributedCache,
  cacheKey: string,
  value: string,
  onError: (error: unknown) => void,
): void {
  if (isValidApiTransformCacheKey(cacheKey)) {
    distributedCache
      .set(cacheKey, value, TRANSFORM_CACHE_TTL_SECONDS)
      .catch(onError);
    return;
  }

  void resolveMdxDistributedTransformCacheKey(cacheKey)
    .then((resolvedKey) => distributedCache.set(resolvedKey, value, TRANSFORM_CACHE_TTL_SECONDS))
    .catch(onError);
}

/** Return type for getDistributedTransformBackend */
type DistributedCache = NonNullable<Awaited<ReturnType<typeof getDistributedTransformBackend>>>;

/**
 * Result of attempting to read from the distributed cache.
 *
 * Always returns the `distributedCache` handle (if available) so it can be
 * reused for writing after transform, even when the read was a miss.
 */
interface DistributedCacheReadResult {
  /** The validated module code, or null if cache miss / validation failure */
  code: string | null;
  /** The distributed cache backend (for subsequent writes) */
  distributedCache: DistributedCache;
}

/**
 * Attempt to read and validate a module from the distributed transform cache.
 *
 * Performs multiple validation checks:
 * 1. Bundle manifest validation (if manifest ID exists)
 * 2. HTTP bundle existence (fallback if no manifest)
 * 3. Framework path compatibility
 * 4. Unresolved /_vf_modules/ import check
 * 5. Missing local file:// dependency check
 * 6. Legacy HTTP import conversion to file:// paths
 *
 * Returns null only if no distributed cache backend is available.
 * Otherwise returns `{ code, distributedCache }` where `code` may be null (cache miss).
 */
export async function readDistributedCache(
  transformCacheKey: string,
  projectId: string,
  contentSourceId: string | undefined,
  normalizedPath: string,
  projectSlug: string,
  projectDir: string,
  reactVersion: string | undefined,
  log: Logger,
  serverExternalPackages?: readonly string[],
): Promise<DistributedCacheReadResult | null> {
  const distributedCache = await getDistributedTransformBackend();
  if (!distributedCache) return null;

  try {
    const bundleManifestKey = `${transformCacheKey}:bm`;
    const manifestReadFailure = (error: unknown) => {
      log.warn(`${LOG_PREFIX_MDX_LOADER} Distributed cache get failed for bundle manifest key`, {
        cacheKey: bundleManifestKey,
        error,
      });
      return null;
    };
    // Resolve both identities before enqueuing either read: hashing a long
    // key must not let the first read's batch flush before its companion.
    const [codeKey, manifestKey] = await Promise.all([
      resolveMdxDistributedTransformCacheKey(transformCacheKey),
      resolveMdxDistributedTransformCacheKey(bundleManifestKey).catch(manifestReadFailure),
    ]);
    const [cached, manifestId] = await Promise.all([
      readRawTransformCache(distributedCache, codeKey),
      manifestKey === null
        ? null
        : readRawTransformCache(distributedCache, manifestKey).catch(manifestReadFailure),
    ]);
    if (!cached) return { code: null, distributedCache };

    // Detokenize all cache paths for local environment
    let moduleCode: string | null = detokenizeAllCachePaths(cached);
    log.debug(`${LOG_PREFIX_MDX_LOADER} Distributed transform cache HIT`, {
      projectSlug,
      normalizedPath,
      cacheKey: transformCacheKey,
    });

    if (moduleCode) {
      const cacheDir = getHttpBundleCacheDir();
      const validation = await validateCachedBundlesByManifestOrCode(
        moduleCode,
        manifestId ?? undefined,
        cacheDir,
      );
      if (!validation.valid) {
        log.warn(`${LOG_PREFIX_MDX_LOADER} Cached HTTP bundle validation failed`, {
          normalizedPath,
          manifestId: manifestId?.slice(0, 12),
          failedHashes: validation.failedHashes,
          reason: validation.reason,
          source: validation.source,
        });
        moduleCode = null;
      }
    }

    // Use detokenized code for framework path checks
    if (moduleCode && await hasIncompatibleFrameworkPaths(moduleCode, log)) {
      log.warn(`${LOG_PREFIX_MDX_LOADER} Cached code has incompatible framework paths`, {
        normalizedPath,
        frameworkRoot: FRAMEWORK_ROOT,
      });
      moduleCode = null;
    }

    // CRITICAL: Check for unresolved /_vf_modules/ imports.
    // Stale cache entries may have unresolved paths from before this fix.
    if (moduleCode) {
      const unresolved = hasUnresolvedImports(moduleCode);
      if (unresolved.count > 0) {
        log.warn(
          `${LOG_PREFIX_MDX_LOADER} Cached code has ${unresolved.count} unresolved imports, invalidating`,
          { normalizedPath, unresolved: unresolved.paths },
        );
        moduleCode = null;
      }
    }

    // CRITICAL: Check that all file:// paths (vfmod modules, etc.) exist locally.
    // Distributed cache may return code with file:// paths from other pods/runs
    // that don't exist on this machine.
    if (moduleCode) {
      const missingDeps = await findMissingFileDependenciesInCode(moduleCode, log);
      if (missingDeps.length > 0 && contentSourceId) {
        const recovered = await ensureMdxModuleDependencies(moduleCode, {
          distributedCache,
          projectId,
          contentSourceId,
          log,
        });
        if (recovered.recovered.length > 0) {
          log.debug(`${LOG_PREFIX_MDX_LOADER} Recovered missing vfmod dependencies from cache`, {
            normalizedPath,
            recovered: recovered.recovered.slice(0, 5),
          });
        }
      }

      const unresolvedDeps = await findMissingFileDependenciesInCode(moduleCode, log);
      if (unresolvedDeps.length > 0) {
        log.debug(
          `${LOG_PREFIX_MDX_LOADER} Cached code has ${unresolvedDeps.length} missing file dependencies, invalidating`,
          { normalizedPath, missingDeps: unresolvedDeps.slice(0, 5) },
        );
        moduleCode = null;
      }
    }

    // Safety net: Convert any remaining HTTP imports to local file:// paths.
    // New cache entries should already have file:// paths, but old entries might have HTTP URLs.
    // This is a no-op for properly cached entries and fixes legacy cache entries.
    if (moduleCode) {
      const importMap = await loadImportMap(projectDir);
      const cacheResult = await cacheHttpImportsToLocal(moduleCode, {
        cacheDir: getHttpBundleCacheDir(),
        importMap,
        reactVersion,
        serverExternalPackages,
      });
      if (cacheResult.code !== moduleCode) {
        log.debug(`${LOG_PREFIX_MDX_LOADER} Converted HTTP imports from legacy cache entry`, {
          normalizedPath,
        });
        moduleCode = cacheResult.code;
      }
    }

    return { code: moduleCode, distributedCache };
  } catch (error) {
    log.debug(`${LOG_PREFIX_MDX_LOADER} Distributed cache get failed`, {
      normalizedPath,
      error,
    });
    return { code: null, distributedCache };
  }
}

/**
 * Write a fully-resolved module to the distributed transform cache.
 *
 * Tokenizes all cache paths for cross-environment portability and creates
 * a bundle manifest companion key for atomic validation.
 *
 * This is fire-and-forget: errors are logged but do not propagate.
 */
export function writeDistributedCache(
  distributedCache: DistributedCache,
  transformCacheKey: string,
  projectId: string,
  contentSourceId: string,
  moduleCode: string,
  normalizedPath: string,
  log: Logger,
): void {
  void writeDistributedCacheEntries(
    distributedCache,
    transformCacheKey,
    projectId,
    contentSourceId,
    moduleCode,
    normalizedPath,
    log,
  ).catch((error) => {
    log.debug(`${LOG_PREFIX_MDX_LOADER} Distributed dependency recovery publish failed`, {
      normalizedPath,
      error,
    });
  });
}

async function writeDistributedCacheEntries(
  distributedCache: DistributedCache,
  transformCacheKey: string,
  projectId: string,
  contentSourceId: string,
  moduleCode: string,
  normalizedPath: string,
  log: Logger,
): Promise<void> {
  // A fresh worker must be able to restore every recursively materialized
  // framework file before it accepts the parent transform cache entry.
  await publishFrameworkModuleRecoveryDependencies(
    distributedCache,
    projectId,
    contentSourceId,
    moduleCode,
    log,
  );

  // Tokenize all cache paths for cross-environment portability
  // Uses aggressive tokenization to catch paths from ANY environment (build server, other pods)
  const portableCode = tokenizeAllVeryFrontPaths(moduleCode);

  // Store transformed code in distributed cache
  setDistributedTransformCacheEntry(
    distributedCache,
    transformCacheKey,
    portableCode,
    (error) => {
      log.debug(`${LOG_PREFIX_MDX_LOADER} Distributed cache set failed`, {
        normalizedPath,
        error,
      });
    },
  );

  const moduleFileName = buildMdxEsmModuleFileName(hashString(normalizedPath + moduleCode));
  const moduleRecoveryKey = buildMdxEsmModuleRecoveryCacheKey(
    projectId,
    contentSourceId,
    moduleFileName,
  );

  distributedCache
    .set(moduleRecoveryKey, portableCode, TRANSFORM_CACHE_TTL_SECONDS)
    .catch((error) => {
      log.debug(`${LOG_PREFIX_MDX_LOADER} Distributed vfmod recovery set failed`, {
        normalizedPath,
        moduleRecoveryKey,
        error,
      });
    });

  // Create and store bundle manifest companion key for atomic validation
  const bundlePaths = extractHttpBundlePaths(moduleCode);
  if (bundlePaths.length > 0) {
    const entries = bundlePaths.map((b) => ({ hash: b.hash, url: "", sizeBytes: 0 }));
    void (async () => {
      try {
        const manifest = await createBundleManifest(entries);
        await storeBundleManifest(manifest);
        const bundleManifestKey = `${transformCacheKey}:bm`;
        await distributedCache.set(
          await resolveMdxDistributedTransformCacheKey(bundleManifestKey),
          manifest.manifestId,
          TRANSFORM_CACHE_TTL_SECONDS,
        );
      } catch (error) {
        log.debug(`${LOG_PREFIX_MDX_LOADER} Bundle manifest creation failed`, {
          normalizedPath,
          error,
        });
      }
    })();
  }
}

/** Publish locally materialized vfmod dependencies for recovery on fresh workers. */
async function extractFrameworkModuleDependencyPaths(code: string): Promise<string[]> {
  const frameworkCacheRoot = resolve(join(getMdxEsmCacheDir(), "framework"));
  const dependencies: string[] = [];
  const seen = new Set<string>();

  for (const imported of await parseImports(code)) {
    const specifier = imported.n;
    if (!specifier?.startsWith("file:")) continue;

    try {
      const url = new URL(specifier);
      if (url.protocol !== "file:") continue;
      url.search = "";
      url.hash = "";
      const dependencyPath = resolve(fromFileUrl(url));
      if (
        dependencyPath === frameworkCacheRoot ||
        !isPathContainedBy(dependencyPath, frameworkCacheRoot) ||
        !dependencyPath.endsWith(".mjs") ||
        seen.has(dependencyPath)
      ) {
        continue;
      }
      seen.add(dependencyPath);
      dependencies.push(dependencyPath);
    } catch {
      // Ignore malformed and non-local file URLs. The module validator reports
      // unresolved imports separately without expanding filesystem access.
    }
  }

  return dependencies;
}

async function publishFrameworkModuleRecoveryDependencies(
  distributedCache: DistributedCache,
  projectId: string,
  contentSourceId: string,
  moduleCode: string,
  log: Logger,
): Promise<void> {
  const localFs = getLocalFs();
  const visited = new Set<string>();

  const publishCodeDependencies = async (code: string): Promise<void> => {
    for (const dependencyPath of await extractFrameworkModuleDependencyPaths(code)) {
      if (visited.has(dependencyPath)) continue;
      visited.add(dependencyPath);

      let dependencyCode: string;
      try {
        dependencyCode = await localFs.readTextFile(dependencyPath);
      } catch (error) {
        log.debug(`${LOG_PREFIX_MDX_LOADER} Local vfmod dependency unavailable for recovery`, {
          dependencyFile: basename(dependencyPath),
          error,
        });
        throw error;
      }

      await publishCodeDependencies(dependencyCode);
      const recoveryKey = buildMdxEsmModuleRecoveryCacheKey(
        projectId,
        contentSourceId,
        basename(dependencyPath),
      );
      await distributedCache.set(
        recoveryKey,
        tokenizeAllVeryFrontPaths(dependencyCode),
        TRANSFORM_CACHE_TTL_SECONDS,
      );
    }
  };

  await publishCodeDependencies(moduleCode);
}
