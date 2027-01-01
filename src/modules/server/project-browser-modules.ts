/** Keeps the list of browser modules for each release, preview and local folder. */

import type { VeryfrontConfig } from "#veryfront/config";
import { registerLRUCache } from "#veryfront/cache";
import { join } from "#veryfront/compat/path/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import {
  getReadyManifestForRenderAsync,
  isManifestUnread,
} from "#veryfront/release-assets/manifest-cache.ts";
import type { PageFileManifest } from "#veryfront/release-assets/client-module-map.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import { isPageFileListsEnabled } from "#veryfront/release-assets/page-file-lists-setting.ts";
import {
  hasImmutableReleaseHydrationRuntime,
  listReleaseRuntimes,
} from "#veryfront/html/hydration-script-builder/prod-runtime-selection.ts";
import { ROOT_MIDDLEWARE_FILES } from "#veryfront/middleware/root-files.ts";
import { serverLogger } from "#veryfront/utils";
import { isRSCEnabled } from "#veryfront/utils/feature-flags.ts";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import {
  type BrowserModules,
  type BrowserModuleSources,
  collectBrowserModules,
  UNCHECKED_FILE_RETRY_MS,
} from "./browser-modules.ts";
import { readServableModuleSource } from "./module-source-reader.ts";

const logger = serverLogger.component("browser-modules");

/** How soon a list of files that can change may be collected again. */
const REFRESH_INTERVAL_MS = 2_000;
/**
 * How long a listed file stays listed on a file system that doesn't report
 * edits. Other previews get a new list with every edit.
 */
const UNVERSIONED_LIST_TTL_MS = 30_000;
const MAX_CACHED_PROJECTS = 200;

/**
 * First framework version whose release builds remove every server data
 * function, and never name a server component's files as files of a page.
 */
const FIRST_TRUSTED_BUILDER_PATCH = 1254;
/** First framework version whose release builds compile MDX that uses an `MDXProvider`. */
const FIRST_MDX_PROVIDER_BUILDER_PATCH = 1299;

export interface BrowserModuleScope {
  adapter: RuntimeAdapter;
  projectDir: string;
  projectId: string;
  /** Set only when the request reads this release's frozen files. */
  releaseId?: string | null;
  branch?: string | null;
  config?: VeryfrontConfig;
  /**
   * True on a standalone server. Its pages can also load loose files through an address
   * without a fixed folder. A preview refuses these, as the published site does.
   */
  isStandalone?: boolean;
}

interface ProjectBrowserModules extends BrowserModules {
  /** All names for lookup order. Only files in paths can be sent to a browser. */
  sourcePaths: ReadonlySet<string>;
  /** Looked up only for projects with the setting for page file lists. */
  hasOwnRuntime: boolean;
}

interface CacheEntry {
  modules: ProjectBrowserModules;
  collectedAt: number;
}

interface SourceListing {
  getAllSourceFiles?: (
    options?: { waitForWarmup?: boolean; omitStaleContent?: boolean },
  ) => Promise<Array<{ path: string; content?: string }>>;
}

const cache = new LRUCache<string, CacheEntry>({ maxEntries: MAX_CACHED_PROJECTS });
registerLRUCache("project-browser-modules", cache);
/** The last complete list of each project whose files can change. */
const latest = new LRUCache<string, BrowserModules>({ maxEntries: MAX_CACHED_PROJECTS });
registerLRUCache("project-browser-modules-latest", latest);
const pending = new Map<string, Promise<CacheEntry | null>>();
const manifests = new WeakMap<
  ReleaseAssetManifest,
  WeakMap<BrowserModules, ReleaseAssetManifest>
>();

/** List every project file, with its content when the listing already holds it. */
async function listProjectFiles(
  scope: BrowserModuleScope,
): Promise<Map<string, string | undefined>> {
  const { adapter, projectDir } = scope;
  const fs = adapter.fs as { getUnderlyingAdapter?: () => unknown };
  const listing = typeof fs.getUnderlyingAdapter === "function"
    ? fs.getUnderlyingAdapter() as SourceListing | null
    : null;
  if (typeof listing?.getAllSourceFiles === "function") {
    const files = await listing.getAllSourceFiles({
      waitForWarmup: true,
      omitStaleContent: true,
    });
    return new Map(files.map((file) => [file.path.replace(/^\/+/, ""), file.content]));
  }

  const paths = new Map<string, undefined>();
  const walk = async (directory: string): Promise<void> => {
    for await (const entry of adapter.fs.readDir(join(projectDir, directory))) {
      if (entry.name.startsWith(".")) continue;
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isFile) paths.set(path, undefined);
      else if (entry.isDirectory && entry.name !== "node_modules") await walk(path);
    }
  };
  await walk("");
  return paths;
}

/** True when the release brings a browser runtime of its own, which may need the full list. */
async function findOwnRuntime(
  { adapter, projectDir, projectId, releaseId, config }: BrowserModuleScope,
): Promise<boolean> {
  if (!isPageFileListsEnabled(projectId)) return false;
  if (!hasImmutableReleaseHydrationRuntime(releaseId ?? undefined)) return false;
  try {
    const runtimes = listReleaseRuntimes({
      fs: adapter.fs,
      projectDir,
      buildOutDir: config?.build?.outDir,
    });
    return !(await runtimes.next()).done;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

async function collect(scope: BrowserModuleScope): Promise<CacheEntry | null> {
  const startedAt = Date.now();
  const latestKey = scope.releaseId ? null : buildKey(scope, null);
  try {
    const { fs } = scope.adapter;
    const files = await listProjectFiles(scope);
    if (files.size === 0) return null;
    const sources: BrowserModuleSources = {
      paths: new Set(files.keys()),
      // A hosted listing holds every file. Reading them again costs one request per file.
      read: async (path) =>
        files.get(path) ??
          await readServableModuleSource(
            fs.readFileBytesWithinLimit?.bind(fs),
            join(scope.projectDir, path),
          ),
    };
    const modules = await collectBrowserModules({
      sources,
      config: scope.config,
      rscEnabled: isRSCEnabled(scope.config),
      hostedRelease: Boolean(scope.releaseId),
      projectId: scope.projectId,
      withPageFiles: isPageFileListsEnabled(scope.projectId),
      ...(latestKey === null ? {} : {
        looseFilesFor: scope.isStandalone ? "addresses" : "imports",
        previous: latest.get(latestKey),
      }),
    });
    if (latestKey !== null && modules.complete && !modules.provisional) {
      latest.set(latestKey, modules);
    }
    logger.debug("Collected browser modules", {
      projectId: scope.projectId,
      releaseId: scope.releaseId,
      files: files.size,
      modules: modules.paths.size,
      durationMs: Date.now() - startedAt,
    });
    const hasOwnRuntime = await findOwnRuntime(scope);
    return {
      modules: { ...modules, sourcePaths: sources.paths, hasOwnRuntime },
      collectedAt: Date.now(),
    };
  } catch (error) {
    logger.error("Browser modules could not be collected", {
      projectId: scope.projectId,
      releaseId: scope.releaseId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function buildKey(scope: BrowserModuleScope, version: number | null): string {
  const { config } = scope;
  return JSON.stringify([
    scope.projectId,
    scope.projectDir,
    scope.releaseId ?? null,
    scope.releaseId ? null : scope.branch ?? null,
    version,
    scope.isStandalone === true,
    isPageFileListsEnabled(scope.projectId),
    config?.build?.outDir ?? null,
    config?.router ?? null,
    config?.directories ?? null,
    config?.app ?? null,
    config?.layout ?? null,
    config?.resolve?.importMap ?? null,
    isRSCEnabled(config),
  ]);
}

function startCollection(key: string, scope: BrowserModuleScope): Promise<CacheEntry | null> {
  const collection = collect(scope).finally(() => pending.delete(key));
  pending.set(key, collection);
  return collection;
}

/**
 * Get the files that pages load in the browser, or null when they can't be
 * listed. `wanted` is collected again if it is missing from a list that can
 * have changed.
 */
export async function getBrowserModules(
  scope: BrowserModuleScope,
  wanted?: string,
): Promise<ProjectBrowserModules | null> {
  const version = scope.releaseId
    ? null
    : await scope.adapter.fs.getSourceSnapshotVersion?.() ?? null;
  const key = buildKey(scope, version);
  const cached = cache.get(key);
  if (cached) {
    const { complete, provisional } = cached.modules;
    const settled = Boolean(scope.releaseId) && complete && !provisional;
    const interval = provisional ? UNCHECKED_FILE_RETRY_MS : REFRESH_INTERVAL_MS;
    const age = Date.now() - cached.collectedAt;
    const found = wanted !== undefined &&
      cached.modules.paths.has(wanted) &&
      (Boolean(scope.releaseId) || version !== null || age < UNVERSIONED_LIST_TTL_MS);
    if (settled || found || age < interval) {
      return cached.modules;
    }
  }

  const shared = pending.get(key);
  let entry = await (shared ?? startCollection(key, scope));
  // The request that started a shared collection may have been cancelled.
  if (shared && !entry?.modules.complete) {
    entry = await (pending.get(key) ?? startCollection(key, scope));
  }
  if (entry) cache.set(key, entry);
  return entry?.modules ?? null;
}

function isBuiltSince(manifest: ReleaseAssetManifest, firstPatch: number): boolean {
  const version = /^(\d+)\.(\d+)\.(\d+)/.exec(manifest.builderVersion)?.slice(1).map(Number);
  if (!version) return false;
  const [major, minor, patch] = version as [number, number, number];
  return major > 0 || minor > 1 || (minor === 1 && patch >= firstPatch);
}

function hasTrustedBuilder(manifest: ReleaseAssetManifest): boolean {
  return isBuiltSince(manifest, FIRST_TRUSTED_BUILDER_PATCH);
}

/**
 * True when the server renders this release's MDX with the components of an
 * `MDXProvider`, but the release's own MDX files ignore them in the browser.
 */
function hasOutdatedMdx(manifest: ReleaseAssetManifest, modules: BrowserModules): boolean {
  return modules.usesMdxProvider &&
    !isBuiltSince(manifest, FIRST_MDX_PROVIDER_BUILDER_PATCH) &&
    Object.keys(manifest.modules).some((path) => path.endsWith(".mdx"));
}

/** True when the release build found this file while following a page's imports. */
export function isRouteModule(manifest: ReleaseAssetManifest, path: string): boolean {
  return hasTrustedBuilder(manifest) &&
    Object.values(manifest.routes).some((route) => route.modules.includes(path));
}

function withoutModules(manifest: ReleaseAssetManifest): ReleaseAssetManifest {
  return {
    ...manifest,
    modules: {},
    routes: Object.fromEntries(
      Object.entries(manifest.routes).map(([route, entry]) => [route, { ...entry, modules: [] }]),
    ),
  };
}

/**
 * Limit a release's file list to the files that pages load. The list goes into
 * every page, and a release may have been built before builds did this.
 *
 * Without a dependable list the result names no files at all. Pages then load
 * every file through the module server, which checks each one. Naming only some
 * of them would load shared files twice under two addresses.
 */
function limitManifestToBrowserModules(
  manifest: ReleaseAssetManifest,
  scope: BrowserModuleScope,
  collected: ProjectBrowserModules | null,
): ReleaseAssetManifest {
  if (!collected || !hasTrustedBuilder(manifest) || hasOutdatedMdx(manifest, collected)) {
    return withoutModules(manifest);
  }
  // Pages that list only their own files can do so for all files that could be read.
  const isPartial = !collected.complete || collected.provisional;
  if (isPartial && !canListOwnFiles(collected, scope)) return withoutModules(manifest);

  let limited = manifests.get(manifest)?.get(collected);
  if (!limited) {
    const allowed = new Set(collected.paths);
    for (const route of Object.values(manifest.routes)) {
      for (const path of route.modules) allowed.add(path);
    }
    limited = {
      ...manifest,
      modules: Object.fromEntries(
        Object.entries(manifest.modules).filter(([path]) => allowed.has(path)),
      ),
    };
    if (!manifests.has(manifest)) manifests.set(manifest, new WeakMap());
    manifests.get(manifest)!.set(collected, limited);
  }
  return limited;
}

function hasRootMiddleware(sourcePaths: ReadonlySet<string>, config?: VeryfrontConfig): boolean {
  return ROOT_MIDDLEWARE_FILES.some((file) => sourcePaths.has(file)) ||
    Boolean(config?.middleware?.custom?.length);
}

function canListOwnFiles(collected: ProjectBrowserModules, scope: BrowserModuleScope): boolean {
  return isPageFileListsEnabled(scope.projectId) &&
    hasRootMiddleware(collected.sourcePaths, scope.config) &&
    !collected.hasOwnRuntime;
}

/** Whether pages of a release can list only their own files. Unknown counts as true. */
export async function needsOwnFileLists(scope: BrowserModuleScope): Promise<boolean> {
  const collected = await getBrowserModules(scope);
  return !collected || canListOwnFiles(collected, scope);
}

type ListProblem = "manifest" | "files" | "read" | "unchecked" | "release" | "runtime";
const reportedProblems = new LRUCache<string, true>({ maxEntries: MAX_CACHED_PROJECTS });
registerLRUCache("page-file-list-problems", reportedProblems);

/**
 * Say once per release and reason that its list is not whole. `read` and `unchecked` name
 * files that are tried again, `manifest` and `files` a whole list. With `release` and
 * `runtime`, pages load files by their addresses for as long as the release is used: it has
 * no usable list, or a browser runtime of its own.
 */
function reportListProblem(scope: BrowserModuleScope, reason: ListProblem): void {
  const key = JSON.stringify([scope.projectId, scope.releaseId, reason]);
  if (reportedProblems.get(key)) return;
  reportedProblems.set(key, true);
  logger.warn("Page file list is not whole", {
    projectId: scope.projectId,
    releaseId: scope.releaseId,
    reason,
    addresses: reason === "release" || reason === "runtime" ? "open" : "closed",
  });
}

const ownFileManifests = new WeakMap<ReleaseAssetManifest, PageFileManifest>();

/** Lets each page list only its own files, in a project with root middleware and the setting. */
function withOwnFileLists(
  manifest: ReleaseAssetManifest,
  scope: BrowserModuleScope,
  collected: ProjectBrowserModules | null,
): PageFileManifest {
  if (!isPageFileListsEnabled(scope.projectId)) return manifest;
  if (!collected) {
    reportListProblem(scope, "files");
    return withoutModules(manifest);
  }
  if (!hasRootMiddleware(collected.sourcePaths, scope.config)) return manifest;
  if (collected.hasOwnRuntime) {
    reportListProblem(scope, "runtime");
    return manifest;
  }
  // Pages that list nothing load every file by its address.
  if (Object.keys(manifest.modules).length === 0) {
    reportListProblem(scope, "release");
    return manifest;
  }
  if (!collected.complete) reportListProblem(scope, "read");
  if (collected.provisional) reportListProblem(scope, "unchecked");
  const known = ownFileManifests.get(manifest);
  if (known) return known;
  logger.info("Pages of this release list only their own files", {
    projectId: scope.projectId,
    releaseId: scope.releaseId,
    files: Object.keys(manifest.modules).length,
    namedByAddress: Object.keys(manifest.modules)
      .filter((path) => collected.addressed.has(path)).length,
  });
  const own = {
    ...manifest,
    links: collected.links,
    isPartial: !collected.complete || collected.provisional,
  };
  ownFileManifests.set(manifest, own);
  return own;
}

/** Studio's view loads files by their addresses, unless these answer only for named files. */
export function forStudioEmbed(manifest: PageFileManifest | null): PageFileManifest | null {
  return manifest?.links ? manifest : null;
}

/** Get the release manifest that a page may describe to the browser. */
export async function getReleaseManifestForPage(
  releaseId: string | null | undefined,
  scope:
    & { [key in "adapter" | "projectDir" | "projectId"]: BrowserModuleScope[key] | undefined }
    & Partial<Omit<BrowserModuleScope, "releaseId">>
    & { studioEmbed?: boolean },
): Promise<PageFileManifest | null> {
  if (scope.studioEmbed && !isPageFileListsEnabled(scope.projectId)) return null;
  const manifest = await getReadyManifestForRenderAsync(releaseId, {
    // The module server also tries again early. Both have to know the same list.
    refreshCachedNull: isPageFileListsEnabled(scope.projectId),
  });
  const { adapter, projectDir, projectId, studioEmbed, ...rest } = scope;
  const isScoped = adapter && projectDir && projectId;
  if (!manifest) {
    if (isScoped && releaseId && isPageFileListsEnabled(projectId)) {
      const release = { ...rest, adapter, projectDir, projectId, releaseId };
      if (await needsOwnFileLists(release)) {
        reportListProblem(release, isManifestUnread(releaseId) ? "manifest" : "release");
      }
    }
    return null;
  }
  if (!isScoped) return studioEmbed ? null : withoutModules(manifest);
  const files = { ...rest, adapter, projectDir, projectId, releaseId };
  const collected = hasTrustedBuilder(manifest) || isPageFileListsEnabled(projectId)
    ? await getBrowserModules(files)
    : null;
  const limited = limitManifestToBrowserModules(manifest, files, collected);
  const own = withOwnFileLists(limited, files, collected);
  return studioEmbed ? forStudioEmbed(own) : own;
}
