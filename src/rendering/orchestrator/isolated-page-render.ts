/**
 * Render a project page in the project's own worker (`WORKER_ISOLATION_SSR`).
 *
 * The host keeps routing, page and layout resolution, data orchestration (data
 * already runs in the project worker), the hydration bundle (a source
 * transform), document assembly and caching. The worker imports the page and
 * layout modules and renders the React tree. No page or layout module is
 * imported in the host realm on this path.
 *
 * The first slice supports TSX/JSX pages on the Pages Router with TSX layouts,
 * `veryfront/head`, `veryfront/router` and `veryfront/context`. Anything else
 * is refused with a typed 503 naming the missing feature: a page is never
 * rendered on the host instead.
 *
 * @module rendering/orchestrator/isolated-page-render
 */

import { PROJECT_EXECUTION_UNAVAILABLE } from "#veryfront/errors";
import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { EntityInfo, LayoutItem, MdxBundle, PageBundle } from "#veryfront/types";
import { getExtensionName } from "#veryfront/utils/path-utils.ts";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { flattenRouteParams } from "#veryfront/routing/flatten-route-params.ts";
import { extractRouteParams } from "#veryfront/utils/route-path-utils.ts";
import { register, tryResolve as tryResolveContract } from "#veryfront/extensions/contracts.ts";
import { importFirstPartyExtensionModule } from "#veryfront/extensions/first-party-import.ts";
import { IsolatedSsrRendererProviderName } from "#veryfront/extensions/rendering/index.ts";
import { getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import type {
  IsolatedPageRenderContext,
  PreparedWorkerModule,
} from "#veryfront/security/sandbox/worker-types.ts";
import {
  resolveDataWorkerAdmission,
  terminateTimedOutDataWorker,
} from "#veryfront/data/server-data-fetcher.ts";
import { prepareRenderModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { UNSUPPORTED_RENDER_IMPORT_PREFIX } from "#veryfront/routing/api/module-loader/worker-render-plugin.ts";
import { collectHeadFromWorkerRegistrations } from "#veryfront/react/head-collector.ts";
import { TimeoutError, withTimeoutThrow } from "../utils/stream-utils.ts";
import { resolveRouterModeForPage } from "../router-detection.ts";
import { resolveAppComponentPath } from "../layouts/utils/app-resolver.ts";
import type { SSROrchestrator, SSRRenderingResult } from "./ssr-orchestrator.ts";
import type { PageRenderer } from "../page-renderer.ts";
import type { RenderOptions } from "./types.ts";
import { SSR_RENDER_TIMEOUT_MS } from "./module-collection.ts";

const PREPARED_MODULE_CAPACITY_MESSAGE = "prepared-module retention capacity";

/** A typed 503 naming what isolated rendering cannot serve yet. */
export function isolatedRenderUnsupported(feature: string): Error {
  return PROJECT_EXECUTION_UNAVAILABLE.create({
    detail: `WORKER_ISOLATION_SSR renders pages in the project worker, which does not ` +
      `support ${feature} yet; the page fails closed instead of rendering on the host`,
  });
}

/**
 * `WORKER_ISOLATION_SSR` needs a worker renderer. When none is registered, the
 * flag selects the first-party React renderer; if that cannot be loaded either,
 * rendering fails closed.
 */
async function ensureIsolatedSsrRendererProvider(): Promise<void> {
  if (tryResolveContract(IsolatedSsrRendererProviderName) !== undefined) return;
  let provider: unknown;
  try {
    const extension = await importFirstPartyExtensionModule<
      { ReactIsolatedSsrRendererProvider?: unknown }
    >("ext-react-ssr", "@veryfront/ext-react-ssr");
    provider = extension.ReactIsolatedSsrRendererProvider;
  } catch {
    provider = undefined;
  }
  if (provider === undefined) {
    throw isolatedRenderUnsupported("rendering without @veryfront/ext-react-ssr installed");
  }
  if (tryResolveContract(IsolatedSsrRendererProviderName) === undefined) {
    register(IsolatedSsrRendererProviderName, provider);
  }
}

export interface IsolatedRenderSupportInput {
  pageInfo: EntityInfo;
  nestedLayouts: readonly LayoutItem[];
  layoutBundle: MdxBundle | undefined;
  projectDir: string;
  adapter: RuntimeAdapter;
  config: VeryfrontConfig | undefined;
  options: RenderOptions;
  /** Whether the page is a client page island ('use client'). */
  hasClientPageIsland: () => Promise<boolean>;
}

/**
 * Refuse, before any data or render work, every page this slice cannot render.
 */
export async function assertIsolatedRenderSupported(
  input: IsolatedRenderSupportInput,
): Promise<void> {
  const extension = getExtensionName(input.pageInfo.entity.path);
  if (extension !== "tsx" && extension !== "jsx") {
    throw isolatedRenderUnsupported(
      extension === "ts" || extension === "js" ? "script pages" : "MDX and Markdown pages",
    );
  }
  if (input.layoutBundle) throw isolatedRenderUnsupported("frontmatter layouts");
  if (input.nestedLayouts.some((layout) => layout.kind !== "tsx" || !layout.componentPath)) {
    throw isolatedRenderUnsupported("MDX layouts");
  }
  const config = input.config ?? ({} as VeryfrontConfig);
  if (resolveRouterModeForPage(input.projectDir, input.pageInfo.entity.path, config) === "app") {
    throw isolatedRenderUnsupported("App Router pages");
  }
  const dependencyPinning = input.options.dependencyPinningCacheKey;
  if (dependencyPinning !== undefined && dependencyPinning !== "off") {
    throw isolatedRenderUnsupported("dependency-pinned React versions");
  }
  if (await resolveAppComponentPath(input.projectDir, input.adapter, config)) {
    throw isolatedRenderUnsupported("a custom App component");
  }
  if (await input.hasClientPageIsland()) throw isolatedRenderUnsupported("client page islands");
}

export interface IsolatedPageRenderInput {
  slug: string;
  pageInfo: EntityInfo;
  nestedLayouts: LayoutItem[];
  /** Render options with data props and params merged, as the host uses them. */
  options: RenderOptions;
  layoutDataMap: Map<string, Record<string, unknown>>;
  resolvedParams: Record<string, string | string[]>;
  dataFetchingProps: Record<string, unknown> | undefined;
  projectDir: string;
  adapter: RuntimeAdapter;
  config: VeryfrontConfig | undefined;
  pageRenderer: Pick<PageRenderer, "prepareIsolatedComponentBundle">;
  ssrOrchestrator: Pick<SSROrchestrator, "assembleIsolatedDocument">;
  /** The same worker scope and source generation as the page's data fetch. */
  workerScope: string | undefined;
  sourceGeneration: string | undefined;
  /** Build a page or layout module for the worker without evaluating it. */
  prepareModule?: (modulePath: string) => Promise<PreparedWorkerModule>;
  /** The whole render's budget; `SSR_RENDER_TIMEOUT_MS` unless a test sets it. */
  timeoutMs?: number;
}

export interface IsolatedPageRenderOutput {
  ssrResult: SSRRenderingResult;
  pageBundle: PageBundle;
}

function pageProps(input: IsolatedPageRenderInput): Record<string, unknown> {
  let params = input.options.params;
  if (!params || Object.keys(params).length === 0) {
    const extracted = extractRouteParams(
      input.pageInfo.entity.path,
      input.slug,
      input.config?.directories,
    );
    params = extracted.matched ? extracted.params : undefined;
  }
  return {
    ...input.options.props,
    ...(params && Object.keys(params).length > 0 ? { params } : {}),
  };
}

/** The values the host's RouterProvider and PageContextProvider would hold. */
function pageRenderContext(input: IsolatedPageRenderInput): IsolatedPageRenderContext {
  const url = input.options.url;
  const params = flattenRouteParams(input.resolvedParams);
  const query = url ? Object.fromEntries(url.searchParams) : {};
  const pathname = url?.pathname ?? `/${input.pageInfo.entity.slug || ""}`;
  return {
    router: {
      domain: url?.origin ?? "",
      path: pathname,
      pathname,
      params,
      query,
      isPreview: false,
    },
    pageContext: {
      slug: input.pageInfo.entity.slug || "",
      path: pathname,
      params,
      query,
      frontmatter: input.pageInfo.entity.frontmatter ?? {},
      data: input.dataFetchingProps ?? {},
      headings: [],
      mdxHeadings: [],
    },
    ...(input.options.nonce ? { nonce: input.options.nonce } : {}),
  };
}

/**
 * Render the page in its project worker and assemble the document on the host.
 */
export function renderPageInProjectWorker(
  input: IsolatedPageRenderInput,
): Promise<IsolatedPageRenderOutput> {
  return withSpan("render.isolated_page", async () => {
    const signal = input.options.abortSignal;
    // One budget for the whole render: building the modules and the
    // hydration bundle and admitting the worker count against the same
    // deadline as the render itself, so a slow build leaves the render less
    // time instead of a fresh deadline of its own.
    const label = `SSR rendering for ${input.slug}`;
    const timeoutMs = input.timeoutMs ?? SSR_RENDER_TIMEOUT_MS;
    const deadlineAt = performance.now() + timeoutMs;
    const remainingMs = () => Math.floor(deadlineAt - performance.now());
    const withinBudget = <T>(work: Promise<T>): Promise<T> => {
      const budget = remainingMs();
      if (budget <= 0) return Promise.reject(new TimeoutError(label, timeoutMs));
      return withTimeoutThrow(work, budget, label);
    };
    await withinBudget(ensureIsolatedSsrRendererProvider());

    const prepare = input.prepareModule ?? ((modulePath: string) =>
      prepareRenderModule({
        projectDir: input.projectDir,
        modulePath,
        adapter: input.adapter,
        config: input.config,
      }));
    // The layouts arrive outermost first; the worker wraps innermost first.
    const layouts = [...input.nestedLayouts].reverse();
    const layoutPaths = layouts.map((layout) => layout.componentPath!);
    let modules: PreparedWorkerModule[];
    try {
      modules = await withinBudget(
        Promise.all([input.pageInfo.entity.path, ...layoutPaths].map(prepare)),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const unsupported = message.indexOf(UNSUPPORTED_RENDER_IMPORT_PREFIX);
      if (unsupported === -1) throw error;
      // "Isolated page rendering does not support <what> yet": name <what>.
      const feature = message.slice(unsupported + UNSUPPORTED_RENDER_IMPORT_PREFIX.length)
        .replace(/ yet[\s\S]*$/, "").trim();
      throw isolatedRenderUnsupported(feature);
    }
    throwIfAborted(signal);

    const [pageBundle, admission] = await withinBudget(Promise.all([
      input.pageRenderer.prepareIsolatedComponentBundle(input.pageInfo, input.options),
      resolveDataWorkerAdmission(
        {
          modulePath: input.pageInfo.entity.path,
          projectDir: input.projectDir,
          workerScope: input.workerScope,
          sourceGeneration: input.sourceGeneration,
        },
        "ssr",
      ),
    ]));
    throwIfAborted(signal);

    const pool = getWorkerPool();
    const readPaths = [input.projectDir];
    const execute = () =>
      pool.execute(admission.workerId, readPaths, {
        type: "render-ssr",
        id: crypto.randomUUID(),
        pageModulePath: input.pageInfo.entity.path,
        layoutModulePaths: layoutPaths,
        pageProps: pageProps(input),
        layoutProps: layouts.map((layout) => input.layoutDataMap.get(layout.componentPath!) ?? {}),
        delivery: "string",
        dependencyPinningCacheKey: "off",
        sourceIntegrationPolicy: admission.sourceIntegrationPolicy,
        pageModule: modules[0]!,
        layoutModules: modules.slice(1),
        pageRender: pageRenderContext(input),
      });

    // What is left of the deadline bounds the render itself. Past it, or when
    // the request is aborted, the worker is stopped: a spinning render must
    // not keep holding the project's worker.
    const renderBudgetMs = remainingMs();
    if (renderBudgetMs <= 0) throw new TimeoutError(label, timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => terminateTimedOutDataWorker(admission.workerId, readPaths);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        stop();
        reject(new TimeoutError(label, timeoutMs));
      }, renderBudgetMs);
    });
    const onAbort = () => stop();
    signal?.addEventListener("abort", onAbort, { once: true });
    let response;
    try {
      const run = async () => {
        try {
          return await execute();
        } catch (error) {
          // A worker full of retained modules (development edits) is
          // replaced once, as prepared API routes are.
          if (
            !(error instanceof Error) || !error.message.includes(PREPARED_MODULE_CAPACITY_MESSAGE)
          ) {
            throw error;
          }
          pool.evictWorker(admission.workerId);
          return await execute();
        }
      };
      response = await Promise.race([run(), deadline]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (!admission.reusable) pool.evictWorker(admission.workerId);
    }
    throwIfAborted(signal);
    if (response.type === "error") {
      // The page threw while rendering: an application error, as on the host.
      const error = new Error(response.error.message);
      error.name = response.error.name;
      throw error;
    }
    if (response.type !== "ssr-result") {
      throw new Error(`Unexpected worker response type: ${response.type}`);
    }

    const collectedHead = collectHeadFromWorkerRegistrations(response.head ?? []);
    const ssrResult = await input.ssrOrchestrator.assembleIsolatedDocument(
      response.html,
      collectedHead,
      {
        pageInfo: input.pageInfo,
        pageBundle,
        layoutBundle: undefined,
        nestedLayouts: input.nestedLayouts,
        collectedMetadata: {},
        slug: input.slug,
        cssImports: [],
        options: input.options,
      },
      input.options,
    );
    return { ssrResult, pageBundle };
  }, { "render.slug": input.slug, "render.isolated": true });
}
