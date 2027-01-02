/**
 * Render a project page in the project's own worker (`WORKER_ISOLATION_SSR`).
 *
 * The host keeps routing, page and layout resolution, data orchestration (data
 * already runs in the project worker), the hydration bundle (a source
 * transform), document assembly and caching. The worker imports the page and
 * layout modules and renders the React tree. No page or layout module is
 * imported in the host realm on this path.
 *
 * It supports TSX/JSX pages, client pages included, Markdown and MDX pages with
 * the metadata they export, the layouts of either kind, the Pages Router's App
 * component, the App Router's `loading` and `error` components, the framework's React components,
 * `react-dom` and npm packages that need no React of their own. Anything else
 * is refused with a typed 503 naming the missing feature: a page is never
 * rendered on the host instead.
 *
 * @module rendering/orchestrator/isolated-page-render
 */

import type { PageBuild } from "../project-render-trial.ts";
import { startWorkClock, WaitTime } from "#veryfront/utils/wait-time.ts";
import { runInBackground } from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import * as pathHelper from "#veryfront/compat/path";
import type { EntityInfo, LayoutItem, PageBundle } from "#veryfront/types";
import { rendererLogger, throwIfAborted } from "#veryfront/utils";
import { RENDER_ERROR } from "#veryfront/errors";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { flattenRouteParams } from "#veryfront/routing/flatten-route-params.ts";
import { extractRouteParams } from "#veryfront/utils/route-path-utils.ts";
import type { IsolatedPageRenderContext } from "#veryfront/security/sandbox/worker-types.ts";
import { UnfinishedBuilds } from "../unfinished-builds.ts";
import { resolveDataWorkerAdmission } from "#veryfront/data/server-data-fetcher.ts";
import {
  type PreparedRenderModule,
  prepareRenderModule,
  type RenderModuleOptions,
} from "#veryfront/routing/api/module-loader/loader.ts";
import type { ContentCompileInput } from "#veryfront/routing/api/module-loader/compiled-content-source.ts";
import {
  isContentModulePath,
  ISOLATED_CLIENT_LAYOUTS_KEY,
  ISOLATED_ENTRY_ID_KEY,
  ISOLATED_ENTRY_REPLACED,
  ISOLATED_ERROR_KEY,
  ISOLATED_LAYOUT_PROPS_KEY,
  ISOLATED_LOADING_KEY,
  ISOLATED_METADATA_KEY,
  type PageMetadataContext,
  readIsolatedPageMetadata,
} from "#veryfront/routing/api/module-loader/isolated-page-entry.ts";
import { getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import type { GiveWay } from "../spare-build.ts";
import type { ProvisionalRender } from "#veryfront/security/sandbox/provisional-render.ts";
import { collectHeadFromWorkerRegistrations } from "#veryfront/react/head-collector.ts";
import {
  createRenderBudget,
  ensureIsolatedSsrRendererProvider,
  isolatedRenderUnsupported,
  ProjectRenderError,
  renderPreparedModuleInWorker,
  unsupportedImportRefusal,
} from "../isolated-worker-render.ts";
import {
  firstIsolatedRenderBlocker,
  type IsolatedRenderSupportInput,
} from "./isolated-render-blockers/index.ts";
import { loadProjectReact } from "../isolated-dependencies.ts";
import { clientErrorBoundaryProps } from "../rsc/page-island.ts";
import { resolveAppComponentPath } from "../layouts/utils/app-resolver.ts";
import { resolveRouterModeForPage } from "../router-detection.ts";
import { isDotPath } from "./path-helpers.ts";
import { findAppRouterComponents } from "./isolated-app-router.ts";
import { errorBoundaryRendered, isSSRControlOutcome, resolveSSRFailure } from "../ssr-outcome.ts";
import type { SSROrchestrator, SSRRenderingResult } from "./ssr-orchestrator.ts";
import { projectExecutionUnavailableDetail } from "../ssr-isolation-gate.ts";
import type { PageRenderer } from "../page-renderer.ts";
import { prepareMDXPageBundles } from "../page-rendering.ts";
import type { RenderOptions } from "./types.ts";
import { SSR_RENDER_TIMEOUT_MS } from "./module-collection.ts";

const logger = rendererLogger.component("isolated-page-render");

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
  /** `options` plus the layout data and client page the hydration payload carries. */
  hydrationOptions?: RenderOptions;
  layoutDataMap: Map<string, Record<string, unknown>>;
  resolvedParams: Record<string, string | string[]>;
  dataFetchingProps: Record<string, unknown> | undefined;
  projectDir: string;
  adapter: RuntimeAdapter;
  config: VeryfrontConfig | undefined;
  pageRenderer: Pick<
    PageRenderer,
    "getRegisteredComponentNames" | "prepareIsolatedComponentBundle"
  >;
  ssrOrchestrator: Pick<SSROrchestrator, "assembleIsolatedDocument">;
  /** The same worker scope and source generation as the page's data fetch. */
  workerScope: string | undefined;
  sourceGeneration: string | undefined;
  /** Build a page or layout module for the worker without evaluating it. */
  prepareModule?: (
    modulePath: string,
    layoutPaths: readonly string[],
  ) => Promise<PreparedRenderModule>;
  /** The whole render's budget; `SSR_RENDER_TIMEOUT_MS` unless a try or a test sets it. */
  timeoutMs?: number;
  /** Set when the host may throw the result away and render the page itself. */
  provisional?: ProvisionalRender;
  /** Hears when the page is handed to its worker, and when that answered or failed. */
  onRender?: (phase: "start" | "end") => void;
  /** Keep the page's build for an hour, and ask a visitor who can't wait for it to come back. */
  keepsBuilds?: boolean;
}

export interface IsolatedPageRenderOutput {
  ssrResult: SSRRenderingResult;
  pageBundle: PageBundle;
  /** Nothing of the page took the query in its worker. */
  ignoresQuery: boolean;
}

function pageProps(input: IsolatedPageRenderInput): Record<string, unknown> {
  let params = input.options.params;
  if (!params || Object.keys(params).length === 0) {
    const extracted = extractRouteParams(
      input.pageInfo.entity.path,
      input.slug,
      {
        ...input.config?.directories,
        router: input.pageInfo.resolvedRouter ?? input.config?.router,
      },
      input.projectDir,
    );
    params = extracted.matched ? extracted.params : undefined;
  }
  return {
    ...input.options.props,
    ...(params && Object.keys(params).length > 0 ? { params } : {}),
  };
}

/** The values the host's RouterProvider and PageContextProvider would hold. */
function pageRenderContext(
  input: IsolatedPageRenderInput,
  pageBundle: PageBundle,
): IsolatedPageRenderContext {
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
      frontmatter: { ...input.pageInfo.entity.frontmatter, ...pageBundle.frontmatter },
      data: input.dataFetchingProps ?? {},
      headings: pageBundle.headings ?? [],
      mdxHeadings: pageBundle.headings ?? [],
    },
    ...(input.options.nonce ? { nonce: input.options.nonce } : {}),
    ...(input.options.clientBoundaries ? { clientBoundaries: true } : {}),
  };
}

/** The page's file. A resolver may give it relative to the project folder. */
function pageFile(input: Pick<IsolatedPageRenderInput, "pageInfo" | "projectDir">): string {
  return pathHelper.resolve(input.projectDir, input.pageInfo.entity.path);
}

function layoutFile(layout: LayoutItem): string {
  return (layout.kind === "tsx" ? layout.componentPath : layout.path)!;
}

/** The App component the host would put around the page: none for an App Router or a dot page. */
async function findAppComponent(input: IsolatedPageModulesInput): Promise<string | undefined> {
  const { adapter, config, pageInfo, projectDir } = input;
  const { path: filePath, slug = "" } = pageInfo.entity;
  const router = pageInfo.resolvedRouter ??
    resolveRouterModeForPage(projectDir, filePath, config ?? {});
  if (router === "app" || isDotPath({ slug, filePath, projectDir })) return undefined;
  const appPath = await resolveAppComponentPath(projectDir, adapter, config) ?? undefined;
  // The host compiles such a file unlike any other, so the worker's build could show another page.
  if (appPath && isContentModulePath(appPath)) {
    throw isolatedRenderUnsupported("an App component in Markdown or MDX");
  }
  return appPath;
}

/**
 * What the host compiles the page and its layouts with: a content module can
 * read its frontmatter, and only the page's elements carry source positions.
 */
function contentInputs(input: IsolatedPageModulesInput): Map<string, ContentCompileInput> {
  const { frontmatter } = input.pageInfo.entity;
  const files = new Map<string, ContentCompileInput>();
  for (const layout of input.nestedLayouts) {
    if (layout.kind === "mdx") {
      const file = pathHelper.resolve(layoutFile(layout));
      files.set(file, { frontmatter: layout.bundle?.frontmatter });
    }
  }
  files.set(pageFile(input), {
    frontmatter,
    studioEmbed: input.options.studioEmbed,
  });
  return files;
}

/** The whole name of each component that compiled MDX takes from its props. */
const COMPONENT_REFERENCE =
  /_components\.([\w$]+)|(?:_components\[|_missingMdxReference\()"([^"]+)"|wrapper: MDXLayout/g;

/**
 * A component the compiled MDX takes from the ones the host registers for the
 * project. The worker has only those the module imports.
 */
function registeredComponentUsed(
  names: readonly string[],
  compiledModules: readonly (string | undefined)[],
): string | undefined {
  const used = new Set<string>();
  for (const code of compiledModules) {
    for (const match of (code ?? "").matchAll(COMPONENT_REFERENCE)) {
      used.add(match[1] ?? match[2] ?? "wrapper");
    }
  }
  return names.find((name) => used.has(name));
}

/** What the host passes to the `generateMetadata` of an MDX page. */
function metadataContext(input: IsolatedPageRenderInput): PageMetadataContext {
  const { url, params } = input.options;
  const { path, frontmatter } = input.pageInfo.entity;
  return {
    params: flattenRouteParams(params),
    query: url ? Object.fromEntries(url.searchParams) : {},
    slug: input.slug,
    path,
    frontmatter: frontmatter ?? {},
  };
}

/** Whether compiled MDX may export metadata, itself or from another module. */
const MAY_EXPORT_METADATA = /metadata|\*\s*from/i;

/** Whether an MDX page may have metadata that only running its code can tell. */
export function mayExportMetadata(bundle: Pick<PageBundle, "compiledCode"> | undefined): boolean {
  return MAY_EXPORT_METADATA.test(bundle?.compiledCode ?? "");
}

/**
 * How often a render reads the metadata, which runs `generateMetadata` again,
 * because its worker was replaced before the page rendered.
 */
const MAX_METADATA_ATTEMPTS = 3;

/** What building the modules of a page takes; the render adds data and output. */
export interface IsolatedPageModulesInput extends
  Pick<
    IsolatedPageRenderInput,
    "pageInfo" | "nestedLayouts" | "options" | "projectDir" | "adapter" | "config" | "prepareModule"
  > {
  pageRenderer: Pick<PageRenderer, "getRegisteredComponentNames">;
  /** Set for a try, which takes finished builds only. */
  provisional?: ProvisionalRender;
  /** Set for a check: no request needs the modules. Receives the project's own code in them. */
  checkedSources?: Map<string, string>;
  /** Keep the modules for later tries. */
  lasting?: boolean;
  /** Set for a build that no visitor waits for. */
  giveWay?: GiveWay;
  /** Hears how long each build took, also one that is reused. */
  onBuildTime?: (ms: number) => void;
  /** Hears of a module without a finished build that a later visit can use. */
  onUnfinished?: RenderModuleOptions["onUnfinished"];
}

/** Compile a content page, in turns with visitors when none of them waits for it. */
async function prepareContent(input: IsolatedPageModulesInput) {
  const { giveWay, onBuildTime, options } = input;
  const signal = options.abortSignal;
  const prepare = () =>
    prepareMDXPageBundles(input.pageInfo, input.projectDir, {
      studioEmbed: options.studioEmbed,
      abortSignal: signal,
    });
  if (!giveWay) return await prepare();
  const waits = new WaitTime();
  const readClock = startWorkClock(waits);
  const prepared = await runInBackground(
    prepare,
    () => waits.during(() => giveWay(signal ?? new AbortController().signal)),
  );
  onBuildTime?.(readClock());
  return prepared;
}

/**
 * Build what the page's worker imports: the page, its layouts and its loading
 * component. No code of the project runs. Rejects when the worker cannot
 * render the page, naming what is missing.
 */
export async function prepareIsolatedPageModules(
  input: IsolatedPageModulesInput,
  within: <T>(work: Promise<T>) => Promise<T> = (work) => work,
) {
  const { options } = input;
  const renderer = await loadProjectReact(
    {
      cacheKey: options.dependencyPinningCacheKey,
      dependencies: options.dependencyPinningDependencies,
      configuredVersions: options.dependencyPinningConfiguredVersions,
    },
    within,
    {
      readyOnly: input.provisional !== undefined,
      givesWay: input.giveWay !== undefined || input.checkedSources !== undefined,
    },
  );
  const appPath = await within(findAppComponent(input));
  const prepare = input.prepareModule ?? ((modulePath, layoutPaths) =>
    prepareRenderModule({
      projectDir: input.projectDir,
      modulePath,
      layoutPaths,
      appPath,
      adapter: input.adapter,
      config: input.config,
      dependencies: input.options.dependencyPinningDependencies,
      reactVersion: renderer?.version,
      content: contentInputs(input),
      clientBoundaries: input.options.clientBoundaries,
      nodePositions: input.options.environment === "preview",
      background: input.checkedSources !== undefined,
      finishedOnly: input.provisional !== undefined,
      lasting: input.lasting,
      giveWay: input.giveWay,
      onBuildTime: input.onBuildTime,
      onUnfinished: input.onUnfinished,
      sources: input.checkedSources,
    }));
  const pagePath = pageFile(input);
  const { loadingPath, errorPath } = await within(findAppRouterComponents({
    resolvedRouter: input.pageInfo.resolvedRouter,
    pagePath,
    projectDir: input.projectDir,
    adapter: input.adapter,
    config: input.config,
  }));
  // The layouts arrive outermost first; they wrap the page innermost first.
  // The loading component is the fallback around all of them.
  const layoutPaths = [...input.nestedLayouts].reverse().map(layoutFile);
  const wrapperPaths = loadingPath ? [...layoutPaths, loadingPath] : layoutPaths;
  // One module holds the page and its layouts, so modules they share
  // (a context a layout provides and the page reads) exist once.
  const build = async (modulePath: string): Promise<PreparedRenderModule> => {
    try {
      return await within(prepare(modulePath, wrapperPaths));
    } catch (error) {
      throw unsupportedImportRefusal(error) ?? error;
    }
  };
  // Before the build, so a content page that does not compile fails with the
  // compiler's own error. A build for later visits leaves that to the render. A
  // check needs it to know the page.
  const contentBundle = isContentModulePath(pagePath) && (!input.giveWay || input.checkedSources)
    ? (await within(prepareContent(input))).pageBundle
    : undefined;
  const registered = registeredComponentUsed(input.pageRenderer.getRegisteredComponentNames(), [
    contentBundle?.compiledCode,
    ...input.nestedLayouts.map((layout) => layout.bundle?.compiledCode),
  ]);
  if (registered !== undefined) {
    throw isolatedRenderUnsupported(`the component "${registered}" without an import in MDX`);
  }
  const prepared = await build(pagePath);
  return {
    prepared,
    renderer,
    build,
    contentBundle,
    layoutPaths,
    wrapperPaths,
    loadingPath,
    errorPath,
  };
}

/**
 * Build a page so that later tries find it. This can wait for a while and has no
 * abort signal, so `input` holds nothing of the request that asked for it.
 */
export function buildForLaterVisits(
  input: Omit<IsolatedPageModulesInput, "provisional" | "checkedSources">,
): PageBuild {
  return async (giveWay, onBuildTime) => {
    const modules = await prepareIsolatedPageModules({
      ...input,
      lasting: true,
      giveWay,
      onBuildTime,
    });
    if (modules.errorPath) await modules.build(modules.errorPath);
  };
}

/**
 * Render the page in its project worker and assemble the document on the host.
 */
export async function renderPageInProjectWorker(
  input: IsolatedPageRenderInput,
): Promise<IsolatedPageRenderOutput> {
  const unfinished = new UnfinishedBuilds();
  try {
    return await renderInProjectWorker(input, unfinished);
  } catch (error) {
    if (!input.keepsBuilds) throw error;
    const timeoutMs = input.timeoutMs ?? SSR_RENDER_TIMEOUT_MS;
    throw unfinished.answer(error, `Build of the page ${input.slug}`, timeoutMs);
  }
}

function renderInProjectWorker(
  input: IsolatedPageRenderInput,
  unfinished: UnfinishedBuilds,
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

    const pagePath = pageFile(input);
    const {
      prepared,
      renderer,
      build,
      contentBundle,
      wrapperPaths,
      layoutPaths,
      loadingPath,
      errorPath,
    } = await prepareIsolatedPageModules(
      input.keepsBuilds ? { ...input, lasting: true, onUnfinished: unfinished.note } : input,
      budget.within,
    );
    unfinished.finish();
    // Every layout of a client page that hydrates is inside those that do not.
    const clientPage = input.hydrationOptions?.clientPageIsland;
    const clientPaths = new Set(clientPage?.clientLayoutPaths);
    const clientLayoutCount = layoutPaths.filter((path) => clientPaths.has(path)).length;
    throwIfAborted(signal);

    const [pageBundle, admission] = await budget.within(Promise.all([
      contentBundle ??
        input.pageRenderer.prepareIsolatedComponentBundle(input.pageInfo, input.options),
      resolveDataWorkerAdmission(
        {
          modulePath: pagePath,
          projectDir: input.projectDir,
          workerScope: input.workerScope,
          sourceGeneration: input.sourceGeneration,
        },
        "ssr",
      ),
    ]));
    throwIfAborted(signal);

    const render = (
      modulePath: string,
      { module }: PreparedRenderModule,
      props: Record<string, unknown>,
      layoutData: ReadonlyMap<string, Record<string, unknown>>,
    ) =>
      renderPreparedModuleInWorker({
        admission,
        budget,
        projectDir: input.projectDir,
        workerScope: input.workerScope,
        modulePath,
        module,
        props: {
          ...props,
          [ISOLATED_LAYOUT_PROPS_KEY]: wrapperPaths.map((path) => layoutData.get(path) ?? {}),
          [ISOLATED_LOADING_KEY]: loadingPath !== undefined,
          ...(clientPage ? { [ISOLATED_CLIENT_LAYOUTS_KEY]: clientLayoutCount } : {}),
        },
        render: pageRenderContext(input, pageBundle),
        keepWorker: true,
        signal,
        provisional: input.provisional,
        renderer,
      });

    // The error component replaces the page inside the same layouts, which get
    // no data props, as on the host. When it fails too, the page's own error
    // stands and the caller answers with its error page.
    const renderErrorComponent = async (path: string, error: ProjectRenderError) => {
      try {
        const component = await build(path);
        const marker = input.options.clientBoundaries
          ? await budget.within(
            clientErrorBoundaryProps(path, input.projectDir, input.adapter.fs, signal),
          )
          : undefined;
        const shown = {
          name: error.name,
          message: error.message,
          boundary: true,
          ...(marker ? { marker } : {}),
        };
        const output = await render(path, component, { [ISOLATED_ERROR_KEY]: shown }, new Map());
        return { ...output, stylesheets: [...prepared.stylesheets, ...component.stylesheets] };
      } catch (failure) {
        throwIfAborted(signal);
        if (isSSRControlOutcome(failure)) throw failure;
        const unavailable = projectExecutionUnavailableDetail(failure);
        // A full pool or a stopped worker is not a fault of the page: it keeps
        // its own status. A component the worker cannot render is no such case.
        const { kind } = resolveSSRFailure(failure, { isLocalProject: false });
        if (kind === "overloaded" && !unavailable) throw failure;
        logger.warn("Failed to render the route's error component", {
          errorName: failure instanceof Error ? failure.name : typeof failure,
          reason: unavailable,
        });
        throw error;
      }
    };

    // Before the page renders, as on the host: when it fails, so does the
    // request, and the route's error component does not present it.
    let metadataHasQuery = false;
    const readMetadata = async () => {
      const props = { [ISOLATED_METADATA_KEY]: metadataContext(input) };
      try {
        const { html, ignoresQuery } = await render(pagePath, prepared, props, new Map());
        const read = readIsolatedPageMetadata(html);
        // Only a `generateMetadata` ties the page to its entry, and it gets the query.
        metadataHasQuery ||= !ignoresQuery || read.entryId !== undefined;
        return read;
      } catch (error) {
        const refusal = unsupportedImportRefusal(error);
        if (refusal || !(error instanceof ProjectRenderError)) throw refusal ?? error;
        throw RENDER_ERROR.create({
          detail: `Failed to read the metadata of an MDX page: ${error.message}`,
          context: { slug: input.slug, error },
        });
      }
    };
    let collectedMetadata: Record<string, unknown> = {};
    const renderPage = async () => {
      const props = pageProps(input);
      if (!contentBundle) return await render(pagePath, prepared, props, input.layoutDataMap);
      if (!mayExportMetadata(contentBundle)) {
        try {
          return await render(pagePath, prepared, props, input.layoutDataMap);
        } catch (error) {
          // The entry refuses a page that exports metadata after all.
          throw unsupportedImportRefusal(error) ?? error;
        }
      }
      for (let attempt = 0; attempt < MAX_METADATA_ATTEMPTS; attempt++) {
        const { entryId, metadata } = await readMetadata();
        collectedMetadata = metadata;
        try {
          const pagePropsWithEntry = {
            ...props,
            [ISOLATED_ENTRY_ID_KEY]: entryId ?? "",
          };
          return await render(pagePath, prepared, pagePropsWithEntry, input.layoutDataMap);
        } catch (error) {
          const replaced = error instanceof ProjectRenderError &&
            error.message === ISOLATED_ENTRY_REPLACED;
          if (!replaced) throw error;
        }
      }
      throw isolatedRenderUnsupported(
        "generateMetadata in MDX when workers are replaced after so few requests",
      );
    };

    let shownErrorPath: string | undefined;
    let errorBoundaryCause: unknown;
    let rendered: Awaited<ReturnType<typeof render>> & {
      stylesheets: PreparedRenderModule["stylesheets"];
    };
    try {
      input.onRender?.("start");
      const output = await renderPage().finally(() => input.onRender?.("end"));
      rendered = { ...output, stylesheets: prepared.stylesheets };
    } catch (error) {
      if (!(error instanceof ProjectRenderError) || errorPath === undefined) throw error;
      // The host renders the page again, and its error component only if that fails too.
      if (input.provisional) throw error;
      rendered = await renderErrorComponent(errorPath, error);
      shownErrorPath = errorPath;
      errorBoundaryCause = error;
    } finally {
      if (!admission.reusable) getWorkerPool().evictWorker(admission.workerId);
    }

    const collectedHead = collectHeadFromWorkerRegistrations(rendered.head);
    const documentOptions: RenderOptions = {
      ...(input.hydrationOptions ?? input.options),
      // The browser wraps the page in the same component.
      ...(shownErrorPath ? { errorPath: shownErrorPath } : {}),
    };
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
        collectedMetadata,
        slug: input.slug,
        cssImports: [...rendered.stylesheets],
        options: documentOptions,
      },
      documentOptions,
    ));
    if (shownErrorPath) {
      throw errorBoundaryRendered(ssrResult.fullHtml, ssrResult.ssrHash, errorBoundaryCause);
    }
    return { ssrResult, pageBundle, ignoresQuery: rendered.ignoresQuery && !metadataHasQuery };
  }, { "render.slug": input.slug, "render.isolated": true });
}
