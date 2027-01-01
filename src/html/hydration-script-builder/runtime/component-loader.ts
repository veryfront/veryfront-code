/**
 * Loading project page/layout modules from the module server, with the caches
 * and the release/Studio/HMR switches that decide which URL a path maps to.
 */

import { VERSION } from "#veryfront/utils/version-constant.ts";
import type { ModuleNamespace, PageDataPayload, RuntimeWindow } from "./env.ts";
import type { RuntimeLogging } from "./shared.ts";
import type { AllowDocumentReload, SnapshotModuleImporter } from "./snapshot-modules.ts";
import { isDependencySnapshotConflict } from "./snapshot-modules.ts";
import {
  appendDependencyPinningVersion,
  appendQueryParam,
  componentCacheKey,
  normalizeReleaseAssetModulePath,
  uniqueReleaseId,
} from "./module-urls.ts";

const VERYFRONT_RUNTIME_VERSION = VERSION;

export interface ComponentLoaderDeps {
  window: RuntimeWindow;
  logging: RuntimeLogging;
  moduleServerUrl: string;
  snapshotModules: SnapshotModuleImporter;
}

export interface ComponentLoader {
  loadComponent(
    path: string | undefined,
    moduleData?: PageDataPayload,
    options?: { allowDocumentReload?: AllowDocumentReload },
  ): Promise<unknown>;
  pathToModuleUrl(
    path: string,
    studioEmbed?: boolean,
    moduleData?: PageDataPayload,
  ): string;
  /** Whether the page's release lists a file by its hash. */
  isListed(path: string, moduleData?: PageDataPayload): boolean;
  clearComponentCache(path?: string): void;
  setStudioEmbed(value: boolean): void;
  setReleaseId(value: string | null): void;
  setReleaseAssetModules(value: Record<string, string> | null): void;
  setHMRRefreshTimestamp(timestamp: string | null): void;
}

/** How many of the latest releases keep their components, and their lists. */
const MAX_RELEASES = 3;

/** Set an entry as the latest one, and return the keys that had to go for it. */
function keepLatest<T>(entries: Map<string, T>, key: string, value: T): string[] {
  entries.delete(key);
  entries.set(key, value);
  const dropped = [...entries.keys()].slice(0, -MAX_RELEASES);
  for (const oldest of dropped) entries.delete(oldest);
  return dropped;
}

export function createComponentLoader(deps: ComponentLoaderDeps): ComponentLoader {
  const { window, moduleServerUrl } = deps;
  const { DEBUG, log, logError } = deps.logging;

  const componentCache = new Map<string, unknown>();
  const loadingPromises = new Map<string, Promise<unknown>>();

  let releaseId: string | null = null;
  let releaseAssetModules: Record<string, string> | null = null;
  /** Everything pages of a release have listed, for the latest releases with a list. */
  const modulesByRelease = new Map<string, Record<string, string>>();
  /** The latest releases, with or without a list, whose components stay. */
  const recentReleases = new Map<string, true>();
  let studioEmbed = false;
  let hmrRefreshTimestamp: string | null = null;

  function clearComponentCache(path?: string): void {
    if (!path) {
      componentCache.clear();
      loadingPromises.clear();
      log("Cleared all component caches");
      return;
    }

    for (const key of componentCache.keys()) {
      if (key === path || key.startsWith(path + "|vf_")) {
        componentCache.delete(key);
      }
    }
    for (const key of loadingPromises.keys()) {
      if (key === path || key.startsWith(path + "|vf_")) {
        loadingPromises.delete(key);
      }
    }
    log("Cleared component cache for:", path);
  }

  function setReleaseId(value: string | null): void {
    const next = typeof value === "string" && value ? value : null;
    // A list belongs to the release it came with, never to the one after it.
    if (next !== releaseId) useReleaseAssetModules(next ? modulesByRelease.get(next) : null);
    releaseId = next;
    window.__veryfrontReleaseId = releaseId;
    const release = uniqueReleaseId(next);
    if (!release) return;
    for (const dropped of keepLatest(recentReleases, release, true)) {
      for (const key of componentCache.keys()) {
        if (key.endsWith("|vf_release|" + dropped)) componentCache.delete(key);
      }
    }
    const modules = modulesByRelease.get(release);
    if (modules) keepLatest(modulesByRelease, release, modules);
  }

  function appendReleaseModuleVersion(
    url: string,
    pageReleaseId: string | null | undefined,
  ): string {
    const release = pageReleaseId ?? releaseId;
    if (!release || url.includes("vf_release=")) return url;
    let versionedUrl = appendQueryParam(url, "vf_release", encodeURIComponent(release));
    versionedUrl = appendQueryParam(
      versionedUrl,
      "vf_runtime",
      encodeURIComponent(VERYFRONT_RUNTIME_VERSION),
    );
    return versionedUrl;
  }

  function useReleaseAssetModules(modules: Record<string, string> | null | undefined): void {
    releaseAssetModules = modules ?? null;
    window.__veryfrontReleaseAssetModules = releaseAssetModules;
  }

  /**
   * Take the list a page came with. Lists of one release add up, so a page
   * that is still loading keeps its own while another one is prefetched.
   * Without an id of its own, two lists may be of two deployments, and the
   * last one counts alone.
   */
  function setReleaseAssetModules(value: Record<string, string> | null): void {
    const listed = value && typeof value === "object" && !Array.isArray(value) ? value : null;
    const release = uniqueReleaseId(releaseId);
    if (!release) return useReleaseAssetModules(listed);
    if (!listed) return;
    const modules = { ...modulesByRelease.get(release), ...listed };
    keepLatest(modulesByRelease, release, modules);
    useReleaseAssetModules(modules);
  }

  /**
   * Release assets are content-addressed and immutable, so they win over every
   * other URL shape — but only outside Studio embed and HMR, where the point is
   * to serve freshly compiled modules instead.
   */
  function resolveReleaseAssetModuleUrl(
    key: string,
    page: PageDataPayload | undefined,
  ): string | null {
    // A page still loading when a newer release arrives finishes with its own list.
    const release = uniqueReleaseId(page?.releaseId);
    const kept = release ? modulesByRelease.get(release) : null;
    const own = page?.releaseAssetModules;
    let modules = kept && own ? { ...own, ...kept } : kept ?? own;
    if (!release) modules ??= releaseAssetModules ?? undefined;
    if (!modules || studioEmbed || hmrRefreshTimestamp) return null;

    if (modules[key]) return modules[key] as string;

    // A named source must never fall back to another source ending.
    if (/\.(tsx|ts|jsx|mdx|js|mjs)$/.test(key)) return null;
    const candidates = [".tsx", ".ts", ".jsx", ".mdx", ".js", ".mjs"]
      .map((extension) => modules[key + extension])
      .filter((value): value is string => typeof value === "string");
    if (candidates.length === 1) return candidates[0]!;

    return null;
  }

  function isListed(path: string, moduleData?: PageDataPayload): boolean {
    return resolveReleaseAssetModuleUrl(normalizeReleaseAssetModulePath(path), moduleData) !== null;
  }

  function pathToModuleUrl(
    path: string,
    embedInStudio?: boolean,
    moduleData?: PageDataPayload,
  ): string {
    const endpoint = /^\/?_vf_modules\//.test(path);
    const normalized = normalizeReleaseAssetModulePath(path);
    const key = endpoint ? normalized.replace(/\.js$/, "") : normalized;
    const releaseAssetUrl = resolveReleaseAssetModuleUrl(key, moduleData);
    if (releaseAssetUrl) return releaseAssetUrl;

    const suffix = /[?#].*$/s.exec(path)?.[0] ?? "";
    let request = normalized;
    if (!endpoint) {
      // Hydration data is already project-relative, including configured
      // roots such as src/pages. Only legacy absolute paths need trimming.
      const source =
        /\/((?:pages|components|app|lib|layouts|shared|features)\/.+\.(?:tsx?|jsx?|mdx|mjs))$/;
      const logicalPath = path.startsWith("/")
        ? source.exec("/" + normalized)?.[1] ?? normalized
        : normalized;
      request = logicalPath + ".js";
    }
    let url = moduleServerUrl + "/" + request + suffix;

    if (embedInStudio) url = appendQueryParam(url, "studio_embed", "true");
    if (hmrRefreshTimestamp) url = appendQueryParam(url, "t", hmrRefreshTimestamp);
    if (!embedInStudio && !hmrRefreshTimestamp) {
      url = appendReleaseModuleVersion(url, moduleData?.releaseId);
    }
    url = appendDependencyPinningVersion(url, moduleData);

    return url;
  }

  function setStudioEmbed(value: boolean): void {
    studioEmbed = value;
    window.__veryfrontStudioEmbed = value;
  }

  function setHMRRefreshTimestamp(timestamp: string | null): void {
    hmrRefreshTimestamp = timestamp;
    window.__veryfrontHMRRefreshTimestamp = timestamp;
  }

  async function loadComponent(
    path: string | undefined,
    moduleData?: PageDataPayload,
    options: { allowDocumentReload?: AllowDocumentReload } = {},
  ): Promise<unknown> {
    if (!path) return null;

    const cacheKey = componentCacheKey(path, moduleData);
    if (componentCache.has(cacheKey)) {
      log("Component cached:", path);
      return componentCache.get(cacheKey);
    }

    const existingPromise = loadingPromises.get(cacheKey);
    if (existingPromise) return existingPromise;

    const loadPromise = (async () => {
      try {
        const moduleUrl = pathToModuleUrl(path, studioEmbed, moduleData);
        const start = DEBUG ? performance.now() : 0;

        log("Loading component:", moduleUrl);
        const module: ModuleNamespace = await deps.snapshotModules.importSnapshotBoundModule(
          moduleUrl,
          options.allowDocumentReload ?? true,
        );

        // Prefer MDXLayout/MainLayout over default for MDX files. MDXContent
        // (the default export) overwrites the children prop; SSR resolves
        // mod.MDXLayout || mod.MainLayout || mod.default, so match it.
        const component = module.MDXLayout || module.MainLayout || module.default || module;

        if (DEBUG) {
          const duration = performance.now() - start;
          console.log(
            "[Veryfront Perf] %cimport:" + path.split("/").pop() + ": %c" + duration.toFixed(2) +
              "ms",
            "color: #888",
            duration > 50 ? "color: #f00; font-weight: bold" : "color: #0a0",
          );
        }

        // Its release may have been dropped while the component was loading.
        const release = uniqueReleaseId(moduleData?.releaseId);
        if (!release || recentReleases.has(release)) componentCache.set(cacheKey, component);
        return component;
      } catch (error) {
        if (isDependencySnapshotConflict(error)) throw error;
        logError("Failed to load component:", path, error);
        return null;
      } finally {
        loadingPromises.delete(cacheKey);
      }
    })();

    loadingPromises.set(cacheKey, loadPromise);
    return loadPromise;
  }

  return {
    loadComponent,
    isListed,
    pathToModuleUrl,
    clearComponentCache,
    setStudioEmbed,
    setReleaseId,
    setReleaseAssetModules,
    setHMRRefreshTimestamp,
  };
}
