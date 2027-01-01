import { isValidContentHash, RELEASE_ASSET_CONTENT_TYPES, releaseAssetUrl } from "./constants.ts";
import type { ReleaseAssetManifest } from "./manifest-schema.ts";
import { normalizeLogicalPath } from "./route-path.ts";

/**
 * What each file imports as server code and as browser code. A server entry can also stand
 * for a folder. Its name starts with a NUL character, so it is never a file's.
 */
export interface ModuleLinks {
  server: ReadonlyMap<string, readonly string[]>;
  browser: ReadonlyMap<string, readonly string[]>;
  /** Files with imports that can name any file, or whose imports are not known. */
  open: ReadonlySet<string>;
}

/** A manifest whose pages list only their own files. */
export type PageFileManifest = ReleaseAssetManifest & {
  links?: ModuleLinks;
  /** True when a file could not be read just now, so `links` is not complete. */
  isPartial?: boolean;
};

export interface BuildReleaseAssetModulesOptions {
  /** The page with its layouts and wrappers, for a page that lists only its own files. */
  pageFiles?: readonly string[];
  /** Prefer the manifest closure for this route, falling back to the full map when stale. */
  route?: string | null;
  /** Restrict non-route callers to an explicit set of logical module paths. */
  logicalPaths?: Iterable<string>;
}

/**
 * What the browser loads for a page: below server code, only the client files it reaches.
 * Null when a file of the page can load others that are not known here.
 */
function listOwnFiles(links: ModuleLinks, files: readonly string[]): Set<string> | null {
  const pageFiles = files.map(normalizeLogicalPath);
  const own = new Set(pageFiles);
  const reached = new Set(pageFiles);
  // Both sets grow while they are read.
  for (const path of reached) {
    if (links.open.has(path)) return null;
    const imports = links.server.get(path);
    if (!imports) own.add(path);
    for (const target of imports ?? []) reached.add(target);
  }
  for (const path of own) {
    if (links.open.has(path)) return null;
    for (const target of links.browser.get(path) ?? []) own.add(target);
  }
  return own;
}

/** True when a page reaches a file that could not be read, so its list can still change. */
export function isFileListPartial(
  manifest: PageFileManifest | null | undefined,
  pageFiles: readonly string[],
): boolean {
  return manifest?.isPartial === true && manifest.links !== undefined &&
    listOwnFiles(manifest.links, pageFiles) === null;
}

function buildModuleMap(
  manifest: ReleaseAssetManifest,
  logicalPaths: Iterable<string>,
  requireComplete: boolean,
): Record<string, string> | undefined {
  const modules: Record<string, string> = Object.create(null);

  for (const path of new Set(logicalPaths)) {
    if (!Object.hasOwn(manifest.modules, path)) {
      if (requireComplete) return undefined;
      continue;
    }

    const entry = manifest.modules[path];
    if (
      !entry ||
      entry.contentType !== RELEASE_ASSET_CONTENT_TYPES.js ||
      typeof entry.contentHash !== "string" ||
      !isValidContentHash(entry.contentHash)
    ) {
      if (requireComplete) return undefined;
      continue;
    }

    modules[path] = releaseAssetUrl(entry.contentHash, "js");
  }

  return Object.keys(modules).length > 0 ? modules : undefined;
}

export function buildReleaseAssetModules(
  manifest?: PageFileManifest | null,
  options: BuildReleaseAssetModulesOptions = {},
): Record<string, string> | undefined {
  if (!manifest) return undefined;
  if (manifest.links) {
    // A page whose files are missing says so, instead of looking like one without a release.
    const own = listOwnFiles(manifest.links, options.pageFiles ?? []);
    return buildModuleMap(manifest, own ?? Object.keys(manifest.modules), false) ?? {};
  }

  if (options.route) {
    const routeEntry = Object.hasOwn(manifest.routes, options.route)
      ? manifest.routes[options.route]
      : undefined;
    if (routeEntry?.modules.length) {
      const routeModules = buildModuleMap(manifest, routeEntry.modules, true);
      if (routeModules) return routeModules;
    }

    // Missing, empty, or stale route metadata must not produce an incomplete
    // hydration map. Rebuild from the validated full manifest instead.
    return buildModuleMap(manifest, Object.keys(manifest.modules), false);
  }

  return buildModuleMap(
    manifest,
    options.logicalPaths ?? Object.keys(manifest.modules),
    false,
  );
}
