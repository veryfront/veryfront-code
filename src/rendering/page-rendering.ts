import { getModuleSourceId } from "#veryfront/modules/environment-source.ts";
import type { QueryReads } from "./query-reads.ts";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { rendererLogger as logger } from "#veryfront/utils";
import { ensureError, getErrorMessage, RENDER_ERROR } from "#veryfront/errors";
import type * as BundledReact from "react";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { EntityInfo, MdxBundle, MDXComponents, MDXModule, PageBundle } from "#veryfront/types";
import { mdxRenderer } from "#veryfront/transforms/mdx/index.ts";
import { clearMdxEsmCacheNamespace } from "#veryfront/transforms/mdx/esm-module-loader/index.ts";
import { getProjectReact } from "#veryfront/react";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { flattenRouteParams } from "#veryfront/routing";
import { compileContent } from "#veryfront/transforms/mdx/compiler/index.ts";
import { isMdxSyntaxError } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import { markProjectComponentDiagnostic } from "#veryfront/errors/tenant-classification.ts";
import { dirname, resolve } from "#veryfront/compat/path";
import { toCanonicalProjectRelativePath } from "#veryfront/utils/project-relative-path.ts";
import { parseImports, replaceSpecifiers } from "#veryfront/transforms/esm/lexer.ts";
import { stat } from "#veryfront/platform/compat/fs.ts";
import { splitSpecifierSuffix } from "#veryfront/transforms/shared/specifier-suffix.ts";
import {
  assertContainedProjectAliasPath,
  isContainedProjectAliasPath,
} from "#veryfront/transforms/shared/alias-containment.ts";
import { frameworkSourceKeyOf } from "#veryfront/transforms/mdx/esm-module-loader/resolution/module-path.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { awaitAbortable, throwIfAborted } from "#veryfront/utils/abort.ts";
import type { DependencyPinningSourceInput } from "#veryfront/transforms/esm/package-registry.ts";

interface MDXPageResult {
  pageElement: BundledReact.ReactElement;
  pageBundle: PageBundle;
  collectedMetadata: Record<string, unknown>;
}

interface PreparedMDXPageBundles {
  pageBundle: PageBundle;
  serverModuleCode: string;
}

interface StaleMdxEsmRecoveryOptions {
  adapter: RuntimeAdapter;
  /** Stable filesystem identity used when projectId and projectSlug are absent. */
  projectDir: string;
  projectId?: string;
  projectSlug?: string;
  contentSourceId?: string;
  slug: string;
  pagePath: string;
  /** Render mode of the failing request ("development" | "production"). */
  mode?: string;
}

/**
 * A recovered namespace stays on cooldown for this long. Recovery deletes the
 * project's whole MDX ESM cache namespace and forces a source-snapshot
 * refresh, so a route whose error survives the retry must not be able to pay
 * that cost again on the very next request.
 */
const STALE_MDX_ESM_RECOVERY_COOLDOWN_MS = 30_000;
/** Ceiling on remembered namespaces, so the cooldown map cannot grow without bound. */
const STALE_MDX_ESM_RECOVERY_MAX_TRACKED_NAMESPACES = 512;

/** Namespace key -> epoch ms at which its last recovery completed or was attempted. */
const staleMdxEsmRecoveryAttempts = new Map<string, number>();
/** Key -> latest request sequence that was already in flight when recovery completed. */
const staleMdxEsmRecoveryCompletedThrough = new Map<string, number>();
/** Each recovery request gets an order so delayed identity lookups can join a newer pass. */
let nextStaleMdxEsmRecoveryRequestSequence = 0;

/** Identity-less adapters still need distinct recovery state. */
const staleMdxEsmAdapterIds = new WeakMap<object, number>();
let nextStaleMdxEsmAdapterId = 0;

/**
 * Holder for one in-flight recovery. The promise is wrapped so the map stores a
 * plain identity token: the `finally` block below compares the stored entry
 * against the one it created, and comparing a wrapper keeps that check from
 * reading as a forgotten `await` on a bare promise.
 */
interface StaleMdxEsmRecoveryRun {
  promise: Promise<boolean>;
}

/** Namespace key -> in-flight recovery, so concurrent renders share one pass. */
const staleMdxEsmRecoveryInFlight = new Map<string, StaleMdxEsmRecoveryRun>();

// HEURISTIC: detect stale-cache ESM export mismatches by matching runtime
// error messages. Both the "does not provide an export named" phrasing and the
// "requested module / import" context check are taken from V8/Deno's wording.
// If the runtime changes its error message, this detection stops firing and
// the stale-cache recovery path becomes a dead code path — verify after
// runtime upgrades.
export function isMdxEsmExportMismatchError(error: unknown): boolean {
  const message = getErrorMessage(error);
  return /does not provide an export named/i.test(message) &&
    /requested module|import/i.test(message);
}

/**
 * Stale-cache recovery is a PREVIEW affordance: only a mutable content source
 * (a local checkout or a branch preview) can drift out of step with the ESM
 * modules compiled and cached for it. An immutable release source that raises
 * the same error is serving a genuinely broken build, and the message match is
 * a heuristic that user code (including generateMetadata) can produce, so
 * recovering there would let every unauthenticated public request evict the
 * project's entire MDX ESM cache namespace and force a backend source-snapshot
 * refresh plus a full module rebuild. Classification mirrors
 * `computeContentSourceId`, the single source of truth for these ids, and
 * fails closed for an id it does not recognize.
 */
export function isMutableMdxEsmContentSource(
  contentSourceId: string | undefined,
  mode?: string,
): boolean {
  // A development-mode render is the local dev server, whose sources are
  // mutable files on disk even when no content source id is threaded through.
  if (mode === "development") return true;
  if (!contentSourceId) return false;

  return contentSourceId === "preview" ||
    contentSourceId === "preview-draft" ||
    contentSourceId.startsWith("preview-") ||
    contentSourceId.startsWith("local-");
}

async function getStaleMdxEsmRecoveryKey(
  options: StaleMdxEsmRecoveryOptions,
): Promise<string | undefined> {
  const namespace = options.projectId ?? options.projectSlug ?? options.projectDir;
  if (!namespace) return undefined;

  let sourceSnapshotIdentity: string | undefined;
  try {
    sourceSnapshotIdentity = await options.adapter.fs.getSourceSnapshotIdentity?.();
  } catch {
    // An unavailable identity must not replace the original render error or
    // prevent cache-only recovery. The per-adapter fallback still isolates the
    // recovery state from other identity-less adapters.
    sourceSnapshotIdentity = undefined;
  }
  let adapterIdentity = sourceSnapshotIdentity;
  if (adapterIdentity === undefined) {
    const fs = options.adapter.fs as object;
    let adapterId = staleMdxEsmAdapterIds.get(fs);
    if (adapterId === undefined) {
      adapterId = ++nextStaleMdxEsmAdapterId;
      staleMdxEsmAdapterIds.set(fs, adapterId);
    }
    adapterIdentity = `identity-less-adapter-${adapterId}`;
  }

  return `${namespace}::${options.contentSourceId ?? ""}::${adapterIdentity}`;
}

function pruneStaleMdxEsmRecoveryAttempts(now: number): void {
  for (const [key, attemptedAt] of staleMdxEsmRecoveryAttempts) {
    if (now - attemptedAt >= STALE_MDX_ESM_RECOVERY_COOLDOWN_MS) {
      staleMdxEsmRecoveryAttempts.delete(key);
      staleMdxEsmRecoveryCompletedThrough.delete(key);
    }
  }

  // Map iteration is insertion ordered, so the first key is the oldest entry.
  while (staleMdxEsmRecoveryAttempts.size > STALE_MDX_ESM_RECOVERY_MAX_TRACKED_NAMESPACES) {
    const oldest = staleMdxEsmRecoveryAttempts.keys().next();
    if (oldest.done) break;
    staleMdxEsmRecoveryAttempts.delete(oldest.value);
    staleMdxEsmRecoveryCompletedThrough.delete(oldest.value);
  }
}

async function performStaleMdxEsmRecovery(
  options: StaleMdxEsmRecoveryOptions,
): Promise<boolean> {
  let recovered = false;
  const refreshSourceSnapshot = options.adapter.fs.refreshSourceSnapshot;

  if (typeof refreshSourceSnapshot === "function") {
    await refreshSourceSnapshot.call(options.adapter.fs, "mdx-esm-export-mismatch");
    recovered = true;
  }

  if (options.projectId && options.contentSourceId) {
    await clearMdxEsmCacheNamespace(options.projectId, options.contentSourceId);
    recovered = true;
  }

  if (recovered) {
    logger.warn("Recovered stale MDX ESM preview caches, retrying render", {
      slug: options.slug,
      pagePath: options.pagePath,
      projectId: options.projectId,
      projectSlug: options.projectSlug,
      contentSourceId: options.contentSourceId,
    });
  }

  return recovered;
}

export async function recoverStaleMdxEsmPreviewCaches(
  options: StaleMdxEsmRecoveryOptions,
): Promise<boolean> {
  if (!isMutableMdxEsmContentSource(options.contentSourceId, options.mode)) {
    logger.debug("Skipping stale MDX ESM cache recovery for an immutable content source", {
      slug: options.slug,
      pagePath: options.pagePath,
      projectId: options.projectId,
      projectSlug: options.projectSlug,
      contentSourceId: options.contentSourceId,
    });
    return false;
  }

  if (options.projectId) {
    // Each environment has its own modules, so it recovers on its own.
    const contentSourceId = getModuleSourceId(options.projectId, options.contentSourceId);
    options = { ...options, contentSourceId };
  }
  const requestSequence = ++nextStaleMdxEsmRecoveryRequestSequence;
  const key = await getStaleMdxEsmRecoveryKey(options);
  if (key === undefined) return false;

  const inFlight = staleMdxEsmRecoveryInFlight.get(key);
  if (inFlight) return await inFlight.promise;

  const now = Date.now();
  const attemptedAt = staleMdxEsmRecoveryAttempts.get(key);
  // A negative delta means the wall clock stepped backwards; treat it as
  // "still cooling down" rather than handing out an unbounded retry budget.
  if (attemptedAt !== undefined && now - attemptedAt < STALE_MDX_ESM_RECOVERY_COOLDOWN_MS) {
    const completedThrough = staleMdxEsmRecoveryCompletedThrough.get(key);
    if (completedThrough !== undefined && completedThrough >= requestSequence) return true;

    logger.debug("Skipping stale MDX ESM cache recovery still within its cooldown", {
      slug: options.slug,
      pagePath: options.pagePath,
      projectId: options.projectId,
      projectSlug: options.projectSlug,
      contentSourceId: options.contentSourceId,
    });
    return false;
  }

  // Delete before re-inserting so a refreshed key moves to the end of the map.
  // Map iteration order is fixed at first insert, so a plain `set` on an
  // existing key would leave the most recently recovered namespace sitting at
  // the head of the size-cap eviction order below.
  staleMdxEsmRecoveryAttempts.delete(key);
  staleMdxEsmRecoveryAttempts.set(key, now);
  pruneStaleMdxEsmRecoveryAttempts(now);

  const recovery: StaleMdxEsmRecoveryRun = { promise: performStaleMdxEsmRecovery(options) };
  staleMdxEsmRecoveryInFlight.set(key, recovery);

  try {
    const recovered = await recovery.promise;
    if (recovered) {
      // Start the cooldown after the expensive refresh/purge completes. This
      // also records every request sequence that was already pending, so a
      // slower identity lookup can still join this completed recovery.
      const completedAt = Date.now();
      staleMdxEsmRecoveryAttempts.delete(key);
      staleMdxEsmRecoveryAttempts.set(key, completedAt);
      staleMdxEsmRecoveryCompletedThrough.set(
        key,
        nextStaleMdxEsmRecoveryRequestSequence,
      );
      pruneStaleMdxEsmRecoveryAttempts(completedAt);
    }
    return recovered;
  } finally {
    if (staleMdxEsmRecoveryInFlight.get(key) === recovery) {
      staleMdxEsmRecoveryInFlight.delete(key);
    }
  }
}

/** Test-only: drop the recovery cooldown so cases do not leak into each other. */
export function __resetStaleMdxEsmRecoveryStateForTests(): void {
  staleMdxEsmRecoveryAttempts.clear();
  staleMdxEsmRecoveryCompletedThrough.clear();
  staleMdxEsmRecoveryInFlight.clear();
  nextStaleMdxEsmRecoveryRequestSequence = 0;
}

function rethrowPageCompileError(error: unknown): never {
  if (error instanceof Error && isMdxSyntaxError(error)) markProjectComponentDiagnostic(error);
  throw error;
}

/** Files that never load as they are, because they or their imports need compiling. */
const COMPILED_FILE = /\.(?:[jt]sx?|mdx?)$/;

async function isExistingFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile;
  } catch {
    return false;
  }
}

/**
 * Return the address under which the module loader finds a local project's file,
 * or null to leave the import to the runtime: a file outside the project, a
 * package, a file that needs no compiling (`.mjs`, say), or a name that an import
 * specifier can only hold in escaped form.
 */
async function localProjectImport(specifier: string, projectDir: string): Promise<string | null> {
  const { path, suffix } = splitSpecifierSuffix(specifier);
  let file: string;
  let projectPath: string;
  try {
    file = decodeURIComponent(path.slice("file://".length));
    projectPath = toCanonicalProjectRelativePath(projectDir, file, "MDX import");
  } catch {
    return null;
  }
  // The project path has every backslash turned into a slash, so look for an escaped one.
  if (
    /%5c/i.test(path) || /["'%?#]|(?:^|\/)node_modules\//.test(projectPath) ||
    frameworkSourceKeyOf(projectPath) !== null ||
    !isContainedProjectAliasPath(projectPath)
  ) return null;
  const isFile = await isExistingFile(file);
  if (isFile && !COMPILED_FILE.test(projectPath)) return null;
  // The alias drops a `.js` ending, which could select `value.ts` for
  // `value.js`. A module address with a second ending names that exact file.
  if (isFile && projectPath.endsWith(".js")) {
    return `/_vf_modules/${projectPath}.js${suffix}`;
  }
  return `@/${projectPath}${suffix}`;
}

/**
 * The compiler turns a local page's relative imports into file URLs. Loaded
 * that way, the files that a project file imports are never compiled, so send
 * project files through the module loader, as the project alias does.
 */
async function loadLocalProjectImports(code: string, projectDir: string): Promise<string> {
  const addresses = new Map<string, string | null>();
  for (const { n: specifier } of await parseImports(code)) {
    if (!specifier?.startsWith("file://")) continue;
    addresses.set(specifier, await localProjectImport(specifier, projectDir));
  }
  return await replaceSpecifiers(code, (specifier) => addresses.get(specifier) ?? null);
}

export async function prepareMDXPageBundles(
  pageInfo: EntityInfo,
  projectDir: string,
  options?: {
    precompiledModule?: string;
    studioEmbed?: boolean;
    isLocalProject?: boolean;
    /** Stops waiting between compile steps when the render is aborted. */
    abortSignal?: AbortSignal;
  },
): Promise<PreparedMDXPageBundles> {
  const { frontmatter, content, path } = pageInfo.entity;
  const fmArg = frontmatter && Object.keys(frontmatter).length > 0 ? frontmatter : undefined;
  const hosted = options?.isLocalProject === false;

  const ssrBundle = await awaitAbortable(
    compileContent(
      "development",
      projectDir,
      content,
      fmArg,
      path,
      "server",
      undefined,
      options?.studioEmbed,
      hosted ? true : undefined,
    ).catch(rethrowPageCompileError),
    options?.abortSignal,
  );

  if (hosted) {
    // Hosted project files live in the project adapter. Resolve only authored
    // relative imports to the same project alias consumed by the SSR loader.
    ssrBundle.compiledCode = await replaceSpecifiers(ssrBundle.compiledCode, (specifier) => {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
      const sourcePath = toCanonicalProjectRelativePath(projectDir, path, "MDX page");
      const sourceDir = dirname(resolve(projectDir, sourcePath));
      const { path: importPath, suffix } = splitSpecifierSuffix(specifier);
      const projectPath = toCanonicalProjectRelativePath(
        projectDir,
        resolve(sourceDir, importPath),
        "MDX import",
      );
      if (frameworkSourceKeyOf(projectPath) !== null) {
        throw RENDER_ERROR.create({ detail: "MDX relative import must refer to a project file" });
      }
      assertContainedProjectAliasPath(projectPath);
      return `@/${projectPath}${suffix}`;
    });
  } else if (options?.isLocalProject) {
    ssrBundle.compiledCode = await loadLocalProjectImports(ssrBundle.compiledCode, projectDir);
  }

  const pageBundle = ssrBundle as PageBundle;

  if (options?.precompiledModule) {
    pageBundle.clientModuleCode = options.precompiledModule;
  } else {
    const browserBundle = await awaitAbortable(
      compileContent(
        "development",
        projectDir,
        content,
        fmArg,
        path,
        "browser",
        undefined,
        options?.studioEmbed,
      ).catch(rethrowPageCompileError),
      options?.abortSignal,
    );
    pageBundle.clientModuleCode = browserBundle.compiledCode;
  }

  const clientModuleCode = pageBundle.clientModuleCode;
  if (!clientModuleCode) {
    throw RENDER_ERROR.create({
      detail: "MDX compilation produced no client module code",
    });
  }

  return {
    pageBundle,
    serverModuleCode: ssrBundle.compiledCode,
  };
}

export function handleMDXPage(
  pageInfo: EntityInfo,
  slug: string,
  projectDir: string,
  mergedComponents: MDXComponents,
  _compileMDX: (
    content: string,
    frontmatter?: Record<string, unknown>,
    filePath?: string,
  ) => Promise<MdxBundle>,
  adapter: RuntimeAdapter,
  options?: {
    params?: Record<string, string | string[]>;
    url?: URL;
    precompiledModule?: string;
    /** Project ID for cache isolation */
    projectId?: string;
    /** Project slug for HTTP fallback in multi-project mode */
    projectSlug?: string;
    /** Enable node position injection for Studio Navigator */
    studioEmbed?: boolean;
    /** Content source identifier for cache isolation (branch name or release ID) */
    contentSourceId?: string;
    /** React version resolved for this project. */
    reactVersion?: string;
    reactPeers?: LocalReactPeerSnapshot;
    /** Request-scoped dependency-pinning state used by transform caches. */
    dependencyPinningCacheKey?: string;
    /** Immutable package map paired with dependencyPinningCacheKey. */
    dependencyPinningDependencies?: Readonly<Record<string, string>>;
    dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
    /** Exact package source namespace paired with the immutable snapshot. */
    dependencyPinningSource?: DependencyPinningSourceInput;
    /** Bare npm package roots that the runtime resolves without bundling. */
    serverExternalPackages?: readonly string[];
    /** Server-trusted local-project identity for dev-only module-server fallback. */
    isLocalProject?: boolean;
    /** Request mode ("development" | "production") for the module compile mode */
    mode?: string;
    /** Cancels the page's module resolution when the render is aborted. */
    abortSignal?: AbortSignal;
    /** Notes that `generateMetadata` gets the query. */
    queryReads?: QueryReads;
  },
): Promise<MDXPageResult> {
  return withSpan(
    "rendering.handleMDXPage",
    async () => {
      const { frontmatter, path } = pageInfo.entity;
      const { pageBundle, serverModuleCode } = await prepareMDXPageBundles(pageInfo, projectDir, {
        precompiledModule: options?.precompiledModule,
        studioEmbed: options?.studioEmbed,
        isLocalProject: options?.isLocalProject,
        abortSignal: options?.abortSignal,
      });

      const loadPageElement = async (): Promise<MDXPageResult> => {
        let collectedMetadata: Record<string, unknown> = {};

        const mod = (await mdxRenderer.loadModuleESM(serverModuleCode, {
          adapter,
          sourcePath: path,
          projectId: options?.projectId,
          projectDir,
          projectSlug: options?.projectSlug,
          contentSourceId: options?.contentSourceId,
          // A missing render mode compiles for production, matching the SSR
          // module loader and #3844's production-leaning default.
          mode: options?.mode === "development" ? "development" : "production",
          reactVersion: options?.reactVersion,
          reactPeers: options?.reactPeers,
          serverExternalPackages: options?.serverExternalPackages,
          dependencyPinningCacheKey: options?.dependencyPinningCacheKey,
          dependencyPinningDependencies: options?.dependencyPinningDependencies,
          dependencyPinningConfiguredVersions: options?.dependencyPinningConfiguredVersions,
          dependencyPinningSource: options?.dependencyPinningSource,
          moduleServerOrigin: options?.url?.origin,
          isLocalProject: options?.isLocalProject,
          signal: options?.abortSignal,
        })) as MDXModule;

        const MDXComp = mod.MDXContent || mod.default;
        if (!MDXComp) {
          throw RENDER_ERROR.create({
            detail: "Compiled MDX module has no content export",
          });
        }

        if (mod.metadata && typeof mod.metadata === "object") {
          collectedMetadata = { ...collectedMetadata, ...mod.metadata };
        }

        if (typeof mod.generateMetadata === "function") {
          try {
            const params = flattenRouteParams(options?.params);
            options?.queryReads?.markDependent();
            const query = options?.url ? Object.fromEntries(options.url.searchParams) : {};

            // Project code may wait on I/O that ignores the render's signal.
            const gen = await awaitAbortable(
              mod.generateMetadata({
                params,
                query,
                slug,
                path,
                frontmatter: frontmatter || {},
              }),
              options?.abortSignal,
            );

            if (gen && typeof gen === "object") {
              collectedMetadata = { ...collectedMetadata, ...(gen as Record<string, unknown>) };
            }
          } catch (e) {
            throwIfAborted(options?.abortSignal);
            const normalizedError = ensureError(e);
            logger.warn("generateMetadata threw for MDX page", {
              error: normalizedError.message,
              slug,
              path,
            });
            throw normalizedError;
          }
        }

        // Get project's React for createElement to ensure element symbols match user components
        const React = await awaitAbortable(
          getProjectReact(options?.reactVersion, adapter, options?.reactPeers),
          options?.abortSignal,
        );
        const pageElement = React.createElement(
          MDXComp as BundledReact.ComponentType<{ components?: MDXComponents }>,
          { components: mergedComponents },
        ) as BundledReact.ReactElement;

        return { pageElement, pageBundle, collectedMetadata };
      };

      try {
        return await loadPageElement();
      } catch (error) {
        // A cancelled render fails with its abort reason: no cache recovery, no
        // retry, and no render error that hides the cancellation.
        throwIfAborted(options?.abortSignal);
        if (!getRuntimeModuleLoader(adapter) && isMdxEsmExportMismatchError(error)) {
          let recovered = false;

          try {
            recovered = await recoverStaleMdxEsmPreviewCaches({
              adapter,
              projectDir,
              projectId: options?.projectId,
              projectSlug: options?.projectSlug,
              contentSourceId: options?.contentSourceId,
              slug,
              pagePath: path,
              mode: options?.mode,
            });
          } catch (recoveryError) {
            throwIfAborted(options?.abortSignal);
            logger.warn("Failed to recover stale MDX ESM preview caches", {
              slug,
              path,
              error: getErrorMessage(recoveryError),
            });
          }

          if (recovered) {
            try {
              return await loadPageElement();
            } catch (retryError) {
              throwIfAborted(options?.abortSignal);
              throw RENDER_ERROR.create({
                detail: `Failed to import MDX page via ESM after cache refresh: ${
                  getErrorMessage(retryError)
                }`,
                context: { slug, error: retryError, recoveredFrom: error },
              });
            }
          }
        }

        throw RENDER_ERROR.create({
          detail: `Failed to import MDX page via ESM: ${getErrorMessage(error)}`,
          context: { slug, error },
        });
      }
    },
    { "rendering.slug": slug, "rendering.pagePath": pageInfo.entity.path },
  );
}
