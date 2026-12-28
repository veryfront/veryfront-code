/**************************
 * Router Detection
 *
 * Determines whether to use App Router or Pages Router based on:
 * - Explicit configuration (config.router)
 * - Directory structure analysis
 * - Route file presence detection
 **************************/

import { basename, dirname, isAbsolute, join, normalize, relative } from "#veryfront/compat/path";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { rendererLogger } from "#veryfront/utils";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";

const logger = rendererLogger.component("router-detection");

// Re-export from app-route-resolver for backward compatibility
export { appRouteExists, getAppRouteEntity } from "./app-route-resolver.ts";

const ROUTER_DETECTION_CACHE_MAX_ENTRIES = 200;
const ROUTER_DETECTION_CACHE_TTL_MS = 60_000;

const routerDetectionCache = new LRUCache<string, boolean>({
  maxEntries: ROUTER_DETECTION_CACHE_MAX_ENTRIES,
  ttlMs: ROUTER_DETECTION_CACHE_TTL_MS,
});

/** Counts clearings, so that a detection that ran during one is not stored. */
let clearCount = 0;

let warnedMissingProjectId = false;

/**
 * Clear the router detection cache. Call when filesystem changes.
 * @deprecated Use clearRouterDetectionCacheForProject for multi-tenant deployments
 */
export function clearRouterDetectionCache(): void {
  clearCount += 1;
  routerDetectionCache.clear();
}

/**
 * Clear the router detection cache for a specific project.
 * Use this in multi-tenant deployments to avoid clearing other projects' caches.
 *
 * @param projectId - The project ID used as cache key. Falls back to projectDir for local dev.
 */
export function clearRouterDetectionCacheForProject(projectId: string): void {
  clearCount += 1;
  for (const key of [...routerDetectionCache.keys()]) {
    if (JSON.parse(key)[0] === projectId) routerDetectionCache.delete(key);
  }
}

/**
 * Name the files a detection result was read from. Releases and preview branches of one
 * project can use different routers. Returns null when the adapter cannot name its source.
 */
async function getRouterDetectionCacheKey(
  projectKey: string,
  adapter: RuntimeAdapter,
): Promise<string | null> {
  if (!adapter.fs.getSourceSnapshotIdentity) return JSON.stringify([projectKey]);
  try {
    const source = await adapter.fs.getSourceSnapshotIdentity();
    return source ? JSON.stringify([projectKey, source]) : null;
  } catch {
    // Reading the files reports an adapter failure.
    return null;
  }
}

export interface DetectAppRouterOptions {
  /** Project ID for cache isolation in multi-tenant deployments */
  projectId?: string;
}

function isPathInside(path: string, directory: string): boolean {
  const relativePath = relative(directory, path).replaceAll("\\", "/");
  return relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith("../") &&
      !isAbsolute(relativePath));
}

function resolveProjectPath(projectDir: string, path: string): string {
  return normalize(isAbsolute(path) ? path : join(projectDir, path));
}

/**
 * Resolve the router that owns an already-resolved page.
 *
 * Auto-detection decides which router to try first, but mixed projects can
 * legitimately fall back to the other router. Per-page rendering must follow
 * the route that actually resolved instead of the project-wide preference.
 *
 * Pages routes can also resolve from the project root. App routes cannot
 * resolve outside their configured root, so an unmatched resolved path belongs
 * to the Pages router.
 */
export function resolveRouterModeForPage(
  projectDir: string,
  pagePath: string,
  config: VeryfrontConfig,
): "app" | "pages" {
  if (config.router === "app") return "app";
  if (config.router === "pages") return "pages";

  const resolvedPagePath = resolveProjectPath(projectDir, pagePath);
  const appRoot = resolveProjectPath(
    projectDir,
    config.directories?.app ?? "app",
  );
  const pagesRoot = resolveProjectPath(
    projectDir,
    config.directories?.pages ?? "pages",
  );

  const isAppRoute = isPathInside(resolvedPagePath, appRoot);
  const isPagesRoute = isPathInside(resolvedPagePath, pagesRoot);

  if (isAppRoute && isPagesRoute) {
    const appDistance = relative(appRoot, resolvedPagePath).split(/[\\/]/).filter(Boolean).length;
    const pagesDistance =
      relative(pagesRoot, resolvedPagePath).split(/[\\/]/).filter(Boolean).length;
    return pagesDistance < appDistance ? "pages" : "app";
  }

  if (isAppRoute) return "app";
  return "pages";
}

/**
 * Detect if app router should be used based on config and directory structure.
 *
 * In multi-tenant proxy mode, `projectDir` is the same for all projects ("/app"),
 * so the cache key must use `projectId` to avoid cross-project cache poisoning. It also
 * holds the release or preview branch.
 */
export async function detectAppRouter(
  projectDir: string,
  config: VeryfrontConfig,
  adapter: RuntimeAdapter,
  options?: DetectAppRouterOptions,
): Promise<boolean> {
  if (config?.router === "app") return true;
  if (config?.router === "pages") return false;

  const projectKey = options?.projectId ?? projectDir;
  const cacheKey = await getRouterDetectionCacheKey(projectKey, adapter);
  const cached = cacheKey === null ? undefined : routerDetectionCache.get(cacheKey);
  if (cached !== undefined) return cached;

  if (!options?.projectId && config?.fs?.type === "veryfront-api" && !warnedMissingProjectId) {
    warnedMissingProjectId = true;
    logger.warn(
      "detectAppRouter called without projectId in multi-tenant mode — cache key falls back to projectDir which may cause cross-tenant poisoning",
      { projectDir },
    );
  }

  return await withSpan(
    SpanNames.ROUTER_DETECT_APP,
    async () => {
      const clearCountAtStart = clearCount;
      const result = await detectAppRouterImpl(projectDir, config, adapter);
      // The files or the adapter's source can change while they are read.
      if (
        cacheKey !== null &&
        await getRouterDetectionCacheKey(projectKey, adapter) === cacheKey &&
        clearCount === clearCountAtStart
      ) {
        routerDetectionCache.set(cacheKey, result);
      }
      return result;
    },
    {
      "router.project_dir": projectDir,
      "router.cache_key": cacheKey ?? projectKey,
      "router.config_router": config?.router ?? "auto",
    },
  );
}

async function detectAppRouterImpl(
  projectDir: string,
  config: VeryfrontConfig,
  adapter: RuntimeAdapter,
): Promise<boolean> {
  const appDirName = config?.directories?.app ?? "app";
  const pagesDirName = config?.directories?.pages ?? "pages";

  const appDir = normalize(join(projectDir, appDirName));
  const pagesDir = normalize(join(projectDir, pagesDirName));

  const [hasAppDir, hasPagesDir] = await Promise.all([
    directoryExists(appDir, projectDir, adapter),
    directoryExists(pagesDir, projectDir, adapter),
  ]);

  if (hasAppDir && (await hasRouteFiles(appDir, adapter))) return true;
  if (hasPagesDir && (await hasRouteFiles(pagesDir, adapter))) return false;

  if (hasPagesDir && !hasAppDir) return false;
  return true;
}

const ROUTE_EXTENSIONS = new Set([".mdx", ".md", ".tsx", ".jsx", ".ts", ".js"]);
const ROUTE_PATTERNS = ["page", "layout", "error", "loading", "not-found", "index"];

async function resolveTraversalKey(
  dir: string,
  adapter: RuntimeAdapter,
  requireCanonicalPath: boolean,
): Promise<string | null> {
  if (!adapter.fs.realPath) {
    return requireCanonicalPath ? null : normalize(dir);
  }

  try {
    return normalize(await adapter.fs.realPath(dir));
  } catch (_) {
    /* expected: virtual adapters may not resolve physical paths */
    return requireCanonicalPath ? null : normalize(dir);
  }
}

async function hasRouteFiles(
  dir: string,
  adapter: RuntimeAdapter,
  visited = new Set<string>(),
  requireCanonicalPath = false,
): Promise<boolean> {
  const traversalKey = await resolveTraversalKey(dir, adapter, requireCanonicalPath);
  if (traversalKey === null || visited.has(traversalKey)) return false;
  visited.add(traversalKey);

  const entries = await readDirWithFallback(dir, adapter);

  for (const entry of entries) {
    if (entry.isFile) {
      const name = entry.name.toLowerCase();
      const dotIndex = name.lastIndexOf(".");
      const ext = dotIndex === -1 ? "" : name.slice(dotIndex);

      if (ROUTE_EXTENSIONS.has(ext) && ROUTE_PATTERNS.some((pattern) => name.startsWith(pattern))) {
        return true;
      }

      continue;
    }

    if (
      entry.isDirectory &&
      (await hasRouteFiles(join(dir, entry.name), adapter, visited))
    ) {
      return true;
    }

    if (
      entry.isSymlink &&
      (await hasRouteFiles(join(dir, entry.name), adapter, visited, true))
    ) {
      return true;
    }
  }

  return false;
}

type NormalizedDirEntry = {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
};

type NormalizedStat = {
  size?: number;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  mtime?: Date | null;
};

async function withAdapterFallback<T>(
  adapterFn: () => Promise<T>,
  fallbackFn: () => Promise<T>,
  defaultValue: T,
): Promise<T> {
  try {
    return await adapterFn();
  } catch (_) {
    /* expected: adapter may not support this operation */
    try {
      return await fallbackFn();
    } catch (_) {
      /* expected: fallback may also fail */
      return defaultValue;
    }
  }
}

async function directoryExists(
  path: string,
  projectDir: string,
  adapter: RuntimeAdapter,
): Promise<boolean> {
  if (normalize(path) === normalize(projectDir)) return true;

  const parentEntries = await readDirWithFallback(dirname(path), adapter);
  const directoryName = basename(path);
  const listed = parentEntries.some((entry) =>
    entry.name === directoryName && (entry.isDirectory || entry.isSymlink)
  );
  if (listed || adapter.id !== "cloudflare") return listed;

  // Cloudflare KV represents directories only as key prefixes, so its parent
  // listing can omit a directory that stat can still resolve.
  return Boolean((await statWithFallback(path, adapter))?.isDirectory);
}

async function statWithFallback(
  path: string,
  adapter: RuntimeAdapter,
): Promise<NormalizedStat | null> {
  const fs = createFileSystem();

  return await withAdapterFallback(
    async () => (await adapter.fs.stat(path)) as NormalizedStat,
    async () => {
      const stat = await fs.stat(path);
      return {
        size: stat.size,
        isFile: stat.isFile,
        isDirectory: stat.isDirectory,
        isSymlink: stat.isSymlink,
        mtime: stat.mtime,
      };
    },
    null,
  );
}

async function collectDirEntries(
  iterable: AsyncIterable<{
    name: string;
    isFile: boolean;
    isDirectory: boolean;
    isSymlink?: boolean;
  }>,
): Promise<NormalizedDirEntry[]> {
  const entries: NormalizedDirEntry[] = [];

  for await (const entry of iterable) {
    entries.push({
      name: entry.name,
      isFile: entry.isFile,
      isDirectory: entry.isDirectory,
      isSymlink: entry.isSymlink ?? false,
    });
  }

  return entries;
}

async function readDirWithFallback(
  dir: string,
  adapter: RuntimeAdapter,
): Promise<NormalizedDirEntry[]> {
  const fs = createFileSystem();

  return await withAdapterFallback(
    () => collectDirEntries(adapter.fs.readDir(dir)),
    () => collectDirEntries(fs.readDir(dir)),
    [],
  );
}
