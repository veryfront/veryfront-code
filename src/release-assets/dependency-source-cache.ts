import type { DependencyArtifactSourceModule } from "./dependency-artifact-graph.ts";

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_MODULES = 4_096;

/** Library sources downloaded in one release build, by import URL. */
export interface DependencySourceCache {
  get(url: string): DependencyArtifactSourceModule | undefined;
  /** Keep a source if there is room, and return the one to use for this URL. */
  add(url: string, module: DependencyArtifactSourceModule): DependencyArtifactSourceModule;
}

/**
 * Create the source cache of one release build.
 *
 * It lives until the build ends, also when packaging a file fails, so its size
 * is limited. A source that doesn't fit isn't kept: later calls download it
 * again, and the build's conflict check still rejects two different versions.
 */
export function createDependencySourceCache(
  limits: { maxBytes?: number; maxModules?: number } = {},
): DependencySourceCache {
  const { maxBytes = DEFAULT_MAX_BYTES, maxModules = DEFAULT_MAX_MODULES } = limits;
  const modules = new Map<string, DependencyArtifactSourceModule>();
  let keptBytes = 0;

  return {
    get: (url) => modules.get(url),
    add(url, module) {
      const existing = modules.get(url);
      if (existing) return existing;
      // A string takes at most two bytes per UTF-16 unit in memory.
      const bytes = module.code.length * 2;
      if (modules.size < maxModules && keptBytes + bytes <= maxBytes) {
        modules.set(url, module);
        keptBytes += bytes;
      }
      return module;
    },
  };
}
