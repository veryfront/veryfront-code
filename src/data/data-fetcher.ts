import { SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { CacheManager } from "./data-fetching-cache.ts";
import type {
  IsolatedModuleDataFetchOptions,
  IsolatedModuleDataResult,
  ServerDataFetcher,
  ServerDataFetchOptions,
} from "./server-data-fetcher.ts";
import type { DataFunctionSelection } from "#veryfront/security/sandbox/worker-types.ts";
import { StaticDataFetcher } from "./static-data-fetcher.ts";
import { validateDataResult } from "./data-result-validation.ts";
import { DATA_FETCH_TIMEOUT_MS } from "#veryfront/config/defaults.ts";
import { throwIfAborted } from "#veryfront/utils/abort.ts";
import { TimeoutError, withTimeoutThrow } from "#veryfront/rendering/utils/stream-utils.ts";
import { requireKnownProjectEnv } from "./project-env.ts";
import { StaticPathsFetcher } from "./static-paths-fetcher.ts";
import type { DataContext, DataResult, PageWithData, StaticPathsResult } from "./types.ts";

/**
 * Options for isolated data fetching. Passed through to ServerDataFetcher
 * when worker isolation is enabled.
 */
export interface FetchDataOptions {
  /** Absolute path to the module containing getServerData */
  modulePath?: string;
  /** Project directory for worker scoping */
  projectDir?: string;
  /** Host-owned locality decision for development-only behavior. */
  isLocalProject?: boolean;
  /** Narrow host-owned capability for project-code execution. */
  allowHostProjectCodeExecution?: boolean;
  /** Stable host-owned tenant/project scope for reusable workers. */
  workerScope?: string;
  /** Immutable release or source-snapshot identity for reusable workers. */
  sourceGeneration?: string;
  /** The failure that this fetch may repeat is counted already. */
  repeatsFailure?: boolean;
}

/**
 * The data function selection `fetchData` makes from a module's exports,
 * expressed so a project worker can make it without the host importing the
 * module.
 */
export function selectDataFunctionFor(
  mode: "development" | "production",
  staticDataOnly = false,
): DataFunctionSelection {
  if (staticDataOnly) return "static-only";
  return mode === "development" ? "server-preferred" : "static-preferred";
}

/**
 * Whether `fetchData` runs the module's `getServerData`. Development prefers
 * `getServerData`; otherwise `getStaticData` wins when both are exported.
 */
export function selectsServerData(
  pageModule: Partial<PageWithData>,
  mode: "development" | "production",
): boolean {
  return (mode === "development" || !pageModule.getStaticData) && !!pageModule.getServerData;
}

/** Upper bound on remembered static-data modules per fetcher. */
const MAX_REMEMBERED_STATIC_MODULES = 512;

export class DataFetcher {
  private cacheManager: CacheManager;
  // Constructed lazily: the server fetcher pulls the sandbox worker pool,
  // which must stay out of browser bundles.
  private serverFetcher: ServerDataFetcher | undefined;
  private staticFetcher: StaticDataFetcher;
  private pathsFetcher: StaticPathsFetcher;
  /**
   * Prepared modules (by digest and selection) whose worker run chose
   * `getStaticData`. Only the host knows this after a first run, because the
   * host never imports the module to look at its exports.
   */
  private readonly isolatedStaticModules = new Set<string>();

  constructor(_adapter?: unknown) {
    this.cacheManager = new CacheManager();

    this.staticFetcher = new StaticDataFetcher(this.cacheManager);
    this.pathsFetcher = new StaticPathsFetcher();
  }

  fetchData(
    pageModule: PageWithData,
    context: DataContext,
    // Defaults to production. In development every page is routed through
    // `getServerData` (sandbox worker execution) even when it exports
    // `getStaticData`, so an omitted mode must not opt a hosted render into
    // that path. The one non-test caller passes `this.config.mode`.
    mode: "development" | "production" = "production",
    options?: FetchDataOptions,
  ): Promise<DataResult> {
    const useServer = selectsServerData(pageModule, mode);
    const useStatic = !useServer && !!pageModule.getStaticData;

    const fetchType: "server" | "static" | "none" = useServer
      ? "server"
      : useStatic
      ? "static"
      : "none";

    const isolationOptions: ServerDataFetchOptions | undefined = options
      ? {
        modulePath: options.modulePath,
        projectDir: options.projectDir,
        isLocalProject: options.isLocalProject,
        allowHostProjectCodeExecution: options.allowHostProjectCodeExecution,
        workerScope: options.workerScope,
        sourceGeneration: options.sourceGeneration,
        repeatsFailure: options.repeatsFailure,
      }
      : undefined;

    return withSpan(
      SpanNames.DATA_FETCH,
      async () => {
        if (useServer) {
          if (this.serverFetcher === undefined) {
            const { ServerDataFetcher } = await import("./server-data-fetcher.ts");
            this.serverFetcher = new ServerDataFetcher();
          }
          return this.serverFetcher.fetch(pageModule, context, isolationOptions);
        }
        if (useStatic) return this.staticFetcher.fetch(pageModule, context, options);
        return Promise.resolve({ props: {} });
      },
      {
        "data.fetch_type": fetchType,
        "data.mode": mode,
        "data.pathname": context.url?.pathname ?? "unknown",
      },
    );
  }

  /**
   * Fetch a module's data entirely inside its project worker: the module is
   * imported there, not here, and the worker picks the data function.
   */
  async fetchModuleDataIsolated(
    context: DataContext,
    options: IsolatedModuleDataFetchOptions,
  ): Promise<IsolatedModuleDataResult> {
    requireKnownProjectEnv();
    if (this.serverFetcher === undefined) {
      const { ServerDataFetcher } = await import("./server-data-fetcher.ts");
      this.serverFetcher = new ServerDataFetcher();
    }
    const serverFetcher = this.serverFetcher;
    const timeoutMs = options.timeoutMs ?? DATA_FETCH_TIMEOUT_MS;
    const deadlineAt = performance.now() + timeoutMs;
    const pathname = context.url?.pathname ?? "unknown";

    // The module is built once per call; its digest says which data function
    // an earlier run of exactly this module chose.
    throwIfAborted(context.signal);
    const module = await withTimeoutThrow(
      options.prepareModule(),
      timeoutMs,
      `data module build for ${pathname}`,
      { signal: context.signal },
    );
    throwIfAborted(context.signal);
    if (options.skipsWithoutDataFunction && module.noDataFunction) {
      return { result: { props: {} }, fetcher: "none" };
    }
    const prepareModule = () => Promise.resolve(module);
    const kindKey = `${module.sha256}|${options.select}`;
    const remainingMs = () => Math.floor(deadlineAt - performance.now());

    if (this.isolatedStaticModules.has(kindKey)) {
      // The module's data comes from `getStaticData`: serve it through the
      // same cache and revalidation as a host-imported module, running the
      // function in the worker only on a miss or a revalidation.
      let inRequest = true;
      try {
        const result = await this.staticFetcher.fetch({}, context, {
          modulePath: options.modulePath,
          runStaticData: async (staticContext, staticTimeoutMs) => {
            const budget = inRequest ? Math.min(staticTimeoutMs, remainingMs()) : staticTimeoutMs;
            if (budget <= 0) throw new TimeoutError(`getStaticData for ${pathname}`, timeoutMs);
            const isolated = await serverFetcher.fetchIsolatedModule(
              staticContext as DataContext,
              { ...options, select: "static-only", prepareModule, timeoutMs: budget },
            );
            return isolated.result;
          },
        });
        return { result, fetcher: "static" };
      } finally {
        inRequest = false;
      }
    }

    const budget = remainingMs();
    if (budget <= 0) throw new TimeoutError(`data fetch for ${pathname}`, timeoutMs);
    const isolated = await serverFetcher.fetchIsolatedModule(context, {
      ...options,
      prepareModule,
      timeoutMs: budget,
    });
    throwIfAborted(context.signal);
    if (isolated.fetcher === "static") {
      const result = validateDataResult(isolated.result, "getStaticData");
      this.rememberStaticModule(kindKey);
      this.staticFetcher.store(context, result, { modulePath: options.modulePath });
      return { result, fetcher: "static" };
    }
    return isolated;
  }

  private rememberStaticModule(kindKey: string): void {
    this.isolatedStaticModules.delete(kindKey);
    this.isolatedStaticModules.add(kindKey);
    if (this.isolatedStaticModules.size <= MAX_REMEMBERED_STATIC_MODULES) return;
    const oldest = this.isolatedStaticModules.values().next().value;
    if (oldest !== undefined) this.isolatedStaticModules.delete(oldest);
  }

  getStaticPaths(pageModule: PageWithData): Promise<StaticPathsResult | null> {
    return this.pathsFetcher.fetch(pageModule);
  }

  clearCache(pattern?: string): void {
    if (pattern) {
      this.cacheManager.clearPattern(pattern);
      return;
    }

    this.cacheManager.clear();
  }
}
