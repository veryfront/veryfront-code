/**
 * Bundle dependency validation and recovery logic.
 *
 * Validates that all transitive dependencies of cached HTTP bundles exist locally,
 * recovering missing ones from distributed cache when possible.
 *
 * @module transforms/esm/bundle-deps-validator
 */

import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { join } from "#veryfront/compat/path/index.ts";
import { publishCacheFile } from "#veryfront/utils/cache-file-ops.ts";
import { rendererLogger } from "#veryfront/utils";
import { BundleGraphReader, httpBundleCache } from "./http-cache-wrapper.ts";
import { unbrand } from "./http-cache-types.ts";
import { extractSourceUrl } from "./source-url-embed.ts";
import { ensureAbsoluteDir, hasIncompatibleFilePaths } from "./http-cache-helpers.ts";
import {
  isHttpBundleCodeWithinLimit,
  isValidHttpBundleHash,
  MAX_HTTP_BUNDLE_GRAPH_ENTRIES,
  readCachedHttpBundleFile,
} from "./http-bundle-file.ts";
import { isDegradedArtifact } from "./degraded-artifact.ts";

const logger = rendererLogger.component("http-cache");

/**
 * Extract bundle deps (file:// paths or relative paths to http-{hash}.mjs) from code.
 * Handles both legacy absolute paths and new portable relative paths.
 */
export function extractBundleDeps(code: string): Array<{ path: string; hash: string }> {
  const deps: Array<{ path: string; hash: string }> = [];
  const seen = new Set<string>();

  // Match absolute file:// paths (legacy format)
  const absolutePattern = /file:\/\/([^"'\s]+veryfront-http-bundle\/http-([a-f0-9]+)\.mjs)/gi;
  let match: RegExpExecArray | null;
  while ((match = absolutePattern.exec(code)) !== null) {
    const hash = match[2]!;
    if (seen.has(hash)) continue;
    seen.add(hash);
    deps.push({ path: match[1]!, hash });
    if (deps.length > MAX_HTTP_BUNDLE_GRAPH_ENTRIES) return deps;
  }

  // Match relative paths (new portable format): ./http-{hash}.mjs
  const relativePattern = /["']\.\/http-([a-f0-9]+)\.mjs["']/gi;
  while ((match = relativePattern.exec(code)) !== null) {
    const hash = match[1]!;
    if (seen.has(hash)) continue;
    seen.add(hash);
    deps.push({ path: `http-${hash}.mjs`, hash });
    if (deps.length > MAX_HTTP_BUNDLE_GRAPH_ENTRIES) return deps;
  }

  return deps;
}

/**
 * Validate and recover all bundle dependencies (including transitive) to local disk.
 * Used before using Redis-cached bundles - if deps are missing and
 * unrecoverable, we should re-fetch from network instead of using the cache.
 */
export async function validateBundleDepsExist(
  deps: Array<{ path: string; hash: string }>,
  cacheDir: string,
  hints?: string[],
): Promise<boolean> {
  const absoluteCacheDir = ensureAbsoluteDir(cacheDir);
  const reader = new BundleGraphReader(absoluteCacheDir, hints);
  const fs = createFileSystem();

  const seen = new Set<string>();
  const pending = [...deps];

  while (pending.length > 0) {
    const batchByHash = new Map<string, { path: string; hash: string }>();
    for (const dependency of pending.splice(0, pending.length)) {
      if (!seen.has(dependency.hash)) batchByHash.set(dependency.hash, dependency);
    }
    const batch = [...batchByHash.values()];
    if (batch.length === 0) break;
    if (
      seen.size + batch.length > MAX_HTTP_BUNDLE_GRAPH_ENTRIES ||
      batch.some(({ hash }) => !isValidHttpBundleHash(hash))
    ) {
      logger.warn("HTTP bundle dependency graph is invalid or exceeds its limit", {
        seen: seen.size,
        pending: batch.length,
        max: MAX_HTTP_BUNDLE_GRAPH_ENTRIES,
      });
      return false;
    }

    for (const { hash } of batch) seen.add(hash);

    const localChecks = await Promise.all(
      batch.map(async ({ hash }) => {
        const bundle = await readCachedHttpBundleFile(
          fs,
          join(absoluteCacheDir, `http-${hash}.mjs`),
        );
        return { hash, bundle };
      }),
    );

    const presentDeps = localChecks.filter((check) =>
      check.bundle !== null && !isDegradedArtifact(check.bundle.code)
    );
    const missingDeps = localChecks.filter((check) =>
      check.bundle === null || isDegradedArtifact(check.bundle.code)
    );

    for (const { bundle } of presentDeps) {
      for (const dep of extractBundleDeps(bundle!.code)) {
        if (!seen.has(dep.hash)) {
          pending.push(dep);
        }
      }
    }

    if (missingDeps.length === 0) {
      continue;
    }

    // Check if distributed cache is available
    const cacheAvailable = await httpBundleCache.isAvailable();
    if (!cacheAvailable) {
      logger.debug("Cannot validate deps - no distributed cache", {
        missing: missingDeps.map((d) => d.hash),
      });
      return false;
    }

    logger.debug("Recovering missing deps from Redis (batch)", {
      count: missingDeps.length,
      hashes: missingDeps.map((d) => d.hash),
    });

    const { codes } = await reader.read(missingDeps.map((d) => d.hash));

    for (const { hash } of missingDeps) {
      const localCode = codes.get(hash);
      if (!localCode) {
        logger.debug("Dep cannot be recovered from Redis", { hash });
        return false;
      }

      const code = unbrand(localCode);

      if (
        !isHttpBundleCodeWithinLimit(code) ||
        isDegradedArtifact(code) ||
        hasIncompatibleFilePaths(code, absoluteCacheDir)
      ) {
        logger.debug("Dep has incompatible paths, rejecting cache", { hash });
        return false;
      }

      const canonicalPath = join(absoluteCacheDir, `http-${hash}.mjs`);
      try {
        await fs.mkdir(absoluteCacheDir, { recursive: true });
        await publishCacheFile(fs, canonicalPath, code);
        logger.debug("Recovered dep from Redis", { hash });

        for (const dep of extractBundleDeps(code)) {
          if (!seen.has(dep.hash)) pending.push(dep);
        }
      } catch (error) {
        logger.error("Failed to write recovered dep", { hash, error });
        return false;
      }
    }
  }

  logger.debug("All deps recovered successfully", { count: seen.size });
  return true;
}

/**
 * Scan local cache for a bundle that imports the given hash and has an embedded source URL.
 * Used for last-resort recovery when URL mapping is missing from distributed cache.
 */
export async function findParentBundleWithEmbeddedUrl(
  targetHash: string,
  cacheDir: string,
  fs: ReturnType<typeof createFileSystem>,
): Promise<{ path: string; sourceUrl: string } | null> {
  if (!isValidHttpBundleHash(targetHash)) return null;

  try {
    const files = fs.readDir(cacheDir);
    const bundlePattern = /^http-([a-f0-9]+)\.mjs$/i;
    let scannedBundles = 0;

    for await (const file of files) {
      if (!bundlePattern.test(file.name)) continue;
      scannedBundles += 1;
      if (scannedBundles > MAX_HTTP_BUNDLE_GRAPH_ENTRIES) {
        logger.debug("Stopped bounded parent-bundle scan", {
          targetHash,
          max: MAX_HTTP_BUNDLE_GRAPH_ENTRIES,
        });
        break;
      }

      const filePath = join(cacheDir, file.name);
      try {
        const bundle = await readCachedHttpBundleFile(fs, filePath);
        if (!bundle) continue;
        const content = bundle.code;

        const importsTarget = content.includes(`./http-${targetHash}.mjs`) ||
          content.includes(`http-${targetHash}.mjs"`);

        if (importsTarget) {
          const sourceUrl = extractSourceUrl(content);
          if (sourceUrl) {
            return { path: filePath, sourceUrl };
          }
        }
      } catch (_) {
        /* expected: individual bundle file may be unreadable */
        continue;
      }
    }
  } catch (error) {
    logger.debug("Error scanning for parent bundle", { targetHash, error });
  }

  return null;
}
