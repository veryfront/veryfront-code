import * as pathHelper from "#veryfront/compat/path";
import { renderErrorForResponse } from "#veryfront/rendering/response-error.ts";
import {
  serverClientBoundaryCacheScope,
  serverClientBoundaryScope,
} from "#veryfront/rendering/rsc/server-jsx/config.ts";
import { isRSCEnabled } from "#veryfront/utils/feature-flags.ts";
import { getSSRReactRuntimeCacheScope } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import { prefetchReactServerRuntime } from "#veryfront/react/compat/ssr-adapter/server-loader.ts";
import { isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import {
  captureLocalReactPeers,
  type LocalReactPeerSnapshot,
} from "#veryfront/platform/compat/react-paths.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
/**
 * Render Pipeline
 *
 * Orchestrates the complete page rendering process through 10 stages:
 * 1. Page Resolution - 2. Layout/Provider Collection - 3. Speculative Cache Check (parallel)
 * 4. Route Params - 5. Two-Phase Data Fetching - 6. Await Cache Check
 * 7. Bundle Preparation - 8. Layout Application - 9. SSR Rendering - 10. Result Assembly
 *
 * Performance optimizations:
 * - Speculative cache check runs in parallel with data fetching
 * - Two-phase data fetching: load all modules first, then fetch all data in parallel
 * - Supports both /pages/ and /app/ router directories
 *
 * @module rendering/orchestrator/pipeline
 */

import { contentSourceDiagnostic } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import { rendererLogger as logger } from "#veryfront/utils";
import {
  isLongContent,
  runInBackground,
} from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import { assertInProject } from "../page-resolution/project-containment.ts";
import { isCanonicalNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import {
  checkIsolatedPage,
  failedPageCheck,
  type IsolatedPageCheckResult,
  pageLookupProblem,
} from "./isolated-page-check.ts";
import { noteIsolatedRenderReadiness } from "./isolated-render-readiness.ts";
import {
  findProjectPageFile,
  listProjectPageFiles,
  type ProjectPageFile,
} from "../page-resolution/project-page-files.ts";
import { warnAboutUnsupportedAuthoring } from "./unsupported-authoring.ts";
import { preparedSourceGeneration, unsupportedImportRefusal } from "../isolated-worker-render.ts";
import { getExtensionName } from "#veryfront/utils/path-utils.ts";
import { awaitAbortable, throwIfAborted } from "#veryfront/utils/abort.ts";
import {
  CLIENT_PAGE_CONTAINER,
  type DocumentState,
  findBuildChange,
  PAGE_CONTAINER,
} from "#veryfront/routing/page-data-address.ts";
import { hasImmutableReleaseHydrationRuntime } from "#veryfront/html/hydration-script-builder/prod-runtime-selection.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { type BuildVersion, createBuildVersion } from "#veryfront/utils/version.ts";
import { profilePhase, SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { FILE_NOT_FOUND, RENDER_ERROR, VeryfrontError } from "#veryfront/errors";
import { isMissingProjectSourceError } from "../ssr-outcome.ts";
import { buildQueryAwareCacheKey } from "#veryfront/cache/keys.ts";
import {
  buildDependencyPinnedRenderCacheKey,
  type RenderCacheKeyComposition,
} from "#veryfront/cache/keys/dependency-pinning.ts";
import {
  requestHasCacheSensitiveState,
  urlHasUnkeyedQueryParams,
} from "#veryfront/cache/request-cacheability.ts";
import {
  extractRelativePath as extractRelativePathShared,
  extractRouteParams as extractRouteParamsShared,
  extractRouterBasePath,
  type RouterDirectories,
} from "#veryfront/utils/route-path-utils.ts";
import {
  extractRenderedCssHash,
  hasRenderedReleaseAssetCss,
  serializeLayoutProps,
  serializeLayouts,
} from "./pipeline-helpers.ts";
import type { EntityInfo, LayoutItem, MdxBundle, PageBundle } from "#veryfront/types";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import type { CacheLookupResult } from "../cache/cache-coordinator.ts";
import type { PageRenderer } from "../page-renderer.ts";
import type { PageResolver } from "../page-resolution/index.ts";
import type { LayoutOrchestrator } from "./layout.ts";
import type { SSROrchestrator } from "./ssr-orchestrator.ts";
import type { PageDataResponse, RenderOptions, RenderResult } from "./types.ts";
import { DataFetcher, type FetchDataOptions } from "#veryfront/data/index.ts";
import { selectDataFunctionFor, selectsServerData } from "#veryfront/data/data-fetcher.ts";
import {
  isDataIsolationEnabled,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { environmentCacheSuffix } from "../environment-cache-suffix.ts";
import {
  type RenderTrial,
  startRenderTrial,
  type TrialRenderOptions,
} from "../project-render-trial.ts";
import { getProjectRenderStage } from "../project-render-stage.ts";
import { type GiveWay, runInSpareTime, type WhileWaiting } from "../spare-build.ts";
import {
  prepareDataModule,
  type PreparedDataModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import {
  assertOwnProcess,
  isEnforced,
  projectExecutionUnavailableDetail,
  rendersOnlyInWorker,
} from "../ssr-isolation-gate.ts";
import { findAppRouterComponents } from "./isolated-app-router.ts";
import {
  assertIsolatedRenderSupported,
  buildForLaterVisits,
  isPageWorkerStarted,
  renderPageInProjectWorker,
} from "./isolated-page-render.ts";
import type {
  DataContext,
  DataResponseMetadata,
  PageWithData,
  ResponseCookie,
} from "#veryfront/data/types.ts";
import {
  attachDataResponseMetadata,
  mergeDataResponseMetadata,
  unwrapDataResponseMetadataError,
  wrapDataResponseMetadataError,
} from "#veryfront/data/response-metadata.ts";
import { clearSSRModuleCacheForProject } from "#veryfront/modules/react-loader/index.ts";
import { setupSSRGlobals } from "../ssr-globals.ts";
import { resolveAppComponentPath } from "../layouts/utils/app-resolver.ts";
import { isLayoutDocumentsEnabled } from "../layout-documents-setting.ts";
import { destinationNeedsDocument } from "./layout-navigation.ts";
import {
  type ProgressTimeoutControl,
  TimeoutError,
  withDeadlineSignal,
  withProgressTimeoutThrow,
  withTimeoutThrow,
} from "../utils/stream-utils.ts";
import { extractCandidates, generateTailwindCSS } from "#veryfront/html/styles-builder/index.ts";
import {
  buildReleaseAssetModules,
  isFileListPartial,
} from "#veryfront/release-assets/client-module-map.ts";
import {
  getCSSByHashAsync,
  regenerateCSSByHash,
} from "#veryfront/html/styles-builder/tailwind-compiler.ts";
import { createEsmCache, createModuleCache, loadModule } from "./module-loader/index.ts";
import { isBuildFailure, isTenantBuildFailure } from "./module-loader/build-failure.ts";
import type { ModuleLoaderConfig } from "./module-loader/index.ts";
import {
  getCSSImportReferences,
  runWithCSSCollector,
} from "#veryfront/modules/react-loader/css-import-collector.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import { assembleRenderResult } from "./render-result-assembly.ts";
import { QueryReads } from "../query-reads.ts";
import { UnfinishedBuilds } from "../unfinished-builds.ts";
import { isContentModulePath } from "#veryfront/routing/api/module-loader/isolated-page-entry.ts";
import {
  isMdxEsmExportMismatchError,
  prepareMDXPageBundles,
  recoverStaleMdxEsmPreviewCaches,
} from "../page-rendering.ts";
import {
  createDependencyPinningSource,
  resolveDependencyPinningSnapshot,
  resolveProjectReactVersion,
  withDependencyPinningSourceBoundaryMode,
} from "#veryfront/transforms/esm/package-registry.ts";
import {
  type ClientPageIslandPlan,
  hasUseClientDirective,
  isClientLayout,
  planClientPageIsland,
  startsAsAppRouterPage,
} from "#veryfront/rendering/rsc/page-island.ts";
import { mayHaveWrapper } from "../layouts/utils/discovery.ts";
import {
  getBrowserModules,
  isRouteModule,
} from "#veryfront/modules/server/project-browser-modules.ts";
import {
  getReadyManifestForBrowserModuleAdmission,
  getReadyManifestForRender,
} from "#veryfront/release-assets/manifest-cache.ts";
import { determineClientModuleStrategy } from "#veryfront/rendering/rsc/client-module-strategy.ts";

// Extracted modules
import { EMPTY_LAYOUT_RESULT, isDotPath } from "./path-helpers.ts";
import {
  cachePageCss,
  CSS_SSR_TIMEOUT_MS,
  getCachedPageCss,
  getPageCssCacheKey,
} from "./css-cache.ts";
import {
  collectModulesToLoad,
  DATA_FETCH_TIMEOUT_MS,
  hasDataFetchingFunction,
  type LoadedModule,
  MODULE_LOAD_HARD_TIMEOUT_MS,
  MODULE_LOAD_TIMEOUT_MS,
  moduleLoadLabel,
  type ModuleToLoad,
  SSR_RENDER_TIMEOUT_MS,
} from "./module-collection.ts";

const renderPageLog = logger.component("render-page");
const renderPipelineLog = logger.component("render-pipeline");
const resolvePageDataLog = logger.component("resolve-page-data");
// Re-export test helper for backward compatibility
export { __injectCssCacheForTests } from "./css-cache.ts";

/**
 * Minimal cache interface used by RenderPipeline.
 * Decoupled from the concrete CacheCoordinator class so that Renderer
 * can supply a context-aware adapter without an unsafe `as any` cast.
 */
export interface PipelineCacheCoordinator {
  checkCache(slug: string, cacheKey?: string, nonce?: string): Promise<CacheLookupResult>;
  persistResult(
    result: RenderResult,
    slug: string,
    cacheKey?: string,
    nonce?: string,
  ): Promise<void>;
}

export interface RenderPipelineConfig {
  pageResolver: PageResolver;
  cacheCoordinator: PipelineCacheCoordinator;
  pageRenderer: PageRenderer;
  layoutOrchestrator: LayoutOrchestrator;
  ssrOrchestrator: SSROrchestrator;
  adapter: RuntimeAdapter;
  mode: "development" | "production";
  projectDir: string;
  /** Whether browser module URLs may use the local filesystem endpoint. */
  isLocalProject: boolean;
  /** Narrow host-owned capability for project-code execution. */
  allowHostProjectCodeExecution?: boolean;
  /** Stable project identity used to isolate transformed module caches. */
  projectId?: string;
  /** Release or preview source used to isolate transformed module caches. */
  contentSourceId?: string;
  /** Project configuration used to resolve the matching React runtime. */
  config?: VeryfrontConfig;
  /** Configured App and Pages Router roots. */
  directories?: RouterDirectories;
  /** Query parameter handling for cache keys (from config.cache.queryParams) */
  queryParamOptions?: import("#veryfront/cache/keys.ts").QueryParamCacheOptions;
  /** Prefixes applied after the pipeline returns a render cache override. */
  renderCacheKeyComposition?: Omit<RenderCacheKeyComposition, "colorScheme">;
}

interface DataResolutionResult {
  params: Record<string, string | string[]>;
  pageProps: Record<string, unknown>;
  layoutProps: Map<string, Record<string, unknown>>;
  headers?: Record<string, string>;
  cookies?: ResponseCookie[];
  /** Some page or layout data came from `getServerData`. */
  serverData?: boolean;
}

interface MdxMetadataResult {
  frontmatter: Record<string, unknown>;
  headings: Array<{ id: string; text: string; level: number }>;
}

interface PageCssResult {
  css: string | undefined;
  cssAction: PageDataResponse["cssAction"] | undefined;
  cssError: string | undefined;
  /** False when the styles, or their absence, may depend on what the page read. */
  ignoresLeftOutParams: boolean;
}

interface FetchedDataResult {
  type: "page" | "layout";
  id: string;
  result: Awaited<ReturnType<RenderPipeline["dataFetcher"]["fetchData"]>> | null;
  error: Error | null;
  /** The result came from `getServerData`. */
  serverData?: boolean;
}

interface DataWorkerIdentity {
  readonly isLocalProject: boolean;
  readonly allowHostProjectCodeExecution: boolean;
  readonly workerScope?: string;
  readonly sourceGeneration?: string;
}

const PRE_RESOLVED_DATA = Symbol("veryfront.preResolvedData");

/** Page checks have turns of their own, so they take none from the project's visitors. */
const PAGE_CHECK_LOOKUPS = "page-check";

/** Bound on prepared page/layout module sources kept per pipeline. */
const MAX_PREPARED_DATA_MODULES = 256;

/**
 * Whether page and layout data functions must run in the project worker.
 *
 * Isolated SSR implies isolated data: fetching data on the host would import
 * the very module SSR isolation keeps out of the host realm.
 */
function isIsolatedDataPath(options: RenderOptions | undefined): boolean {
  return isDataIsolationEnabled() || rendersOnlyInWorker(options);
}

type InternalRenderOptions = RenderOptions & {
  [PRE_RESOLVED_DATA]?: DataResolutionResult;
};

function stripInternalRenderOptions(options: InternalRenderOptions): RenderOptions {
  const { [PRE_RESOLVED_DATA]: _preResolvedData, ...publicOptions } = options;
  return publicOptions;
}

function throwRenderAttemptError(
  error: unknown,
  sourceFile: string,
  responseHeaders: Record<string, string> | undefined,
  responseCookies: ResponseCookie[] | undefined,
): never {
  if (error instanceof Error) {
    const classifiedError = unwrapDataResponseMetadataError(error);
    const sourceError = classifiedError instanceof Error ? classifiedError : error;
    (sourceError as Error & { sourceFile?: string }).sourceFile = sourceFile;
  }
  if (responseHeaders || responseCookies) {
    throw wrapDataResponseMetadataError(
      error,
      mergeDataResponseMetadata([
        {
          ...(responseHeaders ? { headers: responseHeaders } : {}),
          ...(responseCookies ? { cookies: responseCookies } : {}),
        },
      ]),
    );
  }
  throw error;
}

/** `{ serverData: true }` when any data result came from `getServerData`. */
function serverDataFlag(results: readonly FetchedDataResult[]): { serverData?: true } {
  return results.some((result) => result.serverData === true) ? { serverData: true } : {};
}

interface PreloadedPageModules {
  loadedPage?: Awaited<ReturnType<PageRenderer["preloadComponentPage"]>>;
  frameworkProviders?: Awaited<ReturnType<LayoutOrchestrator["preloadFrameworkProviders"]>>;
}

function mergeRenderDataOptions(
  renderInputOptions: RenderOptions,
  dataFetchingProps: Record<string, unknown> | undefined,
  resolvedParams: Record<string, string | string[]>,
): RenderOptions {
  const hasResolvedParams = Object.keys(resolvedParams).length > 0;
  return (dataFetchingProps || hasResolvedParams)
    ? {
      ...renderInputOptions,
      ...(hasResolvedParams ? { params: resolvedParams } : {}),
      ...(dataFetchingProps
        ? { props: { ...renderInputOptions?.props, ...dataFetchingProps } }
        : {}),
    }
    : renderInputOptions;
}

function mergeScriptRenderResponse(
  pageBundleResult: Awaited<ReturnType<PageRenderer["preparePageBundles"]>>,
  responseHeaders: Record<string, string> | undefined,
  responseCookies: ResponseCookie[] | undefined,
  serverData: boolean,
): RenderResult {
  const scriptResponseMetadata = mergeDataResponseMetadata([
    {
      ...(pageBundleResult.scriptResult!.headers
        ? { headers: pageBundleResult.scriptResult!.headers }
        : {}),
      ...(pageBundleResult.scriptResult!.cookies
        ? { cookies: pageBundleResult.scriptResult!.cookies }
        : {}),
    },
    {
      ...(responseHeaders ? { headers: responseHeaders } : {}),
      ...(responseCookies ? { cookies: responseCookies } : {}),
    },
  ]);
  return {
    ...pageBundleResult.scriptResult!,
    ...scriptResponseMetadata,
    ...(serverData ? { serverData: true } : {}),
  };
}

type CriticalModuleFailure = {
  path: string;
  error: string;
  buildFailure: boolean;
  tenantBuildFailure: boolean;
  missingSource: boolean;
};

function throwCriticalModuleFailures(
  criticalFailures: CriticalModuleFailure[],
  loaded: LoadedModule[],
  modules: ModuleToLoad[],
): void {
  if (criticalFailures.length > 0) {
    const failedDetails = criticalFailures
      .map((f) => `${f.path}: ${f.error}`)
      .join("\n");
    // A page module the adapter could not retrieve is the same condition the
    // layout path already answers 404 for, so it is re-raised with the same
    // identity the adapter used. Wrapping it in a `render-error` would answer
    // 500 for a deleted project on the page path while answering 404 on the
    // layout path.
    //
    // `every`, matching `tenantBuildFailure` below: one module that loaded and
    // threw, or an infrastructure `file-not-found` such as http-cache's write
    // verification, must not be reported as an absent release.
    const missingSource = criticalFailures.every((f) => f.missingSource);
    const failure = (missingSource ? FILE_NOT_FOUND : RENDER_ERROR).create({
      detail: `Critical page module(s) failed to load:\n${failedDetails}`,
      context: {
        criticalFailures,
        // A module that never compiled is a developer-facing build failure;
        // one that compiled and threw at module scope is an application
        // error the project's own error page should present.
        buildFailure: criticalFailures.some((f) => f.buildFailure),
        // Only explicit compiler/source classifications may affect
        // observability severity. Infrastructure can fail in the same phase.
        //
        // `every` rather than `some`: today `criticalFailures` holds at most
        // one entry (collectModulesToLoad pushes exactly one `type: "page"`,
        // and only pages reach here), so the two are equivalent. If that ever
        // changes, one tenant mistake must not downgrade a framework fault
        // that failed alongside it. The array is non-empty inside this branch,
        // so `every` cannot vacuously return true.
        tenantBuildFailure: criticalFailures.every((f) => f.tenantBuildFailure),
        loadedCount: loaded.length,
        totalModules: modules.length,
      },
    });

    // Carry the adapter's own marker across the re-raise so that one notion of
    // "absent project source" holds on both sides of this boundary, rather
    // than the slug alone standing in for it here.
    throw missingSource ? Object.assign(failure, { code: "ENOENT" }) : failure;
  }
}

/** The build of a data module that its visits share. */
interface DataModuleBuild {
  readonly module: Promise<PreparedDataModule>;
  /** Until it is done. A visit that waited for it keeps this. */
  unfinished?: UnfinishedBuilds;
}

/** Whether visits need the builds of the release check, as they take only finished ones or must wait. */
function keepsPageBuilds({ projectId, environment }: RenderOptions): boolean {
  const stage = getProjectRenderStage(
    projectId,
    environment === "preview" ? "preview" : "production",
  );
  return stage === "trial" || stage === "enforced";
}

function throwFetchedDataError(error: Error, responseMetadata: DataResponseMetadata): never {
  if (responseMetadata.headers || responseMetadata.cookies) {
    throw wrapDataResponseMetadataError(error, responseMetadata);
  }
  throw error;
}

function buildClientPageIslandOptions(pageIslandPlan: ClientPageIslandPlan | null) {
  return pageIslandPlan
    ? {
      clientLayoutPaths: pageIslandPlan.clientLayouts.map((layout) => layout.path),
      hasServerLayouts: pageIslandPlan.serverLayouts.length > 0,
    }
    : undefined;
}

function buildHydrationRenderOptions(
  mergedOptions: RenderOptions,
  layoutDataMap: Map<string, Record<string, unknown>>,
  serializedLayoutProps: ReturnType<typeof serializeLayoutProps>,
  clientPageIsland: ReturnType<typeof buildClientPageIslandOptions>,
): RenderOptions {
  const hydrationOptions = layoutDataMap.size > 0
    ? { ...mergedOptions, layoutProps: serializedLayoutProps }
    : mergedOptions;
  return clientPageIsland ? { ...hydrationOptions, clientPageIsland } : hydrationOptions;
}

export class RenderPipeline {
  private readonly config: RenderPipelineConfig;
  private readonly dataFetcher: DataFetcher;
  private readonly moduleLoaderConfig: ModuleLoaderConfig;
  /** Prepared (built, never host-evaluated) data module sources. */
  private readonly preparedDataModules = new Map<string, DataModuleBuild>();

  constructor(config: RenderPipelineConfig) {
    this.config = config;
    this.dataFetcher = new DataFetcher(config.adapter);
    this.moduleLoaderConfig = {
      projectDir: config.projectDir,
      projectId: config.projectId ?? config.projectDir,
      contentSourceId: config.contentSourceId,
      adapter: config.adapter,
      mode: config.mode,
      moduleCache: createModuleCache(),
      esmCache: createEsmCache(),
    };
  }

  private getDependencyPinningSource() {
    return createDependencyPinningSource({
      projectDir: this.config.projectDir,
      adapter: this.config.adapter,
      isLocalProject: this.config.isLocalProject,
      projectId: this.config.projectId,
      contentSourceId: this.config.contentSourceId,
      config: this.config.config,
    });
  }

  private getReactVersion(
    dependencyPinningCacheKey?: string,
    dependencyPinningDependencies?: Readonly<Record<string, string>>,
    dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration,
    reactPeers?: LocalReactPeerSnapshot,
  ): Promise<string> {
    if (
      dependencyPinningDependencies !== undefined ||
      dependencyPinningCacheKey?.startsWith("on:")
    ) {
      return resolveProjectReactVersion({
        adapter: this.config.adapter,
        projectDir: this.config.projectDir,
        config: this.config.config,
        dependencyPinningCacheKey,
        dependencyPinningDependencies,
        dependencyPinningConfiguredVersions,
        reactPeers,
      });
    }

    return resolveProjectReactVersion({
      adapter: this.config.adapter,
      projectDir: this.config.projectDir,
      config: this.config.config,
      reactPeers,
    });
  }

  /** Download the React server runtime while the page's modules load. */
  private prefetchReactRuntime(options: RenderOptions): void {
    this.getReactVersion(
      options.dependencyPinningCacheKey,
      options.dependencyPinningDependencies,
      options.dependencyPinningConfiguredVersions,
      options.reactPeers,
    ).then(
      (version) => prefetchReactServerRuntime(version, this.config.adapter, options.reactPeers),
      () => {},
    );
  }

  private async usesServerClientBoundaries(
    pageInfo: EntityInfo,
    nestedLayouts: LayoutItem[],
  ): Promise<boolean> {
    const serverPage = isRSCEnabled(this.config.config) &&
      startsAsAppRouterPage(
        pageInfo.entity.path,
        this.config.projectDir,
        this.config.directories?.app ?? this.config.config?.directories?.app ?? "app",
        pageInfo.resolvedRouter,
      ) && !hasUseClientDirective(pageInfo.entity.content ?? "", pageInfo.entity.path);
    const fs = this.config.adapter.fs;
    if (!serverPage || !fs) return false;
    // Preserve the existing document hydration path for client layouts. Their
    // context and server children cannot be reproduced by independent roots.
    for (const layout of nestedLayouts) {
      const path = layout.componentPath ?? layout.path;
      if (path && await isClientLayout({ kind: layout.kind, path }, fs)) return false;
    }
    return true;
  }

  private withBoundaryMode(options: RenderOptions, enabled: boolean): RenderOptions {
    if (!isRSCEnabled(this.config.config)) return options;
    return {
      ...options,
      dependencyPinningSource: withDependencyPinningSourceBoundaryMode(
        options.dependencyPinningSource,
        this.config.projectDir,
        enabled,
      ),
    };
  }

  private planClientPageIsland(
    pageInfo: EntityInfo,
    nestedLayouts: LayoutItem[],
    options?: RenderOptions,
  ): Promise<ClientPageIslandPlan | null> {
    const layouts = nestedLayouts
      .map((layout) => ({
        kind: layout.kind,
        path: layout.componentPath ?? layout.path ?? "",
      }))
      .filter((layout) => Boolean(layout.path));

    return planClientPageIsland({
      resolvedRouter: pageInfo.resolvedRouter,
      pageSource: pageInfo.entity.content ?? "",
      pagePath: pageInfo.entity.path,
      projectDir: this.config.projectDir,
      appDir: this.config.directories?.app ?? this.config.config?.directories?.app ?? "app",
      layouts,
      fs: this.config.adapter.fs,
      strategy: determineClientModuleStrategy({
        isLocalProject: this.config.isLocalProject,
        environment: options?.environment,
      }),
      isWrapped: async () =>
        nestedLayouts.length > 0 || Boolean(this.config.config?.app) ||
        await mayHaveWrapper(pageInfo.entity.path, this.config.projectDir, this.config.adapter),
      appComponent: () => this.resolveAppPath(),
      loadableInBrowser: (paths) => this.findBrowserFiles(paths, options),
    });
  }

  /**
   * The files among `paths` that the browser can load, as the module server decides it: a
   * published site loads the files that its release lists, a preview those that pages use.
   * When the list cannot be read, none of them is loadable, so the page keeps what the server
   * sent.
   */
  private async findBrowserFiles(
    paths: readonly string[],
    options?: RenderOptions,
  ): Promise<ReadonlySet<string>> {
    if (this.config.isLocalProject) return new Set(paths);
    const { adapter, projectDir } = this.config;
    const projectId = options?.projectId ?? this.config.projectId;
    if (!projectId) return new Set();
    const isPublished = options?.environment !== "preview";
    const releaseId = options?.releaseId ??
      (options?.contentSourceId?.startsWith("release-")
        ? options.contentSourceId.slice("release-".length)
        : undefined);
    if (isPublished && !releaseId) return new Set();
    const [modules, manifest] = await Promise.all([
      getBrowserModules({
        adapter,
        projectDir,
        projectId,
        releaseId: isPublished ? releaseId : null,
        config: this.config.config,
      }).catch(() => null),
      isPublished ? getReadyManifestForBrowserModuleAdmission(releaseId) : Promise.resolve(null),
    ]);
    if (!modules?.complete || modules.provisional) return new Set();
    if (isPublished && !manifest) return new Set();
    return new Set(paths.filter((path) => {
      const file = extractRelativePathShared(path, projectDir);
      return (!manifest || Object.hasOwn(manifest.modules, file)) &&
        (modules.paths.has(file) || (manifest !== null && isRouteModule(manifest, file)));
    }));
  }

  /** Warn, without waiting, about page and layout code that has no effect. */
  private checkAuthoring(
    pageInfo: EntityInfo,
    nestedLayouts: LayoutItem[],
    clientBoundaries: boolean,
    pageIslandPlan: ClientPageIslandPlan | null,
    options: RenderOptions | undefined,
  ): void {
    const serverPaths = new Set(pageIslandPlan?.serverLayouts.map((layout) => layout.path));
    const layouts = nestedLayouts.map((layout) => {
      const path = layout.componentPath ?? layout.path ?? "";
      return { path, staysOnServer: clientBoundaries || serverPaths.has(path) };
    });
    void warnAboutUnsupportedAuthoring({
      projectId: options?.projectId ?? this.config.projectId ?? this.config.projectDir,
      releaseId: options?.releaseId,
      projectDir: this.config.projectDir,
      fs: this.config.adapter.fs,
      isLocalProject: this.config.isLocalProject,
      serverComponents: isRSCEnabled(this.config.config),
      appDir: this.config.directories?.app ?? this.config.config?.directories?.app ?? "app",
      files: [{
        path: pageInfo.entity.path,
        source: pageInfo.entity.content,
        isPage: true,
      }, ...layouts],
    });
  }

  /**
   * Build an immutable loader configuration for one render request. A pipeline can
   * serve concurrent requests, so request identity must not be written into shared
   * mutable state while module transforms are in flight.
   */
  private async resolveModuleLoaderConfig(
    options?: Pick<
      RenderOptions,
      | "projectId"
      | "contentSourceId"
      | "url"
      | "dependencyPinningCacheKey"
      | "dependencyPinningDependencies"
      | "dependencyPinningConfiguredVersions"
      | "dependencyPinningSource"
      | "reactPeers"
    >,
  ): Promise<ModuleLoaderConfig> {
    const dependencyPinningSource = options?.dependencyPinningSource ??
      this.getDependencyPinningSource();
    const dependencySnapshot = await resolveDependencyPinningSnapshot(
      dependencyPinningSource,
      options?.dependencyPinningCacheKey,
      options?.dependencyPinningDependencies,
      options?.dependencyPinningConfiguredVersions,
    );
    const reactVersion = await this.getReactVersion(
      dependencySnapshot.cacheKey,
      dependencySnapshot.dependencies,
      dependencySnapshot.configuredVersions,
      options?.reactPeers,
    );
    return {
      ...this.moduleLoaderConfig,
      reactPeers: options?.reactPeers,
      projectId: options?.projectId ?? this.config.projectId ?? this.config.projectDir,
      contentSourceId: options?.contentSourceId ?? this.config.contentSourceId,
      reactVersion,
      moduleServerOrigin: dependencySnapshot.cacheKey.startsWith("on:")
        ? options?.url?.origin
        : undefined,
      serverExternalPackages: this.config.config?.build?.serverExternalPackages,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource,
    };
  }

  /**
   * Clear the module cache to force re-transformation on next render.
   * Called by poke/invalidation handlers to ensure fresh modules are loaded.
   */
  clearModuleCache(): void {
    this.moduleLoaderConfig.moduleCache.clear();
    this.moduleLoaderConfig.esmCache.clear();
    this.preparedDataModules.clear();
  }

  /**
   * Build a page or layout module for its project worker without evaluating
   * it here. Production builds are reused until the module cache is cleared,
   * exactly like host-loaded modules; development rebuilds every request so
   * an edit is never served stale.
   */
  private prepareDataModule(
    modulePath: string,
    options: RenderOptions | undefined,
  ): DataModuleBuild {
    // The page renders in the worker with these versions, so its data does too.
    const dependencies = rendersOnlyInWorker(options)
      ? options?.dependencyPinningDependencies
      : undefined;
    const prepare = (): DataModuleBuild => {
      const unfinished = new UnfinishedBuilds();
      const module = prepareDataModule({
        projectDir: this.config.projectDir,
        modulePath,
        adapter: this.config.adapter,
        config: this.config.config,
        dependencies,
        onUnfinished: isEnforced(options) ? unfinished.note : undefined,
      }).catch((error: unknown) => {
        throw unsupportedImportRefusal(error) ?? error;
      });
      const build: DataModuleBuild = { module, unfinished };
      module.then(() => {
        unfinished.finish();
        build.unfinished = undefined;
      }, () => {});
      return build;
    };
    if (this.config.mode === "development") return prepare();

    const key = JSON.stringify([
      options?.projectId ?? this.config.projectId ?? null,
      options?.contentSourceId ?? this.config.contentSourceId ?? null,
      options?.releaseId ?? null,
      modulePath,
      dependencies ? Object.entries(dependencies).sort(([a], [b]) => a < b ? -1 : 1) : null,
    ]);
    const cached = this.preparedDataModules.get(key);
    if (cached) return cached;
    if (this.preparedDataModules.size >= MAX_PREPARED_DATA_MODULES) {
      const oldest = this.preparedDataModules.keys().next().value;
      if (oldest !== undefined) this.preparedDataModules.delete(oldest);
    }
    const pending = prepare();
    this.preparedDataModules.set(key, pending);
    pending.module.catch(() => {
      if (this.preparedDataModules.get(key) === pending) this.preparedDataModules.delete(key);
    });
    return pending;
  }

  private loadModule(
    filePath: string,
    moduleLoaderConfig: ModuleLoaderConfig,
  ): Promise<Record<string, unknown>> {
    return loadModule(filePath, moduleLoaderConfig);
  }

  private async resolveCssFromRenderedHtml(
    html: string,
    projectSlug: string | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const cssHash = extractRenderedCssHash(html);
    if (!cssHash) return undefined;

    const cachedCss = await awaitAbortable(getCSSByHashAsync(cssHash), signal);
    if (cachedCss) return cachedCss;

    return await regenerateCSSByHash(cssHash, projectSlug);
  }

  /**
   * Load modules in parallel and return only successfully loaded ones.
   *
   * IMPORTANT: Page modules are considered critical - if a page module fails to load,
   * we throw an error instead of silently continuing with missing props. This prevents
   * users from seeing broken pages with no indication of the problem.
   *
   * A layout module that fails to load does not stop this phase: the page
   * continues without that layout's data, and the apply phase loads the layout
   * again. That second attempt is what decides the render, so a failure here is
   * only provisional - unless the project's source is gone, in which case the
   * reload fails identically and the render is already over.
   */
  private async loadModulesInParallel(
    modules: ModuleToLoad[],
    options?: Pick<
      RenderOptions,
      | "projectId"
      | "contentSourceId"
      | "url"
      | "dependencyPinningCacheKey"
      | "dependencyPinningDependencies"
      | "dependencyPinningConfiguredVersions"
      | "dependencyPinningSource"
    >,
    timeoutControl?: ProgressTimeoutControl,
  ): Promise<LoadedModule[]> {
    const moduleLoaderConfig = await this.resolveModuleLoaderConfig(options);
    if (timeoutControl) {
      const completedMilestones = new Set<string>();
      moduleLoaderConfig.signal = timeoutControl.signal;
      moduleLoaderConfig.onProgress = ({ phase, filePath }) => {
        const milestone = `${phase}:${filePath ?? ""}`;
        if (completedMilestones.has(milestone)) return;
        completedMilestones.add(milestone);
        const fileName = filePath?.split("/").pop();
        timeoutControl.mark(fileName ? `${phase}:${fileName}` : phase);
      };
    }
    const results = await Promise.all(
      modules.map(async (m) => {
        try {
          const mod = await this.loadModule(m.path, moduleLoaderConfig);
          return { ...m, mod, error: null as Error | null };
        } catch (error) {
          return { ...m, mod: null, error: error as Error };
        }
      }),
    );

    const loaded: LoadedModule[] = [];
    const criticalFailures: CriticalModuleFailure[] = [];

    for (const result of results) {
      if (result.mod && !result.error) {
        loaded.push({ type: result.type, id: result.id, path: result.path, mod: result.mod });
        continue;
      }

      if (!result.error) continue;

      const errorMessage = result.error.message;

      if (result.type === "page") {
        criticalFailures.push({
          path: result.path,
          error: errorMessage,
          buildFailure: isBuildFailure(result.error),
          tenantBuildFailure: isTenantBuildFailure(result.error),
          missingSource: isMissingProjectSourceError(result.error),
        });
        renderPageLog.error("Critical page module failed to load", {
          path: result.path,
          error: errorMessage,
        });
        continue;
      }

      if (isMissingProjectSourceError(result.error)) {
        // The apply phase reloads this layout from the same unreachable source,
        // so the render is already lost. Logging it as a recoverable warning
        // misleads anyone triaging by severity.
        renderPageLog.error("Layout module source is unavailable; render will fail", {
          path: result.path,
          error: errorMessage,
        });
        continue;
      }

      renderPageLog.warn("Layout module failed to load; apply phase will retry it", {
        path: result.path,
        error: errorMessage,
      });
    }

    throwCriticalModuleFailures(criticalFailures, loaded, modules);

    return loaded;
  }

  /**
   * Resolve page + layout data props from module data-fetching hooks.
   * Shared by both renderPage() and resolvePageData() to keep behavior aligned.
   */
  private async resolveDataFetching(
    slug: string,
    pagePath: string,
    nestedLayouts: LayoutItem[],
    options?: RenderOptions,
    resolvedRouter?: RouterDirectories["router"],
  ): Promise<DataResolutionResult> {
    const directories = resolvedRouter
      ? { ...this.config.directories, router: resolvedRouter }
      : this.config.directories;
    let params: Record<string, string | string[]> = options?.params ? { ...options.params } : {};
    const pageProps: Record<string, unknown> = {};
    const layoutProps = new Map<string, Record<string, unknown>>();

    if (!options?.url || (!options.staticDataOnly && !options.request)) {
      return { params, pageProps, layoutProps };
    }

    if (Object.keys(params).length === 0) {
      renderPageLog.debug("Extracting route params", {
        slug,
        pagePath,
      });

      const extracted = extractRouteParamsShared(
        pagePath,
        slug,
        directories,
        this.config.projectDir,
      );
      if (extracted.matched) {
        params = extracted.params;
        renderPageLog.debug("Extracted route params", { slug, params });
      }
    }

    // Deployed pages still read `applicationIdentity`, the name used before 0.1.1296.
    const dataContext: DataContext & { applicationIdentity: DataContext["identity"] } = {
      signal: options.abortSignal ?? options.request?.signal,
      params,
      query: options.staticDataOnly ? new URLSearchParams() : options.url.searchParams,
      request: options.request ?? new Request(options.url, { method: "GET" }),
      url: options.url,
      identity: options.applicationIdentity ?? null,
      applicationIdentity: options.applicationIdentity ?? null,
    };

    const modulesToLoad = this.collectDataModules(pagePath, nestedLayouts, directories);

    if (modulesToLoad.length === 0) {
      return { params, pageProps, layoutProps };
    }

    if (isIsolatedDataPath(options)) {
      const dataResults = await this.fetchIsolatedModuleData(
        modulesToLoad,
        dataContext,
        options,
      );
      if (dataResults.length > 0) options.queryReads?.markDependent();
      // A failed function doesn't say which kind it was.
      if (dataResults.some(({ serverData, error }) => serverData || error)) {
        options.queryReads?.markServerData();
      }
      const responseMetadata = this.applyFetchedDataResults(
        slug,
        dataResults,
        pageProps,
        layoutProps,
      );
      return {
        params,
        pageProps,
        layoutProps,
        ...responseMetadata,
        ...serverDataFlag(dataResults),
      };
    }

    const loadedModules = await profilePhase(
      "render.load_modules",
      () =>
        withSpan(
          SpanNames.RENDER_LOAD_MODULES,
          () =>
            withProgressTimeoutThrow(
              (control) => this.loadModulesInParallel(modulesToLoad, options, control),
              {
                idleTimeoutMs: MODULE_LOAD_TIMEOUT_MS,
                hardTimeoutMs: options.abortSignal ? undefined : MODULE_LOAD_HARD_TIMEOUT_MS,
                label: moduleLoadLabel(slug, options.url?.pathname ?? ""),
                signal: options.abortSignal,
              },
            ),
          { "render.module_count": modulesToLoad.length },
        ),
    );

    const dataJobs = loadedModules.filter((m) =>
      options?.staticDataOnly
        ? typeof (m.mod as PageWithData).getStaticData === "function"
        : hasDataFetchingFunction(m.mod)
    );
    if (dataJobs.length === 0) {
      return { params, pageProps, layoutProps };
    }
    // A data function gets the whole address.
    options.queryReads?.markDependent();
    if (
      !options.staticDataOnly &&
      dataJobs.some(({ mod }) => selectsServerData(mod as PageWithData, this.config.mode))
    ) options.queryReads?.markServerData();

    const dataWorkerIdentity = await awaitAbortable(
      this.resolveDataWorkerIdentity(options),
      dataContext.signal,
    );

    const dataResults = await profilePhase(
      "render.fetch_data",
      () =>
        withSpan(
          SpanNames.RENDER_FETCH_DATA,
          () =>
            withDeadlineSignal(
              (signal) =>
                this.fetchHostModuleData(
                  dataJobs,
                  dataContext,
                  signal,
                  dataWorkerIdentity,
                  options.repeatsFailure,
                ),
              DATA_FETCH_TIMEOUT_MS,
              `Data fetch for ${slug}`,
              dataContext.signal,
            ),
          { "render.data_job_count": dataJobs.length },
        ),
    );

    const responseMetadata = this.applyFetchedDataResults(
      slug,
      dataResults,
      pageProps,
      layoutProps,
    );

    return { params, pageProps, layoutProps, ...responseMetadata, ...serverDataFlag(dataResults) };
  }

  /**
   * Run every page and layout data function in the project worker.
   *
   * Nothing is imported on the host: each module is built, sent to the
   * worker, and the worker reports which data function (if any) it ran. The
   * modules run one after another because a project worker serves one request
   * at a time, and they share one `DATA_FETCH_TIMEOUT_MS` budget, the same
   * deadline the host path applies, enforced by terminating the worker.
   */
  /**
   * Run each loaded module's data function on the host under `signal`, the
   * signal the render owns. A module that throws keeps its error for
   * {@link applyFetchedDataResults} to decide the render.
   */
  private fetchHostModuleData(
    dataJobs: LoadedModule[],
    dataContext: DataContext,
    signal: AbortSignal,
    identity: DataWorkerIdentity,
    repeatsFailure: boolean | undefined,
  ): Promise<FetchedDataResult[]> {
    return Promise.all(dataJobs.map(async (job) => {
      try {
        const jobPath = (job as LoadedModule & { path?: string }).path;
        const fetchOptions: FetchDataOptions = {
          modulePath: jobPath,
          projectDir: this.config.projectDir,
          repeatsFailure,
          ...identity,
        };
        const result = await this.dataFetcher.fetchData(
          job.mod as PageWithData,
          { ...dataContext, signal },
          this.config.mode,
          fetchOptions,
        );
        return {
          ...job,
          result,
          error: null as Error | null,
          serverData: selectsServerData(job.mod as PageWithData, this.config.mode),
        };
      } catch (error) {
        return { ...job, result: null, error: error as Error };
      }
    }));
  }

  private async fetchIsolatedModuleData(
    modulesToLoad: ReadonlyArray<{ type: "page" | "layout"; id: string; path: string }>,
    dataContext: DataContext,
    options: RenderOptions,
  ): Promise<FetchedDataResult[]> {
    const identity = await awaitAbortable(
      this.resolveIsolatedDataWorkerIdentity(options),
      dataContext.signal,
    );
    const select = selectDataFunctionFor(this.config.mode, options.staticDataOnly === true);
    const deadline = performance.now() + DATA_FETCH_TIMEOUT_MS;

    return await profilePhase(
      "render.fetch_data",
      () =>
        withSpan(
          SpanNames.RENDER_FETCH_DATA,
          async () => {
            const results: FetchedDataResult[] = [];
            // What this visit waited for, the latest first. Its modules share one budget.
            const waitedFor: UnfinishedBuilds[] = [];
            for (const job of modulesToLoad) {
              throwIfAborted(options.abortSignal);
              const remainingMs = Math.floor(deadline - performance.now());
              // A resolver may give the page relative to the project folder.
              const modulePath = pathHelper.resolve(this.config.projectDir, job.path);
              try {
                // Once the shared budget is spent, no further module is built
                // or started.
                if (remainingMs <= 0) {
                  throw new TimeoutError("page data fetch", DATA_FETCH_TIMEOUT_MS);
                }
                const { result, fetcher } = await this.dataFetcher.fetchModuleDataIsolated(
                  dataContext,
                  {
                    modulePath,
                    projectDir: this.config.projectDir,
                    select,
                    prepareModule: () => {
                      const { module, unfinished } = this.prepareDataModule(modulePath, options);
                      if (unfinished) waitedFor.unshift(unfinished);
                      return module;
                    },
                    skipsWithoutDataFunction: rendersOnlyInWorker(options),
                    timeoutMs: remainingMs,
                    repeatsFailure: options.repeatsFailure,
                    ...identity,
                  },
                );
                if (fetcher === "none") continue;
                results.push({
                  type: job.type,
                  id: job.id,
                  result,
                  error: null,
                  serverData: fetcher === "server",
                });
              } catch (cause) {
                throwIfAborted(dataContext.signal);
                const error = waitedFor.reduce(
                  (error, unfinished) =>
                    unfinished.answer(error, `Build of ${job.type} data`, DATA_FETCH_TIMEOUT_MS),
                  cause,
                );
                results.push({ type: job.type, id: job.id, result: null, error: error as Error });
                // A failed module decides the render; later modules would
                // only spend the project's budget on a page that cannot be
                // served.
                break;
              }
            }
            return results;
          },
          { "render.data_job_count": modulesToLoad.length, "render.data_isolated": true },
        ),
    );
  }

  /**
   * Worker identity for prepared data modules.
   *
   * A prepared module is content-addressed inside the worker, so one worker
   * per project (and per immutable env/policy context, which the fetcher adds)
   * can serve successive source versions without importing a stale graph.
   */
  private async resolveIsolatedDataWorkerIdentity(
    options: RenderOptions,
  ): Promise<DataWorkerIdentity> {
    const base = await this.resolveDataWorkerIdentity(options);
    if (base.workerScope !== undefined) return base;
    return {
      ...base,
      workerScope: this.config.projectId ?? this.config.projectDir,
      sourceGeneration: preparedSourceGeneration({
        releaseId: options.releaseId,
        contentSourceId: options.contentSourceId ?? this.config.contentSourceId,
        environment: options.environment,
      }),
    };
  }

  private async isTrialWorkerStarted(
    pageInfo: EntityInfo,
    options: RenderOptions,
  ): Promise<boolean> {
    try {
      const { workerScope, sourceGeneration } = await this.resolveIsolatedDataWorkerIdentity(
        options,
      );
      const { projectDir } = this.config;
      return await isPageWorkerStarted({ pageInfo, projectDir, workerScope, sourceGeneration });
    } catch {
      return false; // expected: the try itself finds and reports what is wrong
    }
  }

  /**
   * Build a host-owned worker generation for raw local data modules.
   *
   * A mutable source may only reuse a Worker when its filesystem adapter
   * supplies an exact snapshot generation. Otherwise the data fetcher selects
   * a single-use Worker so an imported module graph cannot survive a source
   * change. Production releases are immutable and may use the release id.
   */
  private async resolveDataWorkerIdentity(
    options: RenderOptions | undefined,
  ): Promise<DataWorkerIdentity> {
    const isLocalProject = this.config.isLocalProject === true;
    const allowHostProjectCodeExecution = isLocalProject ||
      this.config.allowHostProjectCodeExecution === true;
    if (!isLocalProject) {
      return { isLocalProject, allowHostProjectCodeExecution };
    }

    const sourceSnapshotVersion = await this.config.adapter.fs
      .getSourceSnapshotVersion?.();
    const releaseId = options?.releaseId;
    if (!releaseId && sourceSnapshotVersion === undefined) {
      return { isLocalProject, allowHostProjectCodeExecution };
    }

    const workerScope = this.config.projectId ?? this.config.projectDir;
    const sourceGeneration = JSON.stringify({
      releaseId: releaseId ?? null,
      sourceSnapshotVersion: sourceSnapshotVersion ?? null,
      contentSourceId: options?.contentSourceId ?? this.config.contentSourceId ?? null,
      environment: options?.environment ?? null,
      dependencyPinningCacheKey: options?.dependencyPinningCacheKey ?? null,
    });
    return {
      isLocalProject,
      allowHostProjectCodeExecution,
      workerScope,
      sourceGeneration,
    };
  }

  private applyFetchedDataResults(
    slug: string,
    dataResults: FetchedDataResult[],
    pageProps: Record<string, unknown>,
    layoutProps: Map<string, Record<string, unknown>>,
  ): DataResponseMetadata {
    // Layouts are collected outermost to innermost. Apply them in that order,
    // then the page, so the closest owner wins a duplicate custom header.
    // Cookies remain distinct and preserve the same outer-to-inner-to-page order.
    const responseMetadata = mergeDataResponseMetadata(
      [
        ...dataResults.filter(({ type }) => type === "layout"),
        ...dataResults.filter(({ type }) => type === "page"),
      ]
        .flatMap(({ result }) => result ? [result] : []),
    );

    for (const { type, id, result, error } of dataResults) {
      if (error) {
        throwFetchedDataError(error, responseMetadata);
      }
      if (!result) continue;

      if (result.notFound) {
        throw attachDataResponseMetadata(
          FILE_NOT_FOUND.create({
            detail: "Page/Layout returned notFound",
            context: { slug, component: id },
          }),
          responseMetadata,
        );
      }

      if (result.redirect) {
        throw attachDataResponseMetadata(
          RENDER_ERROR.create({
            detail: `Redirect to ${result.redirect.destination}`,
            context: { slug, redirect: result.redirect },
          }),
          responseMetadata,
        );
      }

      if (!result.props) continue;

      if (type === "page") {
        Object.assign(pageProps, result.props as Record<string, unknown>);
      } else {
        layoutProps.set(id, result.props as Record<string, unknown>);
      }
    }

    return responseMetadata;
  }

  private preloadRenderLayouts(
    layoutResult: Awaited<ReturnType<LayoutOrchestrator["collectLayouts"]>>,
    options: RenderOptions,
  ) {
    return this.config.layoutOrchestrator.preloadLayoutModules(
      layoutResult.nestedLayouts,
      options?.dependencyPinningCacheKey,
      options?.dependencyPinningDependencies,
      options?.dependencyPinningSource,
      options?.url?.origin,
      options?.abortSignal,
      options?.environment,
      options?.dependencyPinningConfiguredVersions,
      options?.reactPeers,
    );
  }

  /**
   * Load the page and the framework providers around it while the page's data
   * is still being fetched. On a cold server each of them waits on several
   * shared cache lookups, which would otherwise follow the data fetch.
   *
   * Never rejects: whatever failed to load is absent from the result, and the
   * render loads it again and reports the failure.
   */
  private async preloadPageModules(
    pageInfo: EntityInfo,
    cachedModule: RenderResult["pageModule"] | undefined,
    options: RenderOptions,
    signal: AbortSignal,
  ): Promise<PreloadedPageModules> {
    // A script page answers by itself and is never wrapped.
    if (/\.[jt]s$/.test(pageInfo.entity.path)) return {};
    const [page, providers] = await Promise.allSettled([
      this.config.pageRenderer.preloadComponentPage(pageInfo, cachedModule, {
        ...options,
        abortSignal: signal,
      }),
      this.config.layoutOrchestrator.preloadFrameworkProviders({
        projectSlug: options?.projectSlug,
        requestUrl: options?.url,
        dependencyPinningCacheKey: options?.dependencyPinningCacheKey,
        dependencyPinningDependencies: options?.dependencyPinningDependencies,
        dependencyPinningConfiguredVersions: options?.dependencyPinningConfiguredVersions,
        dependencyPinningSource: options?.dependencyPinningSource,
        reactPeers: options?.reactPeers,
        environment: options?.environment,
        signal,
      }),
    ]);
    return {
      loadedPage: page.status === "fulfilled" ? page.value : undefined,
      frameworkProviders: providers.status === "fulfilled" ? providers.value : undefined,
    };
  }

  private async renderPageAttempt(input: {
    slug: string;
    options: RenderOptions;
    timing: Record<string, number>;
    cacheResult: CacheLookupResult | null;
    cacheKey: string | null;
    shouldCache: boolean;
    pipelineStartTime: number;
  }): Promise<RenderResult> {
    const { slug, timing, cacheResult, cacheKey, shouldCache, pipelineStartTime } = input;
    const queryReads = input.options.queryReads ?? new QueryReads();
    queryReads.expectPage();
    let options: RenderOptions = { ...input.options, queryReads };
    const pageResolveStart = performance.now();
    const pageInfo = await profilePhase(
      "render.resolve_page",
      () =>
        withSpan(
          "render.resolve_page",
          () =>
            this.config.pageResolver.resolvePage(slug, {
              signal: options?.abortSignal,
            }),
          { "render.slug": slug },
        ),
    );
    timing.pageResolve = Math.round(performance.now() - pageResolveStart);

    const sourceFile = extractRelativePathShared(
      pageInfo.entity.path,
      this.config.projectDir,
    );
    let responseHeaders: Record<string, string> | undefined;
    let responseCookies: ResponseCookie[] | undefined;
    let serverData = false;
    let trial: RenderTrial | undefined;
    const pagePreloadAbort = new AbortController();

    try {
      const skipLayouts = isDotPath({
        slug,
        filePath: pageInfo.entity.path,
        projectDir: this.config.projectDir,
      });

      const layoutCollectStart = performance.now();
      const layoutResult = skipLayouts ? EMPTY_LAYOUT_RESULT : await profilePhase(
        "render.collect_layouts",
        () =>
          withSpan(
            "render.collect_layouts",
            () => this.config.layoutOrchestrator.collectLayouts(pageInfo, options?.abortSignal),
            { "render.slug": slug },
          ),
      );
      timing.layoutCollect = Math.round(performance.now() - layoutCollectStart);

      const clientBoundaries = await this.usesServerClientBoundaries(
        pageInfo,
        layoutResult.nestedLayouts,
      );
      options = this.withBoundaryMode(options, clientBoundaries);

      const isolatedRender = rendersOnlyInWorker(options);
      assertOwnProcess(options);
      const internalPreResolvedData = (options as InternalRenderOptions | undefined)?.[
        PRE_RESOLVED_DATA
      ];
      const { trialStartedAt, previewVisit } = options;
      const path = pathHelper.resolve(this.config.projectDir, pageInfo.entity.path);
      // Also for a visit that isn't tried itself, such as one with tracking parameters.
      previewVisit?.onPage(path);
      if (
        trialStartedAt !== undefined && !isolatedRender && !internalPreResolvedData &&
        (previewVisit || !options.studioEmbed)
      ) {
        trial = startRenderTrial({
          projectId: options.projectId,
          projectSlug: options.projectSlug,
          releaseId: options.releaseId,
          preview: previewVisit,
          environment: options.environment,
          path,
          page: sourceFile,
          embedded: options.studioEmbed,
          startedAt: trialStartedAt,
        });
      }
      const isolatedRenderSupport = {
        pageInfo,
        nestedLayouts: layoutResult.nestedLayouts,
        layoutBundle: layoutResult.layoutBundle,
        projectDir: this.config.projectDir,
        adapter: this.config.adapter,
        config: this.config.config,
        options,
      };
      if (isolatedRender) {
        // Refuse a page this worker render cannot serve before its data runs.
        await awaitAbortable(
          assertIsolatedRenderSupported(isolatedRenderSupport),
          options?.abortSignal,
        );
      } else if (!trial) {
        // Measure, without waiting, what isolated rendering would refuse on this page.
        void noteIsolatedRenderReadiness(isolatedRenderSupport);
      }

      // Preloading imports page and layout modules on the host.
      const preloadOnHost = () => {
        const layouts = !skipLayouts && layoutResult.nestedLayouts.length > 0
          ? this.preloadRenderLayouts(layoutResult, options)
          : Promise.resolve();
        // An earlier failure leaves this unawaited; a cancelled preload rejects.
        layouts.catch(() => {});
        const signal = options?.abortSignal
          ? joinPrivateAbortSignals(options.abortSignal, pagePreloadAbort.signal)
          : pagePreloadAbort.signal;
        const page = this.preloadPageModules(pageInfo, cacheResult?.cachedModule, options, signal);
        return { layouts, page };
      };
      // A try starts a missing worker and leaves the page to the host, which then
      // loads it beside the data, as it does without a try.
      const isWorkerStarted = async () =>
        await awaitAbortable(this.isTrialWorkerStarted(pageInfo, options), options.abortSignal);
      const needsHost = !isolatedRender &&
        (!trial || trial.isUnlikely || !await isWorkerStarted());
      const earlyPreload = needsHost ? preloadOnHost() : undefined;
      // Nobody awaits it when the worker answers after all.
      if (trial) earlyPreload?.page.catch(() => {});

      let dataFetchingProps: Record<string, unknown> | undefined;
      let resolvedParams: Record<string, string | string[]> = options?.params
        ? { ...options.params }
        : {};
      let layoutDataMap = new Map<string, Record<string, unknown>>();

      const dataFetchStart = performance.now();
      const renderInputOptions = internalPreResolvedData && options
        ? stripInternalRenderOptions(options as InternalRenderOptions)
        : options;
      if (internalPreResolvedData) {
        resolvedParams = internalPreResolvedData.params;
        dataFetchingProps = Object.keys(internalPreResolvedData.pageProps).length > 0
          ? internalPreResolvedData.pageProps
          : undefined;
        layoutDataMap = internalPreResolvedData.layoutProps;
        responseHeaders = internalPreResolvedData.headers;
        responseCookies = internalPreResolvedData.cookies;
        serverData = internalPreResolvedData.serverData === true;
      } else if (options?.url && (options.request || options.staticDataOnly)) {
        await profilePhase(
          "render.data_fetching",
          () =>
            withSpan(
              "render.data_fetching",
              async () => {
                try {
                  const dataResolution = await this.resolveDataFetching(
                    slug,
                    pageInfo.entity.path,
                    layoutResult.nestedLayouts,
                    options,
                    pageInfo.resolvedRouter,
                  );
                  resolvedParams = dataResolution.params;
                  dataFetchingProps = Object.keys(dataResolution.pageProps).length > 0
                    ? dataResolution.pageProps
                    : undefined;
                  layoutDataMap = dataResolution.layoutProps;
                  responseHeaders = dataResolution.headers;
                  responseCookies = dataResolution.cookies;
                  serverData = dataResolution.serverData === true;
                } catch (error) {
                  // The data decided the response, so nothing will use the page.
                  pagePreloadAbort.abort(error);
                  if (error instanceof VeryfrontError) throw error;

                  renderPageLog.error("Data fetching error", {
                    slug,
                    error: error instanceof Error ? error.message : String(error),
                  });
                  throw error;
                }
              },
              { "render.slug": slug },
            ),
        );
      }
      timing.dataFetch = Math.round(performance.now() - dataFetchStart);

      const mergedOptions = {
        ...mergeRenderDataOptions(renderInputOptions, dataFetchingProps, resolvedParams),
        clientBoundaries,
        clientBoundaryScope: clientBoundaries
          ? serverClientBoundaryScope(
            renderInputOptions.dependencyPinningSource,
            renderInputOptions.projectId ?? this.config.projectId ?? this.config.projectDir,
          )
          : undefined,
      };

      const renderIsolated = async (attempt?: TrialRenderOptions) => {
        const isolatedOptions = attempt
          ? { ...mergedOptions, abortSignal: attempt.abortSignal }
          : mergedOptions;
        const { abortSignal } = isolatedOptions;
        if (attempt) {
          await awaitAbortable(assertIsolatedRenderSupported(isolatedRenderSupport), abortSignal);
        }
        const identity = await this.resolveIsolatedDataWorkerIdentity(options);
        const clientPage = await awaitAbortable(
          this.planClientPageIsland(pageInfo, layoutResult.nestedLayouts, isolatedOptions),
          abortSignal,
        );
        this.checkAuthoring(
          pageInfo,
          layoutResult.nestedLayouts,
          clientBoundaries,
          clientPage,
          options,
        );
        return await profilePhase(
          "render.ssr_isolated",
          () =>
            renderPageInProjectWorker({
              slug,
              pageInfo,
              nestedLayouts: layoutResult.nestedLayouts,
              options: isolatedOptions,
              // The document carries the same hydration payload as a host
              // render, layout data included.
              hydrationOptions: buildHydrationRenderOptions(
                isolatedOptions,
                layoutDataMap,
                serializeLayoutProps(layoutDataMap, this.config.projectDir),
                buildClientPageIslandOptions(clientPage),
              ),
              layoutDataMap,
              resolvedParams,
              dataFetchingProps,
              projectDir: this.config.projectDir,
              adapter: this.config.adapter,
              config: this.config.config,
              pageRenderer: this.config.pageRenderer,
              ssrOrchestrator: this.config.ssrOrchestrator,
              workerScope: identity.workerScope,
              sourceGeneration: identity.sourceGeneration,
              timeoutMs: attempt?.timeoutMs,
              provisional: attempt?.provisional,
              onRender: attempt?.onRender,
              keepsBuilds: isEnforced(options),
            }),
        );
      };
      const isolatedStart = performance.now();
      const isolatedOutput = isolatedRender ? { value: await renderIsolated() } : await trial?.run(
        renderIsolated,
        options?.abortSignal,
        buildForLaterVisits({
          pageInfo,
          nestedLayouts: layoutResult.nestedLayouts,
          projectDir: this.config.projectDir,
          adapter: this.config.adapter,
          config: this.config.config,
          pageRenderer: this.config.pageRenderer,
          options: {
            clientBoundaries,
            studioEmbed: mergedOptions.studioEmbed,
            environment: mergedOptions.environment,
            dependencyPinningCacheKey: mergedOptions.dependencyPinningCacheKey,
            dependencyPinningDependencies: mergedOptions.dependencyPinningDependencies,
            dependencyPinningConfiguredVersions: mergedOptions.dependencyPinningConfiguredVersions,
          },
        }),
      );
      if (isolatedOutput) {
        const { ssrResult, pageBundle, ignoresQuery } = isolatedOutput.value;
        // The worker watched the router. Without its word the page counts as dependent.
        const onQueryTaken = queryReads.watchQuery();
        if (!ignoresQuery) onQueryTaken();
        timing.ssr = Math.round(performance.now() - isolatedStart);
        const result = assembleRenderResult({
          slug,
          cacheKey,
          ssrResult,
          pageBundle,
          clientModuleCode: pageBundle.clientModuleCode,
          pageModuleType: isContentModulePath(pageInfo.entity.path) ? "mdx" : "component",
          shouldCache,
          skipCachePersist: options?.skipCachePersist,
          cacheCoordinator: this.config.cacheCoordinator,
          logger: renderPipelineLog,
          nonce: mergedOptions.nonce,
          headers: responseHeaders,
          cookies: responseCookies,
          serverData,
          ignoresLeftOutParams: queryReads.ignoresLeftOutParams,
        });
        timing.total = Math.round(performance.now() - pipelineStartTime);
        renderPipelineLog.debug("Complete (project worker)", { slug, timing });
        return result;
      }

      const bundlePrepStart = performance.now();
      const preload = earlyPreload ?? preloadOnHost();
      const { loadedPage, frameworkProviders } = await awaitAbortable(
        preload.page,
        options?.abortSignal,
      );
      const pageBundleResult = await profilePhase(
        "render.prepare_bundles",
        () =>
          withSpan(
            "render.prepare_bundles",
            () =>
              this.config.pageRenderer.preparePageBundles(
                pageInfo,
                slug,
                cacheResult?.cachedModule,
                mergedOptions,
                loadedPage,
              ),
            { "render.slug": slug },
          ),
      );
      timing.bundlePrep = Math.round(performance.now() - bundlePrepStart);

      throwIfAborted(options?.abortSignal);
      if (pageBundleResult.scriptResult) {
        return mergeScriptRenderResponse(
          pageBundleResult,
          responseHeaders,
          responseCookies,
          serverData,
        );
      }

      if (!pageBundleResult.pageElement || !pageBundleResult.pageBundle) {
        throw RENDER_ERROR.create({
          detail: "Failed to prepare page bundle",
          context: { slug },
        });
      }

      const { pageElement, pageBundle } = pageBundleResult;
      const pageIslandPlan = await awaitAbortable(
        this.planClientPageIsland(
          pageInfo,
          layoutResult.nestedLayouts,
          mergedOptions,
        ),
        options?.abortSignal,
      );
      this.checkAuthoring(
        pageInfo,
        layoutResult.nestedLayouts,
        clientBoundaries,
        pageIslandPlan,
        options,
      );
      const clientPageIsland = buildClientPageIslandOptions(pageIslandPlan);
      const serializedLayoutProps = serializeLayoutProps(
        layoutDataMap,
        this.config.projectDir,
      );
      const renderOptions = buildHydrationRenderOptions(
        mergedOptions,
        layoutDataMap,
        serializedLayoutProps,
        clientPageIsland,
      );

      const mergedFrontmatter = {
        ...pageInfo.entity.frontmatter,
        ...(pageBundle as MdxBundle).frontmatter,
      };

      const headings = (pageBundle as PageBundle).headings || [];

      await awaitAbortable<unknown>(preload.layouts, options?.abortSignal);

      const layoutApplyStart = performance.now();
      const wrappedElement = await profilePhase(
        "render.apply_layouts",
        () =>
          withSpan(
            "render.apply_layouts",
            () =>
              this.config.layoutOrchestrator.applyLayoutsAndWrappers(
                pageElement,
                pageInfo,
                layoutResult.layoutBundle,
                layoutResult.nestedLayouts,
                layoutDataMap,
                options?.url,
                resolvedParams,
                mergedFrontmatter,
                headings,
                options?.projectSlug,
                clientPageIsland,
                dataFetchingProps,
                options?.dependencyPinningCacheKey,
                options?.dependencyPinningDependencies,
                options?.dependencyPinningSource,
                options?.abortSignal,
                options?.environment,
                options?.dependencyPinningConfiguredVersions,
                options?.reactPeers,
                frameworkProviders,
                queryReads,
              ),
            {
              "render.slug": slug,
              "render.layout_count": layoutResult.nestedLayouts.length,
            },
          ),
      );
      timing.layoutApply = Math.round(performance.now() - layoutApplyStart);

      // Snapshot CSS imports collected during module loading (before SSR rendering).
      // These are passed to the HTML generator to be included in the output.
      const collectedCSSImports = getCSSImportReferences();

      // SSR work, including the module resolution it starts, stops when the
      // request is aborted or when the SSR deadline fires.
      const ssrAbort = new AbortController();
      const requestSignal = renderOptions.abortSignal;
      const abortSSRWithRequest = (): void => ssrAbort.abort(requestSignal?.reason);
      if (requestSignal?.aborted) abortSSRWithRequest();
      else requestSignal?.addEventListener("abort", abortSSRWithRequest, { once: true });
      const ssrRenderOptions = { ...renderOptions, abortSignal: ssrAbort.signal };

      const ssrStart = performance.now();
      let ssrResult: Awaited<ReturnType<SSROrchestrator["performSSRRendering"]>>;
      try {
        ssrResult = await profilePhase(
          "render.ssr",
          () =>
            withSpan(
              "render.ssr",
              () =>
                withTimeoutThrow(
                  this.config.ssrOrchestrator.performSSRRendering(
                    wrappedElement,
                    {
                      pageInfo,
                      pageBundle,
                      layoutBundle: layoutResult.layoutBundle,
                      nestedLayouts: layoutResult.nestedLayouts,
                      collectedMetadata: pageBundleResult.collectedMetadata,
                      slug,
                      cssImports: collectedCSSImports,
                      options: ssrRenderOptions,
                    },
                    ssrRenderOptions,
                  ),
                  SSR_RENDER_TIMEOUT_MS,
                  `SSR rendering for ${slug}`,
                  { signal: ssrAbort.signal, onTimeout: (error) => ssrAbort.abort(error) },
                ),
              { "render.slug": slug, "render.delivery": mergedOptions?.delivery || "full" },
            ),
        );
      } finally {
        requestSignal?.removeEventListener("abort", abortSSRWithRequest);
      }
      throwIfAborted(requestSignal);
      timing.ssr = Math.round(performance.now() - ssrStart);

      if (collectedCSSImports.length > 0) {
        renderPipelineLog.debug("CSS imports collected for HTML generation", {
          slug,
          count: collectedCSSImports.length,
          paths: collectedCSSImports.map((entry) => entry.moduleKey.split("/").pop()),
        });
      }

      const result = assembleRenderResult({
        slug,
        cacheKey,
        ssrResult,
        pageBundle: pageBundleResult.pageBundle,
        clientModuleCode: pageBundleResult.clientModuleCode,
        pageModuleType: pageBundleResult.pageModuleType,
        shouldCache,
        skipCachePersist: options?.skipCachePersist,
        cacheCoordinator: this.config.cacheCoordinator,
        logger: renderPipelineLog,
        nonce: renderOptions.nonce,
        headers: responseHeaders,
        cookies: responseCookies,
        serverData,
        ignoresLeftOutParams: queryReads.ignoresLeftOutParams,
      });

      trial?.renderedHere();
      timing.total = Math.round(performance.now() - pipelineStartTime);
      renderPipelineLog.debug("Complete", { slug, timing });

      return result;
    } catch (error) {
      trial?.renderedHere(options?.abortSignal?.aborted ? undefined : error);
      throwIfAborted(options?.abortSignal);
      throwRenderAttemptError(error, sourceFile, responseHeaders, responseCookies);
    }
  }

  async renderPage(slug: string, options?: RenderOptions): Promise<RenderResult> {
    // Under WORKER_ISOLATION_SSR, renderPageAttempt renders in the project
    // worker; no page module is loaded on the host.
    const reactPeers = (!isNode && !isBun) || getRuntimeModuleLoader(this.config.adapter)
      ? undefined
      : options?.reactPeers ?? captureLocalReactPeers();
    options = {
      ...options,
      reactPeers,
      reactRuntimeCacheScope: serverClientBoundaryCacheScope(
        reactPeers
          ? await awaitAbortable(getSSRReactRuntimeCacheScope(reactPeers), options?.abortSignal)
          : undefined,
        isRSCEnabled(this.config.config),
      ),
    };
    const pipelineStartTime = performance.now();
    const timing: Record<string, number> = {};
    const dependencyPinningSource = options?.dependencyPinningSource ??
      this.getDependencyPinningSource();
    // Package metadata reads may stall. Other renders can share that work, so
    // an aborted request stops waiting without cancelling it.
    const dependencySnapshot = await awaitAbortable(
      resolveDependencyPinningSnapshot(
        dependencyPinningSource,
        options?.dependencyPinningCacheKey,
        options?.dependencyPinningDependencies,
        options?.dependencyPinningConfiguredVersions,
      ),
      options?.abortSignal,
    );
    const dependencyPinningCacheKey = dependencySnapshot.cacheKey;
    options = {
      ...options,
      dependencyPinningCacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource,
    };
    const projectSlug = options?.projectSlug || options?.projectId || "unknown";
    const projectId = options?.projectId ?? this.config.projectId ?? this.config.projectDir;
    // Mirror the fallback in resolveModuleLoaderConfig so stale-cache recovery
    // classifies and purges the same namespace the module loader compiled into.
    const contentSourceId = options?.contentSourceId ?? this.config.contentSourceId;
    const cacheKey = this.buildCacheKey(
      slug,
      options,
      dependencyPinningCacheKey,
      await environmentCacheSuffix(options),
    );

    let cacheResult: Awaited<ReturnType<typeof this.config.cacheCoordinator.checkCache>> | null =
      null;

    const shouldCache = cacheKey !== null && options?.delivery !== "stream";

    if (shouldCache && !options?.skipCacheCheck) {
      const cacheCheckStart = performance.now();
      cacheResult = await awaitAbortable(
        this.config.cacheCoordinator.checkCache(slug, cacheKey, options?.nonce),
        options?.abortSignal,
      );
      timing.cacheCheck = Math.round(performance.now() - cacheCheckStart);

      if (cacheResult?.cachedResult) {
        renderPipelineLog.debug("Cache HIT", { slug, projectSlug, timing });
        return cacheResult.cachedResult;
      }
    }

    setupSSRGlobals();
    if (!rendersOnlyInWorker(options)) this.prefetchReactRuntime(options);

    if (this.config.mode === "development") {
      clearSSRModuleCacheForProject(projectId, { preserveActiveTransforms: true });
    }

    const renderWithReads = () => {
      const queryReads = options?.queryReads ?? new QueryReads();
      const attempt = {
        slug,
        options: { ...options, queryReads },
        timing,
        cacheResult,
        cacheKey,
        shouldCache,
        pipelineStartTime,
      };
      return queryReads.run(() => this.renderPageAttempt(attempt));
    };
    const renderOnce = () =>
      withSpan(
        "render.page",
        async () => (await runWithCSSCollector(renderWithReads)).result,
        {
          "render.slug": slug,
          "render.project_id": options?.projectId || this.config.projectDir,
          "render.mode": this.config.mode,
        },
      );

    try {
      return await renderOnce();
    } catch (error) {
      throwIfAborted(options?.abortSignal);
      if (isMdxEsmExportMismatchError(error)) {
        const recovered = await recoverStaleMdxEsmPreviewCaches({
          adapter: this.config.adapter,
          projectDir: this.config.projectDir,
          projectId,
          projectSlug,
          contentSourceId,
          slug,
          pagePath: slug,
          mode: this.config.mode,
        });

        throwIfAborted(options?.abortSignal);
        if (recovered) {
          cacheResult = null;
          renderPipelineLog.warn("Retrying page render after stale MDX ESM cache recovery", {
            slug,
            projectId,
            projectSlug,
            contentSourceId,
          });
          return await renderOnce();
        }
      }

      throw error;
    }
  }

  /** The modules of a page that can have data functions. */
  private collectDataModules(
    pagePath: string,
    nestedLayouts: LayoutItem[],
    directories: Parameters<typeof extractRouterBasePath>[1],
  ) {
    const isComponentPage = ["tsx", "jsx", "ts", "js"].includes(getExtensionName(pagePath));
    const { type } = extractRouterBasePath(pagePath, directories, this.config.projectDir);
    return collectModulesToLoad(pagePath, isComponentPage, type !== null, nestedLayouts);
  }

  /** Keep completed pages available to the queue even if the next page never settles. */
  async checkIsolatedRender(
    options: RenderOptions = {},
    results: IsolatedPageCheckResult[] = [],
    whileWaiting?: WhileWaiting,
    onlyPath?: string,
  ): Promise<IsolatedPageCheckResult[]> {
    const { projectDir, adapter, config } = this.config;
    const signal = options.abortSignal ?? new AbortController().signal;
    const files = await runInSpareTime(
      async (giveWay) => {
        // Import rewriting and dependency pinning may open these outside the module graph.
        for (const name of ["deno.json", "package.json"]) {
          signal.throwIfAborted();
          try {
            await assertInProject(adapter, projectDir, pathHelper.join(projectDir, name));
          } catch (error) {
            if (!isCanonicalNotFoundError(error)) throw error;
          }
        }
        const input = { projectDir, adapter, config, signal, giveWay: () => giveWay(signal) };
        return onlyPath === undefined
          ? await listProjectPageFiles(input)
          : await findProjectPageFile(input, onlyPath);
      },
      signal,
      whileWaiting,
    );
    for (const file of files) {
      let built = { ms: 0 };
      try {
        const problems = await runInSpareTime(
          (giveWay) => {
            // The check can start again.
            const own = { ms: 0 };
            built = own;
            return runInBackground(
              () =>
                this.checkPageFile(file, options, giveWay, (ms) => {
                  own.ms += ms;
                }),
              () => giveWay(signal),
            );
          },
          signal,
          whileWaiting,
        );
        signal.throwIfAborted();
        if (problems) results.push({ path: file.path, problems, buildMs: built.ms });
      } catch (error) {
        signal.throwIfAborted();
        results.push(failedPageCheck(file.path, error));
      }
    }
    return results;
  }

  /**
   * What keeps the page of `file` out of the project worker, or `undefined`
   * when the file is not a page. No project code runs. The slug may hold
   * parameter names, such as `blog/[slug]`.
   */
  private async checkPageFile(
    file: ProjectPageFile,
    options: RenderOptions,
    giveWay: GiveWay,
    onBuildTime: (ms: number) => void,
  ): Promise<string[] | undefined> {
    const { projectDir, adapter, config, pageRenderer, pageResolver } = this.config;
    const signal = options.abortSignal;
    const lookup = { signal, scopeKey: PAGE_CHECK_LOOKUPS };
    let pageInfo: EntityInfo;
    try {
      pageInfo = await pageResolver.resolvePage(file.slug, lookup);
    } catch (error) {
      throwIfAborted(signal);
      return pageLookupProblem(error);
    }
    if (pathHelper.resolve(projectDir, pageInfo.entity.path) !== file.path) {
      return ["an address that leads to another file"];
    }
    if (isLongContent(pageInfo.entity.content ?? "", pageInfo.entity.frontmatter)) {
      return ["a page longer than the check reads"];
    }

    const dependencyPinningSource = options.dependencyPinningSource ??
      this.getDependencyPinningSource();
    const snapshot = await awaitAbortable(
      resolveDependencyPinningSnapshot(
        dependencyPinningSource,
        options.dependencyPinningCacheKey,
        options.dependencyPinningDependencies,
        options.dependencyPinningConfiguredVersions,
      ),
      signal,
    );
    const { nestedLayouts, layoutBundle } = isDotPath({
        slug: file.slug,
        filePath: pageInfo.entity.path,
        projectDir,
      })
      ? EMPTY_LAYOUT_RESULT
      : await this.config.layoutOrchestrator.collectLayouts(pageInfo, signal, lookup);
    const clientBoundaries = await this.usesServerClientBoundaries(pageInfo, nestedLayouts);
    const pageOptions: RenderOptions = {
      ...this.withBoundaryMode({ ...options, dependencyPinningSource }, clientBoundaries),
      clientBoundaries,
      dependencyPinningCacheKey: snapshot.cacheKey,
      dependencyPinningDependencies: snapshot.dependencies,
      dependencyPinningConfiguredVersions: snapshot.configuredVersions,
    };
    try {
      await awaitAbortable(
        this.planClientPageIsland(pageInfo, nestedLayouts, pageOptions),
        signal,
      );
    } catch (error) {
      if (error instanceof VeryfrontError && error.slug === "client-boundary-violation") {
        return ["a server layout below a client layout"];
      }
      throw error;
    }
    const { directories } = this.config;
    const dataModules = this.collectDataModules(
      file.path,
      nestedLayouts,
      pageInfo.resolvedRouter ? { ...directories, router: pageInfo.resolvedRouter } : directories,
    );
    return await checkIsolatedPage({
      lasting: keepsPageBuilds(options),
      giveWay,
      onBuildTime,
      pageInfo,
      nestedLayouts,
      layoutBundle,
      options: pageOptions,
      projectDir,
      adapter,
      config,
      pageRenderer,
      dataModulePaths: dataModules.map(({ path }) => pathHelper.resolve(projectDir, path)),
      prepareDataModule: (modulePath) =>
        prepareDataModule({
          projectDir,
          modulePath,
          adapter,
          config,
          dependencies: snapshot.dependencies,
          background: true,
          giveWay,
          onBuildTime,
        }),
    });
  }

  private async requiresDocument(
    plan: ClientPageIslandPlan | null,
    clientBoundaries: boolean,
    pageInfo: EntityInfo,
    nestedLayouts: LayoutItem[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (plan?.loadsDocument || clientBoundaries) return true;
    if (!isLayoutDocumentsEnabled()) return false;
    const { projectDir, adapter, config } = this.config;
    return await destinationNeedsDocument(
      { pageInfo, nestedLayouts, projectDir, adapter, config },
      signal,
    );
  }

  /** Resolve page data for SPA client-side navigation without rendering HTML. */
  async resolvePageData(slug: string, options?: RenderOptions): Promise<PageDataResponse> {
    const queryReads = new QueryReads();
    return await queryReads.run(() => this.resolvePageDataAttempt(slug, queryReads, options));
  }

  /**
   * Whether only a document load can show the page. The browser would find out from its data,
   * but this can be asked before any code of the project runs for the visitor.
   */
  async opensAsDocument(
    slug: string,
    documentState: DocumentState,
    options?: RenderOptions,
  ): Promise<boolean> {
    const { build, containers } = documentState;
    if (build && findBuildChange(build, await this.resolvePageBuild(options))) return true;
    const signal = options?.abortSignal;
    const { projectDir } = this.config;
    const pageInfo = await this.config.pageResolver.resolvePage(slug, { signal });
    const { nestedLayouts } = isDotPath({ slug, filePath: pageInfo.entity.path, projectDir })
      ? EMPTY_LAYOUT_RESULT
      : await this.config.layoutOrchestrator.collectLayouts(pageInfo, signal);
    const plan = await this.planClientPageIsland(pageInfo, nestedLayouts, options);
    const container = plan ? CLIENT_PAGE_CONTAINER : PAGE_CONTAINER;
    if (containers && !containers.includes(container)) return true;
    return await this.requiresDocument(
      plan,
      await this.usesServerClientBoundaries(pageInfo, nestedLayouts),
      pageInfo,
      nestedLayouts,
      signal,
    );
  }

  private async resolvePageDataAttempt(
    slug: string,
    queryReads: QueryReads,
    options?: RenderOptions,
  ): Promise<PageDataResponse> {
    const isolatedRender = rendersOnlyInWorker(options);
    assertOwnProcess(options);
    setupSSRGlobals();
    const dependencyPinningSource = options?.dependencyPinningSource ??
      this.getDependencyPinningSource();
    // Package metadata reads may stall. Other renders can share that work, so
    // an aborted request stops waiting without cancelling it.
    const dependencySnapshot = await awaitAbortable(
      resolveDependencyPinningSnapshot(
        dependencyPinningSource,
        options?.dependencyPinningCacheKey,
        options?.dependencyPinningDependencies,
        options?.dependencyPinningConfiguredVersions,
      ),
      options?.abortSignal,
    );
    options = {
      ...options,
      queryReads,
      dependencyPinningCacheKey: dependencySnapshot.cacheKey,
      dependencyPinningDependencies: dependencySnapshot.dependencies,
      dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
      dependencyPinningSource,
    };

    const projectId = options?.projectId ?? this.config.projectId ?? this.config.projectDir;

    if (this.config.mode === "development") {
      clearSSRModuleCacheForProject(projectId, { preserveActiveTransforms: true });
    }

    const pageInfo = await profilePhase(
      "page_data.resolve_page",
      () =>
        this.config.pageResolver.resolvePage(slug, {
          signal: options?.abortSignal,
        }),
    );

    const skipLayouts = isDotPath({
      slug,
      filePath: pageInfo.entity.path,
      projectDir: this.config.projectDir,
    });
    const layoutResult = skipLayouts ? EMPTY_LAYOUT_RESULT : await profilePhase(
      "page_data.collect_layouts",
      () => this.config.layoutOrchestrator.collectLayouts(pageInfo, options?.abortSignal),
    );

    const clientBoundaries = await this.usesServerClientBoundaries(
      pageInfo,
      layoutResult.nestedLayouts,
    );
    options = this.withBoundaryMode(options, clientBoundaries);

    if (isolatedRender) {
      // Refuse what a request for the page itself refuses, before its data runs.
      await awaitAbortable(
        assertIsolatedRenderSupported({
          pageInfo,
          nestedLayouts: layoutResult.nestedLayouts,
          layoutBundle: layoutResult.layoutBundle,
          projectDir: this.config.projectDir,
          adapter: this.config.adapter,
          config: this.config.config,
          options,
        }),
        options?.abortSignal,
      );
    }

    const pagePath = extractRelativePathShared(pageInfo.entity.path, this.config.projectDir);
    const fileExtension = getExtensionName(pageInfo.entity.path);
    const pageType = fileExtension as PageDataResponse["pageType"];
    const dataResolution = await profilePhase(
      "page_data.resolve_data",
      () =>
        this.resolveDataFetching(
          slug,
          pageInfo.entity.path,
          layoutResult.nestedLayouts,
          options,
          pageInfo.resolvedRouter,
        ),
    );

    const pageProps: Record<string, unknown> = dataResolution.pageProps;
    const params = dataResolution.params;
    const layoutProps = serializeLayoutProps(
      dataResolution.layoutProps,
      this.config.projectDir,
    );

    const { frontmatter, headings } = await profilePhase(
      "page_data.extract_mdx_metadata",
      () =>
        this.extractMdxMetadata(
          pageType,
          pageInfo,
          slug,
          options,
          params,
        ),
    );

    const pageIslandPlan = await awaitAbortable(
      this.planClientPageIsland(
        pageInfo,
        layoutResult.nestedLayouts,
        options,
      ),
      options?.abortSignal,
    );
    const clientLayoutPaths = new Set(
      pageIslandPlan?.clientLayouts.map((layout) => layout.path) ?? [],
    );
    const hydrationLayouts = pageIslandPlan
      ? layoutResult.nestedLayouts.filter((layout) =>
        clientLayoutPaths.has(layout.componentPath ?? layout.path ?? "")
      )
      : layoutResult.nestedLayouts;
    const layouts = serializeLayouts(hydrationLayouts, this.config.projectDir);

    const providers: string[] = [];

    const buildVersion = await this.resolvePageBuild(options);

    const appPath = pageIslandPlan ? undefined : await awaitAbortable(
      profilePhase("page_data.resolve_app_path", () => this.resolveAppPath()),
      options?.abortSignal,
    );
    const errorPath = await profilePhase(
      "page_data.resolve_error_path",
      async () => {
        // The host lookup loads the component; this one finds it by path.
        const resolved = isolatedRender
          ? (await awaitAbortable(
            findAppRouterComponents({
              resolvedRouter: pageInfo.resolvedRouter,
              pagePath: pageInfo.entity.path,
              projectDir: this.config.projectDir,
              adapter: this.config.adapter,
              config: this.config.config,
            }),
            options?.abortSignal,
          )).errorPath
          : await this.config.ssrOrchestrator.resolveErrorComponentPath({
            pageInfo,
            pageBundle: {} as PageBundle,
            layoutBundle: layoutResult.layoutBundle,
            nestedLayouts: layoutResult.nestedLayouts,
            collectedMetadata: {},
            slug,
            cssImports: [],
            options,
          });
        return resolved ? extractRelativePathShared(resolved, this.config.projectDir) : undefined;
      },
    );

    const { css, cssAction, cssError, ignoresLeftOutParams } = await profilePhase(
      "page_data.resolve_css",
      () => this.resolvePageDataCss(slug, options, buildVersion.projectUpdated, dataResolution),
    );

    const requiresFullDocumentNavigation = await this.requiresDocument(
      pageIslandPlan,
      clientBoundaries,
      pageInfo,
      layoutResult.nestedLayouts,
      options.abortSignal,
    ) || undefined;

    resolvePageDataLog.debug("Resolved page data", {
      slug,
      pagePath,
      pageType,
      layoutCount: layouts.length,
      appPath,
      errorPath,
      isolatedClientPage: pageIslandPlan ? true : undefined,
      requiresFullDocumentNavigation,
      headingsCount: headings.length,
      hasCss: !!css,
      cssAction,
      hasCssError: !!cssError,
    });

    throwIfAborted(options?.abortSignal);
    const pageFiles = [pagePath, appPath, errorPath, ...layouts.map(({ path }) => path)]
      .filter((path) => path !== undefined);
    return {
      slug,
      pagePath,
      pageType,
      layouts,
      providers,
      frontmatter,
      props: pageProps,
      params,
      layoutProps,
      buildVersion,
      ...(dependencySnapshot.cacheKey === "off"
        ? {}
        : { dependencyPinningCacheKey: dependencySnapshot.cacheKey }),
      appPath,
      errorPath,
      isolatedClientPage: pageIslandPlan ? true : undefined,
      requiresFullDocumentNavigation,
      releaseId: options?.releaseId,
      releaseAssetModules: buildReleaseAssetModules(options?.releaseAssetManifest, { pageFiles }),
      ...(options?.releaseAssetManifest?.links ? { listsOwnFiles: true } : {}),
      ...(isFileListPartial(options?.releaseAssetManifest, pageFiles)
        ? { hasPartialFileList: true }
        : {}),
      headings,
      css,
      cssAction,
      cssError,
      ...(dataResolution.serverData ? { serverData: true } : {}),
      ...(queryReads.ignoresLeftOutParams && ignoresLeftOutParams
        ? { ignoresLeftOutParams: true }
        : {}),
    };
  }

  private async extractMdxMetadata(
    pageType: PageDataResponse["pageType"],
    pageInfo: Awaited<ReturnType<PageResolver["resolvePage"]>>,
    slug: string,
    options: RenderOptions | undefined,
    params: Record<string, string | string[]>,
  ): Promise<MdxMetadataResult> {
    if (pageType !== "mdx") {
      return { frontmatter: {}, headings: [] };
    }

    try {
      // An isolated page is only compiled here, never imported.
      const bundleResult = rendersOnlyInWorker(options)
        ? await prepareMDXPageBundles(pageInfo, this.config.projectDir, {
          studioEmbed: options?.studioEmbed,
          abortSignal: options?.abortSignal,
        })
        : await this.config.pageRenderer.preparePageBundles(
          pageInfo,
          slug,
          undefined,
          {
            ...options,
            ...(Object.keys(params).length > 0 ? { params } : {}),
          },
        );

      const pageBundle = bundleResult.pageBundle;
      return {
        frontmatter: pageBundle && "frontmatter" in pageBundle
          ? (pageBundle as { frontmatter?: Record<string, unknown> }).frontmatter || {}
          : {},
        headings: pageBundle && "headings" in pageBundle
          ? (pageBundle as {
            headings?: Array<{ id: string; text: string; level: number }>;
          }).headings || []
          : [],
      };
    } catch (error) {
      // A cancelled request must fail here, not continue with empty metadata.
      throwIfAborted(options?.abortSignal);
      renderPipelineLog.error("Frontmatter/headings extraction failed", {
        slug,
        ...(contentSourceDiagnostic(error) ?? {
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        }),
      });
      return { frontmatter: {}, headings: [] };
    }
  }

  private async resolveAppPath(): Promise<string | undefined> {
    const { projectDir, adapter, config } = this.config;
    const path = await resolveAppComponentPath(projectDir, adapter, config);
    return path ? extractRelativePathShared(path, projectDir) : undefined;
  }

  /** Use the same build before middleware and in the page data the browser receives. */
  private async resolvePageBuild(options?: RenderOptions): Promise<BuildVersion> {
    const { isLocalProject } = this.config;
    const projectUpdated = await awaitAbortable(
      this.resolveProjectUpdatedAt(),
      options?.abortSignal,
    );
    const projectRevision = isLocalProject ? undefined : await awaitAbortable(
      this.resolveProjectRevision(options),
      options?.abortSignal,
    );
    return createBuildVersion(projectUpdated, { isLocalProject, projectRevision });
  }

  private async resolveProjectRevision(options?: RenderOptions): Promise<string | undefined> {
    if (
      options?.environment === "production" &&
      hasImmutableReleaseHydrationRuntime(options.releaseId)
    ) {
      return `release:${options.releaseId}`;
    }
    try {
      const fingerprint = await this.config.adapter.fs.getSourceSnapshotFingerprint?.();
      // Keep the source snapshot itself out of page data.
      return fingerprint ? await computeHash(`page-build:${fingerprint}`) : undefined;
    } catch {
      // An unavailable snapshot leaves the project timestamp as the fallback.
      return undefined;
    }
  }

  private async resolveProjectUpdatedAt(): Promise<string | undefined> {
    const fs = this.config.adapter?.fs;
    if (!fs || !isExtendedFSAdapter(fs) || !fs.isVeryfrontAdapter()) {
      return undefined;
    }

    type Project = { updated_at?: string } | undefined;
    const wrappedAdapter = fs.getUnderlyingAdapter() as {
      getProjectData?: () => Project | Promise<Project>;
    };
    return (await wrappedAdapter.getProjectData?.())?.updated_at;
  }

  private async resolvePageDataCss(
    slug: string,
    options: RenderOptions | undefined,
    projectUpdatedAt: string | undefined,
    dataResolution: DataResolutionResult,
  ): Promise<PageCssResult> {
    if (this.hasReadyReleaseCss(options)) {
      return {
        css: undefined,
        cssAction: "clear",
        cssError: undefined,
        ignoresLeftOutParams: true,
      };
    }

    const cssCacheKey = getPageCssCacheKey(
      options?.projectId,
      options?.environment,
      slug,
      projectUpdatedAt,
      options?.dependencyPinningCacheKey,
      options?.url?.origin,
    );

    const canShareCss = !urlHasUnkeyedQueryParams(
      options?.url ?? (options?.request ? new URL(options.request.url) : undefined),
      this.config.queryParamOptions,
    );
    const cachedCss = canShareCss ? getCachedPageCss(cssCacheKey) : undefined;
    if (cachedCss) {
      resolvePageDataLog.debug("CSS cache hit", { slug, cssLength: cachedCss.length });
      // Only styles that don't depend on the request are stored.
      return {
        css: cachedCss,
        cssAction: undefined,
        cssError: undefined,
        ignoresLeftOutParams: true,
      };
    }

    let cssSignal: AbortSignal | undefined;
    try {
      return await withDeadlineSignal(
        (signal) => {
          cssSignal = signal;
          return this.generatePageDataCss(
            slug,
            options,
            dataResolution,
            canShareCss ? cssCacheKey : null,
            signal,
          );
        },
        CSS_SSR_TIMEOUT_MS,
        `CSS SSR for ${slug}`,
        options?.abortSignal,
      );
    } catch (error) {
      // A cancelled request must fail, not resolve with a CSS error.
      throwIfAborted(options?.abortSignal);
      if (cssSignal?.aborted && error === cssSignal.reason) {
        // The page didn't finish, so nobody knows what it would have read.
        return {
          css: undefined,
          cssAction: undefined,
          cssError: undefined,
          ignoresLeftOutParams: false,
        };
      }
      // The page cannot be rendered here, or not now: its data without styles
      // would be cached as a good answer.
      if (
        rendersOnlyInWorker(options) &&
        (projectExecutionUnavailableDetail(error) !== undefined ||
          error instanceof WorkerPoolLimitError)
      ) {
        throw error;
      }
      const errorMessage = renderErrorForResponse(error).message;
      // Surface CSS generation failures instead of silently swallowing them.
      // This allows clients to show a warning or fall back gracefully.
      const renderError = error instanceof Error ? unwrapDataResponseMetadataError(error) : error;
      resolvePageDataLog.error("CSS generation failed", {
        slug,
        ...(contentSourceDiagnostic(renderError) ?? { error: errorMessage }),
        projectId: options?.projectId,
      });
      return {
        css: undefined,
        cssAction: undefined,
        cssError: `CSS generation failed: ${errorMessage}`,
        ignoresLeftOutParams: false,
      };
    }
  }

  // The render owns the waits. Shared CSS compilation can outlive it.
  private async generatePageDataCss(
    slug: string,
    options: RenderOptions | undefined,
    dataResolution: DataResolutionResult,
    cssCacheKey: string | null,
    signal: AbortSignal,
  ): Promise<PageCssResult> {
    const queryReads = new QueryReads();
    const cssRenderOptions: InternalRenderOptions = {
      ...options,
      queryReads,
      abortSignal: signal,
      delivery: "string",
      skipCacheCheck: true,
      skipCachePersist: true,
      [PRE_RESOLVED_DATA]: dataResolution,
    };

    const renderResult = await profilePhase(
      "page_data.css.render_html",
      () => awaitAbortable(this.renderPage(slug, cssRenderOptions), signal),
    );

    if (!renderResult?.html) {
      return {
        css: undefined,
        cssAction: undefined,
        cssError: undefined,
        ignoresLeftOutParams: false,
      };
    }

    let cssAction: PageDataResponse["cssAction"] | undefined;
    let css = await profilePhase(
      "page_data.css.extract_from_html",
      () =>
        awaitAbortable(
          this.resolveCssFromRenderedHtml(
            renderResult.html,
            options?.projectSlug ?? options?.projectId,
            signal,
          ),
          signal,
        ),
    );

    if (css) {
      resolvePageDataLog.debug("Reused SSR CSS for page data", {
        slug,
        cssLength: css.length,
        source: "rendered-html-hash",
      });
    } else if (hasRenderedReleaseAssetCss(renderResult.html)) {
      cssAction = "clear";
      resolvePageDataLog.debug("Skipped SPA CSS fallback; rendered HTML uses release CSS asset", {
        slug,
      });
    } else {
      css = await profilePhase(
        "page_data.css.generate_from_html",
        () =>
          awaitAbortable(this.generatePageCssFromHtml(slug, renderResult.html, options), signal),
      );
    }

    throwIfAborted(signal);
    // The key names neither the query nor the data that the page shows.
    const canStoreCss = queryReads.ignoresLeftOutParams &&
      options?.queryReads?.ignoresLeftOutParams === true;
    if (css && cssCacheKey !== null && canStoreCss) cachePageCss(cssCacheKey, css);
    return {
      css,
      cssAction,
      cssError: undefined,
      ignoresLeftOutParams: queryReads.ignoresLeftOutParams,
    };
  }

  private hasReadyReleaseCss(options: RenderOptions | undefined): boolean {
    if (options?.environment !== "production") return false;
    const releaseManifest = options.releaseAssetManifest !== undefined
      ? options.releaseAssetManifest
      : getReadyManifestForRender(options?.releaseId);
    return (releaseManifest?.css?.length ?? 0) > 0;
  }

  private async generatePageCssFromHtml(
    slug: string,
    html: string,
    options: RenderOptions | undefined,
  ): Promise<string | undefined> {
    const candidates = extractCandidates(html);
    const generatedCss = (await generateTailwindCSS(undefined, candidates, {
      projectSlug: options?.projectSlug,
    })).css;

    resolvePageDataLog.debug("Fell back to HTML candidate CSS generation", {
      slug,
      htmlLength: html.length,
      cssLength: generatedCss?.length || 0,
    });

    return generatedCss;
  }

  /**
   * Build a cache key that is safe for multi-tenant + query-param aware caching.
   * Returns null when request contains sensitive headers (Authorization/Cookie) or an
   * admitted application identity, and no explicit cacheKey override was provided, to
   * avoid leaking personalized HTML.
   *
   * Query param handling uses config.queryParamOptions for filtering (utm_*, gclid, etc.).
   */
  private buildCacheKey(
    slug: string,
    options: RenderOptions | undefined,
    dependencyPinningCacheKey: string,
    environmentSuffix = "",
  ): string | null {
    const url = options?.url ?? (options?.request ? new URL(options.request.url) : undefined);
    const composition: RenderCacheKeyComposition = {
      ...this.config.renderCacheKeyComposition,
      colorScheme: options?.colorScheme,
      reactRuntimeScope: options?.reactRuntimeCacheScope,
      requestOrigin: options?.cacheKey ? undefined : url?.origin,
    };
    const environment = options?.environment === "preview" ? "preview" : "production";
    if (urlHasUnkeyedQueryParams(url, this.config.queryParamOptions)) return null;
    if (options?.cacheKey) {
      const cacheKey = `${options.cacheKey}:environment-${environment}${environmentSuffix}`;
      return buildDependencyPinnedRenderCacheKey(
        cacheKey,
        dependencyPinningCacheKey,
        options.url?.origin,
        composition,
      );
    }
    // Trusted-proxy identities arrive via headers that are stripped from the
    // application request before this check runs, so an identity-bearing
    // render must never share the anonymous slug-based cache key.
    if (options?.applicationIdentity != null) return null;
    const req = options?.request;
    if (req) {
      if (requestHasCacheSensitiveState(req)) return null;
    }

    const baseKey = `${
      buildQueryAwareCacheKey(slug, url, this.config.queryParamOptions)
    }:environment-${environment}${environmentSuffix}`;
    return buildDependencyPinnedRenderCacheKey(
      baseKey,
      dependencyPinningCacheKey,
      url?.origin,
      composition,
    );
  }
}
