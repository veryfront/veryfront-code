import { join } from "veryfront/internal/platform/path";
import { getConfig } from "veryfront/config";
import { runtime } from "#cli/runtime-adapter";
import { getEnv } from "veryfront/internal/platform";
import { cliLogger } from "#cli/utils";
import { DEFAULT_CACHE_DIR } from "veryfront/utils/constants/server";
import { getProjectCacheDir } from "veryfront/utils/cache-dir";
import { CacheCoordinator, type CacheStore } from "veryfront/rendering";
import {
  FilesystemCacheStore,
  KVCacheStore,
  MemoryCacheStore,
  RedisCacheStore,
} from "veryfront/rendering";
import type { RuntimeAdapter } from "veryfront/internal/platform";
import { createFileSystem } from "veryfront/internal/platform";
import { confirmPrompt, logSuccess, logWarning } from "#cli/utils";
import { createSpinner } from "#cli/ui";

interface RenderCacheConfig {
  type?: "memory" | "filesystem" | "kv" | "redis";
  ttl?: number;
  maxEntries?: number;
  kvPath?: string;
  redisUrl?: string;
  redisKeyPrefix?: string;
}

export interface CleanOptions {
  projectDir: string;
  cache?: boolean;
  build?: boolean;
  all?: boolean;
  force?: boolean; // Skip confirmation prompts
}

export async function cleanCommand(options: CleanOptions): Promise<void> {
  const { projectDir, cache = false, build = false, all = false, force = false } = options;

  if (all && !force) {
    logWarning("This will remove node_modules, .deno, and .veryfront directories.");
    const confirmed = await confirmPrompt(
      "Are you sure you want to clean all project artifacts?",
      false,
    );
    if (!confirmed) {
      cliLogger.info("Clean operation cancelled.");
      return;
    }
  }

  const spinner = createSpinner("Cleaning project...");

  try {
    if (build || all) {
      spinner.update("Cleaning dist directory...");
      await cleanDirectory(join(projectDir, "dist"));
    }

    if (cache || all) {
      spinner.update("Cleaning cache...");
      await cleanCacheStore(projectDir);
    }

    if (all) {
      spinner.update("Cleaning node_modules and temp directories...");
      const tempDirs = [".veryfront", "node_modules", ".deno"].map((dir) => join(projectDir, dir));
      await Promise.all(tempDirs.map(cleanDirectory));
    }

    spinner.stop();
    logSuccess("Project cleaned successfully.");
  } catch (error) {
    spinner.stop();
    throw error;
  }
}

async function cleanDirectory(path: string): Promise<void> {
  const fs = createFileSystem();
  if (!(await fs.exists(path))) return;

  try {
    await fs.remove(path, { recursive: true });
  } catch (error) {
    cliLogger.error(`Failed to clean directory ${path}:`, error);
  }
}

function getFrameworkCacheDirectories(projectDir: string): string[] {
  const frameworkRoots = new Set([
    getProjectCacheDir(projectDir),
    getEnv("VERYFRONT_CACHE_DIR"),
    getEnv("VF_CACHE_DIR"),
  ].filter((root): root is string => !!root));
  const directories = new Set<string>();

  for (const root of frameworkRoots) {
    for (
      const namespace of [
        "veryfront-mdx-esm",
        "veryfront-http-bundle",
        "veryfront-files",
        "veryfront-modules",
        "veryfront-cycle-manifests",
      ]
    ) {
      directories.add(join(root, namespace));
    }
  }

  const diskRoot = getEnv("VF_DISK_CACHE_DIR");
  if (diskRoot) directories.add(join(diskRoot, "veryfront-files"));
  return [...directories];
}

async function cleanCacheStore(projectDir: string): Promise<void> {
  try {
    const adapter = await runtime.get();
    const config = await getConfig(projectDir, adapter);
    const cacheDir = config.cache?.dir ?? DEFAULT_CACHE_DIR;
    const renderConfig: RenderCacheConfig = (config.cache?.render ?? {}) as RenderCacheConfig;

    const store = createRenderCacheStore(renderConfig.type, {
      projectDir,
      cacheDir,
      adapter,
      renderConfig,
    });

    if (store) {
      const coordinator = new CacheCoordinator({ store, ttlMs: renderConfig.ttl });
      await coordinator.clearAll();
      await coordinator.destroy();
    }

    await cleanDirectory(join(projectDir, cacheDir));
    // The framework cache root is separate from the render cache store and
    // holds the compiled modules a dev server keeps across restarts, so a
    // cache clean that leaves them in place is not a clean. Remove only
    // Veryfront-owned directories because other tools can share `.cache`.
    await Promise.all(getFrameworkCacheDirectories(projectDir).map(cleanDirectory));
  } catch (error) {
    cliLogger.error("Failed to clean cache store:", error);
    throw error;
  }
}

function createRenderCacheStore(
  type: string | undefined,
  context: {
    projectDir: string;
    cacheDir: string;
    adapter: RuntimeAdapter;
    renderConfig: RenderCacheConfig;
  },
): CacheStore | null {
  const { projectDir, cacheDir, renderConfig } = context;

  if (type === "filesystem") {
    return new FilesystemCacheStore({
      baseDir: join(projectDir, cacheDir, "render"),
    });
  }

  if (type === "kv") {
    return new KVCacheStore({
      path: renderConfig.kvPath,
    });
  }

  if (type === "redis") {
    if (!renderConfig.redisUrl) return null;
    return new RedisCacheStore({
      url: renderConfig.redisUrl,
      keyPrefix: renderConfig.redisKeyPrefix ?? "veryfront:render:",
      enableFallback: false,
    });
  }

  return new MemoryCacheStore({
    maxEntries: renderConfig.maxEntries,
    ttlMs: renderConfig.ttl,
  });
}
