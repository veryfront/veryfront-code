import { isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { versionAdmission } from "#veryfront/platform/compat/semver.ts";
import { INITIALIZATION_ERROR } from "#veryfront/errors";
/****
 * Central package version registry and dependency-pinning snapshot accessors.
 *
 * React CDN URL building lives in ./react-cdn.ts.
 */

import { rendererLogger } from "#veryfront/utils";
import { DependencySnapshotRegistry } from "./dependency-snapshot-registry.ts";
import {
  captureDependencyMetadataHistory,
  selectCapturedHistoricalDependencySnapshot,
} from "./dependency-metadata-history.ts";
import {
  applyConfiguredDependencyOverrides,
  createDependencyPinningSnapshot,
  type DependencyPinningSnapshot,
  freezeConfiguredVersions,
  hashDependencyPins,
} from "./dependency-snapshot.ts";
import {
  captureDependencySnapshotStore,
  type DependencySnapshotStore,
  type DependencySnapshotStoreHandle,
  resolveDependencySnapshotStoreHandle,
} from "#veryfront/platform/adapters/dependency-snapshot-store.ts";
export type { DependencyPinningSnapshot } from "./dependency-snapshot.ts";
import { isCanonicalDependencyPinningCacheKey } from "#veryfront/cache/keys/dependency-pinning.ts";
import type {
  FileInfo,
  FileSystemAdapter,
  RuntimeAdapter,
} from "#veryfront/platform/adapters/base.ts";
import { isVirtualFilesystem } from "#veryfront/platform/adapters/fs/wrapper.ts";

const logger = rendererLogger.component("package-registry");
import type { VeryfrontConfig } from "#veryfront/config";
import { isProjectInDependencyPinningCohort } from "./dependency-pinning-cohort.ts";
import {
  DependencyLockfileReadError,
  getDependencyLockfilePath,
  isDependencyFileMissing,
  overlayDependencyLockfilePins,
  readDependencyLockfilePins,
} from "./dependency-lockfile.ts";
import { isDependencyPinningEnabled, isExactSemver } from "./npm-registry-client.ts";
import { DEFAULT_REACT_VERSION } from "../import-rewriter/url-builder.ts";
import {
  assertReactDOMPeerVersion,
  assertReactPackageDeclaration,
  ReactPackageIdentityError,
  resolveInstalledReactRange,
} from "#veryfront/platform/compat/react-paths.ts";

interface CachedDependencyVersions {
  mtimeMs: number | null;
  /** The mtime only validates authored values, never lockfile pins. */
  reactDeclaration?: string;
  veryfront?: string;
  /** Effective dependency map for pinning, including applicable lockfile versions. */
  dependencies?: Record<string, string>;
  /** Stable hash of the sorted dependency map, computed only while pinning is enabled. */
  dependencyPinHash?: string;
}

const dependencyVersionCache = new Map<string, CachedDependencyVersions>();
/**
 * The one dependency snapshot currently authoritative for each package source.
 *
 * Historical snapshots remain available for deterministic renders, but only
 * this bounded map may authorize a platform package.json write-back.
 */
const currentDependencyPinningKeys = new Map<string, string>();
type DependencyVersionsResult = {
  react?: string;
  reactDeclaration?: string;
  veryfront?: string;
  dependencies?: Record<string, string>;
  dependencyState?: "verified" | "absent" | "unknown";
};
const pendingDependencyVersionReads = new Map<
  string,
  Promise<DependencyVersionsResult>
>();
let dependencyVersionReadOperations = 0;
const DEPENDENCY_VERSION_CACHE_MAX_ENTRIES = 256;
const CURRENT_DEPENDENCY_SNAPSHOT_MAX_ENTRIES = 256;
const activeSnapshotCaptures = new Map<string, { metadata?: DependencyVersionsResult }>();

function trimCurrentDependencyPinningKeys(): void {
  while (currentDependencyPinningKeys.size > CURRENT_DEPENDENCY_SNAPSHOT_MAX_ENTRIES) {
    const oldest = currentDependencyPinningKeys.keys().next().value;
    if (oldest === undefined) break;
    currentDependencyPinningKeys.delete(oldest);
  }
}

function setCurrentDependencyPinningKey(
  cacheIdentity: string,
  cacheKey: string,
): void {
  currentDependencyPinningKeys.delete(cacheIdentity);
  currentDependencyPinningKeys.set(cacheIdentity, cacheKey);
  trimCurrentDependencyPinningKeys();
}

function trimDependencyVersionCache(): void {
  while (dependencyVersionCache.size > DEPENDENCY_VERSION_CACHE_MAX_ENTRIES) {
    let evicted = false;
    for (const cacheIdentity of dependencyVersionCache.keys()) {
      if (
        ["on", "off"].some((mode) =>
          ["selected", "authored"].some((selection) =>
            pendingDependencyVersionReads.has(`${cacheIdentity}\0${mode}\0${selection}`)
          )
        )
      ) {
        continue;
      }
      dependencyVersionCache.delete(cacheIdentity);
      currentDependencyPinningKeys.delete(cacheIdentity);
      activeSnapshotCaptures.delete(cacheIdentity);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
}

function setDependencyVersionCache(
  cacheIdentity: string,
  value: CachedDependencyVersions,
): void {
  // Reading new package bytes invalidates the previous authority token until
  // getDependencyPinningSnapshot has atomically captured and remembered the
  // corresponding immutable snapshot.
  currentDependencyPinningKeys.delete(cacheIdentity);
  dependencyVersionCache.delete(cacheIdentity);
  dependencyVersionCache.set(cacheIdentity, value);
  trimDependencyVersionCache();
}

function getDependencyVersionCache(
  cacheIdentity: string,
): CachedDependencyVersions | undefined {
  const cached = dependencyVersionCache.get(cacheIdentity);
  if (!cached) return undefined;
  dependencyVersionCache.delete(cacheIdentity);
  dependencyVersionCache.set(cacheIdentity, cached);
  return cached;
}

export type DependencyWritebackTarget =
  | Readonly<{ kind: "main" }>
  | Readonly<{ kind: "branch"; branch: string }>;

export interface DependencyWritebackTargetContext {
  readonly environment?: "preview" | "production";
  readonly isLocalProject?: boolean;
  readonly releaseId?: string | null;
  readonly branch?: string | null;
}

/**
 * Derive a writable platform target only from an explicit mutable preview
 * context. Production, release, missing-mode, and malformed branch contexts
 * are intentionally read-only.
 */
export function resolveDependencyWritebackTarget(
  context: DependencyWritebackTargetContext,
): DependencyWritebackTarget | undefined {
  if (
    context.environment !== "preview" ||
    context.isLocalProject !== false ||
    context.releaseId != null
  ) return undefined;
  if (
    typeof context.branch === "string" &&
    (context.branch.length === 0 || context.branch !== context.branch.trim())
  ) return undefined;
  return context.branch && context.branch !== "main"
    ? Object.freeze({ kind: "branch", branch: context.branch })
    : Object.freeze({ kind: "main" });
}

export interface DependencyPinningSource {
  readonly projectDir: string | null | undefined;
  /** Adapter-backed reads are required for proxy/cloud projects. */
  readonly fs?: Pick<FileSystemAdapter, "readFile" | "stat"> & {
    readOptionalTextFile?(path: string): Promise<string>;
  };
  /** Stable project + content-source namespace for shared proxy projectDir values. */
  readonly cacheNamespace?: string;
  /** Stable project identity used to resolve the pinning rollout cohort. */
  readonly projectId?: string | null;
  /** Dependency-affecting overrides captured into the immutable snapshot. */
  readonly config?: VeryfrontConfig | null;
  /** SSR compilation mode selected after resolving the page and its layouts. */
  readonly serverClientBoundaries?: boolean;
  /** Content source provenance used to prevent non-main API write-back. */
  readonly contentSourceId?: string | null;
  /** Immutable release provenance used to prevent main-project write-back. */
  readonly releaseId?: string | null;
  /** Branch provenance used to route preview write-back to the exact branch. */
  readonly branch?: string | null;
  /** Explicit writable platform target; absent for release/production sources. */
  readonly dependencyWritebackTarget?: DependencyWritebackTarget;
  /** Request-scoped bearer token used only by the platform write-back transport. */
  readonly dependencyWritebackToken?: string;
}

export type DependencyPinningSourceInput =
  | string
  | null
  | undefined
  | DependencyPinningSource;

export interface CreateDependencyPinningSourceOptions {
  readonly snapshotStore?: DependencySnapshotStoreHandle;
  projectDir: string;
  adapter?: RuntimeAdapter;
  projectId?: string | null;
  projectSlug?: string | null;
  contentSourceId?: string | null;
  releaseId?: string | null;
  branch?: string | null;
  isLocalProject?: boolean;
  config?: VeryfrontConfig | null;
  dependencyWritebackTarget?: DependencyWritebackTarget;
  dependencyWritebackToken?: string;
}

/**
 * Build a request-scoped package source. Local callers retain the host-filesystem
 * fast path; virtual/proxy adapters read package.json through the active adapter
 * context and isolate caches by project plus release/branch content source.
 */
export function createDependencyPinningSource(
  options: CreateDependencyPinningSourceOptions,
): DependencyPinningSource {
  const adapterFs = options.adapter &&
      (options.isLocalProject === false ||
        (options.isLocalProject === undefined && isVirtualFilesystem(options.adapter.fs)))
    ? options.adapter.fs
    : undefined;
  let projectKey: string;
  if (options.projectId) projectKey = `id:${options.projectId}`;
  else if (options.projectSlug) projectKey = `slug:${options.projectSlug}`;
  else projectKey = `dir:${options.projectDir}`;
  let contentKey: string;
  if (options.contentSourceId) contentKey = `content:${options.contentSourceId}`;
  else if (options.releaseId) contentKey = `release:${options.releaseId}`;
  else contentKey = `branch:${options.branch ?? "main"}`;

  const snapshotStore = getSourceSnapshotStore(options);
  const source: DependencyPinningSource = {
    projectDir: options.projectDir,
    projectId: options.projectId,
    config: options.config,
    contentSourceId: options.contentSourceId,
    releaseId: options.releaseId,
    branch: options.branch,
    dependencyWritebackTarget: options.dependencyWritebackTarget
      ? Object.freeze({ ...options.dependencyWritebackTarget })
      : undefined,
    dependencyWritebackToken: options.dependencyWritebackToken,
    ...(adapterFs ? { fs: adapterFs } : {}),
    ...(adapterFs || snapshotStore
      ? {
        cacheNamespace: snapshotStringify(
          snapshotSetPrototypeOf([projectKey, contentKey], null),
        ),
      }
      : {}),
  };
  if (adapterFs) captureSourceMetadataHistoryReader(source, adapterFs);
  if (snapshotStore) snapshotApply(snapshotWeakSet, sourceSnapshotStores, [source, snapshotStore]);
  return snapshotFreeze(source);
}

function captureSourceMetadataHistoryReader(
  source: DependencyPinningSource,
  adapterFs: FileSystemAdapter,
): void {
  const reader = snapshotGetOwnPropertyDescriptor(adapterFs, "readDependencyMetadataHistory");
  if (!reader) return;
  if (
    !snapshotHasOwn(reader, "value") ||
    (reader.value !== undefined && typeof reader.value !== "function")
  ) {
    throw new TypeError("Dependency metadata history must be a data-property method");
  }
  if (reader.value === undefined) return;
  const method = reader.value;
  snapshotApply(snapshotWeakSet, sourceMetadataHistoryReaders, [
    source,
    (signal: AbortSignal) => snapshotApply(method, adapterFs, [signal]) as Promise<unknown>,
  ]);
}

let localSnapshotRegistry = new DependencySnapshotRegistry();
let sharedSnapshotRegistries = new WeakMap<DependencySnapshotStore, DependencySnapshotRegistry>();
const sourceSnapshotStores = new WeakMap<DependencyPinningSource, DependencySnapshotStore>();
const sourceMetadataHistoryReaders = new WeakMap<
  DependencyPinningSource,
  (signal: AbortSignal) => Promise<unknown>
>();
const metadataHistoryNow = Date.now;
const adapterSnapshotStores = new WeakMap<
  RuntimeAdapter,
  { store: DependencySnapshotStore | undefined }
>();
const snapshotApply = Reflect.apply;
const snapshotGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const snapshotWeakGet = WeakMap.prototype.get;
const snapshotWeakSet = WeakMap.prototype.set;
const snapshotHasOwn = Object.hasOwn;
const snapshotFreeze = Object.freeze;
const snapshotStringify = JSON.stringify;
const snapshotSetPrototypeOf = Object.setPrototypeOf;

/** Rebind tracked filesystem reads without exposing the private host store association. */
export function withDependencyPinningSourceFileSystem(
  source: DependencyPinningSourceInput,
  projectDir: string,
  fs: NonNullable<DependencyPinningSource["fs"]>,
): DependencyPinningSource {
  const original = typeof source === "object" && source !== null ? source : undefined;
  const result = snapshotFreeze({
    ...original,
    projectDir: resolveReboundProjectDirectory(original, source, projectDir),
    fs,
  });
  return inheritDependencySourceMetadata(original, result);
}

/** Select an SSR compiler variant without changing the dependency snapshot identity. */
export function withDependencyPinningSourceBoundaryMode(
  source: DependencyPinningSourceInput,
  projectDir: string,
  enabled: boolean,
): DependencyPinningSource {
  const original = typeof source === "object" && source !== null ? source : undefined;
  const result = snapshotFreeze({
    ...original,
    projectDir: resolveReboundProjectDirectory(original, source, projectDir),
    serverClientBoundaries: enabled,
  });
  return inheritDependencySourceMetadata(original, result);
}

function inheritDependencySourceMetadata(
  original: DependencyPinningSource | undefined,
  result: DependencyPinningSource,
): DependencyPinningSource {
  const store = original && snapshotApply(snapshotWeakGet, sourceSnapshotStores, [original]);
  if (store) snapshotApply(snapshotWeakSet, sourceSnapshotStores, [result, store]);
  const historyReader = original &&
    snapshotApply(snapshotWeakGet, sourceMetadataHistoryReaders, [original]);
  if (historyReader) {
    snapshotApply(snapshotWeakSet, sourceMetadataHistoryReaders, [result, historyReader]);
  }
  return result;
}

function resolveReboundProjectDirectory(
  original: DependencyPinningSource | undefined,
  source: DependencyPinningSourceInput,
  projectDir: string,
): DependencyPinningSource["projectDir"] {
  if (original) return original.projectDir;
  if (typeof source === "string") return source;
  return projectDir;
}

function ownSnapshotStore(
  value: CreateDependencyPinningSourceOptions | RuntimeAdapter,
  key: "snapshotStore" | "dependencySnapshotStore",
): unknown {
  const descriptor = snapshotGetOwnPropertyDescriptor(value, key);
  if (descriptor && !snapshotHasOwn(descriptor, "value")) {
    throw new TypeError("Dependency snapshot store must be an own data property");
  }
  return descriptor?.value;
}

function getSourceSnapshotStore(
  options: CreateDependencyPinningSourceOptions,
): DependencySnapshotStore | undefined {
  const explicitHandle = ownSnapshotStore(options, "snapshotStore");
  const store =
    (explicitHandle === undefined
      ? undefined
      : resolveDependencySnapshotStoreHandle(explicitHandle)) ??
      (options.adapter ? getAdapterSnapshotStore(options.adapter) : undefined);
  return store === undefined ? undefined : captureDependencySnapshotStore(store);
}

function getAdapterSnapshotStore(adapter: RuntimeAdapter): DependencySnapshotStore | undefined {
  const prior = snapshotApply(snapshotWeakGet, adapterSnapshotStores, [adapter]) as {
    store: DependencySnapshotStore | undefined;
  } | undefined;
  if (prior) return prior.store;
  const handle = ownSnapshotStore(adapter, "dependencySnapshotStore");
  const store = handle === undefined ? undefined : resolveDependencySnapshotStoreHandle(handle);
  // Capture absence too. Later project callbacks cannot add or replace host
  // storage through an adapter reference encountered in renderer state.
  snapshotApply(snapshotWeakSet, adapterSnapshotStores, [adapter, { store }]);
  return store;
}

function snapshotRegistry(source: DependencyPinningSourceInput): DependencySnapshotRegistry {
  const store = typeof source === "object" && source !== null
    ? snapshotApply(snapshotWeakGet, sourceSnapshotStores, [source]) as
      | DependencySnapshotStore
      | undefined
    : undefined;
  if (!store) return localSnapshotRegistry;
  const captured = captureDependencySnapshotStore(store);
  let registry = snapshotApply(snapshotWeakGet, sharedSnapshotRegistries, [captured]) as
    | DependencySnapshotRegistry
    | undefined;
  if (!registry) {
    registry = new DependencySnapshotRegistry({ store: captured });
    snapshotApply(snapshotWeakSet, sharedSnapshotRegistries, [captured, registry]);
  }
  return registry;
}

function snapshotHistoryIdentity(source: DependencyPinningSourceInput): string {
  // Hosted source identity excludes pod-local mount paths. Store-less/local
  // sources preserve directory scoping; replicated embedders supply project identity.
  return typeof source === "object" && source?.cacheNamespace
    ? source.cacheNamespace
    : normalizeDependencyPinningSource(source).cacheIdentity;
}
const FLAG_OFF_DEPENDENCY_SNAPSHOT: DependencyPinningSnapshot = Object.freeze({
  cacheKey: "off",
});

/**
 * Validate the same exact SemVer forms accepted by dependency pinning.
 */
export function isValidReactVersion(version: string): boolean {
  return isExactSemver(version);
}

/**
 * Validate and normalize React version.
 */
export function normalizeReactVersion(version: string | undefined): string {
  if (!version) return resolveInstalledReactRange() ?? DEFAULT_REACT_VERSION;
  if (isValidReactVersion(version)) return version;

  rendererLogger.warn(
    `Invalid exact React SemVer "${version}". Using default: ${DEFAULT_REACT_VERSION}`,
  );
  return DEFAULT_REACT_VERSION;
}

/**
 * Strip semver range prefixes (^, ~, >=, >, <=, <, =) from a version string.
 */
export function stripSemverRange(version: string): string {
  return version.replace(/^[~^>=<]+/, "");
}

export function selectReactDeclarationVersion(declaration: string): string {
  return resolveInstalledReactRange(declaration) ??
    normalizeReactVersion(stripSemverRange(declaration));
}

/**
 * Compatibility no-op. Kept for tests and older call sites.
 */
export function clearReactVersionCache(): void {
  dependencyVersionCache.clear();
  localSnapshotRegistry.clear();
  localSnapshotRegistry = new DependencySnapshotRegistry();
  sharedSnapshotRegistries = new WeakMap();
  activeSnapshotCaptures.clear();
  currentDependencyPinningKeys.clear();
}

/** Number of non-coalesced package.json refresh operations. Tests only. */
export function _getDependencyVersionReadOperationsForTest(): number {
  return dependencyVersionReadOperations;
}

/**
 * For tests only — prime the in-process dependency cache for a given project directory,
 * simulating a package.json that has already been read by readProjectDependencyVersions.
 */
export function _primeDependenciesCache(
  projectDir: string,
  dependencies: Record<string, string>,
): void {
  const dependencyMap = copyDependencyMap(dependencies);
  setDependencyVersionCache(normalizeDependencyPinningSource(projectDir).cacheIdentity, {
    mtimeMs: null,
    dependencies: dependencyMap,
    dependencyPinHash: hashDependencyPins(dependencyMap),
  });
}

/**
 * Synchronously return the full dependency map for a project from the in-process
 * cache, or undefined when the cache has not been warmed yet.
 *
 * The cache is populated by readProjectDependencyVersions(). Call sites that
 * need the map synchronously (e.g. import rewrite strategies) should trigger
 * an async warm-up early in the request lifecycle and then use this accessor.
 */
export function getProjectDependenciesSync(
  source: DependencyPinningSourceInput,
  expectedCacheKey?: string,
): Record<string, string> | undefined {
  const normalized = normalizeDependencyPinningSource(source);
  if (!normalized.packageJsonPath) return undefined;
  if (expectedCacheKey) {
    return getDependencyPinningSnapshotSync(source, expectedCacheKey)?.dependencies as
      | Record<string, string>
      | undefined;
  }
  if (!pinningEnabledForSource(source)) return undefined;
  return getDependencyVersionCache(normalized.cacheIdentity)?.dependencies;
}

/**
 * When VERYFRONT_DEPENDENCY_PINNING=1, ensure the project's package.json has
 * been read into the in-process dependency cache. No-op when the flag is off
 * or when projectDir is absent. Repeat calls within the same process are cheap
 * because readProjectDependencyVersions is mtime-guarded.
 *
 * Call this early in each request/build lifecycle — before any synchronous
 * getProjectDependenciesSync calls run — so that bare-import pin lookups find
 * the cache warm even when resolveProjectReactVersion is bypassed (e.g. when
 * config.react.version is set or an explicitReactVersion is supplied by the
 * caller).
 */
export async function ensureProjectDependenciesLoaded(
  source: DependencyPinningSourceInput,
): Promise<void> {
  await getDependencyPinningCacheKey(source);
}

function getPackageJsonPath(projectDir: string): string {
  return `${projectDir}/package.json`;
}

interface NormalizedDependencyPinningSource {
  projectDir: string | null | undefined;
  packageJsonPath?: string;
  dependencyLockfilePath?: string;
  cacheIdentity: string;
  fs?: DependencyPinningSource["fs"];
  config?: VeryfrontConfig | null;
}

function normalizeDependencyPinningSource(
  source: DependencyPinningSourceInput,
): NormalizedDependencyPinningSource {
  const objectSource = typeof source === "object" && source !== null ? source : undefined;
  const projectDir = objectSource ? objectSource.projectDir : source as string | null | undefined;
  const packageJsonPath = projectDir ? getPackageJsonPath(projectDir) : undefined;
  const cacheIdentity = packageJsonPath && objectSource?.cacheNamespace
    ? `${objectSource.cacheNamespace}\0${packageJsonPath}`
    : packageJsonPath ?? "no-project";

  return {
    projectDir,
    packageJsonPath,
    dependencyLockfilePath: projectDir ? getDependencyLockfilePath(projectDir) : undefined,
    cacheIdentity,
    fs: objectSource?.fs,
    config: objectSource?.config,
  };
}

function dependencyMapsEqual(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftEntries = Object.entries(left).sort(([leftName], [rightName]) =>
    leftName.localeCompare(rightName)
  );
  const rightEntries = Object.entries(right).sort(([leftName], [rightName]) =>
    leftName.localeCompare(rightName)
  );
  return JSON.stringify(leftEntries) === JSON.stringify(rightEntries);
}

function copyDependencyMap(
  ...sources: ReadonlyArray<Readonly<Record<string, string>>>
): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  for (const source of sources) {
    for (const [name, declaration] of Object.entries(source)) {
      result[name] = declaration;
    }
  }
  return result;
}

function getDependencyPinningSnapshotSync(
  source: DependencyPinningSourceInput,
  cacheKey: string,
): DependencyPinningSnapshot | undefined {
  if (cacheKey === "off") return FLAG_OFF_DEPENDENCY_SNAPSHOT;
  if (cacheKey === "on:unknown") return undefined;
  return snapshotRegistry(source).peek(snapshotHistoryIdentity(source), cacheKey);
}

/**
 * Return an already verified snapshot without consulting project metadata.
 * Browser-module callers use this as an I/O-free fast path so a remembered
 * request snapshot need not re-read package metadata.
 */
export function getRememberedDependencyPinningSnapshot(
  source: DependencyPinningSourceInput,
  cacheKey: string,
): DependencyPinningSnapshot | undefined {
  return getDependencyPinningSnapshotSync(source, cacheKey);
}

/**
 * Return whether a snapshot is still the authoritative current package state
 * for this exact source namespace. Remembered historical snapshots deliberately
 * return false even though they remain valid render inputs.
 */
export function isCurrentDependencyPinningSnapshot(
  source: DependencyPinningSourceInput,
  cacheKey: string,
): boolean {
  if (!cacheKey.startsWith("on:") || cacheKey === "on:unknown") return false;
  const normalized = normalizeDependencyPinningSource(source);
  if (!normalized.packageJsonPath) return false;
  if (currentDependencyPinningKeys.get(normalized.cacheIdentity) !== cacheKey) {
    return false;
  }

  // Keep actively checked authorities warm in the bounded LRU map.
  currentDependencyPinningKeys.delete(normalized.cacheIdentity);
  currentDependencyPinningKeys.set(normalized.cacheIdentity, cacheKey);
  return true;
}

/**
 * Resolve an optional URL/request snapshot token. Remembered historical
 * snapshots take the synchronous fast path so a module graph does not stat
 * package.json once per child request. A miss checks shared history, then current
 * metadata. Resolution never substitutes new dependencies for an old key.
 */
export async function resolveRequestedDependencyPinningSnapshot(
  source: DependencyPinningSourceInput,
  requestedCacheKey?: string | null,
): Promise<DependencyPinningSnapshot | undefined> {
  if (requestedCacheKey === "on:unknown") return undefined;
  if (requestedCacheKey) {
    const remembered = getDependencyPinningSnapshotSync(
      source,
      requestedCacheKey,
    );
    if (remembered) return remembered;
    if (!isCanonicalDependencyPinningCacheKey(requestedCacheKey)) return undefined;
    const shared = await snapshotRegistry(source).find(
      snapshotHistoryIdentity(source),
      requestedCacheKey,
    );
    if (shared) return shared;
  }

  const current = await getDependencyPinningSnapshot(source);
  if (current.cacheKey === "on:unknown") return undefined;
  if (!requestedCacheKey || requestedCacheKey === current.cacheKey) {
    return current;
  }
  const remembered = getDependencyPinningSnapshotSync(source, requestedCacheKey);
  if (remembered) return remembered;
  if (typeof source !== "object" || source === null) {
    return undefined;
  }
  const target = source.dependencyWritebackTarget;
  const reader = snapshotApply(snapshotWeakGet, sourceMetadataHistoryReaders, [source]) as
    | ((signal: AbortSignal) => Promise<unknown>)
    | undefined;
  if (!reader || !source.projectId || !target || source.releaseId) return undefined;
  const scope = {
    projectId: source.projectId,
    branch: target.kind === "branch" ? target.branch : null,
  };
  // A rollout rollback stops new pinning, not reads of still-valid old keys.
  // The off snapshot carries no config, so capture this source's overrides
  // before awaiting history and retain exact-key reconstruction on rollback.
  const configuredVersions = current.cacheKey === "off"
    ? freezeConfiguredVersions(captureConfiguredVersions(source.config))
    : current.configuredVersions;
  let historyRevision = current.cacheKey;
  if (historyRevision === "off") {
    // A rollback must still observe package writes before reusing a cached miss.
    // Reading raw pins here grants no publication or current-snapshot authority.
    const metadata = await readProjectDependencyVersionsWithMode(source, true);
    if (metadata.dependencyState === "unknown") return undefined;
    historyRevision = `off:${hashDependencyPins(metadata.dependencies ?? {}, configuredVersions)}`;
  }
  // The handler derives target and source identity from the same resolved
  // request branch. An adapter bound to another branch must fail closed here;
  // never adopt a response's scope to make an inconsistent source recover.
  return await snapshotRegistry(source).recoverHistorical(
    snapshotHistoryIdentity(source),
    requestedCacheKey,
    async (signal) =>
      captureDependencyMetadataHistory(await reader(signal), scope, metadataHistoryNow()),
    (history) =>
      selectCapturedHistoricalDependencySnapshot(
        history,
        scope,
        requestedCacheKey,
        configuredVersions,
        metadataHistoryNow(),
      ),
    historyRevision,
  );
}

/**
 * Resolve a caller-supplied dependency snapshot without ever pairing an `on:`
 * key with an unrelated or missing dependency map.
 */
export async function resolveDependencyPinningSnapshot(
  source: DependencyPinningSourceInput,
  cacheKey?: string,
  dependencies?: Readonly<Record<string, string>>,
  capturedConfiguration?: DependencyPinningSnapshot["configuredVersions"],
): Promise<DependencyPinningSnapshot> {
  if (!cacheKey) {
    const current = await getDependencyPinningSnapshot(source);
    if (current.cacheKey === "on:unknown") {
      throw new Error("Dependency pinning snapshot is unavailable: on:unknown");
    }
    return current;
  }
  if (cacheKey === "off") return FLAG_OFF_DEPENDENCY_SNAPSHOT;
  if (!isCanonicalDependencyPinningCacheKey(cacheKey)) {
    throw new Error(`Invalid dependency pinning snapshot key: ${cacheKey}`);
  }

  if (dependencies !== undefined) {
    return captureSuppliedDependencySnapshot(source, cacheKey, dependencies, capturedConfiguration);
  }

  if (normalizeDependencyPinningSource(source).projectDir) {
    const remembered = getDependencyPinningSnapshotSync(source, cacheKey);
    if (remembered) return remembered;
  }

  throw new Error(`Dependency pinning snapshot is unavailable: ${cacheKey}`);
}

function captureSuppliedDependencySnapshot(
  source: DependencyPinningSourceInput,
  cacheKey: string,
  dependencies: Readonly<Record<string, string>>,
  capturedConfiguration: DependencyPinningSnapshot["configuredVersions"],
): DependencyPinningSnapshot {
  const copiedDependencies = copyDependencyMap(dependencies);
  const remembered = getDependencyPinningSnapshotSync(source, cacheKey);
  if (remembered) {
    if (
      !remembered.dependencies ||
      !dependencyMapsEqual(remembered.dependencies, copiedDependencies)
    ) {
      throw new Error(
        `Dependency pinning snapshot key does not match supplied dependencies: ${cacheKey}`,
      );
    }
    return remembered;
  }

  const configuredVersions = capturedConfiguration ?? captureConfiguredVersions(
    normalizeDependencyPinningSource(source).config,
  );
  const matchesDependencyMap = `on:${hashDependencyPins(copiedDependencies)}` === cacheKey;
  const matchesConfiguredVersions = configuredVersions !== undefined &&
    `on:${hashDependencyPins(copiedDependencies, configuredVersions)}` === cacheKey;
  if (!matchesDependencyMap && !matchesConfiguredVersions) {
    throw new Error(
      `Dependency pinning snapshot key does not match supplied dependencies: ${cacheKey}`,
    );
  }
  const immutableDependencies = Object.freeze(copiedDependencies);
  return Object.freeze({
    cacheKey,
    dependencies: immutableDependencies,
    configuredVersions: matchesConfiguredVersions
      ? freezeConfiguredVersions(configuredVersions)
      : undefined,
  });
}

/**
 * Return a compact cache-key fragment for every transform-affecting dependency
 * pin input. The flag state is explicit, and the enabled state hashes the full
 * sorted dependencies + devDependencies map so package.json edits invalidate
 * transformed and hydration output even when source bytes are unchanged.
 *
 * Calling this function also centralizes the async package.json warm-up needed
 * by synchronous import-rewrite strategies.
 */
export async function getDependencyPinningCacheKey(
  source: DependencyPinningSourceInput,
): Promise<string> {
  return (await getDependencyPinningSnapshot(source)).cacheKey;
}

function pinningEnabledForSource(source: DependencyPinningSourceInput): boolean {
  const projectId = typeof source === "object" && source !== null ? source.projectId : undefined;
  return isDependencyPinningEnabled() && isProjectInDependencyPinningCohort(projectId);
}

/**
 * Atomically capture the dependency cache key and the exact immutable package
 * map that produced it. Callers must keep the pair together so an interleaved
 * package.json refresh cannot store state-B output under state-A's cache key.
 */
export async function getDependencyPinningSnapshot(
  source: DependencyPinningSourceInput,
): Promise<DependencyPinningSnapshot> {
  const normalized = normalizeDependencyPinningSource(source);
  if (!pinningEnabledForSource(source)) {
    currentDependencyPinningKeys.delete(normalized.cacheIdentity);
    return FLAG_OFF_DEPENDENCY_SNAPSHOT;
  }
  if (!normalized.packageJsonPath) {
    return Object.freeze({ cacheKey: "on:no-project" });
  }

  // Publication can await storage. A slower capture must not replace newer
  // package state as the authority for background dependency writeback.
  const capture: { metadata?: DependencyVersionsResult } = {};
  activeSnapshotCaptures.set(normalized.cacheIdentity, capture);
  currentDependencyPinningKeys.delete(normalized.cacheIdentity);
  try {
    const result = await readProjectDependencyVersionsWithMode(source, true);
    if (result.dependencyState === "unknown") {
      return Object.freeze({ cacheKey: "on:unknown" });
    }
    const configuredVersions = captureConfiguredVersions(normalized.config);
    const dependencies = applyConfiguredDependencyOverrides(
      result.dependencies ?? {},
      configuredVersions,
    );
    const cacheKey = `on:${hashDependencyPins(dependencies, configuredVersions)}`;
    const snapshot = createDependencyPinningSnapshot(cacheKey, dependencies, configuredVersions);
    await snapshotRegistry(source).remember(snapshotHistoryIdentity(source), snapshot);
    if (
      activeSnapshotCaptures.get(normalized.cacheIdentity) === capture &&
      capture.metadata === result
    ) {
      setCurrentDependencyPinningKey(normalized.cacheIdentity, cacheKey);
    }
    return snapshot;
  } finally {
    if (activeSnapshotCaptures.get(normalized.cacheIdentity) === capture) {
      activeSnapshotCaptures.delete(normalized.cacheIdentity);
    }
  }
}

function getMtimeMs(mtime: Date | null | undefined): number | null {
  return mtime instanceof Date ? mtime.getTime() : null;
}

function parseDependencySection(
  value: unknown,
  field: "dependencies" | "devDependencies",
): Record<string, string> {
  if (value === undefined) return copyDependencyMap();
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`package.json ${field} must be an object`);
  }

  const result = copyDependencyMap();
  for (const [name, declaration] of Object.entries(value)) {
    if (typeof declaration !== "string") {
      throw new Error(`package.json ${field}.${name} must be a string`);
    }
    result[name] = declaration;
  }
  return result;
}

export function parsePackageDependencySections(content: string): {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
} {
  const parsed: unknown = JSON.parse(content);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("package.json root must be an object");
  }
  const pkg = parsed as Record<string, unknown>;
  return {
    dependencies: parseDependencySection(pkg.dependencies, "dependencies"),
    devDependencies: parseDependencySection(pkg.devDependencies, "devDependencies"),
  };
}

function parsePackageDependencyMap(content: string): Record<string, string> {
  const { dependencies, devDependencies } = parsePackageDependencySections(content);
  return copyDependencyMap(dependencies, devDependencies);
}

export async function readProjectDependencyVersions(
  source: DependencyPinningSourceInput,
): Promise<DependencyVersionsResult> {
  return await readProjectDependencyVersionsWithMode(
    source,
    pinningEnabledForSource(source),
  );
}

async function readProjectDependencyVersionsWithMode(
  source: DependencyPinningSourceInput,
  pinningOn: boolean,
  selectReact = true,
): Promise<DependencyVersionsResult> {
  const normalized = normalizeDependencyPinningSource(source);
  if (!normalized.packageJsonPath) return { dependencyState: "absent" };
  const pendingKey = `${normalized.cacheIdentity}\0${pinningOn ? "on" : "off"}\0${
    selectReact ? "selected" : "authored"
  }`;
  const pending = pendingDependencyVersionReads.get(pendingKey);
  if (pending) return pending;

  // A raw metadata refresh also supersedes an in-flight publication. Track its
  // result on the active capture without retaining another per-project cache.
  const activeCapture = activeSnapshotCaptures.get(normalized.cacheIdentity);
  if (activeCapture) activeCapture.metadata = undefined;

  const read = readProjectDependencyVersionsUncoalesced(
    normalized,
    pinningOn,
    selectReact,
  ).then((result) => {
    const capture = activeSnapshotCaptures.get(normalized.cacheIdentity);
    if (capture) capture.metadata = result;
    return result;
  })
    .finally(() => {
      if (pendingDependencyVersionReads.get(pendingKey) === read) {
        pendingDependencyVersionReads.delete(pendingKey);
      }
      trimDependencyVersionCache();
    });
  pendingDependencyVersionReads.set(pendingKey, read);
  return read;
}

async function readProjectManifest(
  source: NormalizedDependencyPinningSource,
  pinningOn: boolean,
  statPath: (path: string) => Promise<FileInfo>,
  readPath: (path: string) => Promise<string>,
): Promise<
  { cached: CachedDependencyVersions } | {
    mtimeMs: number | null;
    declarations: Record<string, string>;
  } | undefined
> {
  const packageJsonPath = source.packageJsonPath!;
  let beforeStat: FileInfo;
  try {
    beforeStat = await statPath(packageJsonPath);
  } catch (error) {
    if (pinningOn && isDependencyFileMissing(error)) return undefined;
    throw error;
  }
  let mtimeMs = getMtimeMs(beforeStat.mtime);
  const cached = getDependencyVersionCache(source.cacheIdentity);

  if (
    cached &&
    !pinningOn &&
    mtimeMs !== null &&
    cached.mtimeMs === mtimeMs
  ) {
    return { cached };
  }

  let content = await readPath(packageJsonPath);
  // If package.json changes while being read, retry until the bytes are
  // paired with a stable post-read mtime. This avoids caching state A under
  // state B's mtime and then treating the mixed entry as current forever.
  for (let attempt = 0; attempt < 3; attempt++) {
    const afterStat = await statPath(packageJsonPath);
    const afterMtimeMs = getMtimeMs(afterStat.mtime);
    if (mtimeMs === afterMtimeMs) {
      mtimeMs = afterMtimeMs;
      break;
    }
    if (attempt === 2) {
      throw new Error("package.json changed repeatedly while dependency pins were captured");
    }
    mtimeMs = afterMtimeMs;
    content = await readPath(packageJsonPath);
  }

  return { mtimeMs, declarations: parsePackageDependencyMap(content) };
}

async function readProjectDependencyVersionsUncoalesced(
  source: NormalizedDependencyPinningSource,
  pinningOn: boolean,
  selectReact = true,
): Promise<DependencyVersionsResult> {
  dependencyVersionReadOperations++;
  try {
    let statPath: (path: string) => Promise<FileInfo>;
    let readPath: (path: string) => Promise<string>;
    if (source.fs) {
      statPath = (path) => source.fs!.stat(path);
      readPath = (path) => source.fs!.readFile(path);
    } else {
      const { createFileSystem } = await import("../../platform/compat/fs.ts");
      const fs = createFileSystem();
      statPath = (path) => fs.stat(path);
      readPath = (path) => fs.readTextFile(path);
    }

    const manifest = await readProjectManifest(source, pinningOn, statPath, readPath);
    if (manifest && "cached" in manifest) {
      return readCachedDependencyVersions(manifest.cached, selectReact);
    }

    const authored = manifest?.declarations ?? copyDependencyMap();
    // A registry pin must never hide an alias or alternate peer source.
    if (pinningOn) assertReactPackageDeclaration(authored.react);
    assertReactPackageDeclaration(authored["react-dom"]);
    const pins = pinningOn && source.dependencyLockfilePath
      ? await readDependencyLockfilePins({
        path: source.dependencyLockfilePath,
        readFile: source.fs?.readOptionalTextFile?.bind(source.fs) ?? readPath,
      })
      : undefined;
    const deps = pins ? overlayDependencyLockfilePins(authored, pins) : authored;
    // Projects can import packages before they have a manifest. Only pins
    // resolved for undeclared imports can survive an absent package.json.
    if (!manifest && Object.keys(deps).length === 0) {
      invalidateDependencyVersions(source);
      return { dependencyState: "absent" };
    }
    const react = selectReact && deps.react ? selectReactDeclarationVersion(deps.react) : undefined;
    const veryfront = deps.veryfront ? stripSemverRange(deps.veryfront) : undefined;

    // Full maps are needed for pinning captures and historical revision checks.
    // Ordinary flag-off callers only need react/veryfront extraction; retaining
    // a full map on that default path wastes memory across 256 cached projects.
    let dependencies: Record<string, string> | undefined;
    let dependencyPinHash: string | undefined;
    if (pinningOn) {
      dependencies = copyDependencyMap(deps);
      dependencyPinHash = hashDependencyPins(dependencies);
    }

    setDependencyVersionCache(source.cacheIdentity, {
      mtimeMs: manifest?.mtimeMs ?? null,
      reactDeclaration: authored.react,
      veryfront: authored.veryfront ? stripSemverRange(authored.veryfront) : undefined,
      dependencies,
      dependencyPinHash,
    });

    return {
      react,
      reactDeclaration: deps.react,
      veryfront,
      dependencies,
      dependencyState: "verified",
    };
  } catch (error) {
    return handleDependencyVersionReadFailure(error, source);
  }
}

function readCachedDependencyVersions(
  cached: CachedDependencyVersions,
  selectReact: boolean,
): DependencyVersionsResult {
  return {
    react: selectReact && cached.reactDeclaration
      ? selectReactDeclarationVersion(cached.reactDeclaration)
      : undefined,
    reactDeclaration: cached.reactDeclaration,
    veryfront: cached.veryfront,
    dependencies: undefined,
    dependencyState: "verified",
  };
}

function invalidateDependencyVersions(source: NormalizedDependencyPinningSource): void {
  dependencyVersionCache.delete(source.cacheIdentity);
  currentDependencyPinningKeys.delete(source.cacheIdentity);
}

function handleDependencyVersionReadFailure(
  error: unknown,
  source: NormalizedDependencyPinningSource,
): DependencyVersionsResult {
  invalidateDependencyVersions(source);
  if (error instanceof DependencyLockfileReadError) return { dependencyState: "unknown" };
  if (error instanceof ReactPackageIdentityError) throw error;

  // ENOENT means there is no package.json in the project dir — expected for
  // framework-only environments.  Any other error (permission denied, malformed
  // JSON, etc.) is logged at warn so it is visible without crashing the server.
  const errorRecord = error !== null && typeof error === "object"
    ? error as { message?: unknown }
    : undefined;
  const errorMessage = String(errorRecord?.message ?? error);
  const isNotFound = isDependencyFileMissing(error) ||
    /\b(?:file|path) not found\b/i.test(errorMessage) ||
    /\bno such file or directory\b/i.test(errorMessage);
  if (!isNotFound) {
    logger.warn("Failed to read project dependency versions");
  }
  return { dependencyState: isNotFound ? "absent" : "unknown" };
}

export interface ProjectPackageVersionOptions {
  reactPeers?: LocalReactPeerSnapshot;
  /** Prepared module authority used to select the graph-owned React peer. */
  adapter?: RuntimeAdapter;
  projectDir?: string | null;
  dependencyPinningSource?: DependencyPinningSourceInput;
  config?: VeryfrontConfig | null;
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
}

export interface ResolvedProjectPackageVersions {
  react: string;
  veryfront?: string;
}

function getConfiguredReactVersion(
  config?: VeryfrontConfig | null,
): string | undefined {
  const declaration = getConfiguredReactDeclaration(config);
  return declaration ? selectReactDeclarationVersion(declaration) : undefined;
}

function getConfiguredVeryfrontVersion(
  config?: VeryfrontConfig | null,
): string | undefined {
  const declaration = getConfiguredVeryfrontDeclaration(config);
  return declaration ? stripSemverRange(declaration) : undefined;
}

function getConfiguredReactDeclaration(
  config?: VeryfrontConfig | null,
): string | undefined {
  const publicConfigVersion = config?.react?.version;
  if (publicConfigVersion) return publicConfigVersion;

  const versionsConfig = config?.client?.cdn?.versions;
  return versionsConfig && versionsConfig !== "auto" ? versionsConfig.react : undefined;
}

function getConfiguredVeryfrontDeclaration(
  config?: VeryfrontConfig | null,
): string | undefined {
  const versionsConfig = config?.client?.cdn?.versions;
  return versionsConfig && versionsConfig !== "auto" && versionsConfig.veryfront
    ? versionsConfig.veryfront
    : undefined;
}

function captureConfiguredVersions(
  config?: VeryfrontConfig | null,
): DependencyPinningSnapshot["configuredVersions"] {
  const reactDeclaration = getConfiguredReactDeclaration(config);
  const veryfrontDeclaration = getConfiguredVeryfrontDeclaration(config);
  if (!reactDeclaration && !veryfrontDeclaration) return undefined;

  return {
    ...(reactDeclaration
      ? {
        react: {
          declaration: reactDeclaration,
          effective: selectReactDeclarationVersion(reactDeclaration),
        },
      }
      : {}),
    ...(veryfrontDeclaration
      ? {
        veryfront: {
          declaration: veryfrontDeclaration,
          effective: stripSemverRange(veryfrontDeclaration),
        },
      }
      : {}),
  };
}

function readLivePackageVersions(
  options: ProjectPackageVersionOptions,
): Promise<DependencyVersionsResult> {
  const source = options.dependencyPinningSource ?? options.projectDir;
  // A captured off decision must survive a rollout change during the render.
  return options.dependencyPinningCacheKey === "off"
    ? readProjectDependencyVersionsWithMode(source, false)
    : readProjectDependencyVersions(source);
}

function hasEnabledDependencySnapshot(
  options: ProjectPackageVersionOptions,
): boolean {
  return options.dependencyPinningDependencies !== undefined ||
    options.dependencyPinningCacheKey?.startsWith("on:") === true;
}

/**
 * Resolve the package versions that share one runtime/import-map boundary.
 * An enabled snapshot already contains the dependency-affecting config
 * overrides captured with its key, so it wins over current config. Without a
 * snapshot, current config wins over live package.json state.
 */
export async function resolveProjectPackageVersions(
  options: ProjectPackageVersionOptions,
): Promise<ResolvedProjectPackageVersions> {
  if (getRuntimeModuleLoader(options.adapter) || ((isNode || isBun) && options.reactPeers)) {
    const react = await resolveProjectReactVersion(options);
    if (hasEnabledDependencySnapshot(options)) {
      const declaration = options.dependencyPinningDependencies?.veryfront;
      return { react, veryfront: declaration ? stripSemverRange(declaration) : undefined };
    }
    let veryfront = getConfiguredVeryfrontVersion(options.config);
    if (veryfront === undefined && (options.projectDir || options.dependencyPinningSource)) {
      const detected = await readProjectDependencyVersionsWithMode(
        options.dependencyPinningSource ?? options.projectDir!,
        false,
        false,
      );
      veryfront = detected.veryfront;
    }
    return { react, veryfront };
  }
  if (hasEnabledDependencySnapshot(options)) {
    return resolveCapturedProjectPackageVersions(options);
  }

  const configuredReact = getConfiguredReactVersion(options.config);
  const configuredVeryfront = getConfiguredVeryfrontVersion(options.config);
  let detectedReact: string | undefined;
  let detectedVeryfront: string | undefined;
  if (
    options.projectDir &&
    (configuredReact === undefined || configuredVeryfront === undefined)
  ) {
    const detected = await readLivePackageVersions(options);
    detectedReact = detected.react;
    detectedVeryfront = detected.veryfront;
  }

  return {
    react: configuredReact ?? detectedReact ?? normalizeReactVersion(undefined),
    veryfront: configuredVeryfront ?? detectedVeryfront,
  };
}

function resolveCapturedProjectPackageVersions(
  options: ProjectPackageVersionOptions,
): ResolvedProjectPackageVersions {
  const dependencies = options.dependencyPinningDependencies;
  const capturedReact = capturedDependencyConfiguration(options)?.react?.effective;
  let react: string;
  if (capturedReact !== undefined) react = normalizeReactVersion(capturedReact);
  else if (dependencies?.react) react = selectReactDeclarationVersion(dependencies.react);
  else react = normalizeReactVersion(undefined);
  return {
    react,
    veryfront: dependencies?.veryfront ? stripSemverRange(dependencies.veryfront) : undefined,
  };
}

/**
 * Resolve React version for a project with consistent priority:
 * 1. Request-scoped dependency snapshot, including captured config overrides
 * 2. Public config override: config.react.version
 * 3. Legacy CDN config override: config.client.cdn.versions.react
 * 4. package.json detection (via cross-runtime filesystem)
 * 5. DEFAULT_REACT_VERSION fallback
 *
 * This is the single source of truth for React version resolution.
 * Both HTML import map generation and module server transforms should use this.
 */
function capturedDependencyConfiguration(
  options: ProjectPackageVersionOptions,
): CapturedDependencyConfiguration {
  assertReactPackageDeclaration(options.dependencyPinningDependencies?.["react-dom"]);
  const configuration = options.dependencyPinningConfiguredVersions;
  if (
    configuration !== undefined &&
    (!options.dependencyPinningDependencies || !options.dependencyPinningCacheKey ||
      `on:${hashDependencyPins(options.dependencyPinningDependencies, configuration)}` !==
        options.dependencyPinningCacheKey)
  ) {
    throw INITIALIZATION_ERROR.create({
      detail: "Captured dependency configuration does not match its snapshot key",
    });
  }
  return configuration;
}

/** Authored constraint for validating a supplied runtime without selecting host peers. */
export async function resolveProjectReactDeclaration(
  options: ProjectPackageVersionOptions,
): Promise<string | undefined> {
  if (
    options.dependencyPinningDependencies !== undefined ||
    options.dependencyPinningCacheKey?.startsWith("on:")
  ) {
    const configuration = capturedDependencyConfiguration(options);
    const declaration = configuration?.react?.declaration ??
      options.dependencyPinningDependencies?.react;
    assertReactPackageDeclaration(declaration);
    return declaration;
  }
  const configured = getConfiguredReactDeclaration(options.config);
  if (configured) {
    assertReactPackageDeclaration(configured);
    return configured;
  }
  if (!options.projectDir && !options.dependencyPinningSource) return undefined;
  const detected = await readProjectDependencyVersionsWithMode(
    options.dependencyPinningSource ?? options.projectDir!,
    false,
    false,
  );
  const declaration = detected.reactDeclaration ?? detected.react;
  assertReactPackageDeclaration(declaration);
  return declaration;
}

async function resolvePreparedReactVersion(
  options: ProjectPackageVersionOptions,
): Promise<string | undefined> {
  const loader = getRuntimeModuleLoader(options.adapter);
  if (!loader) return undefined;
  const declaration = await resolveProjectReactDeclaration(options);
  const module = await loader.importModule({ kind: "package", specifier: "react" });
  const react = (module.default ?? module) as { version?: unknown };
  const version = react.version;
  if (
    typeof version !== "string" || !isValidReactVersion(version) ||
    (declaration !== undefined && versionAdmission(version, declaration) === false)
  ) {
    throw INITIALIZATION_ERROR.create({
      detail: "Prepared React runtime version does not match the authored project declaration",
    });
  }
  const domModule = await loader.importModule({ kind: "package", specifier: "react-dom/server" });
  const dom = (domModule.default ?? domModule) as { version?: unknown };
  assertReactDOMPeerVersion(version, dom.version);
  return version;
}

export async function resolveProjectReactVersion(
  options: ProjectPackageVersionOptions,
): Promise<string> {
  if ((isNode || isBun) && options.reactPeers && !getRuntimeModuleLoader(options.adapter)) {
    const version = options.reactPeers.versions.react;
    const declaration = await resolveProjectReactDeclaration(options);
    if (
      !version || !isValidReactVersion(version) ||
      (declaration !== undefined && versionAdmission(version, declaration) === false)
    ) {
      throw new TypeError("Captured React runtime does not match the authored project declaration");
    }
    assertReactDOMPeerVersion(version, options.reactPeers.versions["react-dom"]);
    return version;
  }
  const preparedVersion = await resolvePreparedReactVersion(options);
  if (preparedVersion !== undefined) return preparedVersion;
  const {
    projectDir,
    dependencyPinningCacheKey,
    dependencyPinningDependencies,
  } = options;

  // 1. An enabled request snapshot is authoritative. In particular, do not
  // fall through to the live package.json when the historical map omits React:
  // that would pair state-B React with state-A transforms.
  if (
    dependencyPinningDependencies !== undefined ||
    dependencyPinningCacheKey?.startsWith("on:")
  ) {
    const capturedReact = capturedDependencyConfiguration(options)?.react?.effective;
    if (capturedReact !== undefined) return normalizeReactVersion(capturedReact);
    const snapshotReactVersion = dependencyPinningDependencies?.react;
    return normalizeReactVersion(
      snapshotReactVersion ? selectReactDeclarationVersion(snapshotReactVersion) : undefined,
    );
  }

  // 2-3. Current configuration applies only when there is no immutable snapshot.
  const configuredReactVersion = getConfiguredReactVersion(options.config);
  if (configuredReactVersion) return configuredReactVersion;

  // 4. Detect from package.json
  if (projectDir) {
    const detected = await readLivePackageVersions(options);
    if (detected.react) return detected.react;
  }

  // 5. Fallback to default
  return normalizeReactVersion(undefined);
}
