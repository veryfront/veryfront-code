import { SERVER_MARKER } from "#veryfront/transforms/shared/package-specifier.ts";
import {
  packageExportCondition,
  resolveContainedPackagePath,
  resolvePackageExportPath,
} from "#veryfront/transforms/import-rewriter/package-resolution.ts";
import { startWorkClock, WaitTime } from "#veryfront/utils/wait-time.ts";
import { authoredImports } from "#veryfront/config/import-map-provenance.ts";
import { parseMaskedImports, replaceSpecifiers } from "#veryfront/transforms/esm/lexer.ts";
import {
  registerClientExports,
  SERVER_JSX_IMPORT_SOURCE,
} from "#veryfront/rendering/rsc/server-jsx/source.ts";
import { isRSCEnabled } from "#veryfront/utils/feature-flags.ts";
import {
  createApiImportRejection,
  isApiImportRejection,
  wrapApiBuildError,
} from "#veryfront/errors/api-import-rejection.ts";
import type { CSSImportReference } from "#veryfront/modules/react-loader/css-import-collector.ts";
import {
  computeCodeHash,
  computeHash,
  createLockfileManager,
  isCompiledBinary,
  serverLogger,
} from "#veryfront/utils";
import type {
  BuildResult,
  BundleOptions,
  Bundler,
  OnResolveArgs,
  Plugin,
  TypeScriptDecoratorOptions,
} from "veryfront/extensions/bundler";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { SERVER_ESM_TARGET } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import { createHTTPPlugin, ESM_SH_REMOTE_TARGET } from "./esbuild-plugin.ts";
import {
  createDependencyStorePlugin,
  DEPENDENCY_NAMESPACE,
  hostStoredDependencyError,
  isHostStoredDependencyError,
  isPackageInstalled,
} from "./dependency-store-plugin.ts";
import { isUnexportedFrameworkImport } from "#veryfront/transforms/shared/unexported-framework-import.ts";
import { getDependencyStore } from "#veryfront/transforms/dependency-store/index.ts";
import { createIsolatedPageEntrySource } from "./isolated-page-entry.ts";
import {
  assertEnvironmentAvailable,
  assertRegistryPackages,
  BUNDLED_FRAMEWORK_SPECIFIERS,
  createPinnedDataPackagesPlugin,
  createWorkerRenderPlugin,
  refuseUnexportedFrameworkImport,
  renderPackageSourceSelector,
} from "./worker-render-plugin.ts";
import {
  isSeparator,
  redactedErrorMessage,
  redactFreeText,
  remoteOrigin,
  replaceMatches,
  structuralPathLabel,
} from "./path-redaction.ts";
import {
  type ComputedImportSite,
  rewriteImportMetaLocations,
  type SourceParseOptions,
} from "./source-capability-analyzer.ts";
import {
  type LocalWorkerSpecifier,
  restrictedRuntimeModuleReason,
  type SourceAnalyzer,
  urlParserForm,
  type ValidatedModuleScan,
  validateHTTPImports,
  validateModuleSpecifierHosts,
} from "./http-validator.ts";
import { loadSecurityConfig } from "./security-config.ts";
import {
  backgroundBuildKey,
  getProjectBuildLimiter,
  ModuleNotBuiltError,
  ProjectBuildLimitError,
  projectBuildLimitRefusalCount,
} from "./source-analysis-pool.ts";
import { type CheckedRelease, SourceCheckStore } from "./source-check-store.ts";
import type { APIRoute, LoadHostModuleOptions, LoadModuleOptions } from "./types.ts";
import { API_ROUTE_ERROR, createError, toError, VeryfrontError } from "#veryfront/errors";
import { tryResolve as tryResolveExtensionContract } from "#veryfront/extensions/contracts.ts";
import { parseExtensionManifest } from "#veryfront/extensions/manifest-reader.ts";
import { getEsbuildLoader } from "#veryfront/utils/path-utils.ts";
import { createFileSystem, realPath } from "#veryfront/platform/compat/fs.ts";
import type { FileSystem } from "#veryfront/platform/compat/fs.ts";
import * as pathHelper from "#veryfront/compat/path";
import { readProjectTypeScriptCompilerOptions } from "./project-typescript-config.ts";
import { cwd } from "#veryfront/compat/process.ts";
import {
  FILE_EXTENSIONS,
  getLoaderForFile,
  projectDependencySource,
  validateModulePath,
} from "./loader-helpers.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { isVirtualFilesystem } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { wrapWithCurrentContext } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";
import {
  type FrameworkLinkage,
  generateCompiledBinaryRequireShim,
  NODE_BUILTINS,
  readProjectDependencies,
  resolveEsmUserDependencies,
  resolveNativePackagePath,
  rewriteCompiledBinaryVeryfrontImports,
  rewriteExternalImports,
} from "./external-import-rewriter.ts";
import {
  MAX_WORKER_MODULE_SOURCE_BYTES,
  type PreparedWorkerModule,
} from "#veryfront/security/sandbox/worker-types.ts";
import { deniesUnlistedImports } from "#veryfront/security/project-execution.ts";
import { isExplicitHostProjectCodeExecutionAllowed } from "#veryfront/security/project-locality.ts";
import {
  isIsolatedApiPreparationSupported,
  ISOLATED_API_PREPARATION_UNSUPPORTED_REASON,
} from "#veryfront/security/sandbox/isolation-capability.ts";
import {
  createProjectSourceSnapshot,
  isUnreadableSourceError,
  markUnreadableSource,
  ProjectBoundaryViolationError,
  type ProjectSourceSnapshot,
  rethrowProjectBoundaryViolation,
} from "./project-source-snapshot.ts";
import {
  ContentCompileError,
  type ContentCompileInput,
  contentInputsKey,
  type TakeTurn,
  withCompiledContent,
  withNodePositions,
} from "./compiled-content-source.ts";
import { PageBuildStore } from "./page-build-store.ts";
import { tryGetRegistryScopeId } from "#veryfront/cache/cache-key-builder.ts";
import { registerLRUCache } from "#veryfront/cache/registry.ts";
import { LRUCache } from "#veryfront/utils/lru-wrapper.ts";
import { getProjectEnvSnapshot } from "#veryfront/server/project-env/storage.ts";
import { currentRequestContext } from "#veryfront/platform/request-context-access.ts";
import { withImportContextReset } from "#veryfront/platform/compat/import-context.ts";
export {
  generateCompiledBinaryRequireShim,
  getNodeExternalPackagesToResolve,
  loadVeryfrontExportsMap,
  resolveEsmUserDependencies,
  resolveNodePackageToFileUrl,
  rewriteCompiledBinaryUserDependencyImports,
  rewriteCompiledBinaryVeryfrontImports,
  rewriteDenoNodeBuiltinImports,
  rewriteDenoNpmDependencyImports,
  rewriteNodeExternalImports,
} from "./external-import-rewriter.ts";

const logger = serverLogger.component("api");
const IntrinsicMap = Map;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicReflectOwnKeys = Reflect.ownKeys;
const MapPrototypeDelete = Map.prototype.delete;
const MapPrototypeGet = Map.prototype.get;
const MapPrototypeSet = Map.prototype.set;
// Redaction runs after project code has evaluated in this realm, so it must
// not dispatch through prototypes that code could have replaced.
const RegExpPrototypeExec = RegExp.prototype.exec;
const trustedRequestContextAccessor = currentRequestContext;

/**
 * A specifier the HTTP plugin fetches rather than a path. URL schemes are
 * case-insensitive, so every reading of an import-map target has to agree on
 * that or a target such as `HTTPS://example.com/mod.js` is kept as remote in
 * one place and resolved as a project path in another.
 */
const REMOTE_URL_SPECIFIER = /^https?:\/\//i;
const NPM_REACT_SPECIFIER = /^npm:react(?:-dom)?(?:[@/]|$)/;
const INLINE_MODULE_URL_SPECIFIER = /^(?:data|blob):/i;
const ROUTE_RUNTIME_SHIM_SPECIFIER = "veryfront:route-runtime-shim";
const ROUTE_RUNTIME_SHIM_NAMESPACE = "veryfront-route-runtime-shim";

export function loadHandlerModule(options: LoadHostModuleOptions): Promise<APIRoute | null> {
  if (!isExplicitHostProjectCodeExecutionAllowed(options)) {
    return Promise.reject(
      new TypeError("Host API module loading requires explicit trusted-local execution"),
    );
  }
  return withSpan(
    "api.loadHandlerModule",
    async () => {
      const { projectDir, modulePath, adapter, config } = options;
      const fs = createFileSystem();

      validateModulePath(modulePath, projectDir);

      try {
        const module = await getProjectBuildLimiter().run(
          buildProjectKey(projectDir),
          ({ analyze, signal }) =>
            loadModule({
              modulePath,
              projectDir,
              dependencyRoot: options.dependencyRoot,
              adapter,
              fs,
              config,
              allowHostTypeScriptConfigReads: true,
              analyze,
              signal,
            }),
        );
        return extractAPIRouteHandlers(module);
      } catch (error: unknown) {
        // Typed, so the handler answers 503 instead of a load failure.
        if (error instanceof ProjectBuildLimitError) throw error;
        const errorMsg = redactedErrorMessage(error);
        // The reason, not the error: its stack names host-absolute paths.
        logger.error(
          `Failed to load API handler ${projectModuleLabel(modulePath, projectDir)}:`,
          { reason: errorMsg },
        );
        if (isHostStoredDependencyError(error)) {
          throw hostStoredDependencyError(`Failed to load API handler: ${errorMsg}`);
        }
        throw wrapApiBuildError(`Failed to load API handler: ${errorMsg}`, error);
      }
    },
    { "api.modulePath": options.modulePath, "api.projectDir": options.projectDir },
  );
}

/**
 * Build an API route without importing or evaluating project code in the host
 * realm. Shared runtimes pass this immutable source snapshot to the project
 * worker, which rehashes and evaluates it under tenant-scoped permissions.
 * Only the API request handler opts into typed size diagnostics. Other project
 * work keeps the generic build error and the module-naming loader log.
 */
export function prepareHandlerModule(
  options: LoadModuleOptions,
  diagnostics: { reportSizeError?: boolean } = {},
): Promise<PreparedWorkerModule> {
  return prepareWorkerModule(options, "route", {}, diagnostics.reportSizeError);
}

/**
 * Build a page or layout module for its project worker's data fetch, without
 * importing or evaluating it in the host realm.
 *
 * Same builder, import policy and size bound as an isolated API route, but
 * the bundle holds only what the module's data functions use. The worker
 * reads `getServerData` and `getStaticData` and never renders, so the page's
 * components and what only they import (React, a chat UI, a Markdown
 * renderer from a versioned specifier) are left out: React resolves to an
 * inert stub, and any other package resolves only if a data function uses
 * it, as it would in an API route.
 */
export async function prepareDataModule(
  options: RenderModuleOptions,
): Promise<PreparedDataModule> {
  let noDataFunction = false;
  const module = await prepareWorkerModule(options, "data", {
    background: options.background,
    giveWay: options.giveWay,
    onBuildTime: options.onBuildTime,
    onUnfinished: options.onUnfinished,
    renderDependencies: options.dependencies,
    onNoDataFunction: () => {
      noDataFunction = true;
    },
  });
  return noDataFunction ? Object.freeze({ ...module, noDataFunction }) : module;
}

/** A page or layout module built for its data functions. */
export interface PreparedDataModule extends PreparedWorkerModule {
  /** Set by the build when the source cannot export a data function, so the module is empty. */
  readonly noDataFunction?: true;
}

export interface RenderModuleOptions extends LoadModuleOptions {
  /** The render's captured package map; `package.json` as it is now without one. */
  dependencies?: Readonly<Record<string, string>>;
  /** The React the worker renders with, when it is not the built-in renderer's. */
  reactVersion?: string;
  /** No request needs the build: it takes none of the turns that those have. */
  background?: boolean;
  /** Take only a finished build, and reject with a `ModuleNotBuiltError` without one. */
  finishedOnly?: boolean;
  /** Keep the build for {@link LASTING_BUILD_MS}, for renders that take only finished ones. */
  lasting?: boolean;
  /** No request needs the build, so it calls this before each file and waits. */
  giveWay?: (signal: AbortSignal) => Promise<void>;
  /** Hears how long the build took without such waits, also when it is reused. */
  onBuildTime?: (ms: number) => void;
  /**
   * Hears that there is no finished build yet, but that a later request can use this one.
   * `last` is how the source's last build failed, if it did.
   */
  onUnfinished?: (last: { readonly error: unknown } | undefined) => void;
}

/**
 * Build a page or layout module for rendering in its project worker, without
 * importing or evaluating it in the host realm.
 *
 * React links to the worker renderer's own instance and the framework's React
 * runtime is bundled against it (see `worker-render-plugin.ts`). Imports that
 * isolated rendering cannot link yet fail the build with a clear reason.
 */
export function prepareRenderModule(
  options: RenderModuleOptions & {
    /** The page's layouts, innermost first, bundled into the same graph. */
    layoutPaths?: readonly string[];
    /** The project's App component, around the page and its layouts. */
    appPath?: string;
    /** How the page's Markdown and MDX modules compile. */
    content?: ReadonlyMap<string, ContentCompileInput>;
    clientBoundaries?: boolean;
    /** Give elements their place in the source, as in every preview. */
    nodePositions?: boolean;
    /** Receives the code of the project's own modules and all content in the graph. */
    sources?: Map<string, string>;
  },
): Promise<PreparedRenderModule> {
  for (const layoutPath of options.layoutPaths ?? []) {
    validateModulePath(layoutPath, options.projectDir);
  }
  if (options.appPath !== undefined) validateModulePath(options.appPath, options.projectDir);
  const stylesheets: CSSImportReference[] = [];
  return prepareWorkerModule(options, "render", {
    background: options.background,
    finishedOnly: options.finishedOnly,
    lasting: options.lasting,
    giveWay: options.giveWay,
    onBuildTime: options.onBuildTime,
    onUnfinished: options.onUnfinished,
    renderLayoutPaths: options.layoutPaths ?? [],
    renderAppPath: options.appPath,
    renderContent: options.content,
    renderStylesheets: stylesheets,
    renderSources: options.sources,
    renderDependencies: options.dependencies,
    renderReactVersion: options.reactVersion,
    renderClientBoundaries: options.clientBoundaries,
    renderNodePositions: options.nodePositions,
  })
    .then((module) => Object.freeze({ module, stylesheets: Object.freeze(stylesheets) }));
}

/**
 * Build one component without layouts, such as a custom 404 page, for
 * rendering in its project worker. Its stylesheets are not reported.
 */
export function prepareComponentModule(
  options: RenderModuleOptions & { expectedSource?: string },
): Promise<PreparedWorkerModule> {
  return prepareWorkerModule(options, "component", {
    renderLayoutPaths: [],
    expectedSource: options.expectedSource,
    renderDependencies: options.dependencies,
    renderReactVersion: options.reactVersion,
  });
}

/** A page render module and the stylesheets its module graph imports. */
export interface PreparedRenderModule {
  readonly module: PreparedWorkerModule;
  /** Read at build time from the project, for the document's styles. */
  readonly stylesheets: readonly CSSImportReference[];
}

/** An import specifier for `target` from a module at `fromFile`. */
function relativeImportSpecifier(fromFile: string, target: string): string {
  const specifier = pathHelper.relative(pathHelper.dirname(fromFile), target).replaceAll("\\", "/");
  return /^\.\.?\//.test(specifier) ? specifier : `./${specifier}`;
}

/** A permanent size failure, distinct from a transient project build limit. */
export class PreparedHandlerSizeError extends VeryfrontError {
  constructor(bytes: number) {
    const limit = MAX_WORKER_MODULE_SOURCE_BYTES;
    super(
      `The prepared API handler is ${bytes} bytes and exceeds the ${
        limit / (1024 * 1024)
      } MiB (${limit} bytes) worker limit. ` +
        "Bundled packages and shared code count toward this limit. Remove unused imports or use smaller packages.",
      API_ROUTE_ERROR,
    );
  }
}

const PREPARED_MODULE_LABELS = {
  route: "API handler",
  data: "data module",
  render: "page render module",
  component: "component render module",
} as const;

const PREPARED_MODULE_SPANS = {
  route: "api.prepareHandlerModule",
  data: "api.prepareDataModule",
  render: "api.prepareRenderModule",
  component: "api.prepareComponentModule",
} as const;

/** What only a build for a page render takes. */
interface RenderBuildOptions {
  background?: boolean;
  finishedOnly?: boolean;
  lasting?: boolean;
  giveWay?: RenderModuleOptions["giveWay"];
  onBuildTime?: RenderModuleOptions["onBuildTime"];
  onUnfinished?: RenderModuleOptions["onUnfinished"];
  renderLayoutPaths?: readonly string[];
  renderAppPath?: string;
  expectedSource?: string;
  renderContent?: ReadonlyMap<string, ContentCompileInput>;
  renderStylesheets?: CSSImportReference[];
  renderSources?: Map<string, string>;
  renderDependencies?: Readonly<Record<string, string>>;
  renderReactVersion?: string;
  renderClientBoundaries?: boolean;
  renderNodePositions?: boolean;
  onNoDataFunction?: () => void;
}

/** An analyzer that waits for `giveWay` before each file. */
function withGiveWay(analyze: SourceAnalyzer, giveWay: () => Promise<void>): SourceAnalyzer {
  return Object.assign(async (...args: Parameters<SourceAnalyzer>) => {
    await giveWay();
    return await analyze(...args);
  }, {
    locateImportMeta: analyze.locateImportMeta,
    analyzePatterns: analyze.analyzePatterns,
  });
}

/** Does expensive work on one file at a time, each after waiting for `giveWay`. */
function takeTurns(giveWay: () => Promise<void>): TakeTurn {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const turn = last.then(giveWay).then(work);
    last = turn.catch(() => {});
    return turn;
  };
}

function buildGivingWay(
  build: ModuleBuild,
  analyze: SourceAnalyzer,
  giveWay: (signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<BuiltModule> {
  const wait = () => giveWay(signal);
  return build(withGiveWay(analyze, wait), signal, takeTurns(wait));
}

function prepareWorkerModule(
  options: LoadModuleOptions,
  kind: keyof typeof PREPARED_MODULE_LABELS,
  { background, giveWay, onUnfinished, ...render }: RenderBuildOptions = {},
  reportSizeError = false,
): Promise<PreparedWorkerModule> {
  return withSpan(
    PREPARED_MODULE_SPANS[kind],
    async () => {
      const { projectDir, modulePath, adapter, config } = options;
      const label = PREPARED_MODULE_LABELS[kind];
      validateModulePath(modulePath, projectDir);

      // Fail-closed backstop. API ownership reports a typed 503 before this.
      if (!isIsolatedApiPreparationSupported()) {
        throw toError(
          createError({
            type: "api",
            message: ISOLATED_API_PREPARATION_UNSUPPORTED_REASON,
          }),
        );
      }

      const acceptVariableKeys = deniesUnlistedImports();
      try {
        const projectKey = buildProjectKey(projectDir);
        const waits = new WaitTime();
        const waitForOthers = giveWay &&
          ((signal: AbortSignal) => waits.during(() => giveWay(signal)));
        const source = await buildTranspiledModuleSource({
          background,
          modulePath,
          projectDir,
          dependencyRoot: options.dependencyRoot,
          adapter,
          config,
          allowHostTypeScriptConfigReads: false,
          frameworkLinkage: "worker",
          inertComponentImports: kind === "data",
          workerRender: kind === "render" || kind === "component",
          acceptVariableKeys,
          waits,
          spare: waitForOthers !== undefined,
          onUnfinished: onUnfinished &&
            ((last) => onUnfinished(last && { error: describePrepareFailure(last.error, label) })),
          ...render,
        }, (build, startedAt) =>
          getProjectBuildLimiter().run(
            background || waitForOthers ? backgroundBuildKey(projectKey) : projectKey,
            ({ analyze, signal }) =>
              waitForOthers
                ? buildGivingWay(build, analyze, waitForOthers, signal)
                : build(analyze, signal),
            startedAt,
          ));
        // Not part of the build: requests with and without an environment share one.
        if (kind === "render" || kind === "component") assertEnvironmentAvailable(source);
        const bytes = new TextEncoder().encode(source);
        if (bytes.byteLength > MAX_WORKER_MODULE_SOURCE_BYTES) {
          if (reportSizeError) throw new PreparedHandlerSizeError(bytes.byteLength);
          throw new TypeError(
            `Prepared ${label} exceeds the ${MAX_WORKER_MODULE_SOURCE_BYTES}-byte worker limit`,
          );
        }
        return Object.freeze({
          source,
          sha256: await computeHash(source),
          ...(acceptVariableKeys ? { runsIn: "project-process" as const } : {}),
        });
      } catch (error: unknown) {
        const failure = describePrepareFailure(error, label);
        if (failure !== error) {
          const reason = redactedErrorMessage(error);
          logger.error(
            `Failed to prepare isolated ${label} ${
              projectModuleLabel(modulePath, projectDir)
            }: ${reason}`,
            { reason },
          );
        }
        throw failure;
      }
    },
    { "api.modulePath": options.modulePath, "api.projectDir": options.projectDir },
  );
}

/** Whether the source is too large for a worker. Encodes it only when its length leaves that open. */
function exceedsWorkerLimit(source: string): boolean {
  if (source.length * 3 <= MAX_WORKER_MODULE_SOURCE_BYTES) return false;
  return source.length > MAX_WORKER_MODULE_SOURCE_BYTES ||
    new TextEncoder().encode(source).byteLength > MAX_WORKER_MODULE_SOURCE_BYTES;
}

/** The error that a request for a module gets when its build fails. */
function describePrepareFailure(error: unknown, label: string): unknown {
  if (
    error instanceof ProjectBuildLimitError || error instanceof PreparedHandlerSizeError ||
    error instanceof ModuleNotBuiltError
  ) return error;
  const failure = wrapApiBuildError(
    `Failed to prepare isolated ${label}: ${redactedErrorMessage(error)}`,
    error,
  );
  return isUnreadableSourceError(error) ? markUnreadableSource(failure) : failure;
}

/**
 * The project a build counts against. A hosted request names its project; a
 * single-project server falls back to the project directory.
 */
function buildProjectKey(projectDir: string): string {
  const context = trustedRequestContextAccessor();
  const projectId = context?.projectId ?? context?.projectSlug;
  return projectId ? `project:${projectId}` : `dir:${projectDir}`;
}

/** The release this request reads, whose files never change. Previews have none. */
function requestedRelease(): CheckedRelease | undefined {
  const context = trustedRequestContextAccessor();
  if (!context?.productionMode || !context.projectId || !context.releaseId) return undefined;
  return { projectId: context.projectId, releaseId: context.releaseId };
}

interface ModuleLoadOptions {
  dependencyRoot?: string;
  modulePath: string;
  projectDir: string;
  adapter: RuntimeAdapter;
  fs: FileSystem;
  config?: VeryfrontConfig;
  decoratorOptions?: TypeScriptDecoratorOptions;
  allowHostTypeScriptConfigReads: boolean;
  analyze: SourceAnalyzer;
  /** Aborts when the build runs out of time. */
  signal: AbortSignal;
}

async function loadJavaScriptRoute(args: ModuleLoadOptions): Promise<APIRoute> {
  const { projectDir, adapter, allowHostTypeScriptConfigReads } = args;
  const bundler = selectedTypeScriptBundler();
  if (!bundler) return loadValidatedJSModule(args);
  const decoratorOptions = await readProjectTypeScriptDecoratorOptions(
    projectDir,
    await createProjectSourceSnapshot(projectDir, adapter),
    allowHostTypeScriptConfigReads,
  );
  if (!bundlerForcesTypeScript(bundler, decoratorOptions)) {
    return loadValidatedJSModule({ ...args, decoratorOptions });
  }
  return loadAndTranspileModule({ ...args, decoratorOptions });
}

async function loadModule(args: ModuleLoadOptions): Promise<APIRoute> {
  if (args.dependencyRoot !== undefined) return loadAndTranspileModule(args);
  const {
    modulePath,
    projectDir,
    adapter,
    fs,
    config,
    allowHostTypeScriptConfigReads,
    analyze,
  } = args;

  if (modulePath.endsWith(".js")) return loadJavaScriptRoute(args);

  // Always transpile TypeScript in compiled binaries - they can't import raw .ts files
  if (!isDeno || isCompiledBinary()) {
    return loadAndTranspileModule(args);
  }

  const fileExistsLocally = await fs.exists(modulePath);
  if (fileExistsLocally) {
    const bundler = selectedTypeScriptBundler();
    const decoratorOptions = bundler
      ? await readProjectTypeScriptDecoratorOptions(
        projectDir,
        await createProjectSourceSnapshot(projectDir, adapter),
        allowHostTypeScriptConfigReads,
      )
      : undefined;
    if (decoratorOptions && bundlerForcesTypeScript(bundler, decoratorOptions)) {
      return loadAndTranspileModule({ ...args, decoratorOptions });
    }

    // Deno's direct module loader bypasses the HTTP bundler plugin and
    // resolves the whole import graph itself, not just this file. Vet the
    // statically walkable local graph before importing; a graph the walk
    // cannot fully constrain must bundle instead, where the HTTP plugin
    // enforces every remote fetch.
    const allowedHosts = await loadSecurityConfig(projectDir, adapter, config);
    if (
      !await canDirectImportModuleGraph({
        modulePath,
        projectDir,
        fs,
        allowedHosts,
        analyze,
      })
    ) {
      return loadAndTranspileModule({ ...args, decoratorOptions });
    }

    try {
      return await loadTSModuleDirect(modulePath, await moduleRevision(fs, modulePath));
    } catch (error) {
      // A direct import shares the dev server's runtime context, which is what
      // makes auto-discovery (agentRegistry and friends) work — but it leaves
      // specifier resolution to Deno, which knows nothing about the project's
      // `@/` alias. Bundling can resolve that import map path, so fall back to
      // it rather than reporting a routing-shaped 500.
      if (!isSpecifierResolutionError(error)) throw error;

      logger.debug("Direct import could not resolve a specifier, bundling instead", {
        modulePath: projectModuleLabel(modulePath, projectDir),
        error: redactedErrorMessage(error),
      });
      return loadAndTranspileModule({ ...args, decoratorOptions });
    }
  }

  logger.debug(
    `File not local, using adapter-based loading: ${projectModuleLabel(modulePath, projectDir)}`,
  );
  return loadAndTranspileModule(args);
}

/** @internal Exported for the runtime-selection regression test. */
export function bundlerForcesTypeScript(
  bundler: Pick<Bundler, "shouldBundleTypeScript"> | undefined,
  options: TypeScriptDecoratorOptions,
): boolean {
  return bundler?.shouldBundleTypeScript?.(options) === true;
}

/** @internal Exported for the runtime-selection regression test. */
export function typeScriptBuildOptions(
  projectDir: string,
  options: TypeScriptDecoratorOptions,
  bundleTypeScript: boolean,
): Pick<BundleOptions, "typescriptDecoratorOptions"> & { absWorkingDir?: string } {
  return {
    typescriptDecoratorOptions: options,
    ...(bundleTypeScript ? { absWorkingDir: projectDir } : {}),
  };
}

function selectedTypeScriptBundler():
  | Pick<Bundler, "shouldBundleTypeScript">
  | undefined {
  const bundler = tryResolveExtensionContract<Bundler>("Bundler");
  return bundler?.shouldBundleTypeScript ? bundler : undefined;
}

async function projectTypeScriptBuildOptions(
  projectDir: string,
  sourceSnapshot: ProjectSourceSnapshot,
  allowHostConfigReads: boolean,
  resolved?: TypeScriptDecoratorOptions,
): Promise<
  Pick<BundleOptions, "typescriptDecoratorOptions"> & {
    absWorkingDir?: string;
    tsconfigRaw?: { compilerOptions: Record<string, unknown> };
  }
> {
  const bundler = selectedTypeScriptBundler();
  if (bundler) {
    // An explicit TypeScript bundler requires a definitive transform decision.
    const options = resolved ?? await readProjectTypeScriptDecoratorOptions(
      projectDir,
      sourceSnapshot,
      allowHostConfigReads,
    );
    return typeScriptBuildOptions(projectDir, options, bundlerForcesTypeScript(bundler, options));
  }

  // Snapshot discovery is optional for the default bundler. Leave native
  // discovery intact unless the project explicitly enables decorators.
  let compiler: Readonly<Record<string, unknown>>;
  try {
    compiler = await readProjectTypeScriptCompilerOptions(
      projectDir,
      sourceSnapshot,
      allowHostConfigReads,
    );
  } catch (error) {
    logger.debug("Could not read tsconfig.json for decorator settings. Using bundler defaults.", {
      reason: redactedErrorMessage(error),
    });
    return {};
  }
  if (compiler.experimentalDecorators !== true) return {};

  // tsconfigRaw replaces native discovery. Retain inherited class field and
  // module resolution settings, but JSX belongs to the worker renderer.
  const compilerOptions: Record<string, unknown> = {};
  for (
    const key of [
      "target",
      "useDefineForClassFields",
      "baseUrl",
      "paths",
      "verbatimModuleSyntax",
      "importsNotUsedAsValues",
      "preserveValueImports",
    ]
  ) {
    if (Object.hasOwn(compiler, key)) compilerOptions[key] = compiler[key];
  }
  return {
    absWorkingDir: projectDir,
    typescriptDecoratorOptions: decoratorOptions(compiler),
    tsconfigRaw: { compilerOptions },
  };
}

function decoratorOptions(options: Readonly<Record<string, unknown>>): TypeScriptDecoratorOptions {
  return {
    experimentalDecorators: options.experimentalDecorators === true,
    emitDecoratorMetadata: options.emitDecoratorMetadata === true,
  };
}

async function readProjectTypeScriptDecoratorOptions(
  projectDir: string,
  sourceSnapshot: ProjectSourceSnapshot,
  allowHostConfigReads: boolean,
): Promise<TypeScriptDecoratorOptions> {
  const options = await readProjectTypeScriptCompilerOptions(
    projectDir,
    sourceSnapshot,
    allowHostConfigReads,
  );
  return decoratorOptions(options);
}

/**
 * Directly import a TypeScript module in Deno without bundling.
 * This allows the module to share the same runtime context as the dev server,
 * enabling auto-discovery features like agentRegistry to work.
 */

/**
 * Deno's resolver reports an unresolvable import as a TypeError whose message
 * opens by naming the specifier it could not resolve. Anchoring on that opening
 * is what keeps a module's own error out: a route that throws
 * `Error("Cannot find module x")` at evaluation time is broken, and re-running
 * it under bundling would evaluate broken code a second time.
 */
const SPECIFIER_RESOLUTION_MESSAGE =
  /^(?:Import "[^"]+" not a dependency|Module not found "[^"]+"|Relative import path "[^"]+" not prefixed)/;

/**
 * True when a module failed to load because Deno could not resolve one of its
 * import specifiers, rather than because the module itself is broken.
 */
export function isSpecifierResolutionError(error: unknown): boolean {
  // Every other error shape the direct import can produce belongs to the module.
  if (!(error instanceof TypeError)) return false;
  return SPECIFIER_RESOLUTION_MESSAGE.test(error.message.trimStart());
}

/**
 * Cache key for a route module's current contents.
 *
 * Every request loads its route through here, so keying on the clock would mint
 * a new module per request: module-level state (clients, caches, pools) would
 * reset between requests in dev while persisting in production, with no error
 * to show for it. Keying on mtime keeps an edit hot-reloading while letting an
 * untouched route keep the module it already has.
 *
 * The content digest is the durable signal. Mtime is included only to keep the
 * key readable while guarding filesystems whose observable timestamp can
 * collide for two same-size edits.
 *
 * A filesystem that cannot report stat or content falls back to the clock,
 * which is no worse than reloading every time.
 */
async function moduleRevision(fs: FileSystem, modulePath: string): Promise<string> {
  try {
    const { mtime } = await fs.stat(modulePath);
    const source = await fs.readTextFile(modulePath);
    const digest = await computeHash(source);
    return `${mtime?.getTime() ?? "unknown"}-${digest}`;
  } catch {
    // An unreadable path still has to load; fall through to the clock.
  }
  return String(Date.now());
}

function loadTSModuleDirect(modulePath: string, revision: string): Promise<APIRoute> {
  const cacheBuster = `?v=${revision}`;
  const url = modulePath.startsWith("file://")
    ? `${modulePath}${cacheBuster}`
    : `file://${modulePath}${cacheBuster}`;

  logger.debug(`Direct import (Deno): ${pathHelper.basename(modulePath)}`);
  return withImportContextReset(url, (address) => import(address));
}

/** Directly import a JavaScript route, keyed by revision so an edit is not served from the module cache. */
function loadJSModule(modulePath: string, revision: string): Promise<APIRoute> {
  return withImportContextReset(`file://${modulePath}?v=${revision}`, (address) => import(address));
}

/**
 * A direct import hands the whole module graph to the runtime's own loader, so
 * the entry file's allow-list check alone would leave local helpers and remote
 * transitive imports unvalidated. Walk the statically visible local graph,
 * validating every file's remote specifiers against the allow-list.
 *
 * Returns false when the graph contains anything the walk cannot soundly
 * constrain — a remote import (even an allowed one, since only the bundler's
 * HTTP plugin enforces what that module imports in turn), a specifier that
 * resolves outside the project, or a file that cannot be read. Those loads
 * must bundle instead. Throws when a walked file names a disallowed host.
 */
/**
 * Revisions of local dependencies at the time a graph containing them was
 * loaded directly, and the dependencies that have changed since.
 *
 * A direct import cache-busts only the entry URL; Deno keys every other
 * module by its unchanged URL, so once a dependency has been loaded directly
 * its first revision is the one the process keeps serving. Unchanged graphs
 * keep sharing that module (local routes must share one Deno module graph),
 * and a graph containing a dependency that has since changed bundles instead,
 * so each reload after an edit sees the current sources.
 */
const directDependencyRevisions = new Map<string, string>();
const staleDirectDependencies = new Set<string>();

async function hasStaleDirectDependency(
  fs: FileSystem,
  routeModulePath: string,
  visited: ReadonlySet<string>,
  entryIsDependency: boolean,
): Promise<boolean> {
  let stale = false;
  for (const filePath of visited) {
    // The entry itself is versioned on every load. It is also cached under
    // its unversioned URL when a dependency imports it back, and then counts
    // like any other dependency.
    if (filePath === routeModulePath && !entryIsDependency) continue;
    const revision = await moduleRevision(fs, filePath);
    const known = directDependencyRevisions.get(filePath);
    if (known === undefined) {
      directDependencyRevisions.set(filePath, revision);
    } else if (known !== revision) {
      staleDirectDependencies.add(filePath);
    }
    if (staleDirectDependencies.has(filePath)) stale = true;
  }
  return stale;
}

async function canDirectImportModuleGraph(args: {
  modulePath: string;
  projectDir: string;
  fs: FileSystem;
  allowedHosts: string[];
  analyze: SourceAnalyzer;
}): Promise<boolean> {
  const { projectDir, fs, allowedHosts, analyze } = args;
  const projectRoot = pathHelper.resolve(projectDir);
  const canonicalProjectRoot = await canonicalDirectGraphPath(projectRoot);
  if (canonicalProjectRoot === null) return false;
  const routeModulePath = pathHelper.resolve(args.modulePath);
  const pending = [routeModulePath];
  const visited = new Set<string>();
  const importMap = await readDenoImportMap(fs, projectRoot);
  let canDirectImport = true;
  let entryIsDependency = false;

  while (pending.length > 0) {
    const filePath = pending.pop() as string;
    if (markDirectGraphVisit(visited, filePath)) {
      const queued = pending.length;
      const moduleResult = await inspectDirectGraphModule({
        filePath,
        routeModulePath,
        projectRoot,
        canonicalProjectRoot,
        fs,
        allowedHosts,
        analyze,
        importMap,
        pending,
      });
      if (moduleResult === "reject") return false;
      if (moduleResult === "bundle") canDirectImport = false;
      // Any edge back to the entry, including a self-import, loads the entry
      // a second time under its unversioned URL.
      if (pending.slice(queued).includes(routeModulePath)) entryIsDependency = true;
    }
  }
  if (!canDirectImport) return false;

  return !(await hasStaleDirectDependency(fs, routeModulePath, visited, entryIsDependency));
}

function markDirectGraphVisit(visited: Set<string>, filePath: string): boolean {
  if (visited.has(filePath)) return false;
  visited.add(filePath);
  return true;
}

/**
 * How an error names a project module: its project-relative path, never an
 * absolute one, which would expose the machine's directory layout.
 */
function projectModuleLabel(filePath: string, projectDir: string): string {
  const absolute = isSeparator(filePath[0]) ||
    (filePath[1] === ":" && isSeparator(filePath[2]));
  if (!absolute) return filePath;
  return structuralPathLabel(filePath, pathHelper.resolve(projectDir));
}

async function inspectDirectGraphModule(options: {
  filePath: string;
  routeModulePath: string;
  projectRoot: string;
  canonicalProjectRoot: string;
  fs: FileSystem;
  allowedHosts: string[];
  analyze: SourceAnalyzer;
  importMap: DenoImportMap | null;
  pending: string[];
}): Promise<DirectSpecifierResult> {
  const { filePath, routeModulePath, projectRoot, fs, allowedHosts, importMap, pending } = options;
  if (!isWithinDirectory(projectRoot, filePath)) return "reject";
  // Deno executes the file the path resolves to, so a symlink inside the
  // project is judged by its target, as the bundling path's snapshot does.
  const canonicalPath = await canonicalDirectGraphPath(filePath);
  if (canonicalPath === null || !isWithinDirectory(options.canonicalProjectRoot, canonicalPath)) {
    return "reject";
  }
  // JSON is data, so it cannot execute or introduce another module edge, but
  // Deno's direct loader requires a `with { type: "json" }` attribute the
  // bundler does not; bundle so an attribute-less import keeps working.
  if (isJSONModulePath(filePath)) return "bundle";

  const source = await readDirectGraphSource(fs, filePath);
  if (source === null) return "reject";
  // The direct loader would evaluate the original file. Bundle the replacement
  // so validation and evaluation see the same source.
  if (projectDependencySource(filePath, source) !== source) return "bundle";

  // Reuse the parser-aware public validator so direct and bundled routes
  // enforce the same remote-import, Worker, and generated-code contract.
  const scan = await validateHTTPImports(source, allowedHosts, {
    commonJS: mayBeCommonJSDependency(filePath),
    path: projectModuleLabel(filePath, projectRoot),
    analyze: options.analyze,
  });
  if (scan.hasUnconstrainedDynamicImport || scan.requiresBundling) return "bundle";

  // A worker's entry is executed by the worker's own loader, which neither
  // this file's import list nor the HTTP plugin ever sees. Vet it as part of
  // the graph; one whose base this scanner does not follow cannot be walked,
  // so the route bundles instead.
  if (
    !enqueueDirectWorkerEntries(
      scan.localWorkerSpecifiers,
      projectRoot,
      filePath,
      routeModulePath,
      pending,
    )
  ) {
    return "reject";
  }
  const specifierResult = inspectDirectModuleSpecifiers({
    specifiers: scan.specifiers,
    importMap,
    filePath,
    projectRoot,
    allowedHosts,
    pending,
  });
  if (specifierResult === "reject") return "reject";
  // A local Worker loads its entry after this graph walk completes. Force the
  // route through the bundled path, which rejects mutable Worker files after
  // validating their graph, instead of handing the original path to Deno.
  return scan.localWorkerSpecifiers.length > 0 ? "bundle" : specifierResult;
}

async function canonicalDirectGraphPath(path: string): Promise<string | null> {
  try {
    return pathHelper.resolve(await realPath(path));
  } catch {
    return null;
  }
}

/**
 * Whether a file is the project's own source and not an installed package,
 * also when a link inside the project leads to the package.
 */
async function isProjectOwnFile(
  sourceSnapshot: ProjectSourceSnapshot,
  path: string,
): Promise<boolean> {
  const { logicalPath, readPath } = await sourceSnapshot.read(path);
  return ![logicalPath, readPath].some((file) => /(^|[\\/])node_modules[\\/]/i.test(file));
}

// Remote modules go through the same validator. Only a rejection of a file
// owned by the project can be reused under its snapshot fingerprint.
const projectSourceRejections = new WeakSet<Error>();

function isProjectSourceRejection(error: unknown): error is Error {
  return error instanceof Error && projectSourceRejections.has(error);
}

function recordProjectRejection(snapshot: ProjectSourceSnapshot, filePath: string) {
  return async (error: unknown): Promise<never> => {
    if (
      isApiImportRejection(error) && error instanceof Error &&
      await isProjectOwnFile(snapshot, filePath)
    ) {
      projectSourceRejections.add(error);
    }
    throw error;
  };
}

/**
 * Whether a bundled file may be a CommonJS dependency, where a top-level
 * `return` is legal: a `.cjs` file, or a `.js` file under `node_modules`. A
 * route and every other project module is ESM and must parse as one.
 */
function mayBeCommonJSDependency(filePath: string): boolean {
  return /\.cjs$/i.test(filePath) ||
    (/\.js$/i.test(filePath) && /(^|[\\/])node_modules[\\/]/.test(filePath));
}

async function readDirectGraphSource(fs: FileSystem, filePath: string): Promise<string | null> {
  try {
    return await fs.readTextFile(filePath);
  } catch {
    return null;
  }
}

function enqueueDirectWorkerEntries(
  workerSpecifiers: readonly LocalWorkerSpecifier[],
  projectRoot: string,
  filePath: string,
  routeModulePath: string,
  pending: string[],
): boolean {
  for (const worker of workerSpecifiers) {
    const specifier = worker.specifier;
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) return false;
    const importer = worker.resolutionBase === "route" ? routeModulePath : filePath;
    pending.push(resolveContainedLocalModule(projectRoot, importer, specifier));
  }
  return true;
}

type DirectSpecifierResult = "direct" | "bundle" | "reject";

interface DirectSpecifierOptions {
  importMap: DenoImportMap | null;
  filePath: string;
  projectRoot: string;
  allowedHosts: string[];
  pending: string[];
}

function inspectDirectModuleSpecifiers(
  options: DirectSpecifierOptions & { specifiers: readonly string[] },
): DirectSpecifierResult {
  let result: DirectSpecifierResult = "direct";
  for (const specifier of options.specifiers) {
    const specifierResult = inspectDirectModuleSpecifier(specifier, options);
    if (specifierResult === "reject") return "reject";
    if (specifierResult === "bundle") result = "bundle";
  }
  return result;
}

function inspectDirectModuleSpecifier(
  specifier: string,
  options: DirectSpecifierOptions,
): DirectSpecifierResult {
  // The runtime would load the real package. Only the bundler supplies the marker.
  if (SERVER_MARKER.test(specifier)) return "bundle";
  const { importMap, filePath, projectRoot, pending } = options;
  const mappedTarget = importMap === null
    ? null
    : lookupImportMapEntry(importMap, specifier, filePath);
  if (mappedTarget !== null) {
    return inspectDirectMappedTarget(mappedTarget, options);
  }
  // A null map also means the project config may use features this reader
  // cannot flatten, such as `extends`. Route every specifier through the
  // controlled bundler instead of handing an inherited remap to Deno's direct
  // loader after validating a different local path.
  if (importMap === null) return "bundle";
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    pending.push(resolveContainedLocalModule(projectRoot, filePath, specifier));
    return "direct";
  }
  // Package `imports` aliases resolve through the nearest package.json and may
  // target another project-local module that this direct walk has not read.
  if (specifier.startsWith("#")) return "bundle";
  // Explicit installed-dependency schemes are safe to leave to the runtime;
  // every other absolute or custom scheme bundles.
  if (canDirectImportSpecifier(specifier)) return "direct";
  if (!isBareModuleSpecifier(specifier)) return "reject";
  // An unmapped bare specifier can only resolve to an installed package.
  return "direct";
}

function inspectDirectMappedTarget(
  target: string,
  options: DirectSpecifierOptions,
): DirectSpecifierResult {
  const { filePath, projectRoot, allowedHosts, pending } = options;
  // An import map can hide a restricted runtime module behind an ordinary alias.
  const restrictedReason = restrictedRuntimeModuleReason(target);
  if (restrictedReason !== null) {
    throw createApiImportRejection(`[API] handler build failed: ${restrictedReason}.`);
  }
  if (pathHelper.isAbsolute(target)) {
    // Walk the mapped target so its graph is validated, but bundle: a direct
    // import lets Deno resolve the literal specifier under whatever map the
    // process runs with, which need not be the project's.
    pending.push(resolveContainedLocalModule(projectRoot, filePath, target));
    return "bundle";
  }
  if (canDirectImportSpecifier(target)) return "direct";
  validateModuleSpecifierHosts([target], allowedHosts);
  return "bundle";
}

function resolveContainedLocalModule(
  projectRoot: string,
  referrerFile: string,
  specifier: string,
): string {
  let resolved: string;
  try {
    resolved = pathHelper.fromFileUrl(
      new URL(encodedModulePathOfSpecifier(specifier), pathHelper.toFileUrl(referrerFile)),
    );
  } catch {
    throw toError(
      createError({
        type: "api",
        message: `[API] handler build failed: local module URL cannot be resolved: ${specifier}`,
      }),
    );
  }

  if (!isWithinDirectory(projectRoot, resolved)) {
    throw toError(
      createError({
        type: "api",
        message: `[API] handler build failed: local module URL escapes project: ${specifier}`,
      }),
    );
  }
  return resolved;
}

/**
 * The filesystem path a module specifier names, without the `?query` or `#hash`
 * a module URL may carry. Deno loads `./helper.ts?v=1` from `./helper.ts`, so
 * the walk has to look for the file under that name and not the whole URL.
 */
function modulePathOfSpecifier(specifier: string): string {
  return splitModuleSpecifier(specifier).modulePath;
}

/** The module URL path before its single URL-decoding step. */
function encodedModulePathOfSpecifier(specifier: string): string {
  const suffixStart = specifier.search(/[?#]/);
  return suffixStart === -1 ? specifier : specifier.slice(0, suffixStart);
}

function moduleSuffixOfSpecifier(specifier: string): string {
  return splitModuleSpecifier(specifier).suffix;
}

function splitModuleSpecifier(specifier: string): { modulePath: string; suffix: string } {
  const suffixStart = specifier.search(/[?#]/);
  const rawModulePath = suffixStart === -1 ? specifier : specifier.slice(0, suffixStart);
  const suffix = suffixStart === -1 ? "" : specifier.slice(suffixStart);
  if (!rawModulePath.includes("%")) return { modulePath: rawModulePath, suffix };
  try {
    // Decode ordinary filename characters such as `%68`, but keep URL
    // delimiters such as `%3F`, `%23`, and `%2F` encoded until URL resolution.
    return { modulePath: decodeURI(rawModulePath), suffix };
  } catch {
    return { modulePath: rawModulePath, suffix };
  }
}

/** Whether the runtime loads this path as JSON data rather than as a module it executes. */
function isJSONModulePath(filePath: string): boolean {
  return getLoaderForFile(filePath) === "json";
}

/** Whether the runtime resolves this specifier through an import map or an installed package. */
export function isBareModuleSpecifier(specifier: string): boolean {
  if (
    specifier.startsWith("/") || specifier.startsWith("./") || specifier.startsWith("../")
  ) {
    return false;
  }
  // A name the URL parser would read differently is not one an import map resolves.
  if (urlParserForm(specifier) !== specifier) return false;
  return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier);
}

/** Whether a non-relative specifier is independent of Deno import-map remapping. */
export function canDirectImportSpecifier(specifier: string): boolean {
  if (specifier.startsWith("./") || specifier.startsWith("../")) return true;
  if (specifier.startsWith("/")) return false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(specifier)?.[1]?.toLowerCase();
  return scheme !== undefined && ["npm", "jsr", "node"].includes(scheme);
}

/** A Deno import map with paths normalized against the file that declared it. */
export interface DenoImportMap {
  imports: Record<string, string>;
  scopes: Record<string, Record<string, string>>;
}

/**
 * The reading of a project's files the config parser needs. The host
 * filesystem satisfies it, and so does a project snapshot, whose adapter is the
 * only place an adapter-backed project's config exists.
 */
export interface ModuleTextReader {
  readTextFile(path: string): Promise<string>;
}

const DENO_CONFIG_FILENAMES = ["deno.json", "deno.jsonc"] as const;

/**
 * The import map the runtime applies to a directly imported route, or null
 * when the project has one this loader cannot vet.
 *
 * Deno resolves a route's bare specifiers through the project's own config,
 * which the bundler never reads. A config's `importMap` field is followed to
 * the file it names, and scope prefixes are preserved so both the graph walk
 * and the bundler select mappings using the importing file. Null means
 * "undecidable": a config
 * this parser cannot read in full, whose every bare specifier then bundles. A
 * project with no Deno config has no map: bare specifiers can only reach
 * installed packages.
 */
export async function readDenoImportMap(
  fs: ModuleTextReader,
  projectDir: string,
): Promise<DenoImportMap | null> {
  for (const filename of DENO_CONFIG_FILENAMES) {
    const config = await readJSONObject(fs, pathHelper.join(projectDir, filename));
    if (config === "missing") continue;
    if (config === null) return null;
    // Deno merges inherited import maps before resolving a module. Until this
    // loader models that merge, treating the child alone as complete could
    // approve a direct load that Deno remaps to an unchecked remote module.
    if (config.extends !== undefined) return null;

    // Deno reads a config that declares both an external `importMap` and
    // inline `imports`/`scopes` by its own precedence rules. Modeling only
    // one side could approve a direct load whose specifier the runtime
    // resolves through the other, so such a config stays undecidable.
    if (
      config.importMap !== undefined &&
      (config.imports !== undefined || config.scopes !== undefined)
    ) {
      return null;
    }

    return config.importMap === undefined
      ? readImportMap(config, projectDir)
      : await readSeparateImportMapFile(fs, projectDir, config.importMap);
  }

  return { imports: {}, scopes: {} };
}

/**
 * The parsed object at `filePath`, `"missing"` when there is no such file, and
 * null when it is present but not a plain JSON object this parser can read.
 */
async function readJSONObject(
  fs: ModuleTextReader,
  filePath: string,
): Promise<Record<string, unknown> | null | "missing"> {
  let text: string;
  try {
    text = await fs.readTextFile(filePath);
  } catch {
    return "missing";
  }

  let parsed: unknown;
  try {
    // Comments and trailing commas are legal in a Deno config, so the strict
    // JSON reading would report a well-formed config as unreadable and send
    // every alias it declares to a bundler that has never seen it. A config
    // this parser still cannot read must not be mistaken for a project without
    // one, and stays null.
    parsed = parseExtensionManifest<unknown>(text, "jsonc", filePath);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/**
 * The mappings of a standalone import-map file a Deno config points at, or
 * null when it names something this loader cannot read as one.
 */
async function readSeparateImportMapFile(
  fs: ModuleTextReader,
  projectDir: string,
  importMapPath: unknown,
): Promise<DenoImportMap | null> {
  if (typeof importMapPath !== "string") return null;
  // Deno resolves the path against the config file, which lives at the root.
  const resolved = pathHelper.resolve(projectDir, importMapPath);
  if (!isWithinDirectory(pathHelper.resolve(projectDir), resolved)) return null;

  const map = await readJSONObject(fs, resolved);
  if (map === "missing" || map === null) return null;

  // A standalone map's relative targets and scope prefixes are resolved
  // against the map file, not against the config that names it.
  return readImportMap(map, pathHelper.dirname(resolved));
}

function readImportMap(map: Record<string, unknown>, baseDir: string): DenoImportMap | null {
  const imports = readImportMapImports(map.imports, baseDir);
  if (imports === null) return null;
  const scopes = readImportMapScopes(map.scopes, baseDir);
  return scopes === null ? null : { imports, scopes };
}

/** The declared mappings, or null when any entry is not a plain string pair. */
function readImportMapImports(
  imports: unknown,
  baseDir: string,
): Record<string, string> | null {
  if (imports === undefined) return {};
  if (typeof imports !== "object" || imports === null || Array.isArray(imports)) return null;

  const mappings: Record<string, string> = {};
  for (const [key, value] of Object.entries(imports)) {
    if (typeof value !== "string") return null;
    const normalizedKey = normalizeImportMapKey(key, baseDir);
    const normalizedTarget = normalizeImportMapTarget(value, baseDir);
    if (normalizedKey === null || normalizedTarget === null) return null;
    defineRecordEntry(mappings, normalizedKey, normalizedTarget);
  }
  return mappings;
}

function readImportMapScopes(
  scopes: unknown,
  baseDir: string,
): Record<string, Record<string, string>> | null {
  if (scopes === undefined) return {};
  if (typeof scopes !== "object" || scopes === null || Array.isArray(scopes)) return null;

  const normalized: Record<string, Record<string, string>> = {};
  for (const [prefix, imports] of Object.entries(scopes)) {
    const scoped = readImportMapImports(imports, baseDir);
    if (scoped === null) return null;
    const normalizedPrefix = normalizeImportMapScope(prefix, baseDir);
    if (normalizedPrefix === null) return null;
    defineRecordEntry(normalized, normalizedPrefix, scoped);
  }
  return normalized;
}

function defineRecordEntry<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function importMapBaseUrl(baseDir: string): URL {
  const url = pathHelper.toFileUrl(pathHelper.resolve(baseDir));
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function resolveImportMapRelativePath(value: string, baseDir: string): string {
  return pathHelper.fromFileUrl(new URL(value, importMapBaseUrl(baseDir)));
}

function preserveEncodedUrlPathDelimiters(pathname: string): string {
  return pathname.replace(/%(?:23|3[fF])/g, (encoded) => `%25${encoded.slice(1)}`);
}

function fromFileUrlPreservingEncodedUrlPathDelimiters(url: URL): string {
  const preservedUrl = new URL(url.href);
  preservedUrl.pathname = preserveEncodedUrlPathDelimiters(preservedUrl.pathname);
  return pathHelper.fromFileUrl(preservedUrl);
}

function resolveImportMapTargetPath(target: string, baseDir: string): string {
  const url = new URL(encodedModulePathOfSpecifier(target), importMapBaseUrl(baseDir));
  return fromFileUrlPreservingEncodedUrlPathDelimiters(url);
}

function withTrailingPathSeparator(path: string): string {
  return path.endsWith(pathHelper.sep) ? path : `${path}${pathHelper.sep}`;
}

function normalizeImportMapTarget(target: string, baseDir: string): string | null {
  if (/^file:/i.test(target)) return normalizeFileUrlSpecifier(target);
  if (!target.startsWith("./") && !target.startsWith("../")) return target;
  const resolved = resolveImportMapTargetPath(target, baseDir) +
    moduleSuffixOfSpecifier(target);
  return target.endsWith("/") ? withTrailingPathSeparator(resolved) : resolved;
}

function normalizeImportMapKey(key: string, baseDir: string): string | null {
  if (/^file:/i.test(key)) return normalizeFileUrlSpecifier(key);
  if (!key.startsWith("./") && !key.startsWith("../")) {
    try {
      return new URL(key).href;
    } catch {
      return key;
    }
  }
  const modulePath = modulePathOfSpecifier(key);
  const resolved = resolveImportMapRelativePath(modulePath, baseDir);
  const normalizedPath = modulePath.endsWith("/") ? withTrailingPathSeparator(resolved) : resolved;
  return normalizedPath + moduleSuffixOfSpecifier(key);
}

function normalizeFileUrlSpecifier(specifier: string): string | null {
  const moduleUrl = modulePathOfSpecifier(specifier);
  try {
    const url = new URL(moduleUrl);
    const resolved = fromFileUrlPreservingEncodedUrlPathDelimiters(url);
    const normalizedPath = url.pathname.endsWith("/")
      ? withTrailingPathSeparator(resolved)
      : resolved;
    return normalizedPath + moduleSuffixOfSpecifier(specifier);
  } catch {
    return null;
  }
}

function normalizeImportMapScope(prefix: string, baseDir: string): string | null {
  try {
    const url = new URL(prefix, importMapBaseUrl(baseDir));
    if (url.protocol !== "file:") return url.href;
    const resolved = fromFileUrlPreservingEncodedUrlPathDelimiters(url);
    return url.pathname.endsWith("/") ? withTrailingPathSeparator(resolved) : resolved;
  } catch {
    return null;
  }
}

/**
 * The target the import map selects for `specifier`, or null when it leaves it
 * alone. Matching scope prefixes are tried from longest to shortest; if none
 * maps the specifier, lookup falls back to the top-level imports.
 *
 * An exact key wins over a trailing-slash prefix, and the longest prefix wins
 * among prefixes, which is how the runtime picks between overlapping entries;
 * a prefix key carries the remaining specifier onto each of its targets.
 */
export function lookupImportMapEntry(
  importMap: DenoImportMap,
  specifier: string,
  referrer?: string,
): string | null {
  const normalizedSpecifier = normalizeImportMapLookupSpecifier(specifier, referrer);
  if (referrer !== undefined) {
    const normalizedReferrer = normalizeImportMapScopeReferrer(referrer);
    const matchingScopes = Object.entries(importMap.scopes)
      .filter(([prefix]) => normalizedReferrer.startsWith(prefix))
      .sort(([left], [right]) => right.length - left.length);
    for (const [, imports] of matchingScopes) {
      const target = lookupSpecifierMapping(imports, normalizedSpecifier);
      if (target !== null) return target;
    }
  }

  return lookupSpecifierMapping(importMap.imports, normalizedSpecifier);
}

function normalizeImportMapScopeReferrer(referrer: string): string {
  const urlLikeReferrer = normalizeImportMapUrlLikeSpecifier(referrer);
  if (urlLikeReferrer !== null) return urlLikeReferrer;
  try {
    return normalizeFileUrlSpecifier(pathHelper.toFileUrl(referrer).href) ?? referrer;
  } catch {
    return referrer;
  }
}

function normalizeImportMapLookupSpecifier(specifier: string, referrer?: string): string {
  if (
    referrer === undefined ||
    (!specifier.startsWith("./") && !specifier.startsWith("../"))
  ) {
    return normalizeImportMapUrlLikeSpecifier(specifier) ?? specifier;
  }
  if (REMOTE_URL_SPECIFIER.test(referrer)) {
    try {
      return new URL(specifier, referrer).href;
    } catch {
      return specifier;
    }
  }
  const modulePath = modulePathOfSpecifier(specifier);
  const referrerModule = modulePathOfSpecifier(referrer);
  if (REMOTE_URL_SPECIFIER.test(referrerModule)) {
    return new URL(modulePath, referrerModule).href + moduleSuffixOfSpecifier(specifier);
  }
  const localReferrer = /^file:/i.test(referrerModule)
    ? normalizeFileUrlSpecifier(referrerModule) ?? referrerModule
    : referrerModule;
  const resolved = pathHelper.fromFileUrl(
    new URL(modulePath, pathHelper.toFileUrl(localReferrer)),
  );
  return resolved + moduleSuffixOfSpecifier(specifier);
}

function normalizeImportMapUrlLikeSpecifier(specifier: string): string | null {
  if (/^file:/i.test(specifier)) return normalizeFileUrlSpecifier(specifier);
  try {
    return new URL(specifier).href;
  } catch {
    return null;
  }
}

function lookupSpecifierMapping(
  imports: Record<string, string>,
  specifier: string,
): string | null {
  if (Object.hasOwn(imports, specifier)) {
    const exact = imports[specifier];
    if (typeof exact === "string") return exact;
  }

  let longestPrefix = "";
  for (const key of Object.keys(imports)) {
    if (!key.endsWith("/") || !specifier.startsWith(key)) continue;
    if (key.length > longestPrefix.length) longestPrefix = key;
  }
  if (longestPrefix === "") return null;

  const target = imports[longestPrefix];
  if (typeof target !== "string") return null;
  const suffix = specifier.slice(longestPrefix.length);
  return target + suffix;
}

/** Direct .js imports bypass the HTTP bundler plugin exactly like the direct Deno TypeScript path; vet the graph the same way and bundle when it cannot be constrained. */
async function loadValidatedJSModule(options: ModuleLoadOptions): Promise<APIRoute> {
  const { modulePath, projectDir, adapter, fs, config, analyze } = options;
  const allowedHosts = await loadSecurityConfig(projectDir, adapter, config);
  if (await canDirectImportModuleGraph({ modulePath, projectDir, fs, allowedHosts, analyze })) {
    return loadJSModule(modulePath, await moduleRevision(fs, modulePath));
  }
  return loadAndTranspileModule(options);
}

/** What the project's import maps put in place of an import, if anything. */
function importMapTarget(
  denoImports: DenoImportMap,
  config: VeryfrontConfig | undefined,
  args: Pick<OnResolveArgs, "path" | "importer" | "resolveDir">,
): string | null {
  // A project's own veryfront config wins over its Deno config for the same
  // specifier, matching how the rest of the build reads resolve options.
  const configured = lookupSpecifierMapping(
    authoredImports(config?.resolve?.importMap?.imports),
    args.path,
  );
  const referrer = args.importer ||
    (args.resolveDir ? `${args.resolveDir}${pathHelper.sep}` : undefined);
  return configured ?? lookupImportMapEntry(denoImports, args.path, referrer);
}

type PrepareProjectSource = (filePath: string, contents: string) => Promise<string>;

/**
 * Replace only computed import keywords, before esbuild can expand a template
 * into a glob or fold a variable into a literal. Each unbound call disappears
 * with the UI code that owns it. A retained call rejects the entire build.
 */
class DataImportChecks {
  readonly #prefix = "__vf_import_" + crypto.randomUUID().replaceAll("-", "") + "_";
  readonly #locations: string[] = [];

  replace(source: string, path: string, sites: readonly ComputedImportSite[]): string {
    let result = "";
    let offset = 0;
    for (const { start, line, column } of [...sites].sort((a, b) => a.start - b.start)) {
      if (start < offset || !source.startsWith("import", start)) {
        throw createApiImportRejection(
          "[API] handler build failed: cannot locate computed import.",
        );
      }
      result += source.slice(offset, start) + this.#prefix + this.#locations.length;
      this.#locations.push(`${path}:${line}:${column}`);
      offset = start + "import".length;
    }
    return result + source.slice(offset);
  }

  assertRemoved(bundle: string): void {
    const index = bundle.indexOf(this.#prefix);
    if (index < 0) return;
    const id = Number.parseInt(bundle.slice(index + this.#prefix.length), 10);
    const rejection = createApiImportRejection(
      `[API] handler build failed: ${
        this.#locations[id]
      }: unconstrained dynamic import cannot be allow-listed statically. ` +
        "Use a string literal in server code or move the import() into a browser event handler.",
    );
    // Only computed imports in project-owned source receive these markers.
    projectSourceRejections.add(rejection);
    throw rejection;
  }
}

function createImportMapPlugin(options: {
  projectDir: string;
  sourceSnapshot: ProjectSourceSnapshot;
  prepareSource: PrepareProjectSource;
  allowedHosts: string[];
  denoImports: DenoImportMap;
  config?: VeryfrontConfig;
  /** Resolve a mapping onto React as an import of its own, for the renderer's React. */
  linksReact?: boolean;
  /** Link mapped zod npm specifiers into the worker bundle. */
  linksZod?: boolean;
}): Plugin {
  const {
    projectDir,
    sourceSnapshot,
    prepareSource,
    allowedHosts,
    denoImports,
    config,
    linksReact = false,
    linksZod = false,
  } = options;
  const configuredImports = authoredImports(config?.resolve?.importMap?.imports);
  const importMapEntries = new Set([
    ...Object.keys(denoImports.imports),
    ...Object.values(denoImports.scopes).flatMap((scope) => Object.keys(scope)),
    ...Object.keys(configuredImports),
  ]);

  if (importMapEntries.size === 0) return { name: "import-map", setup() {} };

  logger.debug(`Using import map with ${importMapEntries.size} entries`);

  return {
    name: "import-map",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (NPM_REACT_SPECIFIER.test(args.path) && linksReact) return undefined;
        if (/^npm:zod(?:[@/]|$)/.test(args.path) && linksZod) return undefined;
        if (args.path.startsWith("node:")) {
          // The dependency store plugin decides which built-ins its modules may import.
          if (args.namespace === DEPENDENCY_NAMESPACE) return undefined;
          return { path: args.path, external: true };
        }

        if (
          !REMOTE_URL_SPECIFIER.test(args.path) &&
          (args.path.includes("bundle-manifest-kv") ||
            args.path.includes("bundle-manifest-redis"))
        ) {
          return { path: args.path, external: true };
        }

        if (pathHelper.isAbsolute(args.path) && args.namespace !== "import-map") return undefined;

        const resolvedPath = importMapTarget(denoImports, config, args);

        if (!resolvedPath && args.namespace === "import-map" && args.path.startsWith(".")) {
          const modulePath = modulePathOfSpecifier(args.path);
          const absolutePath = resolveContainedLocalModule(projectDir, args.importer, modulePath);

          logger.debug(
            `[API] Import map relative resolve: ${args.path} (from ${
              projectModuleLabel(args.importer, projectDir)
            }) -> ${projectModuleLabel(absolutePath, projectDir)}`,
          );

          return importedFile(sourceSnapshot, {
            path: absolutePath,
            namespace: "import-map",
            suffix: moduleSuffixOfSpecifier(args.path),
          });
        }

        if (!resolvedPath) return undefined;

        if (linksReact && build.resolve && NPM_REACT_SPECIFIER.test(resolvedPath)) {
          return build.resolve(resolvedPath, { resolveDir: projectDir, kind: args.kind });
        }

        if (linksZod && build.resolve && /^npm:zod(?:[@/]|$)/.test(resolvedPath)) {
          return build.resolve(resolvedPath, { resolveDir: projectDir, kind: args.kind });
        }

        // Apply the same restrictions to aliases before choosing a resolver.
        const restrictedReason = restrictedRuntimeModuleReason(resolvedPath);
        if (restrictedReason !== null) {
          return {
            errors: [{
              text: restrictedReason,
              detail: createApiImportRejection(restrictedReason),
            }],
          };
        }

        if (/^(?:npm|jsr|node):/.test(resolvedPath)) {
          return { path: resolvedPath, external: true };
        }

        if (INLINE_MODULE_URL_SPECIFIER.test(resolvedPath)) {
          try {
            validateModuleSpecifierHosts([resolvedPath], allowedHosts);
          } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            return { errors: [{ text, detail: isApiImportRejection(error) ? error : undefined }] };
          }
          return { path: resolvedPath, external: true };
        }

        if (REMOTE_URL_SPECIFIER.test(resolvedPath)) {
          // Hand it to the HTTP plugin's namespace rather than to esbuild's
          // default resolver, which cannot fetch a URL: that plugin is what
          // enforces the remote allow-list on the module and its own imports.
          logger.debug(`Import map resolved to HTTP URL: ${remoteOrigin(resolvedPath)}`);
          return { path: resolvedPath, namespace: "http-url" };
        }

        const mappedModulePath = modulePathOfSpecifier(resolvedPath);
        const absolutePath = pathHelper.isAbsolute(resolvedPath)
          ? resolveContainedLocalModule(projectDir, args.importer || projectDir, resolvedPath)
          : pathHelper.resolve(projectDir, mappedModulePath);

        if (!isWithinDirectory(pathHelper.resolve(projectDir), absolutePath)) {
          logger.error(
            `[API] Import map entry escapes project directory: ${args.path} -> ${
              projectModuleLabel(absolutePath, projectDir)
            }`,
          );
          return { errors: [{ text: `Import map path escapes project: ${args.path}` }] };
        }

        logger.debug(
          `Import map resolved: ${args.path} -> ${projectModuleLabel(absolutePath, projectDir)}`,
        );

        return importedFile(sourceSnapshot, {
          path: absolutePath,
          namespace: "import-map",
          suffix: moduleSuffixOfSpecifier(resolvedPath),
        });
      });

      build.onLoad(
        { filter: /.*/, namespace: "import-map" },
        createNamespaceOnLoadHandler({
          sourceSnapshot,
          projectDir,
          prepareSource,
          errorLabel: "file via import map",
        }),
      );
    },
  };
}

function createNamespaceOnLoadHandler(options: {
  sourceSnapshot: ProjectSourceSnapshot;
  projectDir: string;
  prepareSource: PrepareProjectSource;
  errorLabel: string;
}) {
  const {
    sourceSnapshot,
    projectDir,
    prepareSource,
    errorLabel,
  } = options;

  return wrapWithCurrentContext(async (args: { path: string }) => {
    try {
      const { filePath, contents } = await readFileWithExtensions(
        sourceSnapshot,
        args.path,
        FILE_EXTENSIONS,
        projectDir,
      );
      return {
        contents: await prepareSource(filePath, contents),
        loader: getLoaderForFile(filePath),
        resolveDir: pathHelper.dirname(filePath),
      };
    } catch (error) {
      const msg = redactedErrorMessage(error);
      logger.error(
        `Failed to load ${errorLabel}: ${projectModuleLabel(args.path, projectDir)}`,
        { reason: msg },
      );
      return {
        errors: [{
          text: `Failed to load: ${msg}`,
          detail: isApiImportRejection(error) ? error : undefined,
        }],
      };
    }
  });
}

async function rewriteBundledImportMetaUrl(
  source: string,
  moduleUrl: string,
  importMap: DenoImportMap | null,
  analyze: SourceAnalyzer,
): Promise<string> {
  // The parse behind this rewrite is synchronous CPU work, so it runs where
  // the build's analysis runs.
  const rewritten = await rewriteImportMetaLocations(
    source,
    moduleUrl,
    (specifier, referrer) => resolveBundledImportMetaSpecifier(specifier, referrer, importMap),
    undefined,
    undefined,
    undefined,
    analyze.locateImportMeta,
  );
  if (rewritten !== null) return rewritten;
  throw new TypeError(
    "[API] handler build failed: import.meta location cannot be preserved because the module source could not be parsed or its resolver is dynamic",
  );
}

function resolveBundledImportMetaSpecifier(
  specifier: string,
  moduleUrl: string,
  importMap: DenoImportMap | null,
): string | null {
  const mapped = importMap === null ? null : lookupImportMapEntry(importMap, specifier, moduleUrl);
  if (mapped === null && isBareModuleSpecifier(specifier)) return null;
  const target = mapped ?? specifier;
  const targetPath = modulePathOfSpecifier(target);
  if (pathHelper.isAbsolute(targetPath)) {
    return pathHelper.toFileUrl(targetPath).href + moduleSuffixOfSpecifier(target);
  }
  try {
    return new URL(target, moduleUrl).href;
  } catch {
    return null;
  }
}

// Resolve before package pinning and the dependency store, including in data workers.
const serverMarkerPlugin: Plugin = {
  name: "vf-server-only",
  setup(build) {
    build.onResolve({ filter: SERVER_MARKER }, () => ({
      path: "server-only",
      namespace: "vf-server-only",
    }));
    build.onLoad({ filter: /.*/, namespace: "vf-server-only" }, () => ({
      contents: "export default undefined;",
      loader: "js",
    }));
  },
};

function createRouteRuntimeShimPlugin(contents: string): Plugin {
  return {
    name: "vf-route-runtime-shim",
    setup(build) {
      build.onResolve({ filter: /^veryfront:route-runtime-shim$/ }, () => ({
        path: ROUTE_RUNTIME_SHIM_SPECIFIER,
        namespace: ROUTE_RUNTIME_SHIM_NAMESPACE,
      }));
      build.onLoad(
        { filter: /.*/, namespace: ROUTE_RUNTIME_SHIM_NAMESPACE },
        () => ({ contents, loader: "js" }),
      );
    },
  };
}

const INERT_REACT_NAMESPACE = "vf-inert-react";

/**
 * Stylesheets and static assets a page or layout may import for rendering.
 * A data module never renders, so these resolve to the inert stub instead of
 * being parsed as JavaScript.
 */
const INERT_COMPONENT_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  "css",
  "scss",
  "sass",
  "less",
  "styl",
  "pcss",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "bmp",
  "tif",
  "tiff",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp4",
  "webm",
  "mov",
  "mp3",
  "wav",
  "ogg",
  "pdf",
  "txt",
  "yml",
  "yaml",
  "csv",
]);

function isInertComponentAsset(specifier: string): boolean {
  const queryIndex = specifier.indexOf("?");
  const path = queryIndex === -1 ? specifier : specifier.slice(0, queryIndex);
  const dot = path.lastIndexOf(".");
  return dot !== -1 && INERT_COMPONENT_ASSET_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

/**
 * Any export of the stub is a callable, constructible no-op returning the
 * stub, so module-scope React calls (`createContext`, `memo`, JSX) evaluate.
 * `then` is absent so awaiting a value never hangs. It is CommonJS, so any
 * named import binds without the stub listing React's exports: esbuild's ESM
 * interop object inherits from the module's prototype, which is the stub.
 * The framework's React-only entry points (`veryfront/head` and the like)
 * resolve to it as well.
 */
const INERT_REACT_SOURCE = `
const inert = new Proxy(function () {}, {
  get(_target, key) {
    if (key === "then" || key === "__esModule") return undefined;
    if (key === Symbol.toPrimitive) return () => "";
    return inert;
  },
  getPrototypeOf() { return inert; },
  apply() { return inert; },
  construct() { return inert; },
});
module.exports = inert;
`;

function createInertComponentImportsPlugin(): Plugin {
  return {
    name: "vf-inert-component-imports",
    setup(build) {
      build.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: INERT_REACT_NAMESPACE,
      }));
      // The framework's React components (head, router, context) only
      // render; a data module that shares a file with them gets the stub too.
      build.onResolve(
        { filter: /^veryfront\// },
        (args) => {
          if (isUnexportedFrameworkImport(args.path)) return refuseUnexportedFrameworkImport();
          return BUNDLED_FRAMEWORK_SPECIFIERS.has(args.path)
            ? { path: args.path, namespace: INERT_REACT_NAMESPACE }
            : undefined;
        },
      );
      build.onResolve(
        { filter: /\.[A-Za-z0-9]+(?:\?.*)?$/ },
        (args) =>
          isInertComponentAsset(args.path)
            ? { path: args.path, namespace: INERT_REACT_NAMESPACE }
            : undefined,
      );
      build.onLoad(
        { filter: /.*/, namespace: INERT_REACT_NAMESPACE },
        () => ({ contents: INERT_REACT_SOURCE, loader: "js" }),
      );
    },
  };
}

/** What a project worker reads from a data module (see worker-script.ts). */
const DATA_FUNCTION_EXPORTS = ["getServerData", "getStaticData"] as const;

/**
 * A named hook, including an alias, must spell its export name in the entry.
 * Keep the full build for escapes, star exports, comments after the export
 * keyword and CommonJS assignments, where the names can be indirect.
 */
function mayExportDataFunction(source: string): boolean {
  return !source.includes("export") ||
    DATA_FUNCTION_EXPORTS.some((name) => source.includes(name)) ||
    /\\|export\s*[*/=]|\bexports\b|\bmodule\b/.test(source);
}

/**
 * The entry of a data module: the module's data functions and nothing else,
 * so its components, and what only they import, are not part of the bundle.
 * A data function the module does not export is undefined.
 */
function createDataModuleEntrySource(moduleSpecifier: string): string {
  return [
    `import * as DataModule from ${JSON.stringify(moduleSpecifier)};`,
    ...DATA_FUNCTION_EXPORTS.map((name) => `export const ${name} = DataModule.${name};`),
  ].join("\n");
}

const DATA_DEFERRED_NAMESPACE = "vf-data-deferred";

/** Namespaces that hold project source, whose imports a data build may defer. */
const PROJECT_SOURCE_NAMESPACES: ReadonlySet<string> = new Set([
  "",
  "file",
  "import-map",
  "vf-project-alias",
  "vf-adapter",
]);

/**
 * Resolve a non-relative import of a data module's graph only if its data
 * functions use it.
 *
 * A page's graph holds its UI: a chat page imports `veryfront/chat`, its
 * Markdown renderer `react-markdown@9.0.3`. The worker never renders, so it
 * needs none of that, and the worker build cannot link much of it (a
 * versioned specifier, a framework module that only works in a renderer).
 * Each non-relative import not yet in `resolved` binds to a side-effect-free
 * placeholder the bundler drops unless code the bundle keeps refers to it.
 * A placeholder that is kept marks an import the data functions use: the
 * build runs again with it in `resolved`, where it resolves (or fails) as
 * every import did before. Relative imports always resolve, so the project's
 * own files are read and checked as before.
 */
function createDataGraphPlugin(
  resolved: ReadonlySet<string>,
  effectImportsOf: (importer: string) => Promise<ReadonlySet<string> | null>,
): Plugin {
  return {
    name: "vf-data-graph",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.kind === "entry-point" || args.path === ROUTE_RUNTIME_SHIM_SPECIFIER) {
          return undefined;
        }
        if (!PROJECT_SOURCE_NAMESPACES.has(args.namespace) || resolved.has(args.path)) {
          return undefined;
        }
        // A JSON import (`@/labels.json` with `{ type: "json" }`) keeps the
        // JSON loader it had before: a JavaScript placeholder would not match
        // its import attributes. JSON has no imports of its own to defer.
        if (args.path.endsWith(".json")) return undefined;
        // An import that binds nothing (`import "@/lib/register.ts"`) exists
        // for what the module does when it loads, and no kept code would
        // refer to its placeholder. It resolves as it did before, like a
        // relative one. So does any import of a file that cannot be read.
        const effectImports = await effectImportsOf(args.importer);
        if (effectImports === null || effectImports.has(args.path)) return undefined;
        return { path: args.path, namespace: DATA_DEFERRED_NAMESPACE, sideEffects: false };
      });
      // CommonJS, so a named import keeps a reference to the placeholder that
      // the bundle's inputs report, instead of being folded to `undefined`.
      // It throws if it is ever evaluated: a kept placeholder never ships.
      build.onLoad({ filter: /.*/, namespace: DATA_DEFERRED_NAMESPACE }, (args) => ({
        contents: `module.exports = {};\nthrow new Error(${
          JSON.stringify(`Unresolved data module import: ${args.path}`)
        });\n`,
        loader: "js",
      }));
    },
  };
}

/**
 * The specifiers each project module imports without binding anything, read
 * from the module's parsed import statements, so text in a comment or a
 * string is never taken for an import. A module is read once per build.
 * The answer is null for a module that cannot be read or parsed.
 */
function createEffectImportReader(
  sourceSnapshot: ProjectSourceSnapshot,
  projectDir: string,
): (importer: string) => Promise<ReadonlySet<string> | null> {
  const read = async (importer: string): Promise<ReadonlySet<string> | null> => {
    try {
      // The extension-aware read the build itself uses, so a module imported
      // as `./markdown-renderer` is found as `markdown-renderer.tsx`.
      const { filePath, contents } = await readFileWithExtensions(
        sourceSnapshot,
        importer,
        FILE_EXTENSIONS,
        projectDir,
      );
      const { transform } = await import("veryfront/extensions/bundler");
      const { code } = await transform(contents, {
        loader: getLoaderForFile(filePath),
        format: "esm",
        jsx: "automatic",
      });
      const { masked, imports, unmask } = await parseMaskedImports(code);
      const specifiers = new Set<string>();
      for (const imported of imports) {
        if (imported.d !== -1 || !imported.n) continue;
        if (/^import\s*["']/.test(masked.slice(imported.ss, imported.se))) {
          specifiers.add(unmask(imported.n));
        }
      }
      return specifiers;
    } catch (error) {
      rethrowProjectBoundaryViolation(error);
      return null;
    }
  };
  const answers = new Map<string, Promise<ReadonlySet<string> | null>>();
  return (importer) => {
    let answer = answers.get(importer);
    if (!answer) {
      answer = read(importer);
      answers.set(importer, answer);
    }
    return answer;
  };
}

/** The deferred imports a data build kept, which its data functions use. */
function deferredDataImports(result: BuildResult): string[] {
  if (!result.metafile) {
    throw new TypeError("The bundler did not report a data module's inputs");
  }
  const prefix = `${DATA_DEFERRED_NAMESPACE}:`;
  const used: string[] = [];
  for (const output of Object.values(result.metafile.outputs)) {
    for (const input of Object.keys(output.inputs)) {
      if (input.startsWith(prefix)) used.push(input.slice(prefix.length));
    }
  }
  return used;
}

const NATIVE_COMMONJS_NAMESPACE = "vf-native-cjs";

/**
 * The user dependencies a compiled binary loads as CommonJS: every one that
 * is not an ES module package (see resolveEsmUserDependencies), which keeps
 * loading from its file:// URL.
 */
export async function compiledCommonJSDependencies(
  projectDir: string,
  fs: Parameters<typeof resolveEsmUserDependencies>[1],
  userDeps: Map<string, string>,
): Promise<Set<string>> {
  const esmDeps = await resolveEsmUserDependencies(projectDir, fs, userDeps);
  return new Set([...userDeps.keys()].filter((name) => !esmDeps.has(name)));
}

/**
 * Bundles each CommonJS dependency the route imports as a one-line module
 * that loads it through the runtime's own `require` (see
 * generateCompiledBinaryRequireShim), so the bundler's interop gives default,
 * named, namespace and dynamic imports their usual meaning. The dependency's
 * own files are never bundled or rewritten.
 */
export function createNativeCommonJSPlugin(packages: Iterable<string>): Plugin {
  const names = new Set(packages);
  return {
    name: "vf-native-cjs",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        const parts = args.path.split("/");
        const name = args.path.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
        if (!names.has(name)) return undefined;
        return { path: args.path, namespace: NATIVE_COMMONJS_NAMESPACE };
      });
      build.onLoad({ filter: /.*/, namespace: NATIVE_COMMONJS_NAMESPACE }, (args) => ({
        contents: `module.exports = __vf_native_require(${JSON.stringify(args.path)});`,
        loader: "js",
      }));
    },
  };
}

async function validateBundledLocalWorkerEntries(options: {
  sourceSnapshot: ProjectSourceSnapshot;
  projectDir: string;
  routeModulePath: string;
  modulePath: string;
  scan: ValidatedModuleScan;
  allowedHosts: string[];
  analyze: SourceAnalyzer;
  importMap: DenoImportMap | null;
}): Promise<void> {
  const {
    sourceSnapshot,
    projectDir,
    routeModulePath,
    modulePath,
    scan,
    allowedHosts,
    analyze,
    importMap,
  } = options;
  const visited = new Set<string>();
  for (const worker of scan.localWorkerSpecifiers) {
    const importer = worker.resolutionBase === "route" ? routeModulePath : modulePath;
    const workerPath = resolveContainedLocalModule(projectDir, importer, worker.specifier);
    await validateBundledLocalWorkerGraph({
      sourceSnapshot,
      projectDir,
      entryPath: workerPath,
      allowedHosts,
      analyze,
      importMap,
      visited,
    });
  }
  if (scan.localWorkerSpecifiers.length > 0) {
    const rejection = createApiImportRejection(
      "[API] handler build failed: local Worker modules are mutable after validation and cannot be started safely from an API route.",
    );
    if (await isProjectOwnFile(sourceSnapshot, modulePath)) {
      projectSourceRejections.add(rejection);
    }
    throw rejection;
  }
}

async function validateBundledLocalWorkerGraph(options: {
  sourceSnapshot: ProjectSourceSnapshot;
  projectDir: string;
  entryPath: string;
  allowedHosts: string[];
  analyze: SourceAnalyzer;
  importMap: DenoImportMap | null;
  visited: Set<string>;
}): Promise<void> {
  const { sourceSnapshot, projectDir, entryPath, allowedHosts, analyze, importMap, visited } =
    options;
  const pending = [entryPath];

  while (pending.length > 0) {
    const nextPath = pending.pop() as string;
    const { filePath, contents } = await readFileWithExtensions(
      sourceSnapshot,
      nextPath,
      FILE_EXTENSIONS,
      projectDir,
    );
    if (visited.has(filePath)) continue;
    visited.add(filePath);

    if (isJSONModulePath(filePath)) continue;

    const scan = await validateHTTPImports(contents, allowedHosts, {
      commonJS: mayBeCommonJSDependency(filePath),
      path: projectModuleLabel(filePath, projectDir),
      analyze,
    }).catch(recordProjectRejection(sourceSnapshot, filePath));
    for (const specifier of scan.specifiers) {
      const localTarget = bundledWorkerImportTarget({
        specifier,
        filePath,
        projectDir,
        allowedHosts,
        importMap,
      });
      if (localTarget !== null) pending.push(localTarget);
    }

    for (const worker of scan.localWorkerSpecifiers) {
      pending.push(resolveContainedLocalModule(projectDir, filePath, worker.specifier));
    }
  }
}

function bundledWorkerImportTarget(options: {
  specifier: string;
  filePath: string;
  projectDir: string;
  allowedHosts: string[];
  importMap: DenoImportMap | null;
}): string | null {
  const { specifier, filePath, projectDir, allowedHosts, importMap } = options;
  const mappedTarget = importMap === null
    ? null
    : lookupImportMapEntry(importMap, specifier, filePath);
  if (mappedTarget !== null) {
    return validatedWorkerImportTarget({
      originalSpecifier: specifier,
      target: mappedTarget,
      filePath,
      projectDir,
      allowedHosts,
    });
  }

  // An inherited or otherwise unreadable map can remap even a relative
  // Worker import. The worker runs under Deno's loader rather than esbuild, so
  // validating the literal path would approve a graph different from the one
  // that executes.
  if (importMap === null) rejectUnvalidatedWorkerImport(specifier);

  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return resolveContainedLocalModule(projectDir, filePath, specifier);
  }
  if (specifier.startsWith("#")) return rejectUnvalidatedWorkerImport(specifier);
  if (canDirectImportSpecifier(specifier)) return null;
  if (isBareModuleSpecifier(specifier)) {
    return null;
  }
  if (REMOTE_URL_SPECIFIER.test(specifier)) return rejectRemoteWorkerImport(specifier);
  return rejectUnvalidatedWorkerImport(specifier);
}

function validatedWorkerImportTarget(options: {
  originalSpecifier: string;
  target: string;
  filePath: string;
  projectDir: string;
  allowedHosts: string[];
}): string | null {
  const { originalSpecifier, target, filePath, projectDir, allowedHosts } = options;
  const restrictedReason = restrictedRuntimeModuleReason(target);
  if (restrictedReason !== null) {
    throw createApiImportRejection(`[API] handler build failed: ${restrictedReason}.`);
  }
  if (pathHelper.isAbsolute(modulePathOfSpecifier(target))) {
    return resolveContainedLocalModule(projectDir, filePath, target);
  }
  if (canDirectImportSpecifier(target)) return null;
  validateModuleSpecifierHosts([target], allowedHosts);
  if (REMOTE_URL_SPECIFIER.test(target)) return rejectRemoteWorkerImport(originalSpecifier);
  return rejectUnvalidatedWorkerImport(originalSpecifier);
}

function rejectRemoteWorkerImport(specifier: string): never {
  throw createApiImportRejection(
    `[API] handler build failed: Worker remote import cannot be validated transitively: ${specifier}`,
  );
}

function rejectUnvalidatedWorkerImport(specifier: string): never {
  throw createApiImportRejection(
    `[API] handler build failed: Worker import cannot be validated against the remote import allow-list: ${specifier}`,
  );
}

/** Resolves the framework's built-in @/ project alias through the runtime adapter. */
function createProjectAliasPlugin(
  sourceSnapshot: ProjectSourceSnapshot,
  projectDir: string,
  prepareSource: PrepareProjectSource,
): Plugin {
  const projectRoot = pathHelper.resolve(projectDir);

  return {
    name: "vf-project-alias",
    setup(build) {
      build.onResolve({ filter: /^@\// }, (args) => {
        const aliasedPath = args.path.slice(2);
        const absolutePath = pathHelper.resolve(projectRoot, modulePathOfSpecifier(aliasedPath));
        if (!isWithinDirectory(projectRoot, absolutePath)) {
          logger.error(
            `[API] Project alias escapes project: ${args.path} -> ${
              projectModuleLabel(absolutePath, projectRoot)
            }`,
          );
          return { errors: [{ text: `Project alias escapes project: ${args.path}` }] };
        }

        return importedFile(sourceSnapshot, {
          path: absolutePath,
          namespace: "vf-project-alias",
          suffix: moduleSuffixOfSpecifier(aliasedPath),
        });
      });

      build.onLoad(
        { filter: /.*/, namespace: "vf-project-alias" },
        createNamespaceOnLoadHandler({
          sourceSnapshot,
          projectDir,
          prepareSource,
          errorLabel: "via project alias",
        }),
      );
    },
  };
}

/** Resolves relative imports through the adapter's virtual FS for remote projects. */
function createAdapterResolvePlugin(
  sourceSnapshot: ProjectSourceSnapshot,
  projectDir: string,
  prepareSource: PrepareProjectSource,
): Plugin {
  return {
    name: "vf-adapter-resolve",
    setup(build) {
      build.onResolve({ filter: /^\.\.?\// }, (args) => {
        if (
          args.namespace === "http-url" || args.namespace === "import-map" ||
          args.namespace === "vf-installed-dependency"
        ) return undefined;

        const baseDir = args.importer ? pathHelper.dirname(args.importer) : args.resolveDir;
        if (!baseDir) return undefined;

        const modulePath = modulePathOfSpecifier(args.path);
        const absolutePath = pathHelper.resolve(baseDir, modulePath);

        if (!isWithinDirectory(pathHelper.resolve(projectDir), absolutePath)) {
          logger.error(
            `[API] Adapter resolve path escapes project: ${args.path} -> ${
              projectModuleLabel(absolutePath, projectDir)
            }`,
          );
          return {
            errors: [{ text: `Relative import escapes project: ${args.path}` }],
          };
        }

        logger.debug(
          `[API] Adapter resolve: ${args.path} (from ${
            args.importer ? projectModuleLabel(args.importer, projectDir) : "stdin"
          }) -> ${projectModuleLabel(absolutePath, projectDir)}`,
        );
        return importedFile(sourceSnapshot, {
          path: absolutePath,
          namespace: "vf-adapter",
          suffix: moduleSuffixOfSpecifier(args.path),
        });
      });

      // Wrap the onLoad callback with wrapWithCurrentContext to preserve the
      // AsyncLocalStorage context. esbuild runs in a child process and its plugin
      // callbacks fire from the child process message handler, losing the
      // AsyncLocalStorage store. Without this, MultiProjectFSAdapter.getAdapter()
      // cannot resolve the per-project adapter and all file reads fail silently.
      build.onLoad(
        { filter: /.*/, namespace: "vf-adapter" },
        createNamespaceOnLoadHandler({
          sourceSnapshot,
          projectDir,
          prepareSource,
          errorLabel: "via adapter",
        }),
      );
    },
  };
}

/**
 * Refuse to load any file the bundle resolved outside the project.
 *
 * The resolver plugins above validate the specifiers they claim, but esbuild
 * applies the project's own tsconfig `paths` itself, before any `onResolve`
 * callback runs. A templated project maps `@/*` to `./*`, so `@/../secrets.ts`
 * is resolved by esbuild straight to a path above the project root and loaded
 * in the default namespace, where none of those guards ever see it.
 *
 * The source snapshot canonicalizes both roots and resolved files. Dependencies
 * are admitted only through the project's own canonical `node_modules` root;
 * an unrelated path is never trusted merely because one segment has that name.
 */
function projectBoundaryError(
  path: string,
  projectDir: string,
): { errors: Array<{ text: string }> } {
  const label = projectModuleLabel(path, projectDir);
  logger.error(`[API] Resolved import escapes project: ${label}`);
  return {
    errors: [{
      text: `Import escapes the project directory: ${label}. ` +
        `API routes may only import project files and project-owned dependencies.`,
    }],
  };
}

async function installedPackageManifest(
  source: ProjectSourceSnapshot,
  root: string,
  importer: string,
  name: string,
) {
  const canonicalRoot = await realPath(root);
  let parent = pathHelper.dirname(importer);
  while (isWithinDirectory(canonicalRoot, await realPath(parent))) {
    const packageDir = pathHelper.join(parent, "node_modules", name);
    try {
      const manifest = JSON.parse(
        await source.readTextFile(pathHelper.join(packageDir, "package.json")),
      );
      return { packageDir, manifest };
    } catch (error) {
      rethrowProjectBoundaryViolation(error);
    }
    if (
      pathHelper.resolve(parent) === pathHelper.resolve(canonicalRoot) ||
      pathHelper.resolve(parent) === pathHelper.resolve(root)
    ) break;
    parent = pathHelper.dirname(parent);
  }
  throw new TypeError(`Package not installed: ${name}`);
}

async function resolveInstalledImport(
  source: ProjectSourceSnapshot,
  root: string,
  importer: string,
  specifier: string,
  requireCall: boolean,
): Promise<string | null> {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  const { packageDir, manifest } = await installedPackageManifest(source, root, importer, name);
  if (!requireCall && manifest.exports !== undefined) {
    const subpath = specifier.slice(name.length);
    const exportKey = subpath ? `.${subpath}` : ".";
    const entry = resolvePackageExportPath(manifest.exports, exportKey);
    if (entry === null) throw new TypeError(`Package export is blocked: ${specifier}`);
    if (entry) return resolveContainedPackagePath(packageDir, entry);
  }
  return resolveNativePackagePath(importer, specifier);
}

function createInstalledDependencyPlugin(
  source: ProjectSourceSnapshot,
  root: string,
  prepareSource: PrepareProjectSource,
): Plugin {
  const namespace = "vf-installed-dependency";
  return {
    name: "vf-installed-dependency",
    setup(build) {
      build.onResolve({ filter: /^\.\.?\//, namespace }, async (args) => {
        const target = pathHelper.resolve(
          pathHelper.dirname(args.importer),
          modulePathOfSpecifier(args.path),
        );
        if (!isWithinDirectory(pathHelper.resolve(root, "node_modules"), target)) {
          return projectBoundaryError(target, root);
        }
        return importedFile(source, {
          path: target,
          namespace,
          suffix: moduleSuffixOfSpecifier(args.path),
        });
      });
      build.onResolve({ filter: /^[^./]/, namespace }, async (args) => {
        if (args.path.startsWith("node:") || NODE_BUILTINS.some((name) => name === args.path)) {
          return { path: args.path, external: true };
        }
        let target: string | null | undefined;
        if (args.path.startsWith("#")) {
          // Keep the importing package's scope and conditions without re-entering this plugin.
          if (packageExportCondition(args.kind) === "require") {
            target = await resolveNativePackagePath(args.importer, args.path);
          } else {
            if (!build.resolve) throw new TypeError("Package imports require bundler resolution");
            const result = await build.resolve(args.path, {
              importer: args.importer,
              resolveDir: pathHelper.dirname(args.importer),
              namespace: "vf-package-import",
              kind: args.kind,
            });
            if (result.errors?.length) return { errors: result.errors };
            target = result.path;
          }
        } else {
          target = await resolveInstalledImport(
            source,
            root,
            args.importer,
            args.path,
            packageExportCondition(args.kind) === "require",
          );
        }
        if (!target) return projectBoundaryError(args.path, root);
        await source.readTextFile(target);
        const canonicalModules = await realPath(pathHelper.resolve(root, "node_modules"));
        if (!isWithinDirectory(canonicalModules, await realPath(target))) {
          return projectBoundaryError(target, root);
        }
        return importedFile(source, { path: target, namespace });
      });
      build.onLoad({ filter: /.*/, namespace }, async (args) => {
        const file = await source.read(args.path);
        return {
          contents: await prepareSource(file.logicalPath, file.contents),
          loader: getLoaderForFile(file.logicalPath),
          resolveDir: pathHelper.dirname(file.logicalPath),
        };
      });
    },
  };
}

function createProjectBoundaryPlugin(
  sourceSnapshot: ProjectSourceSnapshot,
  projectDir: string,
  prepareSource: PrepareProjectSource,
): Plugin {
  return {
    name: "vf-project-boundary",
    setup(build) {
      build.onLoad({ filter: /.*/ }, async (args) => {
        try {
          const source = await sourceSnapshot.read(args.path);
          return {
            contents: await prepareSource(source.logicalPath, source.contents),
            loader: getLoaderForFile(source.logicalPath),
            resolveDir: pathHelper.dirname(source.logicalPath),
          };
        } catch (error) {
          if (error instanceof ProjectBoundaryViolationError) {
            return projectBoundaryError(args.path, projectDir);
          }
          const message = error instanceof Error ? error.message : String(error);
          return {
            errors: [{
              text: `Failed to read authorized import: ${message}`,
              detail: isApiImportRejection(error) ? error : undefined,
            }],
          };
        }
      });
    },
  };
}

/**
 * A build location by its label. The location is held structurally, so a
 * project file keeps its project-relative path; a remote module keeps only its
 * origin.
 */
function buildLocationLabel(file: string, projectDir: string, workingDir: string): string {
  if (testPattern(/^https?:\/\//i, file)) return remoteOrigin(file);
  const absolute = isSeparator(file[0]) || (file[1] === ":" && isSeparator(file[2]));
  return structuralPathLabel(absolute ? file : pathHelper.resolve(workingDir, file), projectDir);
}

function testPattern(pattern: RegExp, text: string): boolean {
  pattern.lastIndex = 0;
  return IntrinsicReflectApply(RegExpPrototypeExec, pattern, [text]) !== null;
}

interface BuildMessage {
  pluginName?: string;
  detail?: unknown;
  text?: string;
  location?: { file?: string; line?: number; column?: number } | null;
}

/** Whether the file ending agrees with the parser selected by the loader. */
function namesItsOwnLanguage(file: string): boolean {
  return getLoaderForFile(file) !== "js" || testPattern(/\.(?:js|mjs|cjs)$/, file);
}

/**
 * Whether `error` names a position in the project's own source.
 *
 * esbuild reports a parse failure against the file it was reading, so a
 * diagnostic that points inside the project describes code the project wrote,
 * the same verdict `transforms/pipeline/stages/compile.ts` reaches for a page.
 * The file has to name its own language as well: a path whose ending says
 * nothing is parsed as plain JavaScript by fallback, and a refusal there can
 * be that fallback choosing wrong, which stays this server's fault.
 */
function isProjectSourceDiagnostic(
  error: BuildMessage,
  projectDir: string,
  workingDir: string,
): boolean {
  // Plugin failures can point at a valid import in project source. Only the
  // bundler's own diagnostics establish a source fault; marked plugin refusals
  // are handled separately by buildFailure.
  if (error.pluginName) return false;
  const location = error.location?.file;
  if (location === undefined || location.length === 0) return false;
  // Drop an esbuild namespace such as `vf-adapter:`, but not a URL's own scheme.
  const file = replaceMatches(location, /^[a-z][a-z-]+:(?!\/\/)/g, () => "");
  if (testPattern(/^https?:\/\//i, file) || !namesItsOwnLanguage(file)) return false;
  const absolute = isSeparator(file[0]) || (file[1] === ":" && isSeparator(file[2]));
  return isWithinDirectory(
    pathHelper.resolve(projectDir),
    absolute ? pathHelper.resolve(file) : pathHelper.resolve(workingDir, file),
  );
}

function formatBuildDiagnostic(
  diagnostic: BuildMessage | undefined,
  projectDir: string,
  workingDir: string,
): string {
  // Drop an esbuild namespace such as `http-url:`, but not a URL's own scheme.
  const location = diagnostic?.location?.file;
  const file = location === undefined
    ? undefined
    : replaceMatches(location, /^[a-z][a-z-]+:(?!\/\/)/g, () => "");
  const where = file
    ? `${buildLocationLabel(file, pathHelper.resolve(projectDir), workingDir)}:` +
      // esbuild columns are zero-based; editors count from one.
      `${diagnostic?.location?.line}:${(diagnostic?.location?.column ?? 0) + 1}: `
    : "";
  const text = diagnostic?.text ?? "";
  return where + redactFreeText(text.length > 0 ? text : "unknown error");
}

/**
 * A failed build, reported by its first error with a project-relative
 * location. esbuild's own failure message gives the location relative to the
 * build's working directory, a `../` climb that spells out the machine's
 * absolute path. `workingDir` is that directory.
 *
 * A build that failed only on the project's own source carries the import
 * rejection marker, so the response still names the file, the position and the
 * parser's own message while the error tracker drops it: the caller already has
 * everything the capture would hold, and one project whose code does not parse
 * can retry as often as it likes.
 *
 * @internal Exported for the location-label regression test.
 */
export function buildFailure(
  errors: readonly BuildMessage[],
  projectDir: string,
  workingDir: string,
): Error {
  const message = `[API] handler build failed: ${
    formatBuildDiagnostic(errors[0], projectDir, workingDir)
  }`;
  if (isHostStoredDependencyError(errors[0]?.detail)) {
    return hostStoredDependencyError(message);
  }
  // The bundler wraps plugin errors. A position in the importing file alone
  // cannot establish that its contents caused the failure.
  if (errors.length > 0 && errors.every(({ detail }) => isProjectSourceRejection(detail))) {
    const failure = createApiImportRejection(message);
    projectSourceRejections.add(failure);
    return failure;
  }
  return errors.length > 0 &&
      errors.every((error) =>
        isApiImportRejection(error.detail) ||
        isProjectSourceDiagnostic(error, projectDir, workingDir)
      )
    ? createApiImportRejection(message, errors[0]?.detail)
    : toError(createError({ type: "api", message }));
}

async function loadAndTranspileModule(options: ModuleLoadOptions): Promise<APIRoute> {
  const {
    modulePath,
    projectDir,
    adapter,
    fs,
    config,
    decoratorOptions,
    allowHostTypeScriptConfigReads,
    analyze,
    signal,
  } = options;
  const source = await buildTranspiledModuleSource({
    modulePath,
    projectDir,
    dependencyRoot: options.dependencyRoot,
    adapter,
    config,
    resolvedDecoratorOptions: decoratorOptions,
    allowHostTypeScriptConfigReads,
    frameworkLinkage: "host",
  }, (build) => build(analyze, signal));
  return await loadModuleFromCode(
    source,
    fs,
    `${projectDir}\u0000${
      options.dependencyRoot === undefined
        ? "project-dependencies"
        : pathHelper.resolve(options.dependencyRoot)
    }\u0000${modulePath}\u0000${await bundledModuleScopeDiscriminator()}`,
  );
}

async function buildTranspiledModuleSourceUncached(options: {
  dependencyRoot?: string;
  modulePath: string;
  projectDir: string;
  adapter: RuntimeAdapter;
  analyze: SourceAnalyzer;
  config?: VeryfrontConfig;
  resolvedDecoratorOptions?: TypeScriptDecoratorOptions;
  allowHostTypeScriptConfigReads: boolean;
  frameworkLinkage: FrameworkLinkage;
  /**
   * Build a worker data module, which never renders: the entry exports only
   * the data functions, React, stylesheets and static assets resolve to an
   * inert stub, and a non-relative import resolves only if the data
   * functions use it.
   */
  inertComponentImports?: boolean;
  /** Called when a data module's source cannot export a data function. */
  onNoDataFunction?: () => void;
  /** Link React and the framework runtime to the worker renderer. */
  workerRender?: boolean;
  /**
   * Build a render entry that composes the page with these layouts in one
   * module graph instead of the page alone (worker render modules only).
   */
  renderLayoutPaths?: readonly string[];
  /** The App component around them. */
  renderAppPath?: string;
  expectedSource?: string;
  /** How a worker render module's Markdown and MDX files compile. */
  renderContent?: ReadonlyMap<string, ContentCompileInput>;
  /** Receives the stylesheets a worker render module imports. */
  renderStylesheets?: CSSImportReference[];
  /** Receives the code of each of the project's own modules in the graph. */
  renderSources?: Map<string, string>;
  /** The package map to build with instead of the project's `package.json`. */
  renderDependencies?: Readonly<Record<string, string>>;
  renderReactVersion?: string;
  renderClientBoundaries?: boolean;
  renderNodePositions?: boolean;
  /**
   * The build runs only in a process of the project's own, so its own files may
   * read a variable key such as `texts[key]`. A host build refuses the option.
   */
  acceptVariableKeys?: boolean;
  /** Runs the compiling of one file when no visitor waits. Without it, right away. */
  takeTurn?: TakeTurn;
}, projectSource: ProjectSourceSnapshot): Promise<string> {
  const {
    projectDir,
    adapter,
    analyze,
    config,
    resolvedDecoratorOptions,
    allowHostTypeScriptConfigReads,
    frameworkLinkage,
    inertComponentImports = false,
    workerRender = false,
    renderStylesheets = [],
    renderDependencies,
    renderReactVersion,
    takeTurn = (work) => work(),
  } = options;
  const dependencyRoot = options.dependencyRoot ?? projectDir;
  const dependencySource = options.dependencyRoot === undefined
    ? projectSource
    : await createProjectSourceSnapshot(dependencyRoot, adapter);
  const acceptVariableKeys = options.acceptVariableKeys === true;
  if (acceptVariableKeys && frameworkLinkage !== "worker") {
    throw new TypeError("A module for a process of its project cannot be loaded by the server");
  }
  // The bundler resolves a relative entry `sourcefile` against the entry's
  // `resolveDir`, so a relative module path ("app/page.tsx") would claim to
  // live at "app/app/page.tsx" and its relative imports would resolve one
  // directory too deep. Every path the build sees is absolute from here on,
  // resolved from the working directory as validateModulePath() and the
  // source reader resolve it, not from the project directory.
  const modulePath = pathHelper.resolve(options.modulePath);
  const renderLayoutPaths = options.renderLayoutPaths?.map((layoutPath) =>
    pathHelper.resolve(layoutPath)
  );
  const renderClientBoundaries = workerRender && options.renderClientBoundaries === true &&
    isRSCEnabled(config);
  const positionedSource = workerRender && options.renderNodePositions
    ? withNodePositions(projectSource, projectDir, takeTurn)
    : projectSource;
  const contentSource = workerRender
    ? withCompiledContent(positionedSource, projectDir, options.renderContent, takeTurn)
    : projectSource;
  const read = async (path: string) => {
    const file = await contentSource.read(path);
    if (/\.mdx?$/.test(file.logicalPath)) {
      return {
        ...file,
        contents: await replaceSpecifiers(
          file.contents,
          (specifier) => specifier === "react/jsx-runtime" ? SERVER_JSX_IMPORT_SOURCE : null,
        ),
      };
    }
    if (!/\.(?:tsx?|jsx?|mjs)$/.test(file.logicalPath)) return file;
    return {
      ...file,
      contents: await takeTurn(() =>
        registerClientExports(file.contents, file.logicalPath, projectDir, "worker")
      ),
    };
  };
  const sourceSnapshot = renderClientBoundaries
    ? { ...contentSource, read, readTextFile: async (path: string) => (await read(path)).contents }
    : contentSource;
  return withSpan(
    "api.buildTranspiledModuleSource",
    async () => {
      const { filePath: resolvedPath, contents: moduleSource } = await readFileWithExtensions(
        sourceSnapshot,
        modulePath,
        FILE_EXTENSIONS,
        projectDir,
      );
      // A snippet's browser module comes from one exact file. Reject an edit
      // or extension fallback before the worker evaluates a different entry.
      if (
        options.expectedSource !== undefined &&
        (resolvedPath !== modulePath ||
          await projectSource.readTextFile(modulePath) !== options.expectedSource)
      ) {
        throw new ContentCompileError("The snippet changed during rendering");
      }
      // A render entry imports the page and its layouts from the page's
      // directory, so the bundle holds one copy of every shared module.
      // A data entry exports only the module's data functions, so the bundle
      // keeps only what they use.
      let source = moduleSource;
      if (moduleSource && renderLayoutPaths) {
        source = createIsolatedPageEntrySource(
          relativeImportSpecifier(resolvedPath, resolvedPath),
          renderLayoutPaths.map((layoutPath) => relativeImportSpecifier(resolvedPath, layoutPath)),
          options.renderAppPath === undefined ? undefined : relativeImportSpecifier(
            resolvedPath,
            pathHelper.resolve(options.renderAppPath),
          ),
        );
      } else if (moduleSource && inertComponentImports) {
        // Tree shaking happens after the bundler follows relative UI imports.
        // An empty data entry lets the worker report no hook without that walk.
        if (!mayExportDataFunction(moduleSource)) {
          const entry = await analyze(moduleSource, { commonJS: false });
          // Leave malformed or inconclusive entries to the normal diagnostics.
          if (entry && !entry.tooComplex) {
            options.onNoDataFunction?.();
            return "export {};";
          }
        }
        source = createDataModuleEntrySource(relativeImportSpecifier(resolvedPath, resolvedPath));
      }

      if (!source) {
        throw toError(
          createError({
            type: "file",
            message:
              `File not found: ${options.modulePath} (tried extensions: .ts, .tsx, .js, .jsx, .mjs)`,
          }),
        );
      }

      const loader = getEsbuildLoader(resolvedPath);

      const allowedHosts = await loadSecurityConfig(projectDir, adapter, config);
      const workerImportMap = await readDenoImportMap(sourceSnapshot, projectDir);
      const sourceScan = await validateHTTPImports(source, allowedHosts, {
        commonJS: mayBeCommonJSDependency(resolvedPath),
        path: projectModuleLabel(resolvedPath, projectDir),
        analyze,
        acceptVariableKeys: acceptVariableKeys &&
          await isProjectOwnFile(sourceSnapshot, resolvedPath),
      }).catch(recordProjectRejection(sourceSnapshot, resolvedPath));
      sourceSnapshot.readAhead(importedProjectFiles(sourceScan, resolvedPath, projectDir));
      await validateBundledLocalWorkerEntries({
        sourceSnapshot,
        projectDir,
        routeModulePath: resolvedPath,
        modulePath: resolvedPath,
        scan: sourceScan,
        allowedHosts,
        analyze,
        importMap: workerImportMap,
      });

      const dataImports = inertComponentImports ? new DataImportChecks() : undefined;
      const release = workerRender || inertComponentImports ? requestedRelease() : undefined;
      const prepareSource = async (
        filePath: string,
        contents: string,
        snapshot = sourceSnapshot,
      ) => {
        // JSON is parsed as data and cannot execute imports.
        if (isJSONModulePath(filePath)) return contents;
        contents = projectDependencySource(filePath, contents);
        // Content of a dependency is compiled here like the project's own.
        const isRenderSource = options.renderSources !== undefined && snapshot === sourceSnapshot &&
          (/\.mdx?$/i.test(filePath) || await isProjectOwnFile(snapshot, filePath));
        if (options.renderSources && isRenderSource) {
          options.renderSources.set(filePath, contents);
        }
        const path = projectModuleLabel(filePath, projectDir);
        const own = (acceptVariableKeys || !!dataImports || !!release) &&
          snapshot === sourceSnapshot &&
          await isProjectOwnFile(snapshot, filePath);
        let reuse = release &&
          sourceChecks.reuse(release, { kind: pathHelper.extname(filePath), own });
        const scan = await validateHTTPImports(contents, allowedHosts, {
          commonJS: mayBeCommonJSDependency(filePath),
          path,
          acceptVariableKeys: acceptVariableKeys && own,
          analyze: Object.assign(
            async (source: string, options: SourceParseOptions) => {
              const analysis = await analyze(source, options, reuse);
              if (!own || !dataImports || !analysis?.computedImports) return analysis;
              contents = dataImports.replace(source, path, analysis.computedImports);
              // The new text is different in every build.
              reuse = undefined;
              // Validate exactly what the bundler will read. In particular a
              // dynamic require in the same file must still fail.
              return await analyze(contents, options);
            },
            {
              analyzePatterns: (_source: string, options: SourceParseOptions) =>
                analyze.analyzePatterns(contents, options, reuse),
            },
          ),
        }).catch(recordProjectRejection(snapshot, filePath));
        if (snapshot === sourceSnapshot) {
          snapshot.readAhead(importedProjectFiles(scan, filePath, projectDir));
        }
        await validateBundledLocalWorkerEntries({
          sourceSnapshot: snapshot,
          projectDir,
          routeModulePath: resolvedPath,
          modulePath: filePath,
          scan,
          allowedHosts,
          analyze,
          importMap: workerImportMap,
        });
        return await rewriteBundledImportMetaUrl(
          contents,
          pathHelper.toFileUrl(filePath).href,
          workerImportMap,
          analyze,
        );
      };

      // Read through the project snapshot, so an adapter-backed project's own
      // config is visible: the host filesystem cannot see one. An undecidable
      // config contributes nothing: those specifiers resolve exactly as they
      // did before the map was consulted.
      const denoImports = workerImportMap ?? {
        imports: {},
        scopes: {},
      };

      const allDeps = renderDependencies
        ? new Map(Object.entries(renderDependencies))
        : await readProjectDependencies(projectDir, sourceSnapshot);
      // Host builds resolve zod with the framework. Worker builds link the
      // project's version from the store when no installed package provides it.
      const userDeps = getUserDependencies(allDeps);

      // Always externalize user npm dependencies. The bundled handler is loaded
      // from a temp file and user deps are resolved at runtime:
      //   - Node.js: via file:// URLs pointing to node_modules
      //   - Deno (compiled or not): via createRequire or npm: specifiers
      // Bundling CJS deps inline (especially complex ones like pdf-parse/pdf.js)
      // breaks their internal global state management during esbuild's CJS→ESM
      // conversion.
      // A compiled binary loads a CommonJS dependency through the runtime's own
      // require (see createNativeCommonJSPlugin); ESM dependencies stay external
      // and load from file:// URLs.
      const compiledBinary = isDeno && isCompiledBinary();
      const nativeCommonJS = compiledBinary || (isDeno && options.dependencyRoot !== undefined);
      const commonJSDeps = nativeCommonJS
        ? await compiledCommonJSDependencies(dependencyRoot, dependencySource, userDeps)
        : new Set<string>();
      // A worker can load nothing the host did not link into its module, so
      // npm imports no project file satisfies come from the dependency store.
      const linkStoredDependencies = frameworkLinkage === "worker";

      if (linkStoredDependencies) {
        // A declared package that is not installed has nothing for the
        // runtime's `require` to load; it links from the store instead.
        for (const name of Array.from(commonJSDeps)) {
          if (!(await isPackageInstalled(dependencySource, dependencyRoot, name))) {
            commonJSDeps.delete(name);
          }
        }
      }
      const userExternals: string[] = [];
      for (const name of userDeps.keys()) {
        if (commonJSDeps.has(name)) continue;
        userExternals.push(name, `${name}/*`);
      }

      const { build } = await import("veryfront/extensions/bundler");

      // Many npm packages use CJS require() for Node built-ins (e.g. require('fs')).
      // When esbuild bundles CJS into ESM output, these become __require() shims that
      // fail at runtime. Inject a createRequire-based shim so require() works in ESM.
      // Resolve installed dependencies from their configured root.
      const safeProjectDir = JSON.stringify(dependencyRoot + "/package.json");
      const requireShim = nativeCommonJS
        ? generateCompiledBinaryRequireShim(projectDir, dependencyRoot)
        : [
          'import { createRequire as __vf_createRequire } from "node:module";',
          `var require = __vf_createRequire(${safeProjectDir});`,
        ].join("\n");
      const routeSourceUrl = pathHelper.toFileUrl(resolvedPath).href;
      const workerShim = [
        `const __vf_routeSourceUrl = ${JSON.stringify(routeSourceUrl)};`,
        `const Worker = typeof globalThis.Worker === "function" ? class extends globalThis.Worker {`,
        `  constructor(specifier, options) {`,
        `    super(typeof specifier === "string" && (specifier.startsWith("./") || specifier.startsWith("../")) ? new URL(specifier, __vf_routeSourceUrl) : specifier, options);`,
        `  }`,
        `} : globalThis.Worker;`,
      ].join("\n");
      const routeRuntimeShim = [
        requireShim,
        workerShim,
        nativeCommonJS
          ? "export { require, Worker, __vf_native_require };"
          : "export { require, Worker };",
      ].join("\n");

      const buildOptions = await projectTypeScriptBuildOptions(
        projectDir,
        sourceSnapshot,
        allowHostTypeScriptConfigReads,
        resolvedDecoratorOptions,
      );
      const workingDir = buildOptions.absWorkingDir ?? cwd();
      // A data build resolves a non-relative import only once its data
      // functions are seen to use it (see createDataGraphPlugin).
      const resolvedDataImports = new Set<string>();
      // The import map plugin does not see a package loaded natively.
      const mappedTarget = (args: OnResolveArgs, name: string): string | null => {
        if (commonJSDeps.has(name)) return null;
        const target = importMapTarget(denoImports, config, args);
        // The import map plugin ignores an empty target.
        return target === "" ? null : target;
      };
      const request: BundleOptions = {
        // Raw diagnostics echo the import line, including URL credentials and
        // queries. Host builds already report errors through buildFailure.
        ...(frameworkLinkage === "host" ? { logLevel: "silent" } : {}),
        bundle: true,
        write: false,
        format: "esm",
        platform: "neutral",
        target: "es2022",
        jsx: "automatic",
        jsxImportSource: renderClientBoundaries ? SERVER_JSX_IMPORT_SOURCE : "react",
        resolveExtensions: [".ts", ".tsx", ".js", ".jsx", ".mjs"],
        // Injection binds only free identifiers and lets esbuild rename either
        // side of a collision. A raw banner would redeclare a route import such
        // as `import { Worker } from "worker-package"` and emit invalid ESM.
        inject: [ROUTE_RUNTIME_SHIM_SPECIFIER],
        external: [
          ...(linkStoredDependencies ? [] : ["zod"]),
          "node:*",
          ...NODE_BUILTINS,
          "veryfront",
          "veryfront/*",
          "@opentelemetry/*",
          ...userExternals,
        ],
        hasLocalFiles: !isVirtualFilesystem(adapter.fs),
        stdin: {
          contents: await rewriteBundledImportMetaUrl(source, routeSourceUrl, denoImports, analyze),
          loader,
          resolveDir: pathHelper.dirname(resolvedPath),
          sourcefile: resolvedPath,
        },
        plugins: [
          serverMarkerPlugin,
          ...(inertComponentImports
            ? [
              createInertComponentImportsPlugin(),
              createDataGraphPlugin(
                resolvedDataImports,
                createEffectImportReader(sourceSnapshot, projectDir),
              ),
              ...(renderDependencies
                ? [
                  createPinnedDataPackagesPlugin({
                    projectDir,
                    sourceSnapshot,
                    userPackages: userDeps,
                    mappedTarget,
                  }),
                ]
                : []),
            ]
            : []),
          ...(workerRender
            ? [
              createWorkerRenderPlugin({
                projectDir,
                sourceSnapshot,
                stylesheets: renderStylesheets,
                userPackages: userDeps,
                pinned: renderDependencies !== undefined,
                mappedTarget,
              }),
            ]
            : []),
          createRouteRuntimeShimPlugin(routeRuntimeShim),
          ...(options.dependencyRoot !== undefined
            ? [
              createInstalledDependencyPlugin(dependencySource, dependencyRoot, (path, contents) =>
                prepareSource(path, contents, dependencySource)),
            ]
            : []),
          ...(commonJSDeps.size > 0 ? [createNativeCommonJSPlugin(commonJSDeps)] : []),
          createImportMapPlugin({
            projectDir,
            sourceSnapshot,
            prepareSource,
            allowedHosts,
            denoImports,
            config,
            linksReact: workerRender,
            linksZod: linkStoredDependencies,
          }),
          createProjectAliasPlugin(
            sourceSnapshot,
            projectDir,
            prepareSource,
          ),
          createAdapterResolvePlugin(
            sourceSnapshot,
            projectDir,
            prepareSource,
          ),
          // Before the remote import plugin, which would otherwise fetch an
          // esm.sh package and run the capability analysis on third-party code.
          createDependencyStorePlugin({
            store: getDependencyStore(),
            projectDir: dependencyRoot,
            sourceSnapshot: dependencySource,
            ...(options.dependencyRoot !== undefined
              ? { installedNamespace: "vf-installed-dependency" }
              : {}),
            declaredDependencies: allDeps,
            hostExecution: frameworkLinkage === "host",
            linkZod: linkStoredDependencies,
            ...(!linkStoredDependencies ? { packages: new Set(["react", "react-dom"]) } : {}),
            allowedHosts,
            lockfile: createLockfileManager(projectDir),
            ...(workerRender
              ? {
                selectSource: renderPackageSourceSelector(renderReactVersion),
                renderTargets: { react: SERVER_ESM_TARGET, other: ESM_SH_REMOTE_TARGET },
              }
              : {}),
          }),
          createHTTPPlugin({
            hostExecution: frameworkLinkage === "host",
            allowedHosts,
            analyze,
            projectDir,
            resolveImportMetaSpecifier: (specifier, referrer) =>
              resolveBundledImportMetaSpecifier(specifier, referrer, denoImports),
          }),
          createProjectBoundaryPlugin(
            sourceSnapshot,
            projectDir,
            prepareSource,
          ),
        ],
        // A data build reads which deferred imports its data functions use
        // from the bundle's inputs. Its entry reads both data functions, and
        // a module that exports neither is still a valid data module.
        ...(inertComponentImports
          ? { metafile: true, logOverride: { "import-is-undefined": "silent" } }
          : {}),
        // Only the opt-in decorator transform needs a working directory: adding
        // it unconditionally would change how the default esbuild path reports
        // paths for every project.
        ...buildOptions,
      };
      const bundle = async (): Promise<BuildResult> => {
        const result = await build(request).catch((error: unknown) => {
          const errors = (error as { errors?: unknown }).errors;
          if (Array.isArray(errors) && errors.length > 0) {
            throw buildFailure(errors, projectDir, workingDir);
          }
          throw error;
        });
        if (frameworkLinkage === "host") {
          for (const warning of result.warnings ?? []) {
            logger.warn(formatBuildDiagnostic(warning, projectDir, workingDir));
          }
        }
        if (result.errors?.length) throw buildFailure(result.errors, projectDir, workingDir);
        return result;
      };

      // Each pass resolves the deferred imports the last one kept, until the
      // bundle keeps none.
      let result = await bundle();
      while (inertComponentImports) {
        const used = deferredDataImports(result).filter((path) => !resolvedDataImports.has(path));
        if (used.length === 0) break;
        for (const path of used) resolvedDataImports.add(path);
        result = await bundle();
      }

      logger.debug(`built handler ${projectModuleLabel(resolvedPath, projectDir)}`);
      const js = result.outputFiles?.[0]?.text ?? "export {}";
      logger.debug(`transpiled size ${js.length} bytes`);
      dataImports?.assertRemoved(js);
      // A compiled binary loads the installed files of a package instead.
      if (workerRender && !compiledBinary) await assertRegistryPackages(js, userDeps);

      return await rewriteExternalImports(js, projectDir, dependencySource, userDeps, {
        dependencyRoot: options.dependencyRoot,
        frameworkLinkage: frameworkLinkage === "host" ? "defer" : frameworkLinkage,
      });
    },
    { "api.modulePath": options.modulePath, "api.projectDir": projectDir },
  );
}

const TRANSPILED_SOURCE_CACHE_MAX_ENTRIES = 512;
const TRANSPILED_SOURCE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/**
 * A build also reads what the snapshot fingerprint does not describe, such as
 * remote modules and installed packages. The lifetime bounds how long a build
 * can outlive a change there.
 */
const TRANSPILED_SOURCE_CACHE_TTL_MS = 5 * 60 * 1000;

/** How long a lasting build is kept. Its page is built at most once in this time. */
export const LASTING_BUILD_MS = 60 * 60 * 1000;

/** Holds the text, not the build's reader, which keeps every file of the build. */
interface BuiltStylesheet extends Omit<CSSImportReference, "read"> {
  readonly contents: string;
}

/** What a build made, and the stylesheets a page render module imports. */
interface BuiltModule {
  readonly source: string;
  readonly stylesheets: readonly BuiltStylesheet[];
  /** UTF-16 code units of the source and the stylesheets. */
  readonly length: number;
  /** A data module whose source cannot export a data function. */
  readonly noDataFunction: boolean;
  /** How long the build worked, in whole milliseconds. */
  readonly buildMs: number;
}

function createBuiltModuleCache(): LRUCache<string, BuiltModule> {
  return new LRUCache<string, BuiltModule>({
    maxEntries: TRANSPILED_SOURCE_CACHE_MAX_ENTRIES,
    maxSizeBytes: TRANSPILED_SOURCE_CACHE_MAX_BYTES,
    ttlMs: TRANSPILED_SOURCE_CACHE_TTL_MS,
    // The upper bound of what the strings hold in memory.
    estimateSizeOf: ({ length }) => length * 2,
  });
}

type BuiltModules = LRUCache<string, BuiltModule> | PageBuildStore<BuiltModule>;

const transpiledModuleSources = createBuiltModuleCache();
registerLRUCache("api-transpiled-module-source-cache", transpiledModuleSources);
/** Page render modules, which are large, take no room from routes and data modules. */
const transpiledPageSources = new PageBuildStore<BuiltModule>({
  maxEntries: TRANSPILED_SOURCE_CACHE_MAX_ENTRIES,
  maxSizeBytes: TRANSPILED_SOURCE_CACHE_MAX_BYTES,
  ttlMs: TRANSPILED_SOURCE_CACHE_TTL_MS,
  lastingMs: LASTING_BUILD_MS,
  projectOf: (key) => key.split(REUSE_KEY_SEPARATOR, 1)[0]!,
});
registerLRUCache("page-render-module-source-cache", transpiledPageSources);

const TRANSPILED_SOURCE_FAILURE_CACHE_MAX_ENTRIES = 256;
const TRANSPILED_SOURCE_FAILURE_CACHE_TTL_MS = 30 * 1000;

/**
 * Reuse project source rejections so a broken route does not repeat the same
 * build on every request. Pages always rebuild after a failure.
 */
const transpiledModuleSourceFailures = new LRUCache<string, { readonly error: Error }>({
  maxEntries: TRANSPILED_SOURCE_FAILURE_CACHE_MAX_ENTRIES,
  ttlMs: TRANSPILED_SOURCE_FAILURE_CACHE_TTL_MS,
});
registerLRUCache("api-transpiled-module-source-failure-cache", transpiledModuleSourceFailures);
/**
 * How the last build of a source ended that failed. It is built again on every visit, but a
 * visitor whose time runs out meanwhile gets this failure instead of a request to come back.
 */
const lastBuildFailures = new LRUCache<string, { readonly error: unknown }>({
  maxEntries: TRANSPILED_SOURCE_FAILURE_CACHE_MAX_ENTRIES,
  ttlMs: LASTING_BUILD_MS,
});
registerLRUCache("last-module-build-failure-cache", lastBuildFailures);

/** Checks of files that the pages of a release share. */
const sourceChecks = new SourceCheckStore({
  maxProjectBytes: 2 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
});

/** @internal */
export function __clearTranspiledModuleSourceCacheForTests(): void {
  sourceChecks.clear();
  transpiledModuleSources.clear();
  transpiledPageSources.clear();
  transpiledModuleSourceFailures.clear();
  lastBuildFailures.clear();
  transpiledModuleSourceBuilds.clear();
  keepableBuilds.clear();
}

const REUSE_KEY_SEPARATOR = "\u0000";

/** Length-framed, so no two part lists share an encoding. */
function frameKeyParts(parts: readonly string[]): string {
  let framed = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    framed += `${part.length}:${part}`;
  }
  return framed;
}

/**
 * The key a build may be reused under, or `undefined` when the adapter cannot
 * prove which source it built from.
 *
 * A handler for mutable source is created anew for every request, so without
 * this each request bundles its route again. The adapter's snapshot identity
 * names whose source this is and its fingerprint is a digest of that source's
 * content, so an unchanged pair means every project file the build reads is
 * unchanged. An adapter that offers either without the other, or neither, as
 * a local filesystem does, gets a fresh build every time. The module scope
 * discriminator keeps a build made under one project, environment or
 * environment overlay from serving another.
 */
async function transpiledModuleSourceKey(
  adapter: RuntimeAdapter,
  scope: readonly string[],
): Promise<string | undefined> {
  const fs = adapter.fs;
  if (
    typeof fs.getSourceSnapshotFingerprint !== "function" ||
    typeof fs.getSourceSnapshotIdentity !== "function"
  ) {
    return undefined;
  }
  const identity = await fs.getSourceSnapshotIdentity();
  const fingerprint = await fs.getSourceSnapshotFingerprint();
  if (typeof identity !== "string" || identity === "") return undefined;
  if (typeof fingerprint !== "string" || fingerprint === "") return undefined;
  const digest = await computeCodeHash({
    code: frameKeyParts(["transpiled-module-source:v1", ...scope]),
    css: frameKeyParts([identity, fingerprint]),
    sourceMap: await bundledModuleScopeDiscriminator(),
  });
  // The project stays readable outside the digest so an invalidation can
  // find a project's builds. `scope[0]` is the project key.
  return `${scope[0]}${REUSE_KEY_SEPARATOR}${digest}`;
}

type ModuleBuild = (
  analyze: SourceAnalyzer,
  signal: AbortSignal,
  takeTurn?: TakeTurn,
) => Promise<BuiltModule>;
/**
 * Runs a build in a place of its project, or refuses to start it. Its limit
 * counts from `startedAt`, when the request for the module began.
 */
type RunModuleBuild = (build: ModuleBuild, startedAt?: number) => Promise<BuiltModule>;

interface SharedBuild {
  /** Settles when the build does, even after the request that began it gave up. */
  readonly built: Promise<BuiltModule>;
  /** Whether the request that began it ran into a limit, so its analyses are refused. */
  limited: boolean;
  /** Whether the build failed, or never began. */
  failed: boolean;
}

/** Builds in progress, so concurrent requests for one module share a build. */
const transpiledModuleSourceBuilds = new Map<string, SharedBuild>();
/** Keys of builds in progress. An invalidation of their project removes them, so they are not kept. */
const keepableBuilds = new Set<{ readonly key: string }>();

/**
 * Drop a project's reusable builds. A build also reads things the snapshot
 * fingerprint does not describe, and a project invalidation is how a change
 * to one of those is announced.
 */
export function clearTranspiledModuleSourcesForProject(
  projectIdentities: readonly (string | undefined)[],
): void {
  const prefixes = projectIdentities.filter(Boolean).map((identity) =>
    `project:${identity}${REUSE_KEY_SEPARATOR}`
  );
  // Without a name it can be any project's.
  if (prefixes.length === 0) return keepableBuilds.clear();
  const isTheirs = (key: string) => prefixes.some((prefix) => key.startsWith(prefix));
  // Deleting the entry an iteration is on is safe for a Set and a Map.
  for (const build of keepableBuilds) {
    // A build outside of a named project can belong to any.
    if (isTheirs(build.key) || !build.key.startsWith("project:")) keepableBuilds.delete(build);
  }
  for (const builds of [transpiledModuleSources, transpiledPageSources]) {
    for (const key of [...builds.keys()].filter(isTheirs)) builds.delete(key);
  }
  for (const failures of [transpiledModuleSourceFailures, lastBuildFailures]) {
    for (const key of [...failures.keys()].filter(isTheirs)) failures.delete(key);
  }
  for (const key of transpiledModuleSourceBuilds.keys()) {
    if (isTheirs(key)) transpiledModuleSourceBuilds.delete(key);
  }
}

async function reuseTranspiledModuleSource(
  adapter: RuntimeAdapter,
  scope: readonly string[] | undefined,
  sources: BuiltModules,
  runBuild: RunModuleBuild,
  build: ModuleBuild,
  options: Pick<TranspiledModuleOptions, "finishedOnly" | "lasting" | "spare" | "onUnfinished"> =
    {},
): Promise<BuiltModule> {
  const { finishedOnly = false, lasting = false, spare = false, onUnfinished } = options;
  if (scope === undefined) {
    if (finishedOnly) throw new ModuleNotBuiltError(false);
    return await runBuild(build);
  }
  const startedAt = performance.now();
  const limiter = getProjectBuildLimiter();
  while (true) {
    const key = await currentTranspiledModuleSourceKey(adapter, scope, startedAt);
    const reused = key === undefined ? undefined : sources.get(key);
    if (reused !== undefined) return reused;
    if (finishedOnly) throw new ModuleNotBuiltError(key !== undefined);
    if (key === undefined) return await runBuild(build, startedAt);

    const failed = transpiledModuleSourceFailures.get(key);
    if (failed !== undefined) throw failed.error;
    onUnfinished?.(lastBuildFailures.get(key));

    const building = transpiledModuleSourceBuilds.get(key);
    if (!building) {
      return await startSharedBuild({
        key,
        adapter,
        scope,
        sources,
        runBuild,
        build,
        startedAt,
        lasting,
        spare,
        remembersFailure: onUnfinished !== undefined,
      });
    }
    try {
      return await limiter.waitFor(building.built, startedAt);
    } catch (error) {
      // The other request ran out of time or places. This one has time of its own.
      if (!(building.limited && building.failed)) throw error;
    }
  }
}

/**
 * Begin a build that others can wait for. The result is that of the request
 * that begins it, which its own limit can end before the build is done.
 */
async function startSharedBuild(options: {
  key: string;
  adapter: RuntimeAdapter;
  scope: readonly string[];
  sources: BuiltModules;
  runBuild: RunModuleBuild;
  build: ModuleBuild;
  startedAt: number;
  lasting: boolean;
  /** No visitor waits for it. */
  spare: boolean;
  remembersFailure: boolean;
}): Promise<BuiltModule> {
  const { key, adapter, scope, sources, runBuild, build, startedAt } = options;
  const keepable = { key };
  keepableBuilds.add(keepable);
  // The source may have moved on while the build read it. Keep the outcome
  // only if the snapshot it started from is still the current one and no
  // invalidation arrived meanwhile.
  const stillCurrent = async () =>
    await currentTranspiledModuleSourceKey(adapter, scope) === key &&
    keepableBuilds.has(keepable);
  const refusalsBefore = projectBuildLimitRefusalCount();
  const { promise: built, resolve, reject } = Promise.withResolvers<BuiltModule>();
  const entry: SharedBuild = { built, limited: false, failed: false };
  const forget = () => {
    if (transpiledModuleSourceBuilds.get(key) === entry) transpiledModuleSourceBuilds.delete(key);
  };
  const fail = (error: unknown) => {
    entry.failed = true;
    reject(error);
  };
  const keep = async () => {
    try {
      const result = await built;
      if (!await stillCurrent()) return;
      let tooLarge = exceedsWorkerLimit(result.source);
      if (!(sources instanceof PageBuildStore)) sources.set(key, result);
      else if (!sources.set(key, result, options) && !options.spare) tooLarge = true;
      // Such a build fails only after this, and may be made again for every visit.
      if (!tooLarge) lastBuildFailures.delete(key);
      else if (options.remembersFailure) {
        lastBuildFailures.set(key, { error: new TypeError("The built module is too large") });
      }
    } catch (error) {
      if (
        options.remembersFailure && began && await stillCurrent()
      ) lastBuildFailures.set(key, { error });
      // A build refused for lack of capacity says nothing about the source.
      // The bundler reports a refusal inside the build as an ordinary build
      // error, so any refusal while this build ran rules the failure out.
      // Neither does a build that could not read the source.
      if (
        sources !== transpiledPageSources && isProjectSourceRejection(error) &&
        !isUnreadableSourceError(error) &&
        projectBuildLimitRefusalCount() === refusalsBefore && await stillCurrent()
      ) {
        transpiledModuleSourceFailures.set(key, { error });
      }
    } finally {
      keepableBuilds.delete(keepable);
      forget();
    }
  };
  transpiledModuleSourceBuilds.set(key, entry);
  let began = false;
  const kept = keep();

  try {
    const result = await runBuild((analyze, signal, takeTurn) => {
      began = true;
      const work = build(analyze, signal, takeTurn);
      work.then(resolve, fail);
      return work;
    }, startedAt);
    // An invalidation right after this request must not find the build unkept.
    // Checking the source must not cost the request a finished build.
    await getProjectBuildLimiter().waitFor(kept, startedAt).catch(() => {});
    return result;
  } catch (error) {
    if (error instanceof ProjectBuildLimitError) entry.limited = true;
    if (!began) {
      forget();
      fail(error);
    }
    throw error;
  }
}

/** Build a page anew, and keep the build for later requests. */
async function buildAndKeepPage(
  adapter: RuntimeAdapter,
  scope: readonly string[],
  build: () => Promise<BuiltModule>,
): Promise<BuiltModule> {
  const key = await currentTranspiledModuleSourceKey(adapter, scope);
  if (key === undefined) return await build();
  const keepable = { key };
  keepableBuilds.add(keepable);
  try {
    const result = await build();
    if (
      await currentTranspiledModuleSourceKey(adapter, scope) === key &&
      keepableBuilds.has(keepable)
    ) {
      transpiledPageSources.set(key, result, { lasting: true, spare: true });
      if (!exceedsWorkerLimit(result.source)) lastBuildFailures.delete(key);
    }
    return result;
  } finally {
    keepableBuilds.delete(keepable);
  }
}

/** An adapter that fails to name its snapshot in time has not proven it: no reuse. */
async function currentTranspiledModuleSourceKey(
  adapter: RuntimeAdapter,
  scope: readonly string[],
  startedAt?: number,
): Promise<string | undefined> {
  try {
    return await getProjectBuildLimiter().waitFor(
      transpiledModuleSourceKey(adapter, scope),
      startedAt,
    );
  } catch (error) {
    logger.debug("Source snapshot could not be named; building without reuse", {
      reason: redactedErrorMessage(error),
    });
    return undefined;
  }
}

/**
 * What a build reads from a supplied config: the remote hosts it may fetch
 * from and the import mappings that take precedence over the project's own.
 * A supplied config is the caller's authority and need not come from the
 * source snapshot, so a build made under one must not serve a request that
 * carries another.
 */
function suppliedConfigKey(config: VeryfrontConfig | undefined): string {
  if (config === undefined) return "config:none";
  const remoteHosts = config.security?.remoteHosts;
  const hosts: string[] = [];
  if (Array.isArray(remoteHosts)) {
    for (let index = 0; index < remoteHosts.length; index += 1) {
      hosts.push(String(remoteHosts[index]));
    }
  }
  return frameKeyParts([
    Array.isArray(remoteHosts) ? "hosts" : "default-hosts",
    frameKeyParts(hosts),
    JSON.stringify(
      config.resolve?.importMap
        ? {
          ...config.resolve.importMap,
          imports: authoredImports(config.resolve.importMap.imports),
        }
        : null,
    ),
  ]);
}

function reusedBuildKind(
  options: {
    workerRender?: boolean;
    inertComponentImports?: boolean;
    renderStylesheets?: CSSImportReference[];
  },
): "page" | "component" | "data" | "route" {
  if (options.renderStylesheets) return "page";
  if (options.workerRender) return "component";
  return options.inertComponentImports ? "data" : "route";
}

/** The package map a build was given instead of the project's `package.json`. */
function suppliedDependenciesKey(
  dependencies: Readonly<Record<string, string>> | undefined,
): string {
  if (dependencies === undefined) return "dependencies:source";
  return frameKeyParts(
    Object.entries(dependencies).sort(([a], [b]) => a < b ? -1 : 1).flat(),
  );
}

type TranspiledModuleOptions =
  & Omit<Parameters<typeof buildTranspiledModuleSourceUncached>[0], "analyze">
  & { background?: boolean; finishedOnly?: boolean; lasting?: boolean }
  & {
    waits?: WaitTime;
    /** No visitor waits for the build. */
    spare?: boolean;
    onBuildTime?: (ms: number) => void;
    onUnfinished?: RenderModuleOptions["onUnfinished"];
  };

/** What tells one build from another, or `undefined` when that cannot be told. */
function reusedBuildScope(options: TranspiledModuleOptions, isPage: boolean): string[] | undefined {
  const contentKey = contentInputsKey(options.renderContent);
  // Resolved decorator options come from outside the source snapshot, so the
  // reuse key does not describe them.
  if (options.resolvedDecoratorOptions !== undefined || contentKey === undefined) return undefined;
  return [
    buildProjectKey(options.projectDir),
    pathHelper.resolve(options.projectDir),
    pathHelper.resolve(options.modulePath),
    options.dependencyRoot === undefined
      ? "project-dependencies"
      : `dependency-root:${pathHelper.resolve(options.dependencyRoot)}`,
    options.frameworkLinkage,
    reusedBuildKind(options),
    options.allowHostTypeScriptConfigReads ? "host-config" : "snapshot-config",
    suppliedConfigKey(options.config),
    options.workerRender && options.renderClientBoundaries && isRSCEnabled(options.config)
      ? "rsc-boundaries"
      : "plain-render",
    options.renderNodePositions === true ? "node-positions" : "no-positions",
    suppliedDependenciesKey(options.renderDependencies),
    options.renderReactVersion ?? "built-in-react",
    options.acceptVariableKeys === true ? "variable-keys" : "checked-keys",
    frameKeyParts((options.renderLayoutPaths ?? []).map((path) => pathHelper.resolve(path))),
    options.renderAppPath === undefined ? "no-app" : pathHelper.resolve(options.renderAppPath),
    contentKey,
    // A request must not get the failure of a build that reads less.
    ...(options.background && !isPage ? ["background"] : []),
  ];
}

/**
 * Build a module, or reuse the build of the same module from the same source.
 * Only a build runs through `runBuild`, so requests that wait for the build of
 * another one take none of the project's places.
 */
async function buildTranspiledModuleSource(
  options: TranspiledModuleOptions,
  runBuild: RunModuleBuild,
): Promise<string> {
  const isPage = options.renderStylesheets !== undefined;
  // A caller that asks for the sources gets them only from a build. A page
  // checked in the background is built once.
  const reusable = options.expectedSource === undefined && options.renderSources === undefined &&
    !(isPage && options.background);
  const scope = reusable || isPage && options.lasting
    ? reusedBuildScope(options, isPage)
    : undefined;
  const build: ModuleBuild = async (analyze, signal, takeTurn) => {
    const readClock = startWorkClock(options.waits);
    return await buildFromSnapshot(
      await createProjectSourceSnapshot(options.projectDir, options.adapter, {
        maxFileBytes: options.background ? MAX_WORKER_MODULE_SOURCE_BYTES : undefined,
        signal,
      }),
      async (sourceSnapshot) => {
        const stylesheets: CSSImportReference[] = [];
        let noDataFunction = false;
        const onNoDataFunction = () => {
          noDataFunction = true;
        };
        const source = await buildTranspiledModuleSourceUncached(
          { ...options, analyze, takeTurn, renderStylesheets: stylesheets, onNoDataFunction },
          sourceSnapshot,
        );
        // A build can go on without a file, but then it may differ from a request's.
        if (sourceSnapshot.hasRefusedLongFile()) {
          throw new RangeError("A source file is too long to read in the background");
        }
        const built: BuiltStylesheet[] = [];
        for (const { readPath, moduleKey, read } of isPage ? stylesheets : []) {
          built.push({ readPath, moduleKey, contents: await read!() });
        }
        const length = built.reduce((sum, { contents }) => sum + contents.length, source.length);
        return { source, stylesheets: built, length, noDataFunction, buildMs: readClock() };
      },
    );
  };
  const store = isPage ? transpiledPageSources : transpiledModuleSources;
  const { source, stylesheets, noDataFunction, buildMs } = reusable || !scope
    ? await reuseTranspiledModuleSource(
      options.adapter,
      scope,
      store,
      runBuild,
      build,
      options,
    )
    : await buildAndKeepPage(options.adapter, scope, () => runBuild(build));
  for (const { contents, ...stylesheet } of stylesheets) {
    options.renderStylesheets?.push({ ...stylesheet, read: () => Promise.resolve(contents) });
  }
  if (noDataFunction) options.onNoDataFunction?.();
  options.onBuildTime?.(buildMs);
  return source;
}

/** Tells a build that could not read the project's source from one its source fails. */
async function buildFromSnapshot(
  sourceSnapshot: ProjectSourceSnapshot,
  build: (sourceSnapshot: ProjectSourceSnapshot) => Promise<BuiltModule>,
): Promise<BuiltModule> {
  try {
    return await build(sourceSnapshot);
  } catch (error) {
    throw sourceSnapshot.hasFailedRead() ? markUnreadableSource(error) : error;
  } finally {
    sourceSnapshot.stopReadingAhead();
  }
}

/**
 * Points an import at the file it names, so the module is known under its own
 * path: a folder's index file resolves its imports from that folder. A path
 * that names no readable file stays as it is, and loading it reports why.
 */
async function importedFile<T extends { path: string }>(
  sourceSnapshot: ProjectSourceSnapshot,
  imported: T,
): Promise<T> {
  try {
    return { ...imported, path: await sourceSnapshot.locate(imported.path) ?? imported.path };
  } catch {
    /* expected: loading this path fails with the same error */
    return imported;
  }
}

const MODULE_ENDINGS = new Set([...FILE_EXTENSIONS, ".json", ".md", ".mdx"]);

/**
 * The paths a module's relative and `@/` imports name. The bundler resolves a
 * module's imports one after another, and each one reads the file it names, so
 * a hosted project's files are read ahead together. Stylesheets and assets are
 * left out.
 */
function importedProjectFiles(
  scan: ValidatedModuleScan,
  filePath: string,
  projectDir: string,
): string[] {
  const root = pathHelper.resolve(projectDir);
  const folder = pathHelper.dirname(filePath);
  const paths: string[] = [];
  for (const specifier of scan.specifiers) {
    const isAlias = specifier.startsWith("@/");
    if (!isAlias && !specifier.startsWith("./") && !specifier.startsWith("../")) continue;
    const modulePath = modulePathOfSpecifier(isAlias ? specifier.slice(2) : specifier);
    const path = pathHelper.resolve(isAlias ? root : folder, modulePath);
    const ending = pathHelper.extname(path);
    if (ending !== "" && !MODULE_ENDINGS.has(ending)) continue;
    if (isWithinDirectory(root, path)) paths.push(path);
  }
  return paths;
}

async function readFileWithExtensions(
  sourceSnapshot: ProjectSourceSnapshot,
  basePath: string,
  extensions: string[],
  projectDir?: string,
): Promise<{ filePath: string; contents: string }> {
  const resolvedProjectDir = projectDir ? pathHelper.resolve(projectDir) : undefined;

  if (!resolvedProjectDir || isWithinDirectory(resolvedProjectDir, pathHelper.resolve(basePath))) {
    const located = await sourceSnapshot.locate(basePath);
    if (located !== null) {
      return { filePath: located, contents: await sourceSnapshot.readTextFile(located) };
    }
  }

  for (const ext of extensions) {
    const filePath = ext ? basePath + ext : basePath;

    if (resolvedProjectDir) {
      const resolved = pathHelper.resolve(filePath);
      if (!isWithinDirectory(resolvedProjectDir, resolved)) {
        throw toError(
          createError({
            type: "api",
            message: `[API] file path escapes project directory: ${filePath}`,
          }),
        );
      }
    }

    try {
      const contents = await sourceSnapshot.readTextFile(filePath);
      return { filePath, contents };
    } catch (error) {
      if (error instanceof ProjectBoundaryViolationError) throw error;
      if (error instanceof ContentCompileError) throw error;
      /* expected: trying next file extension candidate */
    }
  }

  throw toError(
    createError({
      type: "file",
      message: `File not found: ${
        projectDir ? projectModuleLabel(basePath, projectDir) : basePath
      }`,
    }),
  );
}

export function getUserDependencies(
  allDeps: ReadonlyMap<string, string>,
): Map<string, string> {
  const frameworkPackages = new Set(["veryfront", "react", "react-dom", "path"]);

  const frameworkPrefixes = ["@opentelemetry/", "node:", "veryfront/"];
  const userDeps = new Map<string, string>();
  for (const [name, version] of allDeps) {
    if (frameworkPackages.has(name)) continue;
    if (frameworkPrefixes.some((prefix) => name.startsWith(prefix))) continue;
    userDeps.set(name, version);
  }
  return userDeps;
}

/**
 * Bundled route modules, keyed by owner and generated source.
 *
 * The bundling path builds its module from generated source and imports it from
 * a throwaway temp file, so an unchanged route produced a brand new module on
 * every request: module-level state (clients, caches, pools) reset between
 * requests, while the same code under `veryfront serve` kept it. Caching on the
 * generated source keeps an unchanged route on the module it already has, and
 * changed source hashes differently and rebuilds.
 *
 * The key carries the project and route path as well as the code, so two
 * projects that happen to bundle byte-identical output never share a module,
 * and with it module state. Hosted projects can share one virtual project dir,
 * so the owner also carries the request's scope discriminator: the registry
 * scope (project, mode, version) and a digest of the active project-env
 * overlay. A module whose top-level init ran under one tenant's or
 * environment's env overlay is never reused under another.
 */
interface BundledModuleRecord {
  readonly loading: Promise<APIRoute>;
}

const bundledModules = new IntrinsicMap<string, BundledModuleRecord>();

/**
 * Identity of the scope a bundled module may be reused within.
 *
 * In proxy mode every hosted project resolves to the host runtime's shared
 * project dir, and per-request env isolation (`runWithProjectEnv`) hands each
 * scope its own env overlay, so `projectDir`/`modulePath`/code alone would let
 * a module initialized under one project's or environment's overlay serve a
 * later request in a different scope — leaking module-level clients, secrets,
 * and mutable state across tenants. Fold the ambient registry scope (project,
 * mode, version) and a digest of the active env overlay into the owner so
 * reuse stays within one scope. Local single-tenant loads carry neither and
 * keep their current key.
 */
export async function bundledModuleScopeDiscriminator(): Promise<string> {
  const scopeId = tryGetRegistryScopeId() ?? "";
  const environmentName = trustedRequestContextAccessor()?.environmentName ?? "";
  const envSnapshot = getProjectEnvSnapshot();
  let serializedEnv = "";
  if (envSnapshot) {
    // Project code executes in this realm and can replace ordinary Object and
    // Array methods. The snapshot is a frozen, null-prototype record whose own
    // keys were inserted in deterministic order, so captured own-key traversal
    // plus length framing gives a canonical encoding without crossing a
    // mutable prototype.
    const keys = IntrinsicReflectOwnKeys(envSnapshot);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (typeof key !== "string") continue;
      const value = envSnapshot[key]!;
      serializedEnv += `${key.length}:${key}${value.length}:${value}`;
    }
  }

  // Raw UTF-16 framing keeps lone surrogates distinct from U+FFFD. TextEncoder
  // normalizes both to the same UTF-8 replacement bytes.
  return await computeCodeHash({
    code: scopeId,
    css: environmentName,
    sourceMap: serializedEnv,
  });
}

async function bundledModuleKey(owner: string, code: string): Promise<string> {
  return await computeCodeHash({ code: owner, css: code });
}

export async function loadModuleFromCode(
  code: string,
  fs: FileSystem,
  owner: string,
): Promise<APIRoute> {
  const key = await bundledModuleKey(owner, code);
  const cached = IntrinsicReflectApply(MapPrototypeGet, bundledModules, [key]) as
    | BundledModuleRecord
    | undefined;
  if (cached) return await cached.loading;

  const loading = importModuleFromCode(code, fs);
  const record = { loading } satisfies BundledModuleRecord;
  IntrinsicReflectApply(MapPrototypeSet, bundledModules, [key, record]);

  // Deno retains every imported ESM record for the life of the process. Keep
  // one matching lookup entry too: evicting only this map caused a later visit
  // to import the same scope under a fresh temp URL, retaining a duplicate ESM
  // record and resetting its module state each time.
  try {
    return await loading;
  } catch (error) {
    if (IntrinsicReflectApply(MapPrototypeGet, bundledModules, [key]) === record) {
      IntrinsicReflectApply(MapPrototypeDelete, bundledModules, [key]);
    }
    throw error;
  }
}

async function importModuleFromCode(
  code: string,
  fs: FileSystem,
): Promise<APIRoute> {
  const tempDir = await fs.makeTempDir({ prefix: "vf-api-" });
  const tempFile = pathHelper.join(tempDir, "handler.mjs");

  try {
    let transformedCode = code;
    if (isDeno && isCompiledBinary()) {
      const shims = new Map<string, string>();
      transformedCode = await rewriteCompiledBinaryVeryfrontImports(code, shims);
      await registerVfModules(shims.keys());
      for (const [specifier, file] of shims) {
        await fs.writeTextFile(pathHelper.join(tempDir, file), generateSubpathShim(specifier));
      }
    }

    await fs.writeTextFile(tempFile, transformedCode);
    return await withImportContextReset(
      `file://${tempFile}?v=${Date.now()}`,
      (address) => import(address),
    );
  } catch (e: unknown) {
    // The message, not the stack: its frames name host-absolute paths.
    logger.error(`dynamic import failed: ${redactedErrorMessage(e)}`);
    throw e;
  } finally {
    await fs.remove(tempDir, { recursive: true });
  }
}

function extractAPIRouteHandlers(module: unknown): APIRoute | null {
  if (!module || typeof module !== "object") return null;

  const mod = module as Record<string, unknown>;
  const handler: APIRoute = {};
  const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "default"] as const;
  let found = false;

  for (const method of methods) {
    const fn = mod[method];
    if (typeof fn === "function") {
      handler[method] = fn as APIRoute[typeof method];
      found = true;
    }
  }

  if (!found) return null;
  if (Object.hasOwn(mod, "maxBodySize")) {
    const size = mod.maxBodySize;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw new TypeError("maxBodySize must be a non-negative safe integer");
    }
    handler.maxBodySize = size;
  }
  return handler;
}

/**
 * Register veryfront modules on globalThis so per-subpath shims can delegate.
 * Imports are from embedded source (works in compiled binaries).
 */
async function registerVfModules(specifiers: Iterable<string>): Promise<void> {
  const globals = globalThis as typeof globalThis & {
    __vfModules?: Record<string, Record<string, unknown>>;
  };
  globals.__vfModules ??= {};
  const modules = globals.__vfModules;

  // __VERYFRONT_MODULES__ is populated by the discovery transpiler via hash
  // imports (#veryfront/...) which resolve correctly in compiled binaries.
  // Check it first before attempting bare specifier dynamic imports.
  const discoveryModules = (globalThis as Record<string, unknown>).__VERYFRONT_MODULES__ as
    | Record<string, Record<string, unknown>>
    | undefined;

  for (const specifier of specifiers) {
    if (modules[specifier]) continue;

    const fromDiscovery = discoveryModules?.[specifier];
    if (fromDiscovery) {
      modules[specifier] = fromDiscovery;
      logger.debug(`[API] Registered module ${specifier} from discovery globals`);
      continue;
    }

    try {
      const module = await withImportContextReset(specifier, (address) => import(address));
      modules[specifier] = module as Record<string, unknown>;
      logger.debug(`[API] Registered module ${specifier} on globalThis`);
    } catch (e) {
      logger.warn(`[API] Failed to register ${specifier}: ${e}`);
    }
  }
}

/**
 * Generate an ESM shim for a specific veryfront subpath.
 * Named exports are discovered from the registered module.
 */
function generateSubpathShim(specifier: string): string {
  const modules = (globalThis as Record<string, unknown>).__vfModules as
    | Record<string, Record<string, unknown>>
    | undefined;
  const mod = modules?.[specifier];

  if (!mod) {
    return `throw new Error(${
      JSON.stringify(specifier + " runtime not registered in compiled binary context")
    });`;
  }

  const exportNames = Object.keys(mod).filter((k) => k !== "default" && k !== "__esModule");
  const lines: string[] = [
    `const _mod = globalThis.__vfModules[${JSON.stringify(specifier)}];`,
  ];

  for (const name of exportNames) {
    // Use bracket notation to handle reserved words or special names
    lines.push(`export const ${name} = _mod["${name}"];`);
  }

  if ("default" in mod) {
    lines.push(`export default _mod["default"];`);
  }

  return lines.join("\n");
}
