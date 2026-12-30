import { getModuleSourceId } from "#veryfront/modules/environment-source.ts";
import { COMPONENT_ERROR } from "#veryfront/errors";
import type { QueryReads } from "../query-reads.ts";
import type { LocalReactPeerSnapshot } from "#veryfront/platform/compat/react-paths.ts";
import type { CapturedDependencyConfiguration } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { dirname, join } from "#veryfront/compat/path";
import { rendererLogger, throwIfAborted } from "#veryfront/utils";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { flattenRouteParams } from "#veryfront/routing";
import * as BundledReact from "react";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { LayoutItem, MdxBundle, MDXComponents } from "#veryfront/types";
import type { EntityInfo } from "#veryfront/types";
import type { VeryfrontConfig } from "#veryfront/config";
import type { ImportMapConfig } from "#veryfront/modules/import-map/types.ts";
import { SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { resolve as resolveContract } from "#veryfront/extensions/contracts.ts";
import type { ContentProcessor } from "#veryfront/extensions/content/index.ts";
import type { LayoutComponentCache } from "./utils/component-loader.ts";
import { buildLayoutComponentCacheKey } from "#veryfront/cache/keys.ts";
import { getSSRReactRuntimeCacheScope } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import { applyLayoutsESM } from "./utils/applicator.ts";
import { resolveAppComponentPath } from "./utils/app-resolver.ts";
import {
  collectAncestorDirs,
  createErrorBoundary,
  type RESERVED_COMPONENTS,
  tryLoadReservedInDirs,
} from "../app-reserved.ts";
import { resolveRouterModeForPage } from "../router-detection.ts";
import { getProjectReact } from "#veryfront/react";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import { extractComponent } from "#veryfront/modules/react-loader/extract-component.ts";
import { extract } from "#std/front-matter/yaml.ts";
import {
  readFrameworkProviderSources,
  readProductionFrameworkProviderSources,
} from "./framework-provider-sources.ts";
import { loadModuleFromSource } from "#veryfront/modules/react-loader/index.ts";
import type { loadComponentFromSource } from "#veryfront/modules/react-loader/component-loader.ts";
import {
  type DependencyPinningSourceInput,
  resolveProjectReactVersion,
} from "#veryfront/transforms/esm/package-registry.ts";
import {
  CLIENT_PAGE_ISLAND_ID,
  getLocalIslandTag,
  hasUseClientDirective,
} from "#veryfront/rendering/rsc/page-island.ts";
import { isDotPath } from "../orchestrator/path-helpers.ts";
import type {
  RenderEnvironment,
  RenderModes,
} from "#veryfront/rendering/context/render-context.ts";

const logger = rendererLogger.component("layout-applicator");

/** Cached marker for "no reserved component exists" (a miss is not a component). */
const RESERVED_COMPONENT_MISS: BundledReact.ComponentType = () => null;

/**
 * The layout elements form a chain before SSR. Mark the children of the
 * innermost async layout, which cannot run in browser React. Only the HTML
 * generator knows whether this render will actually use a document island.
 */
function markServerLayoutBoundary(
  React: typeof BundledReact,
  tree: BundledReact.ReactElement,
  layouts: LayoutItem[],
): BundledReact.ReactElement {
  const chain: BundledReact.ReactElement[] = [];
  let element = tree;
  let start = 0;
  for (const layout of layouts) {
    const child = (element.props as { children?: unknown }).children;
    if (!React.isValidElement(child)) break;
    chain.push(element);
    if (
      layout.kind === "mdx" ||
      Object.prototype.toString.call(element.type) === "[object AsyncFunction]"
    ) {
      start = chain.length;
    }
    element = child;
  }
  if (!start) return tree;
  const inner = chain[start] ?? element;
  let result: BundledReact.ReactElement = React.createElement(
    getLocalIslandTag(),
    { "data-start": start },
    inner,
  );
  for (let i = start - 1; i >= 0; i--) {
    result = React.cloneElement(chain[i]!, undefined, result);
  }
  return result;
}

/** The framework components that wrap every page. */
export interface FrameworkProviders {
  PageContextProvider: BundledReact.ComponentType<Record<string, unknown>>;
  RouterProvider: BundledReact.ComponentType<Record<string, unknown>>;
}

export interface LayoutApplicationOptions {
  reactPeers?: LocalReactPeerSnapshot;
  projectDir: string;
  projectId: string;
  projectSlug: string;
  contentSourceId: string;
  preloadedImportMap?: ImportMapConfig | null;
  adapter: RuntimeAdapter;
  config: VeryfrontConfig;
  layoutCache: LayoutComponentCache;
  mergedComponents: MDXComponents;
  /** Compile vocabulary. Selects minification and tree shaking. */
  mode: "development" | "production";
  /**
   * Request vocabulary. Selects preview-only instrumentation. A hosted preview
   * render is mode "production" with environment "preview".
   */
  environment: RenderEnvironment;
  moduleServerUrl?: string;
  requestUrl?: URL;
  params?: Record<string, string | string[]>;
  frontmatter?: Record<string, unknown>;
  /** Props from the page's `getServerData`, exposed on the page context as `data`. */
  pageProps?: Record<string, unknown>;
  headings?: Array<{ id: string; text: string; level: number }>;
  reactVersion?: string;
  dependencyPinningCacheKey?: string;
  dependencyPinningDependencies?: Readonly<Record<string, string>>;
  dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  dependencyPinningSource?: DependencyPinningSourceInput;
  /** Server-trusted local-project identity. */
  isLocalProject?: boolean;
  /** Cooperative cancellation for request-scoped SSR module loads. */
  signal?: AbortSignal;
  /** The providers, when `loadFrameworkProviders` already ran for this render. */
  frameworkProviders?: FrameworkProviders;
  /** Notes the query params that the page and its layouts read. */
  queryReads?: QueryReads;
}

interface LayoutApplicatorDependencies {
  loadComponentFromSource?: typeof loadComponentFromSource;
}

export class LayoutApplicator {
  private readonly reactPeers?: LocalReactPeerSnapshot;
  private projectDir: string;
  private adapter: RuntimeAdapter;
  private config: VeryfrontConfig;
  private layoutCache: LayoutComponentCache;
  private mergedComponents: MDXComponents;
  private mode: "development" | "production";
  private environment: RenderEnvironment;
  private requestUrl?: URL;
  private params?: Record<string, string | string[]>;
  private frontmatter?: Record<string, unknown>;
  private pageProps?: Record<string, unknown>;
  private headings?: Array<{ id: string; text: string; level: number }>;
  private projectId: string;
  private projectSlug: string;
  private contentSourceId: string;
  private preloadedImportMap?: ImportMapConfig | null;
  private readonly configuredReactVersion?: string;
  private readonly dependencyPinningCacheKey?: string;
  private readonly dependencyPinningDependencies?: Readonly<Record<string, string>>;
  private readonly dependencyPinningConfiguredVersions?: CapturedDependencyConfiguration;
  private readonly dependencyPinningSource?: DependencyPinningSourceInput;
  private readonly isLocalProject: boolean;
  private readonly signal?: AbortSignal;
  private readonly componentSourceLoader?: typeof loadComponentFromSource;
  private reactVersionPromise: Promise<string> | null = null;
  private readonly frameworkProviders?: FrameworkProviders;
  private readonly queryReads?: QueryReads;
  private frameworkProviderModulesPromise?: Promise<FrameworkProviders>;

  constructor(
    options: LayoutApplicationOptions,
    dependencies: LayoutApplicatorDependencies = {},
  ) {
    this.projectDir = options.projectDir;
    this.projectId = options.projectId;
    this.projectSlug = options.projectSlug;
    this.contentSourceId = options.contentSourceId;
    this.preloadedImportMap = options.preloadedImportMap;
    this.adapter = options.adapter;
    this.config = options.config;
    this.layoutCache = options.layoutCache;
    this.mergedComponents = options.mergedComponents;
    this.mode = options.mode;
    this.environment = options.environment;
    this.requestUrl = options.requestUrl;
    this.params = options.params;
    this.frontmatter = options.frontmatter;
    this.pageProps = options.pageProps;
    this.headings = options.headings;
    this.configuredReactVersion = options.reactVersion;
    this.dependencyPinningCacheKey = options.dependencyPinningCacheKey;
    this.dependencyPinningDependencies = options.dependencyPinningDependencies;
    this.dependencyPinningConfiguredVersions = options.dependencyPinningConfiguredVersions;
    this.reactPeers = options.reactPeers;
    this.dependencyPinningSource = options.dependencyPinningSource;
    this.isLocalProject = options.isLocalProject === true;
    this.signal = options.signal;
    this.frameworkProviders = options.frameworkProviders;
    this.queryReads = options.queryReads;
    this.componentSourceLoader = dependencies.loadComponentFromSource;
  }

  private async getComponentSourceLoader(): Promise<typeof loadComponentFromSource> {
    return this.componentSourceLoader ??
      (await import("#veryfront/modules/react-loader/index.ts")).loadComponentFromSource;
  }

  private get renderModes(): RenderModes {
    return { compileMode: this.mode, environment: this.environment };
  }

  private getReactVersion(): Promise<string> {
    this.reactVersionPromise ??= this.configuredReactVersion
      ? Promise.resolve(this.configuredReactVersion)
      : resolveProjectReactVersion({
        adapter: this.adapter,
        reactPeers: this.reactPeers,
        projectDir: this.projectDir,
        config: this.config,
        dependencyPinningCacheKey: this.dependencyPinningCacheKey,
        dependencyPinningDependencies: this.dependencyPinningDependencies,
        dependencyPinningConfiguredVersions: this.dependencyPinningConfiguredVersions,
      });
    return this.reactVersionPromise;
  }

  async applyLayouts(
    pageElement: BundledReact.ReactElement,
    pageInfo: EntityInfo,
    layoutBundle: MdxBundle | undefined,
    nestedLayouts: LayoutItem[],
    layoutDataMap?: Map<string, Record<string, unknown>>,
    clientPageIsland?: { clientLayoutPaths: readonly string[] },
  ): Promise<BundledReact.ReactElement> {
    return await withSpan(
      SpanNames.LAYOUT_APPLY,
      async () => {
        const reactVersion = await awaitAbortable(this.getReactVersion(), this.signal);
        let wrappedElement: BundledReact.ReactElement;
        if (clientPageIsland) {
          const clientPaths = new Set(clientPageIsland.clientLayoutPaths);
          const clientLayouts = nestedLayouts.filter((layout) =>
            clientPaths.has(layout.componentPath ?? layout.path ?? "")
          );
          const serverLayouts = nestedLayouts.filter((layout) =>
            !clientPaths.has(layout.componentPath ?? layout.path ?? "")
          );
          const clientTree = await this.applyLayoutsOnly(
            pageElement,
            undefined,
            clientLayouts,
            layoutDataMap,
            reactVersion,
          );
          const React = await awaitAbortable(
            getProjectReact(reactVersion, this.adapter, this.reactPeers),
            this.signal,
          );
          const island = React.createElement(
            "div",
            { id: CLIENT_PAGE_ISLAND_ID },
            clientTree,
          ) as BundledReact.ReactElement;
          wrappedElement = await this.applyLayoutsOnly(
            island,
            layoutBundle,
            serverLayouts,
            layoutDataMap,
            reactVersion,
          );
        } else {
          wrappedElement = await this.applyLayoutsOnly(
            pageElement,
            layoutBundle,
            nestedLayouts,
            layoutDataMap,
            reactVersion,
          );
        }

        const pageFilePath = pageInfo.entity.path;
        const routerMode = pageInfo.resolvedRouter ?? resolveRouterModeForPage(
          this.projectDir,
          pageFilePath,
          this.config,
        );

        const dotPath = isDotPath({
          slug: pageInfo.entity.slug ?? "",
          filePath: pageFilePath,
          projectDir: this.projectDir,
        });

        if (routerMode === "app") {
          if (
            this.isLocalProject && this.mode === "development" && !clientPageIsland &&
            !layoutBundle && nestedLayouts.length &&
            hasUseClientDirective(pageInfo.entity.content ?? "", pageFilePath)
          ) {
            const React = await awaitAbortable(
              getProjectReact(reactVersion, this.adapter, this.reactPeers),
              this.signal,
            );
            wrappedElement = markServerLayoutBoundary(React, wrappedElement, nestedLayouts);
          }
          wrappedElement = await this.wrapWithReservedComponents(wrappedElement, pageFilePath);
        } else if (dotPath) {
          logger.debug("Skipping wrapWithAppComponent - dot-prefixed path");
        } else {
          wrappedElement = await this.wrapWithAppComponent(wrappedElement);
        }

        const React = await awaitAbortable(
          getProjectReact(reactVersion, this.adapter, this.reactPeers),
          this.signal,
        );

        const headingsArray = this.headings ?? [];
        const flatParams = flattenRouteParams(this.params);
        const query = this.requestUrl ? Object.fromEntries(this.requestUrl.searchParams) : {};
        const pageContext = {
          slug: pageInfo.entity.slug || "",
          path: pageFilePath,
          params: flatParams,
          query,
          frontmatter: this.frontmatter ?? pageInfo.entity.frontmatter ?? {},
          data: this.pageProps ?? {},
          headings: headingsArray,
          mdxHeadings: headingsArray,
        };

        logger.debug("PageContext", {
          frontmatterKeys: Object.keys(pageContext.frontmatter),
          headingsCount: headingsArray.length,
        });

        const { PageContextProvider, RouterProvider } = await this.loadFrameworkProviders();

        wrappedElement = React.createElement(PageContextProvider, {
          pageContext,
          children: wrappedElement,
        }) as BundledReact.ReactElement;

        logger.debug("Wrapped element with PageContextProvider for frontmatter access");

        const ssrRouter = {
          domain: this.requestUrl?.origin ?? "",
          path: this.requestUrl?.pathname ?? pageFilePath,
          pathname: this.requestUrl?.pathname ?? `/${pageInfo.entity.slug || ""}`,
          params: flatParams,
          query,
          isPreview: false,
          isMounted: false,
          navigate: async () => {},
          push: async () => {},
          replace: async () => {},
          reload: async () => {},
        };

        wrappedElement = React.createElement(RouterProvider, {
          router: ssrRouter,
          watchQuery: this.queryReads?.watchQuery,
        }, wrappedElement) as BundledReact.ReactElement;

        logger.debug("Wrapped element with RouterProvider for SSR");

        return wrappedElement;
      },
      {
        "layout.page_path": pageInfo.entity.path,
        "layout.nested_count": nestedLayouts.length,
        "layout.has_bundle": !!layoutBundle,
        "layout.project_dir": this.projectDir,
      },
    );
  }

  private async applyLayoutsOnly(
    pageElement: BundledReact.ReactElement,
    layoutBundle: MdxBundle | undefined,
    nestedLayouts: LayoutItem[],
    layoutDataMap?: Map<string, Record<string, unknown>>,
    reactVersion?: string,
  ): Promise<BundledReact.ReactElement> {
    return await withSpan(
      SpanNames.LAYOUT_APPLY_ONLY,
      async () => {
        logger.debug("Applying layouts", {
          nestedLayoutCount: nestedLayouts.length,
          hasLayoutBundle: !!layoutBundle,
        });

        return await applyLayoutsESM(
          pageElement,
          layoutBundle,
          nestedLayouts,
          this.projectDir,
          this.mergedComponents,
          this.layoutCache,
          this.adapter,
          layoutDataMap,
          this.projectId,
          this.projectSlug,
          this.contentSourceId,
          this.renderModes,
          this.preloadedImportMap ?? undefined,
          reactVersion,
          this.dependencyPinningCacheKey,
          this.dependencyPinningDependencies,
          this.dependencyPinningSource,
          this.requestUrl?.origin,
          this.config,
          this.isLocalProject,
          this.signal,
          this.dependencyPinningConfiguredVersions,
          this.reactPeers,
        );
      },
      {
        "layout.nested_count": nestedLayouts.length,
        "layout.has_bundle": !!layoutBundle,
        "layout.use_esm": true,
      },
    );
  }

  /** Load the context and router providers that wrap every page. */
  async loadFrameworkProviders(): Promise<FrameworkProviders> {
    if (this.frameworkProviders) return this.frameworkProviders;
    if (!this.frameworkProviderModulesPromise) {
      this.frameworkProviderModulesPromise = this.loadFrameworkProvidersInternal();
    }

    return await awaitAbortable(this.frameworkProviderModulesPromise, this.signal);
  }

  private async loadFrameworkProvidersInternal(): Promise<FrameworkProviders> {
    const prepared = getRuntimeModuleLoader(this.adapter);
    throwIfAborted(this.signal);
    const [contextModule, routerModule] = prepared
      ? await awaitAbortable(
        Promise.all([
          prepared.importModule({ kind: "package", specifier: "veryfront/context" }),
          prepared.importModule({ kind: "package", specifier: "veryfront/router" }),
        ]),
        this.signal,
      )
      : await this.loadLegacyFrameworkProviders();
    throwIfAborted(this.signal);
    const PageContextProvider = contextModule.PageContextProvider;
    const RouterProvider = routerModule.RouterProvider;
    if (typeof PageContextProvider !== "function" || typeof RouterProvider !== "function") {
      throw new Error("Failed to load framework context or router providers");
    }
    return {
      PageContextProvider: PageContextProvider as BundledReact.ComponentType<
        Record<string, unknown>
      >,
      RouterProvider: RouterProvider as BundledReact.ComponentType<Record<string, unknown>>,
    };
  }

  private async loadLegacyFrameworkProviders(): Promise<
    [Record<string, unknown>, Record<string, unknown>]
  > {
    const decoder = new TextDecoder();
    const { contextModuleInfo, routerModuleInfo, contextSource, routerSource } =
      await awaitAbortable(
        this.mode === "production"
          ? readProductionFrameworkProviderSources()
          : readFrameworkProviderSources(),
        this.signal,
      );

    const loadOptions = {
      projectId: this.projectId,
      projectSlug: this.projectSlug,
      contentSourceId: this.contentSourceId,
      dev: this.mode === "development",
      mode: this.environment,
      reactVersion: await awaitAbortable(this.getReactVersion(), this.signal),
      dependencyPinningCacheKey: this.dependencyPinningCacheKey,
      dependencyPinningDependencies: this.dependencyPinningDependencies,
      dependencyPinningConfiguredVersions: this.dependencyPinningConfiguredVersions,
      reactPeers: this.reactPeers,
      dependencyPinningSource: this.dependencyPinningSource,
      moduleServerOrigin: this.requestUrl?.origin,
      signal: this.signal,
    } as const;

    return await Promise.all([
      loadModuleFromSource(
        decoder.decode(contextSource),
        contextModuleInfo.path,
        this.projectDir,
        this.adapter,
        loadOptions,
      ),
      loadModuleFromSource(
        decoder.decode(routerSource),
        routerModuleInfo.path,
        this.projectDir,
        this.adapter,
        loadOptions,
      ),
    ]);
  }

  private async wrapWithAppComponent(
    pageElement: BundledReact.ReactElement,
  ): Promise<BundledReact.ReactElement> {
    return await withSpan(
      SpanNames.LAYOUT_WRAP_APP_COMPONENT,
      async () => {
        const appPath = await awaitAbortable(
          resolveAppComponentPath(this.projectDir, this.adapter, this.config),
          this.signal,
        );
        if (!appPath) return pageElement;

        try {
          logger.debug("Loading App component from", appPath);
          const prepared = getRuntimeModuleLoader(this.adapter);
          let App: BundledReact.ComponentType<Record<string, unknown>> | null;

          if (prepared) {
            throwIfAborted(this.signal);
            const module = await awaitAbortable(
              prepared.importModule({ kind: "source", path: appPath }),
              this.signal,
            );
            throwIfAborted(this.signal);
            App = extractComponent(module, appPath);
          } else {
            const appSource = await awaitAbortable(this.adapter.fs.readFile(appPath), this.signal);
            const isMdx = appPath.endsWith(".mdx") || appPath.endsWith(".md");
            if (isMdx) {
              App = await this.loadMdxAppComponent(appSource, appPath);
            } else {
              const loadComponentFromSource = await this.getComponentSourceLoader();
              App = await loadComponentFromSource(
                appSource,
                appPath,
                this.projectDir,
                this.adapter,
                {
                  projectId: this.projectId ?? this.projectDir,
                  projectSlug: this.projectSlug,
                  dev: this.mode === "development",
                  mode: this.environment,
                  moduleServerUrl: this.config?.dev?.moduleServerUrl,
                  moduleServerOrigin: this.requestUrl?.origin,
                  contentSourceId: this.contentSourceId,
                  reactVersion: await awaitAbortable(this.getReactVersion(), this.signal),
                  dependencyPinningCacheKey: this.dependencyPinningCacheKey,
                  dependencyPinningDependencies: this.dependencyPinningDependencies,
                  dependencyPinningConfiguredVersions: this.dependencyPinningConfiguredVersions,
                  reactPeers: this.reactPeers,
                  dependencyPinningSource: this.dependencyPinningSource,
                  serverExternalPackages: this.config?.build?.serverExternalPackages,
                  signal: this.signal,
                },
              );
            }
          }

          if (!App) return pageElement;

          const React = await awaitAbortable(
            getProjectReact(
              await awaitAbortable(this.getReactVersion(), this.signal),
              this.adapter,
              this.reactPeers,
            ),
            this.signal,
          );
          logger.debug("Wrapped page with App component");
          return React.createElement(App, { children: pageElement }) as BundledReact.ReactElement;
        } catch (error) {
          throwIfAborted(this.signal);
          throw COMPONENT_ERROR.create({
            detail: "App component could not be loaded",
            cause: error,
            context: { component: "app", phase: "server" },
          });
        }
      },
      {
        "layout.project_dir": this.projectDir,
      },
    );
  }

  private async loadMdxAppComponent(
    source: string,
    appPath: string,
  ): Promise<BundledReact.ComponentType<Record<string, unknown>> | null> {
    const extracted = source.trim().startsWith("---") ? extract(source) : undefined;
    const body = extracted ? extracted.body : source;

    const processor = resolveContract<ContentProcessor>("ContentProcessor");
    const compiled = await awaitAbortable(
      processor.compileMdx({
        projectDir: this.projectDir,
        content: body,
        // The YAML block is stripped above, so seed it for body expressions
        // such as `{frontmatter.title}`.
        frontmatter: extracted?.attrs as Record<string, unknown> | undefined,
        filePath: appPath,
        mode: this.mode,
        target: "server",
      }),
      this.signal,
    );

    const loadComponentFromSource = await this.getComponentSourceLoader();

    return await loadComponentFromSource(
      compiled.compiledCode,
      appPath.replace(/\.mdx?$/, ".jsx"),
      this.projectDir,
      this.adapter,
      {
        projectId: this.projectId ?? this.projectDir,
        projectSlug: this.projectSlug,
        dev: this.mode === "development",
        mode: this.environment,
        moduleServerUrl: this.config?.dev?.moduleServerUrl,
        moduleServerOrigin: this.requestUrl?.origin,
        contentSourceId: this.contentSourceId,
        reactVersion: await awaitAbortable(this.getReactVersion(), this.signal),
        dependencyPinningCacheKey: this.dependencyPinningCacheKey,
        dependencyPinningDependencies: this.dependencyPinningDependencies,
        dependencyPinningConfiguredVersions: this.dependencyPinningConfiguredVersions,
        reactPeers: this.reactPeers,
        dependencyPinningSource: this.dependencyPinningSource,
        serverExternalPackages: this.config?.build?.serverExternalPackages,
        signal: this.signal,
      },
    );
  }

  /**
   * Resolve a reserved component, remembering hits and misses for immutable
   * release content in the layout component cache. That cache is keyed by
   * project and `contentSourceId` (`release-<id>`, see computeContentSourceId)
   * and is invalidated through `clearForProject` like layout components.
   * Development, local projects and mutable preview/branch sources always read
   * live.
   */
  private async loadReservedComponent(
    searchDirs: string[],
    which: keyof typeof RESERVED_COMPONENTS,
    reactVersion: string,
    reservedDeps: { loadComponentFromSource: typeof loadComponentFromSource },
  ): Promise<BundledReact.ComponentType<{ error?: Error; reset?: () => void }> | null> {
    const cacheable = this.mode === "production" && !this.isLocalProject &&
      this.environment === "production" && this.contentSourceId.startsWith("release-");
    // The React runtime scope keeps a same-version peer relocation from
    // reusing components bound to the old React instance, as in loadTSXComponent.
    const runtimeScope = cacheable
      ? await awaitAbortable(getSSRReactRuntimeCacheScope(this.reactPeers), this.signal)
      : undefined;
    const cacheKey = runtimeScope !== undefined
      ? buildLayoutComponentCacheKey(
        this.projectId,
        `reserved:${which}:${reactVersion}:${this.dependencyPinningCacheKey ?? ""}:${
          this.requestUrl?.origin ?? ""
        }:react-runtime:${runtimeScope}:${searchDirs.join("|")}`,
        "reserved",
        getModuleSourceId(this.projectId, this.contentSourceId),
      )
      : undefined;

    if (cacheKey) {
      const cached = this.layoutCache.get(cacheKey);
      if (cached === RESERVED_COMPONENT_MISS) return null;
      if (cached) {
        return cached as BundledReact.ComponentType<{ error?: Error; reset?: () => void }>;
      }
    }

    const loaded = await tryLoadReservedInDirs(
      searchDirs,
      which,
      this.projectDir,
      this.renderModes,
      this.adapter,
      this.projectId,
      this.contentSourceId,
      reactVersion,
      this.dependencyPinningCacheKey,
      this.dependencyPinningDependencies,
      this.dependencyPinningSource,
      this.requestUrl?.origin,
      this.config?.build?.serverExternalPackages,
      this.signal,
      reservedDeps,
      this.dependencyPinningConfiguredVersions,
      this.reactPeers,
    );

    if (cacheKey) {
      this.layoutCache.set(
        cacheKey,
        (loaded ?? RESERVED_COMPONENT_MISS) as BundledReact.ComponentType,
      );
    }
    return loaded;
  }

  private async wrapWithReservedComponents(
    pageElement: BundledReact.ReactElement,
    pageFilePath: string,
  ): Promise<BundledReact.ReactElement> {
    return await withSpan(
      SpanNames.LAYOUT_WRAP_RESERVED,
      async () => {
        const reactVersion = await awaitAbortable(this.getReactVersion(), this.signal);
        const React = await awaitAbortable(
          getProjectReact(reactVersion, this.adapter, this.reactPeers),
          this.signal,
        );

        try {
          const segmentDir = dirname(pageFilePath);
          const appRootDir = join(
            this.projectDir,
            this.config?.directories?.app ?? "app",
          );
          const searchDirs = await collectAncestorDirs(segmentDir, appRootDir);
          const reservedDeps = { loadComponentFromSource: await this.getComponentSourceLoader() };

          const [loadingComp, errorComp] = await Promise.all([
            this.loadReservedComponent(searchDirs, "loading", reactVersion, reservedDeps),
            this.loadReservedComponent(searchDirs, "error", reactVersion, reservedDeps),
          ]);

          if (loadingComp) {
            const fallbackEl = React.createElement(loadingComp, {});
            pageElement = React.createElement(
              React.Suspense,
              { fallback: fallbackEl },
              pageElement,
            ) as BundledReact.ReactElement;
          }

          if (errorComp) {
            const Boundary = createErrorBoundary(errorComp, React);
            pageElement = React.createElement(
              Boundary,
              {},
              pageElement,
            ) as BundledReact.ReactElement;
          }
        } catch (error) {
          throwIfAborted(this.signal);
          throw error;
        }

        return pageElement;
      },
      {
        "layout.page_path": pageFilePath,
        "layout.project_dir": this.projectDir,
      },
    );
  }
}
