import { isLayoutDocumentsEnabled } from "#veryfront/rendering/layout-documents-setting.ts";
import { getPageFileListVariant } from "#veryfront/release-assets/page-file-lists-setting.ts";
import { relative } from "#veryfront/compat/path/index.ts";
import type { DocumentState } from "#veryfront/routing/page-data-address.ts";
import { isRSCEnabled } from "#veryfront/utils/feature-flags.ts";
import { serverClientBoundaryCacheScope } from "#veryfront/rendering/rsc/server-jsx/config.ts";
import { captureLocalReactPeers } from "#veryfront/platform/compat/react-paths.ts";
import { isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { getSSRReactRuntimeCacheScope } from "#veryfront/transforms/esm/http-cache-helpers.ts";
/**
 * Renderer
 *
 * A shared renderer that handles ANY project by injecting context at render time.
 * This eliminates the 7+ second cold start for new projects by sharing expensive
 * initialization (esbuild, MDX compiler) across all tenants.
 *
 * ## Architecture
 *
 * - **Shared Services** (initialized once, ~100ms):
 *   - ElementValidator - pure validation, no project state
 *   - CompilerService - late-binding MDX compilation
 *   - esbuild - already initialized by shared services
 *   - ContextAwareCacheCoordinator - cache with tenant-prefixed keys
 *
 * - **Per-Request Services** (created per-render, ~1ms):
 *   - PageResolver - needs projectDir, adapter, config
 *   - LayoutCollector - needs adapter, config
 *   - SSRRenderer - needs mode, adapter, projectDir
 *   - ComponentRegistry - needs projectId
 *   - etc.
 *
 * ## Tenant Isolation
 *
 * All tenant data is isolated through:
 * 1. Cache key prefixing (projectId:environment:releaseId:contentKey)
 * 2. Per-request service instances (no shared mutable state)
 * 3. RenderContext passed through the entire pipeline
 *
 * @module rendering/renderer
 */

import { rendererLogger } from "#veryfront/utils";
import { MDXCacheAdapter } from "#veryfront/transforms/mdx/index.ts";
import { INITIALIZATION_ERROR, SERVICE_OVERLOADED, VeryfrontError } from "#veryfront/errors";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import {
  buildQueryAwareCacheKey,
  buildRenderCachePrefix,
  type QueryParamCacheOptions,
} from "#veryfront/cache/keys.ts";
import {
  buildDependencyPinnedRenderCacheKey,
  type RenderCacheKeyComposition,
} from "#veryfront/cache/keys/dependency-pinning.ts";
import {
  getSharedCacheRequest,
  requestHasCacheSensitiveState,
  urlHasUnkeyedQueryParams,
} from "#veryfront/cache/request-cacheability.ts";
import { getEnvNumber } from "#veryfront/compat/process.ts";
import { environmentCacheSuffix } from "./environment-cache-suffix.ts";
import { getReleaseManifestForPage } from "#veryfront/modules/server/project-browser-modules.ts";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import {
  createRenderContext,
  createRenderContextFromEnriched,
  type CreateRenderContextOptions,
  type RenderContext,
} from "./context/render-context.ts";
import {
  areSharedServicesInitialized,
  getSharedServices,
  initializeSharedServices,
  setSharedCompileMDX,
  type SharedServicesOptions,
} from "./shared/shared-services.ts";
import {
  ContextAwareCacheCoordinator,
  type ContextAwareCacheOptions,
} from "./shared/context-aware-cache.ts";
import {
  createComponentRegistry,
  createLayoutCollector,
  createLayoutCompiler,
  createPageRenderer,
  createPageResolver,
  createSSRRenderer,
  createVirtualModuleSystem,
} from "./factories/service-factories.ts";
import { MDXCompiler } from "./orchestrator/mdx.ts";
import { LayoutOrchestrator } from "./orchestrator/layout.ts";
import { HTMLGenerator } from "./orchestrator/html.ts";
import { SSROrchestrator } from "./orchestrator/ssr-orchestrator.ts";
import { RenderPipeline } from "./orchestrator/pipeline.ts";
import {
  buildTimes,
  type IsolatedPageCheckResult,
  logIsolatedRenderCheck,
  logIsolatedRenderCheckFailure,
  logIsolatedRenderCheckLate,
} from "./orchestrator/isolated-page-check.ts";
import { ReleaseCheckQueue } from "./release-check-queue.ts";
import { getProjectRenderStage } from "./project-render-stage.ts";
import {
  isPreviewPageChecked,
  recordCheckedPreviewPage,
  recordEditedPreviewPage,
  recordReadyPages,
} from "./project-render-trial.ts";
import { PreviewPageChecks } from "./preview-page-checks.ts";
import { rendersOnlyInWorker } from "./ssr-isolation-gate.ts";
import { createLayoutComponentCache } from "./layouts/utils/component-loader.ts";
import type {
  PageDataResponse,
  PreviewVisit,
  RenderOptions,
  RenderResult,
} from "./orchestrator/types.ts";
import type { HandlerContext } from "#veryfront/types";
import type { EntityResolutionOptions } from "#veryfront/types/entities/getEntityInfo.ts";
import { isRequestFailure } from "./query-reads.ts";
import { getCapacityError, isCapacityError } from "./capacity-error.ts";
import {
  RenderPipelineTimeoutError,
  TimeoutError,
  withTimeoutThrow,
} from "./utils/stream-utils.ts";
import {
  Singleflight,
  type SingleflightControl,
  SingleflightFollowerLimitError,
} from "#veryfront/utils/singleflight.ts";
import {
  acquireProjectSlot,
  projectRenderCounts,
  releaseProjectSlot,
  RENDER_ACQUIRE_TIMEOUT_MS,
  RENDER_PER_PROJECT_LIMIT,
  RENDER_SINGLEFLIGHT_MAX_FOLLOWERS,
  renderSemaphore,
} from "./renderer-concurrency.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import {
  createDependencyPinningSource,
  resolveDependencyPinningSnapshot,
  resolveDependencyWritebackTarget,
} from "#veryfront/transforms/esm/package-registry.ts";
import { bindHtmlNonceFromCache, sealHtmlNonceForCache } from "#veryfront/html/nonce-injection.ts";
import {
  getAttachedDataResponseMetadata,
  unwrapDataResponseMetadataError,
} from "#veryfront/data/response-metadata.ts";
import { resolveSSRControlOutcome } from "./ssr-outcome.ts";

const logger = rendererLogger.component("renderer");
const IntrinsicDateNow = Date.now;

/**
 * Master timeout for entire render pipeline (must be less than REQUEST_TIMEOUT_MS).
 * Configurable via RENDER_TIMEOUT_MS env var for cold-start scenarios.
 * Default increased to 60s to handle cold-start module transforms.
 */
const DEFAULT_RENDER_PIPELINE_TIMEOUT_MS = 60_000;
const RENDER_PIPELINE_TIMEOUT_MS = getEnvNumber("RENDER_TIMEOUT_MS") ??
  DEFAULT_RENDER_PIPELINE_TIMEOUT_MS;

/** Default number of sibling production routes to warm after the first cacheable request. */
const DEFAULT_RENDER_PREWARM_MAX_ROUTES = 12;
/** Default low-impact background concurrency for production route prewarm. */
const DEFAULT_RENDER_PREWARM_CONCURRENCY = 1;
/** Bound remembered release contexts so multi-tenant processes cannot grow without limit. */
const RENDER_PREWARM_CONTEXT_MAX_ENTRIES = 500;

/** Pages whose shared render was no use lately: their requests render on their own. */
const ownRenderPages = new LRUCache<string, true>({ maxEntries: 1_000, ttlMs: 60_000 });
/** Total time allowed for checking the pages of one release in the background. */
const RELEASE_CHECK_TIMEOUT_MS = 10 * 60_000;
/** When the log says that a release still waits for its check. */
const RELEASE_CHECK_LATE_MS = 15 * 60_000;
/** How many releases may wait for their check, each holding what a render needs. */
const MAX_PENDING_RELEASE_CHECKS = 20;
/** How many releases are checked side by side, one page of theirs at a time. */
const MAX_RUNNING_RELEASE_CHECKS = 3;
/** Total time allowed for one background prewarm resolver probe batch. */
const RENDER_PREWARM_PROBE_BUDGET_MS = 5_000;
/**
 * Bound resolver probes per prewarm run to a small multiple of the route cap.
 * Tenant-controlled sources can surface many page-like candidates that never
 * resolve, so validation work must stay bounded alongside the render count.
 */
const RENDER_PREWARM_PROBE_MULTIPLIER = 4;
/**
 * Share of the probe budget reserved for the highest-priority candidates.
 * `selectPrewarmSlugs` ranks candidates against the slug being rendered, so the
 * prefix holds the route-family siblings that prewarming exists to warm; the
 * rest of the budget spreads across the remainder so an unresolvable prefix
 * cannot hide every valid route.
 */
const RENDER_PREWARM_PROBE_PREFIX_RATIO = 0.5;

type RenderAdmission = "foreground" | "background";
type PrewarmProbeResult = "resolvable" | "missing" | "timed-out";

const RENDER_PREWARM_MAX_ROUTES = getBoundedEnvNumber(
  "VERYFRONT_RENDER_PREWARM_MAX_ROUTES",
  DEFAULT_RENDER_PREWARM_MAX_ROUTES,
  0,
  100,
);
const RENDER_PREWARM_CONCURRENCY = getBoundedEnvNumber(
  "VERYFRONT_RENDER_PREWARM_CONCURRENCY",
  DEFAULT_RENDER_PREWARM_CONCURRENCY,
  1,
  8,
);

/**
 * Choose which prewarm candidates may reach the resolver once the candidate
 * list exceeds the probe budget.
 *
 * The budget is split in two so neither failure mode wins outright:
 *
 *  - a prioritized prefix keeps the route-family ordering `selectPrewarmSlugs`
 *    established, so siblings of the slug being rendered are still probed
 *    first instead of being thinned out by a uniform stride;
 *  - the remaining budget samples the suffix at an even stride and always ends
 *    on the final candidate, so a long unresolvable prefix cannot hide every
 *    route the selected router would accept.
 *
 * Sampling is positional rather than router-aware because `getAllPages()`
 * returns slugs without provenance. The prefix carries most of the weight
 * anyway: ranking is anchored on the currently rendering slug, which the
 * selected router already resolved, so its nearest neighbours come from that
 * same router in practice.
 */
function selectPrewarmProbeCandidates(slugs: string[], maxProbes: number): string[] {
  if (slugs.length <= maxProbes) return slugs;

  const prefixCount = Math.max(
    1,
    Math.min(
      maxProbes - 1,
      Math.floor(maxProbes * RENDER_PREWARM_PROBE_PREFIX_RATIO),
    ),
  );
  const sampleCount = maxProbes - prefixCount;
  const selected = new Array<string>(maxProbes);
  for (let prefixIndex = 0; prefixIndex < prefixCount; prefixIndex += 1) {
    selected[prefixIndex] = slugs[prefixIndex]!;
  }

  const lastIndex = slugs.length - 1;
  if (sampleCount === 1) {
    selected[prefixCount] = slugs[lastIndex]!;
    return selected;
  }

  // slugs.length > maxProbes, so the suffix is at least `sampleCount` wide and
  // the stride below never repeats an index.
  const suffixSpan = lastIndex - prefixCount;
  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
    const sourceIndex = prefixCount + Math.floor(
      (sampleIndex * suffixSpan) / (sampleCount - 1),
    );
    selected[prefixCount + sampleIndex] = slugs[sourceIndex]!;
  }
  return selected;
}

/**
 * Options for initializing the Renderer
 */
export interface RendererOptions {
  /** Shared services options */
  shared?: SharedServicesOptions;
  /** Cache options */
  cache?: ContextAwareCacheOptions;
}

/**
 * Cached render result for Singleflight deduplication.
 * Contains serializable cache data plus an uncached leader's stream.
 * Singleflight entries never carry streams because cache-sensitive renders bypass it.
 */
interface CachedRenderData {
  html: string;
  htmlNoncePlaceholder?: string;
  frontmatter: RenderResult["frontmatter"];
  headings?: RenderResult["headings"];
  ssrHash?: string;
  pageModule?: RenderResult["pageModule"];
  headers?: RenderResult["headers"];
  cookies?: RenderResult["cookies"];
  stream?: RenderResult["stream"];
  serverData?: boolean;
  ignoresLeftOutParams?: boolean;
}

function getStreamAllReady(stream: RenderResult["stream"]): Promise<unknown> | null {
  const allReady = (stream as { allReady?: unknown } | null | undefined)?.allReady;
  if (!allReady || typeof (allReady as { then?: unknown }).then !== "function") return null;
  return allReady as Promise<unknown>;
}

function createCacheRenderNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function getBoundedEnvNumber(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = getEnvNumber(name);
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function normalizeComparableSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!trimmed) return "/";
  const withoutTrailingSlash = trimmed.replace(/(?<!\/)\/+$/, "");
  const normalized = withoutTrailingSlash.startsWith("/")
    ? withoutTrailingSlash
    : `/${withoutTrailingSlash}`;
  return normalized || "/";
}

function isConcretePrewarmSlug(slug: string): boolean {
  const comparable = normalizeComparableSlug(slug);
  return !comparable.includes("[") && !comparable.includes("]") && !comparable.includes("*");
}

function prewarmSlugDepth(slug: string): number {
  const comparable = normalizeComparableSlug(slug);
  if (comparable === "/") return 0;
  return comparable.split("/").filter(Boolean).length;
}

function prewarmSlugSegments(slug: string): string[] {
  const comparable = normalizeComparableSlug(slug);
  if (comparable === "/") return [];
  return comparable.split("/").filter(Boolean);
}

function prewarmRouteFamilyRank(currentSlug: string, candidateSlug: string): number {
  const currentSegments = prewarmSlugSegments(currentSlug);
  if (currentSegments.length === 0) return 0;

  const candidateSegments = prewarmSlugSegments(candidateSlug);
  if (candidateSegments[0] !== currentSegments[0]) return 2;
  if (currentSegments.length < 2) return 0;

  return candidateSegments[1] === currentSegments[1] ? 0 : 1;
}

function selectPrewarmSlugs(
  currentSlug: string,
  pages: string[],
): string[] {
  const currentComparable = normalizeComparableSlug(currentSlug);
  const seen = new Set<string>();
  const candidates: Array<{ comparable: string }> = [];

  for (const page of pages) {
    if (!isConcretePrewarmSlug(page)) continue;

    const comparable = normalizeComparableSlug(page);
    if (comparable === currentComparable || seen.has(comparable)) continue;

    seen.add(comparable);
    candidates.push({ comparable });
  }

  candidates.sort((a, b) =>
    prewarmRouteFamilyRank(currentComparable, a.comparable) -
      prewarmRouteFamilyRank(currentComparable, b.comparable) ||
    prewarmSlugDepth(a.comparable) - prewarmSlugDepth(b.comparable) ||
    a.comparable.localeCompare(b.comparable)
  );

  return candidates.map(({ comparable }) => comparable);
}

/** What checking a page needs, and nothing else of the visit that asks for it. */
function isolatedRenderCheckOptions(ctx: RenderContext, options: RenderOptions): RenderOptions {
  return {
    projectId: ctx.projectId,
    releaseId: ctx.releaseId,
    environment: ctx.environment,
    dependencyPinningSource: options.dependencyPinningSource,
    dependencyPinningCacheKey: options.dependencyPinningCacheKey,
    dependencyPinningDependencies: options.dependencyPinningDependencies,
    dependencyPinningConfiguredVersions: options.dependencyPinningConfiguredVersions,
  };
}

/**
 * Renderer - Shared renderer for all projects
 *
 * Initialize once at startup, then use for any project by passing
 * a RenderContext to each render call.
 *
 * ## Singleflight Deduplication
 *
 * Uses Singleflight to deduplicate concurrent renders of the same page.
 * Key insight: We cache the HTML string, not the stream. Each caller gets
 * a fresh RenderResult with the same HTML but no stream (streams can only
 * be consumed once). This prevents "body already consumed" errors while
 * still avoiding duplicate render work.
 *
 * The Singleflight key includes cache prefix, slug, and colorScheme. The prefix
 * includes release and manifest version when a ready release asset manifest is
 * consumed, so JIT and manifest-backed renders never share in-flight work.
 */
export class Renderer {
  private cache: ContextAwareCacheCoordinator;
  private layoutComponentCache = createLayoutComponentCache();
  private initialized = false;
  private initializationPromise: Promise<void> | null = null;

  /**
   * Singleflight for render deduplication. Caches HTML string results so
   * concurrent requests for the same page share the render work.
   * Key format: {cachePrefix}:{slug}:{colorScheme}
   */
  private renderFlight = new Singleflight<CachedRenderData>();
  /** Lets foreground followers recover when a background leader fails fast at capacity. */
  private readonly renderFlightAdmissions = new Map<string, { admission: RenderAdmission }>();
  private productionPrewarmContexts = new Map<string, Promise<void>>();
  private readonly releaseChecks = new ReleaseCheckQueue({
    timeoutMs: RELEASE_CHECK_TIMEOUT_MS,
    lateMs: RELEASE_CHECK_LATE_MS,
    maxPending: MAX_PENDING_RELEASE_CHECKS,
    maxRunning: MAX_RUNNING_RELEASE_CHECKS,
  });
  /** Apart from the releases, so that neither takes the other's places. Both build one page at a time. */
  private readonly previewChecks = new PreviewPageChecks(
    new ReleaseCheckQueue({
      timeoutMs: RELEASE_CHECK_TIMEOUT_MS,
      lateMs: RELEASE_CHECK_LATE_MS,
      maxPending: MAX_PENDING_RELEASE_CHECKS,
      maxRunning: MAX_RUNNING_RELEASE_CHECKS,
    }),
  );
  /** Clock captured before tenant modules can replace `Date.now`. */
  private prewarmNow = IntrinsicDateNow;

  constructor(options: RendererOptions = {}) {
    this.cache = new ContextAwareCacheCoordinator(options.cache);
  }

  async initialize(options?: SharedServicesOptions): Promise<void> {
    if (this.initialized) return;
    if (this.initializationPromise) return this.initializationPromise;

    this.initializationPromise = (async () => {
      const startTime = performance.now();
      logger.debug("Initializing...");

      await initializeSharedServices(options);

      this.initialized = true;
      logger.debug("Initialized", {
        duration: `${(performance.now() - startTime).toFixed(2)}ms`,
      });
    })();

    await this.initializationPromise;
    this.initializationPromise = null;
  }

  renderPage(slug: string, ctx: RenderContext, options?: RenderOptions): Promise<RenderResult> {
    return this.renderPageWithAdmission(slug, ctx, options, "foreground");
  }

  private renderPageWithAdmission(
    slug: string,
    ctx: RenderContext,
    options: RenderOptions | undefined,
    admission: RenderAdmission,
  ): Promise<RenderResult> {
    return withSpan(
      "renderer.renderPage",
      async () => {
        if (!this.initialized) {
          throw INITIALIZATION_ERROR.create({
            detail: "Renderer not initialized. Call initialize() first.",
          });
        }

        const startTime = performance.now();
        // Before anything of the preview is read.
        const previewVersion = await this.readPreviewVersion(ctx);
        logger.debug("Rendering page", {
          slug,
          projectId: ctx.projectId,
          environment: ctx.environment,
        });

        const reactPeers = (!isNode && !isBun) || getRuntimeModuleLoader(ctx.adapter)
          ? undefined
          : options?.reactPeers ?? captureLocalReactPeers();
        const reactRuntimeCacheScope = serverClientBoundaryCacheScope(
          reactPeers ? await getSSRReactRuntimeCacheScope(reactPeers) : undefined,
          isRSCEnabled(ctx.config),
        );
        const releaseManifest = await this.resolveReleaseAssetManifest(ctx, options);
        const effectiveCtx = this.withEnvironmentCachePrefix(
          this.withManifestCachePrefix(ctx, releaseManifest),
          await environmentCacheSuffix(ctx),
        );
        const dependencyPinningSource = options?.dependencyPinningSource ??
          createDependencyPinningSource({
            projectDir: effectiveCtx.projectDir,
            adapter: effectiveCtx.adapter,
            isLocalProject: effectiveCtx.isLocalProject,
            projectId: effectiveCtx.projectId,
            projectSlug: effectiveCtx.projectSlug,
            contentSourceId: effectiveCtx.contentSourceId,
            releaseId: effectiveCtx.releaseId,
            branch: effectiveCtx.branch,
            config: effectiveCtx.config,
            dependencyWritebackToken: effectiveCtx.proxyToken,
            dependencyWritebackTarget: resolveDependencyWritebackTarget({
              environment: effectiveCtx.environment,
              isLocalProject: effectiveCtx.isLocalProject,
              releaseId: effectiveCtx.releaseId,
              branch: effectiveCtx.branch,
            }),
          });
        const dependencyPinningSnapshot = await resolveDependencyPinningSnapshot(
          dependencyPinningSource,
          options?.dependencyPinningCacheKey,
          options?.dependencyPinningDependencies,
          options?.dependencyPinningConfiguredVersions,
        );
        const effectiveOptions: RenderOptions = {
          ...options,
          trialStartedAt: startTime,
          reactPeers,
          reactRuntimeCacheScope,
          releaseAssetManifest: releaseManifest,
          dependencyPinningCacheKey: dependencyPinningSnapshot.cacheKey,
          dependencyPinningDependencies: dependencyPinningSnapshot.dependencies,
          dependencyPinningConfiguredVersions: dependencyPinningSnapshot.configuredVersions,
          dependencyPinningSource,
        };
        effectiveOptions.previewVisit = previewVersion &&
          this.describePreviewVisit(effectiveCtx, effectiveOptions, previewVersion.version);
        const sharedOptions = this.getSharedRenderOptions(slug, effectiveCtx, effectiveOptions);
        // The entry and every render that fills it belong to the address without the
        // params that the key leaves out.
        const entryOptions = sharedOptions ?? effectiveOptions;
        this.scheduleIsolatedRenderCheck(effectiveCtx, effectiveOptions);
        const cacheKey = this.buildCacheKey(slug, effectiveCtx, entryOptions);
        const cacheResult = cacheKey !== null
          ? await this.cache.checkCache(
            slug,
            effectiveCtx,
            effectiveOptions?.colorScheme,
            cacheKey,
            effectiveOptions?.nonce,
            effectiveOptions.cacheKey ? "alias" : "route",
          )
          : { hit: false, cacheKey: "", status: "miss" as const, lookupDurationMs: 0 };

        const callerSignal = effectiveOptions.abortSignal ?? effectiveOptions.request?.signal;
        const render = (options: RenderOptions, key: string | null, rerenderFollower = true) =>
          this.doRenderPage(
            slug,
            effectiveCtx,
            options,
            startTime,
            key,
            callerSignal,
            admission,
            true,
            rerenderFollower,
          );
        // No other request may get this result, so the response isn't cacheable either.
        const renderOwn = async (repeatsFailure = false): Promise<RenderResult> => ({
          ...await render({ ...effectiveOptions, repeatsFailure }, null),
          serverData: true,
        });

        if (cacheResult.hit && cacheResult.cachedResult) {
          logger.debug("Cache hit", {
            slug,
            projectId: effectiveCtx.projectId,
            colorScheme: effectiveOptions?.colorScheme,
            status: cacheResult.status,
            duration: `${(performance.now() - startTime).toFixed(2)}ms`,
          });
          if (sharedOptions !== null && !cacheResult.cachedResult.ignoresLeftOutParams) {
            return await renderOwn();
          }
          if (cacheResult.status === "stale") {
            this.scheduleProductionRenderRefresh(slug, effectiveCtx, entryOptions, cacheKey);
          } else {
            this.scheduleProductionRenderPrewarm(slug, effectiveCtx, entryOptions, cacheKey);
          }
          return cacheResult.cachedResult;
        }

        if (sharedOptions !== null && cacheKey !== null) {
          const ownPageKey = this.getSingleflightKey(slug, effectiveCtx);
          if (ownRenderPages.has(ownPageKey)) return await renderOwn();
          const result = await this.renderShared(
            // The page may render again for the request's own address, so it renders here.
            () => render({ ...sharedOptions, trialStartedAt: undefined }, cacheKey, false),
            callerSignal,
          );
          if (result === "dependent" || result === "failed") {
            ownRenderPages.set(ownPageKey, true);
            return await renderOwn(result === "failed");
          }
          this.scheduleProductionRenderPrewarm(slug, effectiveCtx, sharedOptions, cacheKey);
          return result;
        }
        const result = await render(effectiveOptions, cacheKey);
        this.scheduleProductionRenderPrewarm(slug, effectiveCtx, effectiveOptions, cacheKey);
        return result;
      },
      {
        "renderer.slug": slug,
        "renderer.projectId": ctx.projectId,
        "renderer.environment": ctx.environment,
      },
    );
  }

  /**
   * Options for the address that the cache entry of this request stands for, or null when
   * the request is for that address itself or has no entry.
   */
  private getSharedRenderOptions(
    slug: string,
    ctx: RenderContext,
    options: RenderOptions,
  ): RenderOptions | null {
    const url = options.url ?? (options.request ? new URL(options.request.url) : undefined);
    // The key names the color scheme, but not that a param chose it.
    if (!url || options.cacheKey || options.studioEmbed || options.colorSchemeFromParam) {
      return null;
    }
    if (options.params || options.props) return null;
    const method = options.request?.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") return null;
    const shared = getSharedCacheRequest(
      options.request,
      url,
      ctx.config?.cache?.queryParams as QueryParamCacheOptions | undefined,
    );
    if (!shared) return null;
    const sharedOptions = { ...options, ...shared };
    return this.buildCacheKey(slug, ctx, sharedOptions) === null ? null : sharedOptions;
  }

  /** Run a shared render, or say why its outcome can depend on the request. */
  private async renderShared(
    render: () => Promise<RenderResult>,
    callerSignal: AbortSignal | undefined,
  ): Promise<RenderResult | "dependent" | "failed"> {
    try {
      const result = await render();
      const isOwn = !result.ignoresLeftOutParams || result.serverData ||
        (result.cookies?.length ?? 0) > 0 ||
        Object.keys(result.headers ?? {}).length > 0;
      return isOwn ? "dependent" : result;
    } catch (error) {
      if (isCapacityError(error) || callerSignal?.aborted) throw error;
      return "failed";
    }
  }

  private async resolveReleaseAssetManifest(
    ctx: RenderContext,
    options?: RenderOptions,
  ): Promise<ReleaseAssetManifest | null> {
    if (options?.releaseAssetManifest !== undefined) {
      return options.releaseAssetManifest;
    }
    if (ctx.environment !== "production") return null;
    return await getReleaseManifestForPage(ctx.releaseId, {
      ...ctx,
      studioEmbed: options?.studioEmbed,
    });
  }

  private withEnvironmentCachePrefix(ctx: RenderContext, suffix: string): RenderContext {
    // A page rendered ahead of time starts from a context that has it already.
    if (ctx.cachePrefix.endsWith(suffix)) return ctx;
    return { ...ctx, cachePrefix: ctx.cachePrefix + suffix };
  }

  private withManifestCachePrefix(
    ctx: RenderContext,
    releaseManifest: ReleaseAssetManifest | null,
  ): RenderContext {
    if (!releaseManifest || ctx.environment !== "production") return ctx;
    const releaseKey = ctx.releaseId ?? ctx.contentSourceId.replace(/^release-/, "");
    return {
      ...ctx,
      cachePrefix: buildRenderCachePrefix(
        ctx.projectId,
        ctx.environment,
        releaseKey,
        ctx.mode,
        releaseManifest.manifestVersion,
        isLayoutDocumentsEnabled(),
        getPageFileListVariant(ctx.projectId, releaseManifest),
      ),
    };
  }

  /**
   * Build a Singleflight key for render deduplication.
   * Includes all context that affects rendering output.
   */
  private getSingleflightKey(
    slug: string,
    ctx: RenderContext,
    colorScheme?: "light" | "dark",
  ): string {
    return `${ctx.cachePrefix}:${slug}:${colorScheme ?? "default"}`;
  }

  /**
   * Compute a cache key that is query-aware and avoids caching personalized responses
   * (Authorization / Cookie / x-api-key / admitted application identity) unless the
   * caller explicitly provides one.
   *
   * Query param handling is configurable via `config.cache.queryParams`:
   * - "ignore-all": Ignore all query params (pages share cache regardless of URL params)
   * - "include-all": Include all query params (each unique query = separate cache)
   * - "include-list": Only include specified params
   * - "exclude-list": Exclude common tracking/cache-busting params (default)
   */
  private buildCacheKey(
    slug: string,
    ctx: RenderContext,
    options?: RenderOptions,
  ): string | null {
    const url = options?.url ?? (options?.request ? new URL(options.request.url) : undefined);
    const queryParamOptions = ctx.config?.cache?.queryParams as QueryParamCacheOptions | undefined;
    if (urlHasUnkeyedQueryParams(url, queryParamOptions)) return null;
    if (options?.cacheKey) {
      return this.withDependencyPinningCacheKey(
        options.cacheKey,
        options.dependencyPinningCacheKey,
        options.url?.origin,
        {
          backendPrefix: "render",
          cachePrefix: ctx.cachePrefix,
          addPagePrefix: true,
          colorScheme: options.colorScheme,
          reactRuntimeScope: options.reactRuntimeCacheScope,
        },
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

    const baseCacheKey = buildQueryAwareCacheKey(slug, url, queryParamOptions);
    return this.withDependencyPinningCacheKey(
      baseCacheKey,
      options?.dependencyPinningCacheKey,
      url?.origin,
      {
        backendPrefix: "render",
        cachePrefix: ctx.cachePrefix,
        addPagePrefix: true,
        colorScheme: options?.colorScheme,
        reactRuntimeScope: options?.reactRuntimeCacheScope,
        requestOrigin: url?.origin,
      },
    );
  }

  private withDependencyPinningCacheKey(
    cacheKey: string,
    dependencyPinningCacheKey: string | undefined,
    moduleServerOrigin?: string,
    composition?: RenderCacheKeyComposition,
  ): string {
    return buildDependencyPinnedRenderCacheKey(
      cacheKey,
      dependencyPinningCacheKey,
      moduleServerOrigin,
      composition,
    );
  }

  private scheduleProductionRenderPrewarm(
    currentSlug: string,
    ctx: RenderContext,
    options: RenderOptions | undefined,
    cacheKey: string | null,
  ): void {
    if (!this.shouldScheduleProductionPrewarm(ctx, options, cacheKey)) return;

    const prewarmKey = this.getProductionPrewarmKey(ctx, options);
    if (this.productionPrewarmContexts.has(prewarmKey)) return;

    const prewarmOptions = this.buildCanonicalPrewarmOptions(ctx, options);
    let resolvePromise!: () => void;
    let rejectPromise!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    this.rememberProductionPrewarm(prewarmKey, promise);

    queueMicrotask(() => {
      void this.runProductionRenderPrewarm(currentSlug, ctx, prewarmOptions)
        .then(resolvePromise, rejectPromise);
    });

    promise.catch((error) => {
      this.productionPrewarmContexts.delete(prewarmKey);
      logger.warn("Production render prewarm failed", {
        projectId: ctx.projectId,
        releaseId: ctx.releaseId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * Check the pages of a chosen project's release in this process. Nothing a
   * visitor gets depends on the result.
   */
  private scheduleIsolatedRenderCheck(ctx: RenderContext, options: RenderOptions): void {
    const { projectId, releaseId } = ctx;
    if (ctx.environment !== "production" || ctx.mode !== "production" || !releaseId) return;
    if (!getProjectRenderStage(projectId)) return;

    const checkOptions = isolatedRenderCheckOptions(ctx, options);
    const release = { projectId, releaseId };
    const pages: IsolatedPageCheckResult[] = [];
    this.releaseChecks.add(
      { project: projectId ?? "", release: releaseId },
      async (abortSignal, paused) => {
        const { pipeline } = this.createServicesForContext(ctx);
        await pipeline.checkIsolatedRender({ ...checkOptions, abortSignal }, pages, paused);
        abortSignal.throwIfAborted();
        recordReadyPages(
          release,
          pages.filter(({ problems }) => problems?.length === 0).map(({ path }) => path),
          buildTimes(pages),
        );
        logIsolatedRenderCheck(release, pages, ctx.projectDir);
        if (pages.some(({ problems }) => problems === null)) return "incomplete";
      },
      (error) => {
        logIsolatedRenderCheck(release, pages, ctx.projectDir, true);
        logIsolatedRenderCheckFailure(release, error);
      },
      () => logIsolatedRenderCheckLate(release),
    );
  }

  /** The version of a preview whose project's previews are checked or tried. */
  private async readPreviewVersion(
    ctx: RenderContext,
  ): Promise<{ version: number | undefined } | undefined> {
    if (ctx.environment !== "preview" || ctx.isLocalProject) return undefined;
    const stage = getProjectRenderStage(ctx.projectId, "preview");
    if (stage !== "check" && stage !== "trial") return undefined;
    try {
      return { version: await ctx.adapter.fs.getSourceSnapshotVersion?.() };
    } catch {
      return { version: undefined };
    }
  }

  /** Check a page of the preview in this process once it is visited. No visitor waits for it. */
  private describePreviewVisit(
    ctx: RenderContext,
    options: RenderOptions,
    version: number | undefined,
  ): PreviewVisit {
    const { projectId, contentSourceId: source } = ctx;
    const isCurrent = async () =>
      version !== undefined && await ctx.adapter.fs.getSourceSnapshotVersion?.() === version;
    const preview = { source, version, isCurrent };
    if (version === undefined) return { ...preview, onPage: () => {} };

    const release = { projectId, releaseId: undefined, preview };
    const checkOptions = {
      ...isolatedRenderCheckOptions(ctx, options),
      // The embedded view compiles some pages differently.
      studioEmbed: options.studioEmbed,
    };
    const onPage = (path: string) => {
      if (isPreviewPageChecked(release, path)) return;
      const logged = {
        projectId,
        preview: source,
        page: relative(ctx.projectDir, path),
      };
      this.previewChecks.add({ projectId, source, version, path }, {
        isCurrent,
        run: async (abortSignal, paused) => {
          const { pipeline } = this.createServicesForContext(ctx);
          const pages: IsolatedPageCheckResult[] = [];
          await pipeline.checkIsolatedRender({ ...checkOptions, abortSignal }, pages, paused, path);
          return pages;
        },
        onChecked: (pages) => {
          logIsolatedRenderCheck(logged, pages, ctx.projectDir);
          // Without a result the file is no page on its own.
          const problems = pages.length === 0 ? undefined : pages[0]?.problems;
          if (problems === null) return false;
          recordCheckedPreviewPage(release, path, problems?.length === 0, buildTimes(pages));
          return true;
        },
        onEdited: () => recordEditedPreviewPage(release, path),
        onError: (error) => logIsolatedRenderCheckFailure(logged, error),
        onLate: () => logIsolatedRenderCheckLate(logged),
      });
    };
    return { ...preview, onPage };
  }

  private shouldScheduleProductionPrewarm(
    ctx: RenderContext,
    options: RenderOptions | undefined,
    cacheKey: string | null,
  ): boolean {
    if (RENDER_PREWARM_MAX_ROUTES <= 0) return false;
    return this.shouldScheduleProductionStaleRefresh(ctx, options, cacheKey);
  }

  private shouldScheduleProductionStaleRefresh(
    ctx: RenderContext,
    options: RenderOptions | undefined,
    cacheKey: string | null,
  ): boolean {
    if (cacheKey === null) return false;
    if (ctx.environment !== "production" || ctx.mode !== "production") return false;
    if (!ctx.adapter?.fs) return false;
    if (options?.studioEmbed) return false;
    if (options?.params || options?.props) return false;
    return true;
  }

  private getProductionPrewarmKey(
    ctx: RenderContext,
    options?: RenderOptions,
  ): string {
    // Share one prewarm batch per release and runtime across all request
    // origins. Each rendered page still uses its own origin in buildCacheKey.
    return this.withDependencyPinningCacheKey(
      `${ctx.cachePrefix}:canonical`,
      options?.dependencyPinningCacheKey,
      undefined,
      { reactRuntimeScope: options?.reactRuntimeCacheScope },
    );
  }

  private rememberProductionPrewarm(key: string, promise: Promise<void>): void {
    while (this.productionPrewarmContexts.size >= RENDER_PREWARM_CONTEXT_MAX_ENTRIES) {
      const oldest = this.productionPrewarmContexts.keys().next().value;
      if (oldest === undefined) break;
      this.productionPrewarmContexts.delete(oldest);
    }
    this.productionPrewarmContexts.set(key, promise);
  }

  private buildCanonicalPrewarmOptions(
    ctx: RenderContext,
    options?: RenderOptions,
  ): RenderOptions {
    const sourceUrl = options?.url ??
      (options?.request ? new URL(options.request.url) : undefined);
    const canonicalUrl = sourceUrl ? new URL("/", sourceUrl) : undefined;

    return {
      environment: ctx.environment,
      projectId: ctx.projectId,
      projectSlug: ctx.projectSlug,
      contentSourceId: ctx.contentSourceId,
      releaseId: ctx.releaseId,
      releaseAssetManifest: options?.releaseAssetManifest ?? null,
      reactPeers: options?.reactPeers,
      reactRuntimeCacheScope: options?.reactRuntimeCacheScope,
      dependencyPinningCacheKey: options?.dependencyPinningCacheKey,
      dependencyPinningDependencies: options?.dependencyPinningDependencies,
      dependencyPinningConfiguredVersions: options?.dependencyPinningConfiguredVersions,
      noHmr: options?.noHmr,
      forceProductionScripts: options?.forceProductionScripts,
      // Background HTML still needs nonce slots so a later request can bind
      // them to its own CSP. This value is never sent in a response and is
      // sealed into the cache representation immediately after rendering.
      nonce: createCacheRenderNonce(),
      url: canonicalUrl,
    };
  }

  private buildRoutePrewarmOptions(
    slug: string,
    options: RenderOptions,
  ): RenderOptions {
    if (!options.url) return options;

    const url = new URL(normalizeComparableSlug(slug), options.url);
    return {
      ...options,
      url,
      request: new Request(url, {
        method: "GET",
        headers: { accept: "text/html" },
      }),
    };
  }

  private buildStaleRefreshOptions(
    ctx: RenderContext,
    options?: RenderOptions,
  ): RenderOptions {
    return {
      ...this.buildCanonicalPrewarmOptions(ctx, options),
      request: options?.request,
      url: options?.url,
      cacheKey: options?.cacheKey,
      colorScheme: options?.colorScheme,
      colorSchemeFromParam: options?.colorSchemeFromParam,
      colorSchemeFromHeader: options?.colorSchemeFromHeader,
    };
  }

  private scheduleProductionRenderRefresh(
    slug: string,
    ctx: RenderContext,
    options: RenderOptions | undefined,
    cacheKey: string | null,
  ): void {
    if (!this.shouldScheduleProductionStaleRefresh(ctx, options, cacheKey)) return;

    const refreshKey = `${ctx.cachePrefix}:refresh:${cacheKey}`;
    if (this.productionPrewarmContexts.has(refreshKey)) return;

    const refreshOptions = this.buildStaleRefreshOptions(ctx, options);
    let resolvePromise!: () => void;
    let rejectPromise!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    this.rememberProductionPrewarm(refreshKey, promise);

    setTimeout(() => {
      void this.doRenderPage(
        slug,
        ctx,
        refreshOptions,
        performance.now(),
        cacheKey,
        undefined,
        "background",
      )
        .then(() => {
          this.scheduleProductionRenderPrewarm(slug, ctx, refreshOptions, cacheKey);
          resolvePromise();
        }, rejectPromise);
    }, 0);

    promise.finally(() => {
      this.productionPrewarmContexts.delete(refreshKey);
    }).catch((error) => {
      if (error instanceof VeryfrontError && error.slug === "service-overloaded") {
        logger.debug("Production stale render refresh skipped at capacity", {
          slug,
          projectId: ctx.projectId,
          releaseId: ctx.releaseId,
        });
        return;
      }
      logger.warn("Production stale render refresh failed", {
        slug,
        projectId: ctx.projectId,
        releaseId: ctx.releaseId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async runProductionRenderPrewarm(
    currentSlug: string,
    ctx: RenderContext,
    options: RenderOptions,
  ): Promise<void> {
    if (RENDER_PREWARM_MAX_ROUTES <= 0) return;

    const pages = await this.getAllPages(ctx);
    const candidateSlugs = selectPrewarmSlugs(currentSlug, pages);
    const slugs = await this.filterResolvablePrewarmSlugs(
      ctx,
      candidateSlugs,
      RENDER_PREWARM_MAX_ROUTES,
    );
    if (slugs.length === 0) return;

    logger.debug("Production render prewarm started", {
      projectId: ctx.projectId,
      releaseId: ctx.releaseId,
      currentSlug,
      routeCount: slugs.length,
      concurrency: RENDER_PREWARM_CONCURRENCY,
    });

    let nextIndex = 0;
    const workerCount = Math.min(RENDER_PREWARM_CONCURRENCY, slugs.length);

    const runWorker = async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= slugs.length) return;

        const slug = slugs[index]!;
        try {
          await this.renderPageWithAdmission(
            slug,
            ctx,
            this.buildRoutePrewarmOptions(slug, options),
            "background",
          );
        } catch (error) {
          if (error instanceof VeryfrontError && error.slug === "service-overloaded") {
            logger.debug("Production render prewarm route skipped at capacity", {
              slug,
              projectId: ctx.projectId,
              releaseId: ctx.releaseId,
            });
            continue;
          }
          logger.warn("Production render prewarm route failed", {
            slug,
            projectId: ctx.projectId,
            releaseId: ctx.releaseId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    logger.debug("Production render prewarm finished", {
      projectId: ctx.projectId,
      releaseId: ctx.releaseId,
      routeCount: slugs.length,
    });
  }

  private async doRenderPage(
    slug: string,
    ctx: RenderContext,
    options: RenderOptions | undefined,
    startTime: number,
    cacheKey: string | null,
    callerSignal: AbortSignal | undefined,
    admission: RenderAdmission,
    retryBackgroundOverload = true,
    // False when the caller handles a request-specific outcome of a joined render itself.
    rerenderFollower = true,
  ): Promise<RenderResult> {
    const effectiveKey = cacheKey ?? crypto.randomUUID();
    const flightKey = this.getSingleflightKey(effectiveKey, ctx, options?.colorScheme);
    const isFollower = cacheKey !== null ? this.renderFlight.has(flightKey) : false;
    const leaderAdmission = isFollower
      ? this.renderFlightAdmissions.get(flightKey)?.admission
      : admission;

    const runRender = async (control?: SingleflightControl) => {
      const flightAdmission = { admission };
      if (cacheKey !== null) {
        this.renderFlightAdmissions.set(flightKey, flightAdmission);
      }
      try {
        return await this.runRenderWithCapacity(
          slug,
          ctx,
          options,
          startTime,
          cacheKey,
          control?.signal ?? callerSignal,
          admission,
        );
      } catch (error) {
        if (error instanceof TimeoutError) {
          logger.error("Render pipeline timeout - aborting", {
            slug,
            projectId: ctx.projectId,
            timeoutMs: RENDER_PIPELINE_TIMEOUT_MS,
          });
        }
        throw error;
      } finally {
        if (
          cacheKey !== null &&
          this.renderFlightAdmissions.get(flightKey) === flightAdmission
        ) {
          this.renderFlightAdmissions.delete(flightKey);
        }
      }
    };

    let cachedData: CachedRenderData;
    try {
      cachedData = cacheKey !== null
        ? await this.renderFlight.do(flightKey, runRender, {
          maxFollowers: RENDER_SINGLEFLIGHT_MAX_FOLLOWERS,
          signal: callerSignal,
          cancelWhenUnobserved: true,
        })
        : await runRender();
    } catch (error) {
      if (error instanceof SingleflightFollowerLimitError) {
        throw SERVICE_OVERLOADED.create({
          detail: "Render request capacity exhausted. Try again shortly.",
          context: {
            slug,
            projectId: ctx.projectId,
            limit: RENDER_SINGLEFLIGHT_MAX_FOLLOWERS,
          },
        });
      }
      const attachedMetadata = error instanceof Error ? getAttachedDataResponseMetadata(error) : {};
      const attachedCookies = attachedMetadata.cookies;
      const unwrappedError = error instanceof Error
        ? unwrapDataResponseMetadataError(error)
        : error;
      const controlOutcome = resolveSSRControlOutcome(unwrappedError) ??
        resolveSSRControlOutcome(error);
      const controlCookies = controlOutcome?.cookies;
      const attachedHeaders = attachedMetadata.headers;
      const controlHeaders = controlOutcome?.headers;
      const capacityError = isFollower && isRequestFailure(error) ? getCapacityError(error) : null;
      // Another try adds load.
      if (capacityError !== null) throw capacityError;
      if (
        isFollower && rerenderFollower &&
        (isRequestFailure(error) ||
          (attachedCookies?.length ?? 0) > 0 ||
          (controlCookies?.length ?? 0) > 0 ||
          Object.keys(attachedHeaders ?? {}).length > 0 ||
          (typeof controlHeaders === "object" && controlHeaders !== null &&
            Object.keys(controlHeaders).length > 0))
      ) {
        logger.debug("Rerendering follower after a request-specific render failure", {
          slug,
          projectId: ctx.projectId,
        });
        return await this.doRenderPage(
          slug,
          ctx,
          { ...options, repeatsFailure: true },
          startTime,
          null,
          callerSignal,
          admission,
          false,
        );
      }
      if (
        retryBackgroundOverload &&
        admission === "foreground" &&
        isFollower &&
        leaderAdmission === "background" &&
        error instanceof VeryfrontError &&
        error.slug === "service-overloaded"
      ) {
        // Background leaders never wait for capacity. Give a foreground follower
        // its own bounded admission attempt instead of inheriting that fail-fast result.
        return await this.doRenderPage(
          slug,
          ctx,
          options,
          startTime,
          cacheKey,
          callerSignal,
          admission,
          false,
          rerenderFollower,
        );
      }
      throw error;
    }

    if (
      isFollower && rerenderFollower &&
      (cachedData.cookies?.length || Object.keys(cachedData.headers ?? {}).length > 0 ||
        cachedData.serverData)
    ) {
      // Response metadata and getServerData output belong to the request that
      // produced them, so a follower renders its own.
      logger.debug("Rerendering follower after a request-specific render", {
        slug,
        projectId: ctx.projectId,
      });
      return await this.doRenderPage(
        slug,
        ctx,
        options,
        startTime,
        null,
        callerSignal,
        admission,
        false,
      );
    }

    if (isFollower) {
      logger.debug("Render deduplicated (follower)", {
        slug,
        projectId: ctx.projectId,
        duration: `${(performance.now() - startTime).toFixed(2)}ms`,
        htmlLength: cachedData.html?.length ?? 0,
      });
    }

    return {
      html: bindHtmlNonceFromCache(
        cachedData.html,
        cachedData.htmlNoncePlaceholder,
        options?.nonce,
      ),
      frontmatter: cachedData.frontmatter,
      headings: cachedData.headings,
      ssrHash: cachedData.ssrHash,
      pageModule: cachedData.pageModule,
      ...(cachedData.headers ? { headers: cachedData.headers } : {}),
      ...(cachedData.cookies ? { cookies: cachedData.cookies } : {}),
      ...(cachedData.serverData ? { serverData: true } : {}),
      ...(cachedData.ignoresLeftOutParams ? { ignoresLeftOutParams: true } : {}),
      stream: cachedData.stream ?? null,
    };
  }

  private async runRenderWithCapacity(
    slug: string,
    ctx: RenderContext,
    options: RenderOptions | undefined,
    startTime: number,
    cacheKey: string | null,
    callerSignal: AbortSignal | undefined,
    admission: RenderAdmission,
  ): Promise<CachedRenderData> {
    const admissionStartedAt = performance.now();
    const admissionSignal = callerSignal;
    const waitForCapacity = admission === "foreground";
    const projectAcquired = await acquireProjectSlot(ctx.projectId, {
      wait: waitForCapacity,
      timeoutMs: waitForCapacity ? RENDER_ACQUIRE_TIMEOUT_MS : 0,
      ...(admissionSignal ? { signal: admissionSignal } : {}),
    });

    if (!projectAcquired) {
      const activeCount = projectRenderCounts.get(ctx.projectId) ?? 0;
      const context = {
        slug,
        projectId: ctx.projectId,
        activeRenders: activeCount,
        limit: RENDER_PER_PROJECT_LIMIT,
        admission,
      };
      if (admission === "background") {
        logger.debug("Background render skipped at per-project capacity", context);
      } else {
        logger.warn("Per-project render admission exhausted", context);
      }
      throw SERVICE_OVERLOADED.create({
        detail:
          `Per-project render admission exhausted (${activeCount}/${RENDER_PER_PROJECT_LIMIT} active). Try again shortly.`,
        context,
      });
    }

    let globalAcquired = false;
    try {
      const elapsedAdmissionMs = performance.now() - admissionStartedAt;
      const globalWaitMs = waitForCapacity
        ? Math.max(0, RENDER_ACQUIRE_TIMEOUT_MS - elapsedAdmissionMs)
        : 0;
      globalAcquired = await renderSemaphore.tryAcquire(globalWaitMs, {
        ...(admissionSignal ? { signal: admissionSignal } : {}),
      });

      if (!globalAcquired) {
        const context = {
          slug,
          projectId: ctx.projectId,
          waiting: renderSemaphore.waiting,
          available: renderSemaphore.available,
          admission,
        };
        if (admission === "background") {
          logger.debug("Background render skipped at global capacity", context);
        } else {
          logger.warn("Global render admission exhausted", context);
        }
        throw SERVICE_OVERLOADED.create({
          detail:
            `Render admission exhausted (${renderSemaphore.waiting} waiting). Service is overloaded.`,
          context,
        });
      }

      const services = this.createServicesForContext(
        ctx,
        options?.colorScheme,
        options?.cacheKey ? "alias" : "route",
      );
      const renderAbortController = new AbortController();
      const request = cacheKey !== null && options?.request
        ? new Request(options.request, { signal: renderAbortController.signal })
        : options?.request;
      const renderToReady = async (): Promise<RenderResult> => {
        const result = await services.pipeline.renderPage(slug, {
          ...options,
          request,
          abortSignal: renderAbortController.signal,
          delivery: cacheKey === null ? options?.delivery : "string",
          projectId: ctx.projectId,
          projectSlug: ctx.projectSlug,
          environment: ctx.environment,
          contentSourceId: ctx.contentSourceId,
          releaseId: ctx.releaseId,
          skipCacheCheck: true,
          skipCachePersist: true,
        });
        if (cacheKey === null) {
          const allReady = getStreamAllReady(result.stream);
          if (allReady) {
            // Keep admission and the render deadline active through streamed
            // work. A readiness rejection reports an error, not producer
            // completion, so cancel the stream before releasing either slot.
            try {
              await allReady;
            } catch (error) {
              renderAbortController.abort(error);
              try {
                await result.stream?.cancel(error);
              } catch (cancelError) {
                logger.warn("Failed to cancel streamed render after readiness failure", {
                  slug,
                  projectId: ctx.projectId,
                  error: cancelError instanceof Error ? cancelError.message : cancelError,
                });
              }
              throw error;
            }
          }
        }
        return result;
      };
      const result = await withTimeoutThrow(
        renderToReady(),
        RENDER_PIPELINE_TIMEOUT_MS,
        `Render pipeline for ${ctx.projectId}:${slug}`,
        {
          timeoutErrorClass: RenderPipelineTimeoutError,
          signal: callerSignal,
          onAbort: (reason) => renderAbortController.abort(reason),
          onTimeout: (error) => renderAbortController.abort(error),
        },
      );

      // A getServerData render reflects one request: never store it.
      if (
        cacheKey !== null &&
        !result.cookies?.length &&
        Object.keys(result.headers ?? {}).length === 0 &&
        !result.serverData
      ) {
        await this.cache.persistResult(
          result,
          slug,
          ctx,
          options?.colorScheme,
          cacheKey,
          options?.nonce,
          options?.cacheKey ? "alias" : "route",
        );
      }

      logger.debug("Render complete (leader)", {
        slug,
        projectId: ctx.projectId,
        duration: `${(performance.now() - startTime).toFixed(2)}ms`,
        htmlLength: result.html?.length ?? 0,
      });

      const sealedHtml = cacheKey === null
        ? { html: result.html }
        : sealHtmlNonceForCache(result.html, options?.nonce);
      return {
        html: sealedHtml.html,
        ...(sealedHtml.placeholder === undefined
          ? {}
          : { htmlNoncePlaceholder: sealedHtml.placeholder }),
        frontmatter: result.frontmatter,
        headings: result.headings,
        ssrHash: result.ssrHash,
        pageModule: result.pageModule,
        ...(result.headers ? { headers: result.headers } : {}),
        ...(result.cookies ? { cookies: result.cookies } : {}),
        ...(result.serverData ? { serverData: true } : {}),
        ...(result.ignoresLeftOutParams ? { ignoresLeftOutParams: true } : {}),
        ...(cacheKey === null && result.stream ? { stream: result.stream } : {}),
      };
    } finally {
      if (globalAcquired) renderSemaphore.release();
      await releaseProjectSlot(ctx.projectId);
    }
  }

  resolvePageData(
    slug: string,
    ctx: RenderContext,
    options?: RenderOptions,
  ): Promise<PageDataResponse> {
    if (!this.initialized) {
      throw INITIALIZATION_ERROR.create({
        detail: "Renderer not initialized. Call initialize() first.",
      });
    }

    return withSpan("renderer.resolvePageData", async () => {
      const releaseManifest = await this.resolveReleaseAssetManifest(ctx, options);
      const effectiveCtx = this.withManifestCachePrefix(ctx, releaseManifest);
      const dependencyPinningSource = options?.dependencyPinningSource ??
        createDependencyPinningSource({
          projectDir: effectiveCtx.projectDir,
          adapter: effectiveCtx.adapter,
          isLocalProject: effectiveCtx.isLocalProject,
          projectId: effectiveCtx.projectId,
          projectSlug: effectiveCtx.projectSlug,
          contentSourceId: effectiveCtx.contentSourceId,
          releaseId: effectiveCtx.releaseId,
          branch: effectiveCtx.branch,
          config: effectiveCtx.config,
          dependencyWritebackToken: effectiveCtx.proxyToken,
          dependencyWritebackTarget: resolveDependencyWritebackTarget({
            environment: effectiveCtx.environment,
            isLocalProject: effectiveCtx.isLocalProject,
            releaseId: effectiveCtx.releaseId,
            branch: effectiveCtx.branch,
          }),
        });
      const dependencyPinningSnapshot = await resolveDependencyPinningSnapshot(
        dependencyPinningSource,
        options?.dependencyPinningCacheKey,
        options?.dependencyPinningDependencies,
        options?.dependencyPinningConfiguredVersions,
      );
      const services = this.createServicesForContext(effectiveCtx);

      return services.pipeline.resolvePageData(slug, {
        ...options,
        projectId: effectiveCtx.projectId,
        projectSlug: effectiveCtx.projectSlug,
        environment: effectiveCtx.environment,
        contentSourceId: effectiveCtx.contentSourceId,
        releaseId: effectiveCtx.releaseId,
        releaseAssetManifest: releaseManifest,
        dependencyPinningCacheKey: dependencyPinningSnapshot.cacheKey,
        dependencyPinningDependencies: dependencyPinningSnapshot.dependencies,
        dependencyPinningConfiguredVersions: dependencyPinningSnapshot.configuredVersions,
        dependencyPinningSource,
      });
    }, {
      "renderer.slug": slug,
      "renderer.projectId": ctx.projectId,
      "renderer.environment": ctx.environment,
    });
  }

  /** Whether only a document load can show the page. */
  async opensAsDocument(
    slug: string,
    ctx: RenderContext,
    documentState: DocumentState,
    abortSignal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.initialized) {
      throw INITIALIZATION_ERROR.create({
        detail: "Renderer not initialized. Call initialize() first.",
      });
    }

    const { pipeline } = this.createServicesForContext(ctx);
    return await pipeline.opensAsDocument(slug, documentState, {
      environment: ctx.environment,
      releaseId: ctx.releaseId,
      abortSignal,
    });
  }

  getAllPages(ctx: RenderContext): Promise<string[]> {
    if (!this.initialized) {
      throw INITIALIZATION_ERROR.create({
        detail: "Renderer not initialized. Call initialize() first.",
      });
    }

    return createPageResolver(ctx).getAllPages();
  }

  async pageExists(
    slug: string,
    ctx: RenderContext,
    options: EntityResolutionOptions = {},
  ): Promise<boolean> {
    if (!this.initialized) {
      throw INITIALIZATION_ERROR.create({
        detail: "Renderer not initialized. Call initialize() first.",
      });
    }

    return createPageResolver(ctx).pageExists(slug, options);
  }

  /**
   * Probe prewarm candidates for resolvability under a bounded probe budget.
   *
   * Prewarming degrades gracefully rather than exhaustively: at most
   * `maxRoutes * RENDER_PREWARM_PROBE_MULTIPLIER` candidates reach the
   * resolver, and the whole batch shares one `RENDER_PREWARM_PROBE_BUDGET_MS`
   * deadline. A project whose candidate list is dominated by slugs the
   * selected router cannot resolve can therefore end up prewarming nothing.
   * That is the accepted trade: prewarming is a cache optimization, while an
   * unbounded probe loop is a resource-exhaustion vector on shared renderer
   * pods. Truncation is logged so the degraded case stays visible.
   */
  private async filterResolvablePrewarmSlugs(
    ctx: RenderContext,
    slugs: string[],
    maxRoutes: number,
  ): Promise<string[]> {
    if (maxRoutes <= 0) return [];

    const maxProbes = maxRoutes * RENDER_PREWARM_PROBE_MULTIPLIER;
    const deadline = this.prewarmNow() + RENDER_PREWARM_PROBE_BUDGET_MS;
    const candidates = selectPrewarmProbeCandidates(slugs, maxProbes);
    if (candidates.length < slugs.length) {
      logger.debug("Production render prewarm probe budget truncated candidates", {
        projectId: ctx.projectId,
        releaseId: ctx.releaseId,
        candidateCount: slugs.length,
        probeCount: candidates.length,
      });
    }
    const resolvable: string[] = [];

    for (const slug of candidates) {
      const result = await this.probePrewarmCandidate(ctx, slug, deadline);
      if (result === "timed-out") break;
      if (result !== "resolvable") continue;
      resolvable.push(slug);
      if (resolvable.length >= maxRoutes) break;
    }

    return resolvable;
  }

  private async probePrewarmCandidate(
    ctx: RenderContext,
    slug: string,
    deadline: number,
  ): Promise<PrewarmProbeResult> {
    const remainingMs = deadline - this.prewarmNow();
    if (remainingMs <= 0) return "timed-out";

    // Cancel the probe when the batch budget expires so the resolver slot is
    // released instead of being held until entity resolution's own default
    // deadline. The deadline is threaded through as well, so the lookup can
    // never outlive this batch even if it never observes the abort.
    const probeAbort = new AbortController();
    const probe = this.pageExists(slug, ctx, { signal: probeAbort.signal, deadline });
    // The probe outlives a timeout rejection; keep its late outcome handled.
    void probe.catch(() => {});

    try {
      const exists = await withTimeoutThrow(
        probe,
        remainingMs,
        "Production render prewarm route validation",
        { onTimeout: () => probeAbort.abort() },
      );
      return exists ? "resolvable" : "missing";
    } catch (error) {
      logger.warn("Production render prewarm route validation failed", {
        slug,
        projectId: ctx.projectId,
        releaseId: ctx.releaseId,
        error: error instanceof Error ? error.message : String(error),
      });
      return error instanceof TimeoutError ? "timed-out" : "missing";
    }
  }

  async clearCache(ctx: RenderContext, slug?: string): Promise<void> {
    // Each environment has its own copies of an isolated page, whose names this
    // context doesn't know, so everything stored for the project goes.
    const tries = (environment: "preview" | "production") =>
      getProjectRenderStage(ctx.projectId, environment) === "trial";
    if (
      rendersOnlyInWorker(ctx) || tries("production") ||
      ctx.environment === "preview" && tries("preview")
    ) {
      await this.cache.clearForProject(ctx.projectId);
      return;
    }
    if (slug) {
      await this.cache.clearSlug(slug, ctx);
      return;
    }
    await this.cache.clearForContext(ctx);
  }

  async clearCacheForProject(projectId: string): Promise<void> {
    logger.debug("Clearing render cache for project", { projectId });
    await this.cache.clearForProject(projectId);
  }

  async destroy(): Promise<void> {
    await this.cache.destroy();
    this.productionPrewarmContexts.clear();
    this.initialized = false;
    this.initializationPromise = null;
    logger.debug("Destroyed");
  }

  private createServicesForContext(
    ctx: RenderContext,
    colorScheme?: "light" | "dark",
    cacheKeyKind: "route" | "alias" = "route",
  ): { pipeline: RenderPipeline } {
    const shared = getSharedServices();

    const mdxCacheAdapter = new MDXCacheAdapter({
      config: ctx.config,
      mode: ctx.mode,
    });

    const mdxCompiler = new MDXCompiler({
      projectDir: ctx.projectDir,
      mode: ctx.mode,
      mdxCacheAdapter,
      isLocalProject: ctx.isLocalProject,
    });

    const compileMDX = mdxCompiler.compileMDX.bind(mdxCompiler);
    setSharedCompileMDX(compileMDX);

    const virtualModules = createVirtualModuleSystem(ctx);
    const componentRegistry = createComponentRegistry(ctx, virtualModules);
    const pageResolver = createPageResolver(ctx);
    const layoutCollector = createLayoutCollector(ctx, compileMDX);
    const layoutCompiler = createLayoutCompiler(ctx, compileMDX);
    const ssrRenderer = createSSRRenderer(ctx);
    const pageRenderer = createPageRenderer(ctx, { componentRegistry, compileMDX });

    const layoutOrchestrator = new LayoutOrchestrator({
      projectDir: ctx.projectDir,
      projectId: ctx.projectId,
      projectSlug: ctx.projectSlug,
      contentSourceId: ctx.contentSourceId,
      adapter: ctx.adapter,
      config: ctx.config,
      mode: ctx.mode,
      environment: ctx.environment,
      moduleServerUrl: ctx.moduleServerUrl,
      layoutCollector,
      layoutCompiler,
      layoutCache: this.layoutComponentCache,
      componentRegistry,
      isLocalProject: ctx.isLocalProject === true,
    });

    const htmlGenerator = new HTMLGenerator({
      projectDir: ctx.projectDir,
      adapter: ctx.adapter,
      config: ctx.config,
      mode: ctx.mode,
      environment: ctx.environment,
      isLocalProject: ctx.isLocalProject === true,
    });

    const ssrOrchestrator = new SSROrchestrator({
      mode: ctx.mode,
      debugMode: ctx.mode === "development",
      elementValidator: shared.elementValidator,
      ssrRenderer,
      htmlGenerator,
      layoutOrchestrator,
    });

    const pipelineCacheCoordinator = {
      checkCache: async (slug: string, cacheKey?: string, nonce?: string) => {
        const result = await this.cache.checkCache(
          slug,
          ctx,
          colorScheme,
          cacheKey,
          nonce,
          cacheKeyKind,
        );
        return {
          cachedResult: result.cachedResult,
          depAwareSlug: slug,
          moduleCacheKey: cacheKey ?? slug,
          cachedModule: result.cachedResult?.pageModule,
          cacheStatus: result.status,
          lookupDurationMs: result.lookupDurationMs,
        };
      },
      persistResult: async (
        result: RenderResult,
        slug: string,
        cacheKey?: string,
        nonce?: string,
      ) => {
        await this.cache.persistResult(
          result,
          slug,
          ctx,
          colorScheme,
          cacheKey,
          nonce,
          cacheKeyKind,
        );
      },
      clearAll: () => this.cache.clearAll(),
      clearSlug: (slug: string) => this.cache.clearSlug(slug, ctx),
      destroy: () => this.cache.destroy(),
    };

    const pipeline = new RenderPipeline({
      pageResolver,
      cacheCoordinator: pipelineCacheCoordinator,
      pageRenderer,
      layoutOrchestrator,
      ssrOrchestrator,
      adapter: ctx.adapter,
      mode: ctx.mode,
      projectDir: ctx.projectDir,
      isLocalProject: ctx.isLocalProject === true,
      allowHostProjectCodeExecution: ctx.allowHostProjectCodeExecution,
      projectId: ctx.projectId,
      contentSourceId: ctx.contentSourceId,
      config: ctx.config,
      directories: { ...ctx.config.directories, router: ctx.config.router },
      queryParamOptions: ctx.config?.cache?.queryParams as QueryParamCacheOptions | undefined,
      renderCacheKeyComposition: {
        backendPrefix: "render",
        cachePrefix: ctx.cachePrefix,
        addPagePrefix: true,
      },
    });

    return { pipeline };
  }
}

export {
  createRenderContext,
  createRenderContextFromEnriched,
  type CreateRenderContextOptions,
  type RenderContext,
};

let renderer: Renderer | null = null;
let rendererInitializationPromise: Promise<Renderer> | null = null;
let rendererGeneration = 0;

export function getRenderer(): Renderer {
  if (!renderer) {
    throw INITIALIZATION_ERROR.create({
      detail: "Renderer not initialized. Call initializeRenderer() first.",
    });
  }
  return renderer;
}

export async function initializeRenderer(options?: RendererOptions): Promise<Renderer> {
  if (renderer) return renderer;
  if (rendererInitializationPromise) return rendererInitializationPromise;

  const nextRenderer = new Renderer(options);
  const generation = rendererGeneration;
  rendererInitializationPromise = (async () => {
    try {
      await nextRenderer.initialize(options?.shared);
      if (generation !== rendererGeneration) {
        await nextRenderer.destroy();
        throw INITIALIZATION_ERROR.create({
          detail: "Renderer initialization was cancelled before it completed.",
        });
      }
      renderer = nextRenderer;
      return nextRenderer;
    } finally {
      rendererInitializationPromise = null;
    }
  })();
  return rendererInitializationPromise;
}

export function isRendererInitialized(): boolean {
  return renderer !== null && areSharedServicesInitialized();
}

export async function destroyRenderer(): Promise<void> {
  rendererGeneration++;
  rendererInitializationPromise = null;
  const currentRenderer = renderer;
  renderer = null;
  if (!currentRenderer) return;

  await currentRenderer.destroy();
}

export async function clearRendererCacheForProject(projectId: string): Promise<void> {
  logger.debug("clearRendererCacheForProject called", {
    projectId,
    hasRenderer: !!renderer,
  });

  if (!renderer) {
    logger.debug("No renderer instance, skipping project cache clear", { projectId });
    return;
  }

  await renderer.clearCacheForProject(projectId);
}

export function renderPage(
  slug: string,
  handlerCtx: HandlerContext,
  options?: RenderOptions,
  contextOptions?: CreateRenderContextOptions,
): Promise<RenderResult> {
  const r = getRenderer();
  const ctx = createRenderContext(handlerCtx, contextOptions);
  return r.renderPage(slug, ctx, options);
}
