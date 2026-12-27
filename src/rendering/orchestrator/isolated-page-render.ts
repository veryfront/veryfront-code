/**
 * Render a project page in the project's own worker (`WORKER_ISOLATION_SSR`).
 *
 * The host keeps routing, page and layout resolution, data orchestration (data
 * already runs in the project worker), the hydration bundle (a source
 * transform), document assembly and caching. The worker imports the page and
 * layout modules and renders the React tree. No page or layout module is
 * imported in the host realm on this path.
 *
 * It supports TSX/JSX pages on the Pages Router with TSX layouts,
 * `veryfront/head`, `veryfront/router`, `veryfront/context` and npm packages
 * that need no React of their own. Anything else is refused with a typed 503
 * naming the missing feature: a page is never rendered on the host instead.
 *
 * @module rendering/orchestrator/isolated-page-render
 */

import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { EntityInfo, LayoutItem, PageBundle } from "#veryfront/types";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { flattenRouteParams } from "#veryfront/routing/flatten-route-params.ts";
import { extractRouteParams } from "#veryfront/utils/route-path-utils.ts";
import type { IsolatedPageRenderContext } from "#veryfront/security/sandbox/worker-types.ts";
import { resolveDataWorkerAdmission } from "#veryfront/data/server-data-fetcher.ts";
import {
  type PreparedRenderModule,
  prepareRenderModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import { ISOLATED_LAYOUT_PROPS_KEY } from "#veryfront/routing/api/module-loader/isolated-page-entry.ts";
import { collectHeadFromWorkerRegistrations } from "#veryfront/react/head-collector.ts";
import {
  createRenderBudget,
  ensureIsolatedSsrRendererProvider,
  isolatedRenderUnsupported,
  renderPreparedModuleInWorker,
  unsupportedImportRefusal,
} from "../isolated-worker-render.ts";
import {
  firstIsolatedRenderBlocker,
  type IsolatedRenderSupportInput,
} from "./isolated-render-blockers/index.ts";
import type { SSROrchestrator, SSRRenderingResult } from "./ssr-orchestrator.ts";
import type { PageRenderer } from "../page-renderer.ts";
import type { RenderOptions } from "./types.ts";
import { SSR_RENDER_TIMEOUT_MS } from "./module-collection.ts";

/**
 * Refuse, before any data or render work, every page this slice cannot render.
 */
export async function assertIsolatedRenderSupported(
  input: IsolatedRenderSupportInput,
): Promise<void> {
  const feature = await firstIsolatedRenderBlocker(input);
  if (feature !== undefined) throw isolatedRenderUnsupported(feature);
}

export interface IsolatedPageRenderInput {
  slug: string;
  pageInfo: EntityInfo;
  nestedLayouts: LayoutItem[];
  /** Render options with data props and params merged, as the host uses them. */
  options: RenderOptions;
  /** `options` plus the serialized layout data the hydration payload carries. */
  hydrationOptions?: RenderOptions;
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
  prepareModule?: (
    modulePath: string,
    layoutPaths: readonly string[],
  ) => Promise<PreparedRenderModule>;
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
    const budget = createRenderBudget(label, timeoutMs);
    await budget.within(ensureIsolatedSsrRendererProvider());

    const prepare = input.prepareModule ?? ((modulePath, layoutPaths) =>
      prepareRenderModule({
        projectDir: input.projectDir,
        modulePath,
        layoutPaths,
        adapter: input.adapter,
        config: input.config,
        dependencies: input.options.dependencyPinningDependencies,
      }));
    // The layouts arrive outermost first; they wrap the page innermost first.
    const layouts = [...input.nestedLayouts].reverse();
    const layoutPaths = layouts.map((layout) => layout.componentPath!);
    // One module holds the page and its layouts, so modules they share
    // (a context a layout provides and the page reads) exist once.
    let prepared: PreparedRenderModule;
    try {
      prepared = await budget.within(prepare(input.pageInfo.entity.path, layoutPaths));
    } catch (error) {
      throw unsupportedImportRefusal(error) ?? error;
    }
    throwIfAborted(signal);

    const [pageBundle, admission] = await budget.within(Promise.all([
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

    const rendered = await renderPreparedModuleInWorker({
      admission,
      budget,
      projectDir: input.projectDir,
      workerScope: input.workerScope,
      modulePath: input.pageInfo.entity.path,
      module: prepared.module,
      props: {
        ...pageProps(input),
        [ISOLATED_LAYOUT_PROPS_KEY]: layouts.map((layout) =>
          input.layoutDataMap.get(layout.componentPath!) ?? {}
        ),
      },
      render: pageRenderContext(input),
      signal,
    });

    const collectedHead = collectHeadFromWorkerRegistrations(rendered.head);
    const documentOptions = input.hydrationOptions ?? input.options;
    // Document assembly (it may read project files such as stylesheets)
    // stays inside the same budget.
    const ssrResult = await budget.within(input.ssrOrchestrator.assembleIsolatedDocument(
      rendered.html,
      collectedHead,
      {
        pageInfo: input.pageInfo,
        pageBundle,
        layoutBundle: undefined,
        nestedLayouts: input.nestedLayouts,
        collectedMetadata: {},
        slug: input.slug,
        cssImports: [...prepared.stylesheets],
        options: documentOptions,
      },
      documentOptions,
    ));
    return { ssrResult, pageBundle };
  }, { "render.slug": input.slug, "render.isolated": true });
}
