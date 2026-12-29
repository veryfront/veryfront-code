import {
  serverClientBoundaryCacheScope,
  usesServerClientBoundaries,
} from "#veryfront/rendering/rsc/server-jsx/config.ts";
import { getModuleFetcherReactRuntimeIdentity } from "./react-runtime-identity.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
/****
 * Module Fetcher
 *
 * Fetches and caches ESM modules for MDX rendering.
 * Handles direct file reads, HTTP fallback, and recursive dependency resolution.
 *
 * Features:
 * - Distributed transform cache for cross-pod sharing (Redis/API)
 * - Local filesystem cache for fast repeated access
 * - Parallel nested import resolution
 *
 * @module build/transforms/mdx/esm-module-loader/module-fetcher
 */

import { contentSourceDiagnostic } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import { type Logger, rendererLogger as globalLogger } from "#veryfront/utils";
import { unrefTimer } from "#veryfront/compat/process.ts";
import { waitForSharedPromise } from "#veryfront/utils/singleflight.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { defineError, VeryfrontError } from "#veryfront/errors";
import { LOG_PREFIX_MDX_LOADER } from "../constants.ts";
import type { ModuleFetcherContext } from "../types.ts";
import { getModulePathCache } from "../cache/index.ts";
import { hashString } from "../utils/hash.ts";
import { resolveModuleFile } from "../resolution/file-finder.ts";
import {
  canonicalizeContainedModulePath,
  frameworkSourceKeyOf,
} from "../resolution/module-path.ts";
import {
  isPublicFrameworkSourceKey,
} from "#veryfront/platform/compat/framework-source-resolver.ts";
import { getTransformCacheKey, getVersionedPathCacheKey } from "./cache-keys.ts";
import { resolveNestedImportBase, resolveNestedModuleImports } from "./nested-imports.ts";
import { readDistributedCache } from "./distributed-cache.ts";
import { resolveUnresolvedModuleViaHttpFallback } from "./http-fallback.ts";
import { normalizePath } from "./module-cache.ts";
import { readValidCachedModulePath } from "./path-cache-lookup.ts";
import { persistResolvedModule } from "./persistence.ts";
import { transformResolvedModuleSource } from "./source-transform.ts";
import { captureResolvedModule } from "./captured-module.ts";
import {
  type BorrowedModules,
  getSharedModuleFetchKey,
  recordSharedModuleAdmission,
  replayBorrowedModules,
  runCollectingBorrowedModules,
  runSharedModuleFetch,
} from "./shared-module-fetches.ts";
import { splitSpecifierSuffix } from "#veryfront/transforms/shared/specifier-suffix.ts";
import { extractDependencyPinningPathKey } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import {
  MAX_MDX_MODULE_CODE_BYTES,
  MAX_MDX_MODULE_GRAPH_ENTRIES,
  ModuleGraphLimitError,
  ModuleImportLimitError,
  ModuleSourceLimitError,
  utf8ByteLength,
} from "./limits.ts";

export {
  MAX_MDX_MODULE_GRAPH_ENTRIES,
  ModuleGraphLimitError,
  ModuleImportLimitError,
  ModuleSourceLimitError,
} from "./limits.ts";

// Re-export extracted modules for backward compatibility
export { rewriteDntImports } from "./import-rewriter.ts";
export {
  endRenderSession,
  hasRenderSession,
  runInRenderSession,
  startRenderSession,
} from "./render-sessions.ts";

/**
 * Maximum time allowed for the entire transform tree (recursive module resolution).
 * If the cumulative time exceeds this, we fail fast instead of hanging indefinitely.
 * This prevents pods from getting stuck on deeply nested or slow transforms.
 */
const TRANSFORM_TREE_TIMEOUT_MS = 30_000;

const MALFORMED_DEPENDENCY_PIN = defineError({
  slug: "dependency-pin-malformed",
  category: "MODULE",
  status: 400,
  title: "Dependency snapshot module path is malformed",
  suggestion: "Use a valid dependency snapshot module path",
});

const DEPENDENCY_PIN_MISMATCH = defineError({
  slug: "dependency-pin-mismatch",
  category: "MODULE",
  status: 400,
  title: "Dependency snapshot module path does not match the request",
  suggestion: "Use the dependency snapshot path for the active request",
});

/**
 * Error thrown when transform tree exceeds the timeout.
 */
export class TransformTreeTimeoutError extends Error {
  constructor(normalizedPath: string, elapsedMs: number) {
    super(
      `Transform tree timeout: Module resolution for "${normalizedPath}" exceeded ${TRANSFORM_TREE_TIMEOUT_MS}ms (elapsed: ${elapsedMs}ms). ` +
        `This may indicate deeply nested dependencies or slow network fetches.`,
    );
    this.name = "TransformTreeTimeoutError";
  }
}

/**
 * Error thrown when a circular module dependency is detected in the current fetch chain.
 */
export class CircularModuleDependencyError extends Error {
  constructor(pathChain: string) {
    super(`Circular module dependency detected: ${pathChain}`);
    this.name = "CircularModuleDependencyError";
  }
}

/** Resolve the logger from context, falling back to global logger */
function getLog(context?: { logger?: Logger }): Logger {
  return context?.logger ?? globalLogger;
}

function isFatalModuleFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error instanceof VeryfrontError &&
    (error.slug === "dependency-pin-malformed" || error.slug === "dependency-pin-mismatch")
  ) {
    return true;
  }
  return error.name === "MissingModuleError" ||
    error instanceof TransformTreeTimeoutError ||
    error instanceof CircularModuleDependencyError ||
    error instanceof ModuleGraphLimitError ||
    error instanceof ModuleImportLimitError ||
    error instanceof ModuleSourceLimitError;
}

function unwrapDependencyPinningPath(
  modulePath: string,
  expectedCacheKey?: string,
): string {
  const separatorIndex = modulePath.search(/[?#]/);
  const pathname = separatorIndex === -1 ? modulePath : modulePath.slice(0, separatorIndex);
  const extracted = extractDependencyPinningPathKey(
    pathname.startsWith("/") ? pathname : `/${pathname}`,
  );

  if (extracted.malformed) {
    throw MALFORMED_DEPENDENCY_PIN.create({
      detail: "Malformed dependency snapshot module path",
    });
  }
  if (!extracted.found) return modulePath;
  if (extracted.cacheKey !== expectedCacheKey) {
    throw DEPENDENCY_PIN_MISMATCH.create({
      detail: "Dependency snapshot module path does not match the request snapshot",
    });
  }

  // Deliberately asymmetric with the unpinned branch above: a pinned path's
  // query/fragment (`?ssr=true`, hashes) is dropped because this loader
  // implies SSR and the cache variant comes from the context's snapshot key,
  // not from the URL. An unpinned path keeps its query untouched.
  return extracted.pathname;
}

/**
 * Return whether a tenant requested a framework module outside public exports.
 *
 * Privileged implementation modules (the host process env seam) may only be
 * fetched as transitive dependencies of framework source — a fetch whose
 * parent is itself a framework module. A fetch reached from tenant code
 * (project module parent, or no parent at all) is refused before any cache
 * lookup, so a copy cached for the framework graph is never handed to a
 * tenant-requested import.
 */
function isRefusedTenantFrameworkModuleFetch(
  normalizedPath: string,
  parentModulePath: string | undefined,
  expectedCacheKey: string | undefined,
): boolean {
  const frameworkKey = frameworkSourceKeyOf(normalizedPath);
  if (frameworkKey === null) return false;

  if (parentModulePath === undefined) {
    return !isPublicFrameworkSourceKey(frameworkKey);
  }
  const normalizedParent = canonicalizeContainedModulePath(
    unwrapDependencyPinningPath(parentModulePath, expectedCacheKey),
  );
  if (normalizedParent === null) return true;
  if (frameworkSourceKeyOf(normalizedParent) !== null) return false;
  return !isPublicFrameworkSourceKey(frameworkKey);
}

/**
 * Modules each request-local in-flight fetch recorded and admitted, keyed by
 * the promise siblings join through `context.inFlightModules`. Keeping it
 * beside the map rather than inside it leaves the context type untouched, and
 * a record is dropped as soon as its fetch promise is unreachable.
 */
const borrowedModulesByFetch = new WeakMap<Promise<string | null>, BorrowedModules>();

/**
 * The signal each request-local in-flight fetch runs under. A sibling that
 * joins the fetch belongs to another resolution, which other requests may
 * still be waiting on, so the owner's cancellation must not end it.
 */
const ownerSignalByFetch = new WeakMap<Promise<string | null>, AbortSignal>();

/** Add modules resolved by a shared resolution to this request's graph. */
function admitSharedModules(moduleGraph: Set<string>, modulePaths: ReadonlySet<string>): void {
  for (const modulePath of modulePaths) {
    if (moduleGraph.has(modulePath)) continue;
    if (moduleGraph.size >= MAX_MDX_MODULE_GRAPH_ENTRIES) {
      throw new ModuleGraphLimitError(modulePath);
    }
    moduleGraph.add(modulePath);
  }
}

function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

/**
 * Fetch and cache a module.
 * This is the main entry point for module fetching operations.
 *
 * The call stops when `context.signal` aborts or the transform tree deadline
 * passes, even while a module source read, transform or HTTP fetch is still
 * running. The abandoned work stops at its next cancellation point.
 */
export async function fetchAndCacheModule(
  modulePath: string,
  context: ModuleFetcherContext,
  parentModulePath?: string,
  lineage: Set<string> = new Set(),
): Promise<string | null> {
  const callerSignal = context.signal;
  if (callerSignal?.aborted) throw abortReasonOf(callerSignal);

  const startedAt = Date.now();
  const deadline = context.transformDeadline ??= startedAt + TRANSFORM_TREE_TIMEOUT_MS;
  const run = new AbortController();
  const abortRun = (): void => run.abort(abortReasonOf(callerSignal!));
  callerSignal?.addEventListener("abort", abortRun, { once: true });
  const deadlineTimer = setTimeout(() => {
    const now = Date.now();
    const elapsedMs = TRANSFORM_TREE_TIMEOUT_MS + (now - deadline);
    getLog(context).error(`${LOG_PREFIX_MDX_LOADER} Transform tree timeout exceeded`, {
      projectSlug: context.projectSlug || "unknown",
      modulePath,
      parentModulePath,
      elapsedMs,
      timeoutMs: TRANSFORM_TREE_TIMEOUT_MS,
    });
    run.abort(new TransformTreeTimeoutError(modulePath, elapsedMs));
  }, Math.max(0, deadline - startedAt));
  unrefTimer(deadlineTimer);

  try {
    return await waitForSharedPromise(
      fetchModule(modulePath, context, parentModulePath, lineage, run.signal),
      run.signal,
    );
  } finally {
    clearTimeout(deadlineTimer);
    callerSignal?.removeEventListener("abort", abortRun);
  }
}

async function fetchModule(
  modulePath: string,
  context: ModuleFetcherContext,
  parentModulePath: string | undefined,
  lineage: Set<string>,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) throw abortReasonOf(signal);
  const log = getLog(context);
  const expectedCacheKey = context.dependencyPinningCacheKey;
  const reference = context.sourceCapture
    ? splitSpecifierSuffix(modulePath)
    : { path: modulePath, suffix: "" };
  const normalizedPath = normalizePath(
    unwrapDependencyPinningPath(reference.path, expectedCacheKey),
    parentModulePath ? unwrapDependencyPinningPath(parentModulePath, expectedCacheKey) : undefined,
  );
  const projectSlug = context.projectSlug || "unknown";

  if (isRefusedTenantFrameworkModuleFetch(normalizedPath, parentModulePath, expectedCacheKey)) {
    log.warn(`${LOG_PREFIX_MDX_LOADER} Refusing non-public framework module for tenant import`, {
      projectSlug,
      normalizedPath,
      parentModulePath,
    });
    return null;
  }

  const moduleGraph = context.moduleGraph ??= new Set<string>();
  const bindingKey = normalizedPath + reference.suffix;
  const captured = context.sourceCapture ? context.capturedModules?.get(bindingKey) : undefined;
  if (captured) return captured;
  if (!moduleGraph.has(normalizedPath)) {
    if (moduleGraph.size >= MAX_MDX_MODULE_GRAPH_ENTRIES) {
      throw new ModuleGraphLimitError(normalizedPath);
    }
    moduleGraph.add(normalizedPath);
  }
  recordSharedModuleAdmission(normalizedPath);

  const now = Date.now();
  context.transformDeadline ??= now + TRANSFORM_TREE_TIMEOUT_MS;

  if (now > context.transformDeadline) {
    const elapsedMs = TRANSFORM_TREE_TIMEOUT_MS + (now - context.transformDeadline);
    log.error(`${LOG_PREFIX_MDX_LOADER} Transform tree timeout exceeded`, {
      projectSlug,
      normalizedPath,
      parentModulePath,
      elapsedMs,
      timeoutMs: TRANSFORM_TREE_TIMEOUT_MS,
    });
    throw new TransformTreeTimeoutError(normalizedPath, elapsedMs);
  }

  const inFlight = context.inFlightModules;
  const existingPromise = inFlight?.get(bindingKey);
  if (existingPromise) {
    if (lineage.has(normalizedPath)) {
      const cycleChain = [...lineage, normalizedPath].join(" -> ");
      const cycleError = new CircularModuleDependencyError(cycleChain);

      if (context.strictMissingModules ?? true) {
        log.error(`${LOG_PREFIX_MDX_LOADER} Circular module dependency`, {
          projectSlug,
          normalizedPath,
          parentModulePath,
          cycleChain,
        });
        throw cycleError;
      }

      log.warn(`${LOG_PREFIX_MDX_LOADER} Circular module dependency (using stub fallback)`, {
        projectSlug,
        normalizedPath,
        parentModulePath,
        cycleChain,
      });
      return null;
    }

    log.debug(`${LOG_PREFIX_MDX_LOADER} [fetchAndCacheModule] Waiting for in-flight module`, {
      projectSlug,
      normalizedPath,
      parentModulePath,
    });
    // A sibling entry fetch of this request started the module. Read its record
    // before awaiting, so it survives the owner clearing the in-flight entry.
    const borrowed = borrowedModulesByFetch.get(existingPromise);
    let joined: string | null;
    try {
      joined = await waitForSharedPromise(existingPromise, signal);
    } catch (error) {
      // The sibling's resolution was cancelled while this one still runs: its
      // failure belongs to the requests that gave it up, not to the requests
      // waiting on this resolution. Resolve the module under this signal.
      if (signal.aborted || !ownerSignalByFetch.get(existingPromise)?.aborted) throw error;
      if (inFlight?.get(bindingKey) === existingPromise) inFlight.delete(bindingKey);
      return await fetchModule(modulePath, context, parentModulePath, lineage, signal);
    }
    // Modules resolved by the sibling still belong to this caller's shared
    // resolution, which replays them to the renders that join it.
    if (borrowed) replayBorrowedModules(borrowed);
    return joined;
  }

  log.debug(`${LOG_PREFIX_MDX_LOADER} [fetchAndCacheModule] START`, {
    projectSlug,
    modulePath,
    normalizedPath,
    parentModulePath,
  });

  const nextLineage = new Set(lineage);
  nextLineage.add(normalizedPath);

  // Nested fetches carry the signal of the resolution that started them: this
  // request's own signal, or the shared signal of a resolution other requests
  // may still be waiting on.
  const fetchNestedWith =
    (resolutionSignal: AbortSignal) => (path: string, parent?: string): Promise<string | null> =>
      fetchModule(path, context, parent, nextLineage, resolutionSignal);

  const isEntryFetch = parentModulePath === undefined && lineage.size === 0;
  const resolveModule = (resolutionSignal: AbortSignal = signal): Promise<string | null> =>
    doFetchAndCacheModule(
      normalizedPath,
      context,
      fetchNestedWith(resolutionSignal),
      projectSlug,
      resolutionSignal,
      parentModulePath,
    );
  const startFetch = async (): Promise<string | null> => {
    if (context.sourceCapture) {
      return captureResolvedModule(
        normalizedPath,
        context,
        fetchNestedWith(signal),
        context.sourceCapture,
        reference.suffix,
        signal,
      );
    }
    if (isEntryFetch) {
      // Concurrent requests for the same entry share one resolution of its graph.
      return runSharedModuleFetch(
        getSharedModuleFetchKey(context, bindingKey),
        resolveModule,
        {
          // This request detaches on abort; the shared resolution stops only
          // once no request is waiting for it.
          signal,
          // Modules another request resolved still count toward this request's
          // graph limit.
          onResolved: (recordedModules) => admitSharedModules(moduleGraph, recordedModules),
          // The leading request's deadline is not this request's deadline.
          // A deadline or graph limit belongs to the leading request, not to this
          // one, which resolves within its own budget instead.
          retryAloneOn: (error) =>
            error instanceof TransformTreeTimeoutError || error instanceof ModuleGraphLimitError,
        },
      );
    }
    return resolveModule();
  };
  // Collect what this fetch reaches so a sibling that joins it below replays
  // the same modules into its own shared resolution.
  const { borrowed, result: fetchPromise } = runCollectingBorrowedModules(startFetch);
  borrowedModulesByFetch.set(fetchPromise, borrowed);
  ownerSignalByFetch.set(fetchPromise, signal);

  inFlight?.set(bindingKey, fetchPromise);

  try {
    const result = await fetchPromise;
    if (context.sourceCapture && result) {
      (context.capturedModules ??= new Map()).set(bindingKey, result);
    }
    log.debug(`${LOG_PREFIX_MDX_LOADER} [fetchAndCacheModule] DONE`, {
      projectSlug,
      normalizedPath,
      hasResult: result !== null,
    });
    return result;
  } finally {
    // A sibling that gave up on this fetch may already run its own.
    if (inFlight?.get(bindingKey) === fetchPromise) inFlight.delete(bindingKey);
  }
}

/** Reuse one peer snapshot across every module of a request-scoped context. */
export function getModuleFetcherReactRuntimeScope(
  context: ModuleFetcherContext,
  readScope?: () => Promise<string>,
): Promise<string> {
  return readScope
    ? context.reactRuntimeScope ??= readScope()
    : getModuleFetcherReactRuntimeIdentity(context).scope;
}

/**
 * Internal implementation of module fetching.
 */
async function doFetchAndCacheModule(
  normalizedPath: string,
  context: ModuleFetcherContext,
  fetchAndCacheModuleFn: (path: string, parent?: string) => Promise<string | null>,
  projectSlug: string,
  signal: AbortSignal,
  parentModulePath?: string,
): Promise<string | null> {
  const throwIfAborted = (): void => {
    if (signal.aborted) throw abortReasonOf(signal);
  };
  const log = getLog(context);
  const { esmCacheDir, adapter, projectDir, projectId, contentSourceId } = context;
  const identity = getModuleFetcherReactRuntimeIdentity(context);
  const effectiveReactVersion = identity.reactVersion;
  const dev = context.dev === true;
  const dependencyPinningCacheKey = context.dependencyPinningCacheKey ?? "off";
  const moduleServerOrigin = dependencyPinningCacheKey.startsWith("on:")
    ? context.moduleServerOrigin
    : undefined;

  const pathCache = await getModulePathCache(esmCacheDir);
  const runtimeScope = serverClientBoundaryCacheScope(
    await identity.scope,
    usesServerClientBoundaries(context.dependencyPinningSource),
  );
  const versionedKey = getVersionedPathCacheKey(
    normalizedPath,
    effectiveReactVersion,
    dependencyPinningCacheKey,
    moduleServerOrigin,
    context.serverExternalPackages,
    dev,
    runtimeScope,
  );
  const cachedPath = await readValidCachedModulePath({
    normalizedPath,
    pathCache,
    versionedKey,
    log,
    recoveryOptions: context.contentSourceId
      ? {
        projectId: context.projectId,
        contentSourceId: context.contentSourceId,
      }
      : undefined,
  });
  if (cachedPath) return cachedPath;

  try {
    throwIfAborted();
    const resolved = await resolveModuleFile(normalizedPath, adapter, projectDir);
    throwIfAborted();

    if (!resolved) {
      return await resolveUnresolvedModuleViaHttpFallback({
        normalizedPath,
        adapter,
        fetchAndCacheModule: fetchAndCacheModuleFn,
        log,
        projectSlug,
        isLocalProject: context.isLocalProject,
        strictMissingModules: context.strictMissingModules ?? true,
        esmCacheDir,
        pathCache,
        reactVersion: effectiveReactVersion,
        dependencyPinningCacheKey,
        moduleServerOrigin,
        serverExternalPackages: context.serverExternalPackages,
        dev,
        runtimeScope,
        parentModulePath,
        // The resolution signal carries every deadline that applies: this
        // request's own, or, in a shared resolution, the point at which no
        // waiting request has budget left.
        signal,
      });
    }

    const { sourceCode, actualFilePath } = resolved;
    const sourceSizeBytes = utf8ByteLength(sourceCode);
    if (sourceSizeBytes > MAX_MDX_MODULE_CODE_BYTES) {
      throw new ModuleSourceLimitError(
        normalizedPath,
        sourceSizeBytes,
        MAX_MDX_MODULE_CODE_BYTES,
      );
    }

    const contentHash = hashString(sourceCode);
    const transformCacheKey = contentSourceId
      ? getTransformCacheKey(
        projectId,
        contentSourceId,
        effectiveReactVersion,
        normalizedPath,
        contentHash,
        dependencyPinningCacheKey,
        moduleServerOrigin,
        context.serverExternalPackages,
        dev,
        runtimeScope,
      )
      : null;

    let moduleCode: string | null = null;
    let needsDistributedCacheWrite = false;

    // Try distributed cache read with full validation.
    // Returns null only if no distributed backend is configured.
    // Otherwise returns { code, distributedCache } where code may be null (miss).
    const distResult = transformCacheKey
      ? await readDistributedCache(
        transformCacheKey,
        projectId,
        contentSourceId,
        normalizedPath,
        projectSlug,
        projectDir,
        effectiveReactVersion,
        log,
        context.serverExternalPackages,
      )
      : null;
    if (distResult?.code) {
      moduleCode = distResult.code;
    }
    throwIfAborted();

    if (!moduleCode) {
      moduleCode = await transformResolvedModuleSource({
        sourceCode,
        actualFilePath,
        projectDir,
        projectId,
        normalizedPath,
        projectSlug,
        reactVersion: context.reactVersion,
        reactPeers: identity.peers,
        serverExternalPackages: context.serverExternalPackages,
        moduleServerOrigin,
        dependencyPinningCacheKey,
        dependencyPinningDependencies: context.dependencyPinningDependencies,
        dependencyPinningConfiguredVersions: context.dependencyPinningConfiguredVersions,
        dependencyPinningSource: context.dependencyPinningSource,
        adapter,
        log,
        dev,
      });

      // Mark for distributed cache write AFTER nested imports are resolved.
      // This ensures we don't cache code with unresolved /_vf_modules/ paths.
      needsDistributedCacheWrite = true;
      throwIfAborted();
    }

    moduleCode = await resolveNestedModuleImports({
      moduleCode,
      esmCacheDir,
      normalizedPath,
      parentBasePath: resolveNestedImportBase(normalizedPath, actualFilePath),
      strictMissingModules: context.strictMissingModules ?? true,
      projectSlug,
      fetchAndCacheModule: fetchAndCacheModuleFn,
      log,
    });
    throwIfAborted();

    return await persistResolvedModule({
      normalizedPath,
      moduleCode,
      esmCacheDir,
      pathCache,
      log,
      projectSlug,
      reactVersion: effectiveReactVersion,
      dependencyPinningCacheKey,
      moduleServerOrigin,
      serverExternalPackages: context.serverExternalPackages,
      dev,
      runtimeScope,
      distributedCacheWrite:
        needsDistributedCacheWrite && distResult?.distributedCache && transformCacheKey &&
          contentSourceId
          ? {
            distributedCache: distResult.distributedCache,
            transformCacheKey,
            projectId,
            contentSourceId,
          }
          : undefined,
    });
  } catch (error) {
    // A cancelled resolution must fail, never fall back to a stub module that a
    // parent would then link and cache.
    throwIfAborted();
    const diagnostic = contentSourceDiagnostic(error);
    if (diagnostic) log.warn(`${LOG_PREFIX_MDX_LOADER} Failed to process module`, diagnostic);
    else log.warn(`${LOG_PREFIX_MDX_LOADER} Failed to process ${normalizedPath}`, error);
    if ((context.strictMissingModules ?? true) || isFatalModuleFetchError(error)) {
      throw (error instanceof Error) ? error : new Error(String(error));
    }
    return null;
  }
}

/**
 * Create a module fetcher context.
 */
export function createModuleFetcherContext(
  esmCacheDir: string,
  adapter: RuntimeAdapter,
  projectDir: string,
  projectId: string,
  options?: {
    sourceCapture?: ModuleFetcherContext["sourceCapture"];
    reactRuntimeIdentity?: ModuleFetcherContext["reactRuntimeIdentity"];
    contentSourceId?: string;
    isLocalProject?: boolean;
    projectSlug?: string;
    /** Compile fetched modules in development mode. Defaults to false. */
    dev?: boolean;
    reactVersion?: string;
    moduleServerOrigin?: string;
    dependencyPinningCacheKey?: string;
    dependencyPinningDependencies?: Readonly<Record<string, string>>;
    dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
    dependencyPinningSource?: ModuleFetcherContext["dependencyPinningSource"];
    serverExternalPackages?: readonly string[];
    logger?: Logger;
    strictMissingModules?: boolean;
    signal?: AbortSignal;
  },
): ModuleFetcherContext {
  return {
    esmCacheDir,
    adapter,
    projectDir,
    projectId,
    ...options,
    // Initialize in-flight tracking for circular import detection
    inFlightModules: new Map(),
    moduleGraph: new Set(),
  };
}
