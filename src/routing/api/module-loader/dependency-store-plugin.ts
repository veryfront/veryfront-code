/**
 * Links npm dependencies of a worker build from the shared dependency store.
 *
 * A project worker imports its module from source the host prepared and can
 * load nothing else, so a dependency has to be part of that source. This
 * plugin claims the imports no file in the project can satisfy and inlines the
 * stored module for each:
 *
 *   - `name@version` and `name@version/subpath`
 *   - `npm:name`, with or without a version
 *   - a bare name with no package in the project's `node_modules`, at the
 *     version `package.json` declares if it declares one
 *   - an `https://esm.sh/` package URL, when the project allows that host
 *
 * A package installed in `node_modules` keeps resolving from there.
 *
 * Stored modules are third-party code and are not passed through the static
 * capability analysis; the project's own source still is, by the plugins that
 * load it. A stored module imports React by name, and those imports resolve
 * here as well, so one bundle links one React.
 *
 * @module routing/api/module-loader/dependency-store-plugin
 */
import {
  createApiImportRejection,
  isApiImportRejection,
  markApiImportRejection,
  remoteFetchMessage,
} from "#veryfront/errors/api-import-rejection.ts";
import { HOST_STORED_DEPENDENCY_ERROR } from "#veryfront/errors/error-registry/dependency-store.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import type { OnResolveArgs, Plugin } from "veryfront/extensions/bundler";
import * as pathHelper from "#veryfront/compat/path";
import { resolveBareSpecifier } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import { parseImports } from "#veryfront/transforms/esm/lexer.ts";
import { parseEsmShUrl } from "#veryfront/transforms/shared/esm-sh-specifier.ts";
import { NODE_BUILTINS } from "#veryfront/transforms/import-rewriter/route-adapter.ts";
import type {
  DependencyEntry,
  DependencyRequest,
  DependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";
import { isAllowedRemoteHost, restrictedRuntimeModuleReason } from "./http-validator.ts";
import { getLockfileEntryForBuild, type LockfileManager } from "#veryfront/utils";
import { wrapWithCurrentContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  packageExportCondition,
  resolveContainedPackagePath,
  resolvePackageExportPath,
} from "#veryfront/transforms/import-rewriter/package-resolution.ts";
import { versionAdmission } from "#veryfront/platform/compat/semver.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { isExactVersion } from "#veryfront/transforms/dependency-store/store.ts";
import {
  type BuildBudgetOptions,
  createBuildBudget,
} from "#veryfront/transforms/dependency-store/build-budget.ts";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";
import {
  type ProjectSourceSnapshot,
  rethrowProjectBoundaryViolation,
} from "./project-source-snapshot.ts";

/** The namespace of a module linked from the dependency store. */
export const DEPENDENCY_NAMESPACE = "vf-dependency-store";

/** Create the named refusal and classify it as a caller-facing build error. */
export function hostStoredDependencyError(message?: string): VeryfrontError {
  return markApiImportRejection(HOST_STORED_DEPENDENCY_ERROR.create({ message }));
}

export function isHostStoredDependencyError(error: unknown): error is VeryfrontError {
  return error instanceof VeryfrontError && error.slug === HOST_STORED_DEPENDENCY_ERROR.slug;
}

const HTTP_URL_NAMESPACE = "http-url";
const ESM_SH_URL = /^https?:\/\/esm\.sh\//i;
/**
 * The bundler writes a stored module's exports as one list after its code.
 * Comments it keeps, such as licenses, can follow that list.
 */
const EXPORT_LIST = /export\s*\{([^}]*)\}/g;

function hasDefaultExport(code: string): boolean {
  let names = "";
  for (const match of code.matchAll(EXPORT_LIST)) names = match[1] ?? "";
  return /(?:^|[\s,])(?:as\s+)?default\s*(?:,|$)/.test(names);
}

/** Marks this plugin's own question to the rest of the build. */
const RESOLVING_IN_PROJECT = Object.freeze({ dependencyStore: "resolving-in-project" });
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i;
/** A declared version the registry can resolve: not a path, URL or workspace link. */
const REGISTRY_VERSION = /^[0-9A-Za-z^~<>=*.|\s-]+$/;

/** Whether the registry can resolve a declared version. */
export function isRegistryVersion(declared: string): boolean {
  return REGISTRY_VERSION.test(declared);
}
const EMPTY_IMPORT_MAP = { imports: {} };
const BUILTIN_MODULES: ReadonlySet<string> = new Set(NODE_BUILTINS);

/** Packages the framework links itself; they never come from the store. */
function isFrameworkLinked(name: string, linkZod: boolean): boolean {
  return name === "veryfront" || (!linkZod && name === "zod") ||
    name.startsWith("@opentelemetry/") ||
    BUILTIN_MODULES.has(name);
}

/** Packages the framework links for a project, which a stored module must share with it. */
const FRAMEWORK_LINKED = ["veryfront", "zod"] as const;

/**
 * The query of a store request, with the packages the linking build provides
 * left out of the stored module: the framework's, and the ones the project
 * declares. A stored module imports those by name, so the project and every
 * stored module that uses one share a single copy of it.
 */
function queryWithLinkedPackages(
  query: string,
  name: string,
  declared: ReadonlyMap<string, string>,
): string {
  const params = new URLSearchParams(query);
  const external = new Set((params.get("external") ?? "").split(",").filter(Boolean));
  for (const linked of FRAMEWORK_LINKED) external.add(linked);
  for (const dependency of declared.keys()) {
    if (NPM_PACKAGE_NAME.test(dependency)) external.add(dependency);
  }
  // A package is not external to itself.
  external.delete(name);
  params.set("external", Array.from(external).sort(byCodeUnit).join(","));
  params.sort();
  return params.toString();
}

function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function canonicalQuery(search: string): string {
  const params = new URLSearchParams(search);
  params.delete("bundle");
  params.sort();
  return params.toString();
}

/** Whether the project's own `node_modules` holds a package. */
export function isPackageInstalled(
  sourceSnapshot: Pick<ProjectSourceSnapshot, "readTextFile">,
  projectDir: string,
  name: string,
): Promise<boolean> {
  return sourceSnapshot
    .readTextFile(pathHelper.join(projectDir, "node_modules", name, "package.json"))
    .then(() => true, (error: unknown) => {
      rethrowProjectBoundaryViolation(error);
      return false;
    });
}

/**
 * The package decides its target, not how it is imported, so every import of
 * a package links the same copy.
 */
export interface RenderTargets {
  /** For a package that imports React: the build for rendering on a server. */
  react: string;
  /** For any other package. */
  other: string;
}

const REACT_IMPORT = /^react(?:-dom)?(?:\/|$)/;

/**
 * The one spelling of a render build's query for a target. A page's module can
 * import `zod` only when the project declares it, so without that a package
 * that depends on it keeps its own copy.
 */
function renderQuery(query: string, target: string, declaresZod: boolean): string {
  const params = new URLSearchParams(query);
  const external = new Set((params.get("external") ?? "").split(",").filter(Boolean));
  if (!declaresZod) external.delete("zod");
  // The registry source always leaves these out, whether or not a URL says so.
  external.add("react").add("react-dom");
  params.set("external", Array.from(external).sort(byCodeUnit).join(","));
  // So a version of either chosen for the package makes no difference.
  const deps = (params.get("deps") ?? "").split(",")
    .filter((dep) => dep && !/^react(?:-dom)?(?:@|$)/.test(dep));
  if (deps.length > 0) params.set("deps", deps.join(","));
  else params.delete("deps");
  params.set("target", target);
  params.sort();
  return params.toString();
}

export interface DependencyStorePluginOptions {
  store: DependencyStore;
  projectDir: string;
  sourceSnapshot: ProjectSourceSnapshot;
  /** Namespace that loads installed package files through their own boundary. */
  installedNamespace?: string;
  /** Every dependency `package.json` declares, with its declared version. */
  declaredDependencies: ReadonlyMap<string, string>;
  allowedHosts: string[];
  /** The project's import lockfile, whose pinned versions the store honours. */
  lockfile?: LockfileManager;
  /** Limit store linking to these packages, preserving installed project copies. */
  packages?: ReadonlySet<string>;
  /** Refuse explicit versioned store imports in a host API build. */
  hostExecution?: boolean;
  /** Bundle the project's zod instead of relying on host framework linkage. */
  linkZod?: boolean;
  /** What this build may take from the store. */
  budget?: BuildBudgetOptions;
  /** The registry build targets of a render build, over a URL's own. */
  renderTargets?: RenderTargets;
  /** Decides where each package comes from; the store without one. */
  selectSource?: PackageSourceSelector;
}

/**
 * Where a package comes from: the store, the remote import plugin (for a URL
 * only), or the named import. Throws to refuse the package.
 */
export type PackageSourceSelector = (
  request: DependencyRequest,
  from: { url: boolean; store: Pick<DependencyStore, "acceptsVersion"> },
) => "store" | "remote" | { readonly specifier: string };

/**
 * A build's output is limited to one chunk, so stored modules of several
 * times that can never link; the count keeps one build from filling the store.
 */
const DEFAULT_BUDGET: BuildBudgetOptions = {
  maxDependencies: 128,
  maxBytes: 4 * MAX_BUNDLE_CHUNK_SIZE_BYTES,
};

export function createDependencyStorePlugin(options: DependencyStorePluginOptions): Plugin {
  const { store, projectDir, sourceSnapshot, declaredDependencies, allowedHosts, lockfile } =
    options;
  const entries = new Map<string, DependencyEntry>();
  const budget = createBuildBudget(options.budget ?? DEFAULT_BUDGET);
  const selectSource = options.selectSource ?? (() => "store" as const);

  /** The stored build to link: for a render, the one for the package's target. */
  async function loadBuild(request: DependencyRequest): Promise<DependencyEntry> {
    if (!options.renderTargets) return await store.load(request);
    const { react, other } = options.renderTargets;
    const queryFor = (target: string) =>
      renderQuery(request.query, target, declaredDependencies.has("zod"));
    const entry = await store.load({ ...request, query: queryFor(other) });
    const imports = await parseImports(entry.code);
    return imports.some(({ n }) => n !== undefined && REACT_IMPORT.test(n))
      ? await store.load({ ...request, query: queryFor(react) })
      : entry;
  }

  /** Load within this build's budget. */
  async function load(request: DependencyRequest): Promise<DependencyEntry> {
    const id = [request.name, request.version ?? "", request.subpath, request.query].join("\0");
    const { entry } = await budget.load(id, async () => {
      const loaded = await loadBuild(request);
      return { key: loaded.sha256, bytes: loaded.bytes, entry: loaded };
    });
    return entry;
  }
  const installed = new Map<string, Promise<boolean>>();
  /** Remote URLs this plugin answered from the store. */
  const storedUrls = new Set<string>();

  // The bundler runs these callbacks outside the request that started the
  // build. Project reads need that request's context to reach the project.
  const readInstalled = wrapWithCurrentContext((name: string) =>
    isPackageInstalled(sourceSnapshot, projectDir, name)
  );
  const readLocked = wrapWithCurrentContext((url: string) =>
    lockfile ? getLockfileEntryForBuild(lockfile, url) : Promise.resolve(null)
  );

  function isInstalled(name: string): Promise<boolean> {
    let present = installed.get(name);
    if (!present) {
      present = readInstalled(name);
      installed.set(name, present);
    }
    return present;
  }

  const readInstalledModule = wrapWithCurrentContext(
    async (name: string, args: OnResolveArgs) => {
      const { path: specifier, kind } = args;
      const directory = pathHelper.join(projectDir, "node_modules", name);
      const manifest = JSON.parse(
        await sourceSnapshot.readTextFile(
          pathHelper.join(directory, "package.json"),
        ),
      );
      const subpath = specifier.slice(name.length);
      let entry: unknown;
      if (manifest.exports) {
        entry = resolvePackageExportPath(
          manifest.exports,
          subpath ? `.${subpath}` : ".",
          packageExportCondition(kind),
        );
      } else {
        entry = subpath ? `.${subpath}` : manifest.module ?? manifest.main ?? "./index.js";
      }
      const resolved = typeof entry === "string"
        ? resolveContainedPackagePath(directory, entry)
        : null;
      if (!resolved) throw new Error(`Cannot resolve installed ${specifier}`);
      // Export targets are exact. Legacy main entries and subpaths need file
      // resolution here because esbuild takes a plugin's file path literally.
      if (manifest.exports) return resolved;
      const located = await sourceSnapshot.locate(resolved);
      if (!located || !resolveContainedPackagePath(directory, located)) {
        throw new Error(`Cannot resolve installed ${specifier}`);
      }
      return located;
    },
  );

  /** React and its renderer must select the same version. */
  let selectedReactVersion: Promise<string> | undefined;
  async function resolveReactVersion(): Promise<string> {
    const declarations = [declaredDependencies.get("react"), declaredDependencies.get("react-dom")]
      .filter((value): value is string => value !== undefined);
    const exact = declarations.find(isExactVersion);
    const candidate = exact ?? REACT_DEFAULT_VERSION;
    if (declarations.every((range) => versionAdmission(candidate, range) === true)) {
      return candidate;
    }
    const requested = declarations[0] ?? REACT_DEFAULT_VERSION;
    if (!exact && store.acceptsVersion(requested)) {
      const entry = await load({
        name: "react",
        version: requested,
        subpath: "",
        query: queryWithLinkedPackages("", "react", declaredDependencies),
      });
      if (declarations.every((range) => versionAdmission(entry.version, range) !== false)) {
        return entry.version;
      }
    }
    throw new Error("React and React DOM need compatible exact versions in package.json");
  }

  function reactVersion(): Promise<string> {
    selectedReactVersion ??= resolveReactVersion();
    return selectedReactVersion;
  }

  /**
   * The store request for a bare or `npm:` specifier, or null to leave it
   * alone. `resolvesInProject` says whether the import already resolves from
   * where it is written, and is asked only for a name with no version: that
   * can be a nested package or a path alias, which belong to the project.
   */
  async function requestForSpecifier(
    specifier: string,
    resolvesInProject: () => Promise<"resolved" | "external" | "unresolved">,
  ): Promise<DependencyRequest | null> {
    const bare = specifier.startsWith("npm:") ? specifier.slice("npm:".length) : specifier;
    if (bare.startsWith(".") || bare.startsWith("/") || bare.startsWith("#")) return null;
    if (URL_SCHEME.test(bare)) return null;
    // The render path's resolver, so both builders read a specifier the same way.
    const parsed = parseEsmShUrl(resolveBareSpecifier(bare, EMPTY_IMPORT_MAP));
    if (parsed === null || !NPM_PACKAGE_NAME.test(parsed.packageName)) return null;
    const name = parsed.packageName;
    if (options.hostExecution && !options.packages?.has(name) && bare.startsWith(`${name}@`)) {
      throw hostStoredDependencyError();
    }
    if (isFrameworkLinked(name, options.linkZod === true)) return null;
    if (options.packages && !options.packages.has(name)) return null;
    if (options.packages && await isInstalled(name)) return null;

    const inlineVersion = bare.startsWith(`${name}@`);
    if (
      !inlineVersion && !specifier.startsWith("npm:") && !options.packages &&
      !(REACT_IMPORT.test(name) && !(await isInstalled(name)))
    ) {
      const resolution = await resolvesInProject();
      if (resolution === "resolved") return null;
      // A declared package the build leaves external loads at run time, which
      // only works when the project installed it.
      if (resolution === "external" && await isInstalled(name)) return null;
    }

    const declared = declaredDependencies.get(name);
    if (name === "zod" && options.linkZod && !inlineVersion && declared === undefined) {
      throw new Error(
        'Declare "zod" in package.json dependencies to select the shared version for this import.',
      );
    }
    if (!inlineVersion && declared !== undefined && !isRegistryVersion(declared)) return null;
    // A bare React name receives a default from resolveBareSpecifier. The
    // project declaration takes precedence over that generated default.
    let version = declared ?? parsed.version ?? null;
    if (inlineVersion) {
      version = parsed.version;
    } else if (REACT_IMPORT.test(name)) {
      version = await reactVersion();
    }
    return {
      name,
      version,
      subpath: parsed.subpath,
      query: queryWithLinkedPackages("", name, declaredDependencies),
    };
  }

  /**
   * The store request for an esm.sh URL, or null to leave it to the remote
   * import plugin. A URL the project's lockfile pins links at the pinned
   * version; a lockfile entry that does not name this package is left alone.
   */
  async function requestForUrl(url: string): Promise<DependencyRequest | null> {
    const parsed = parseEsmShUrl(url);
    if (parsed === null || !NPM_PACKAGE_NAME.test(parsed.packageName)) return null;
    if (options.packages && !options.packages.has(parsed.packageName)) return null;
    // A host the project does not allow is rejected by the remote import plugin.
    if (!isAllowedRemoteHost(new URL(url), allowedHosts)) return null;
    let version = parsed.version;
    const locked = await readLocked(url);
    if (locked) {
      const pinned = parseEsmShUrl(locked.resolved);
      if (pinned?.packageName !== parsed.packageName || !isExactVersion(pinned.version)) {
        return null;
      }
      version = pinned.version;
    }
    return {
      name: parsed.packageName,
      version,
      subpath: parsed.subpath,
      query: queryWithLinkedPackages(
        canonicalQuery(parsed.search),
        parsed.packageName,
        declaredDependencies,
      ),
    };
  }

  async function link(request: DependencyRequest): Promise<{ path: string; namespace: string }> {
    const entry = await load(request);
    const path = `${entry.name}@${entry.version}${entry.subpath}${
      entry.query ? `?${entry.query}` : ""
    }`;
    entries.set(path, entry);
    return { path, namespace: DEPENDENCY_NAMESPACE };
  }

  function failure(error: unknown, specifier?: string) {
    const text = error instanceof Error ? error.message : String(error);
    // A package name leaves the choice of registry to the server.
    if (specifier && ESM_SH_URL.test(specifier) && remoteFetchMessage(error)) {
      return { errors: [{ text, detail: createApiImportRejection(text, error) }] };
    }
    return { errors: [{ text, detail: isApiImportRejection(error) ? error : undefined }] };
  }

  return {
    name: "vf-dependency-store",
    setup(build): void {
      build.onResolve({ filter: /.*/ }, async (args) => {
        try {
          const fromStore = args.namespace === DEPENDENCY_NAMESPACE ||
            (args.namespace === HTTP_URL_NAMESPACE && storedUrls.has(args.importer));
          if (args.pluginData === RESOLVING_IN_PROJECT) return undefined;
          if (fromStore && (args.path.startsWith("node:") || BUILTIN_MODULES.has(args.path))) {
            const builtin = args.path.startsWith("node:") ? args.path : `node:${args.path}`;
            const restricted = restrictedRuntimeModuleReason(builtin) ??
              restrictedRuntimeModuleReason(args.path);
            if (restricted) {
              return failure(createApiImportRejection(`A dependency is ${restricted}`));
            }
            return { path: args.path, external: true };
          }
          // Any other remote module's imports belong to the remote import plugin.
          if (args.namespace === HTTP_URL_NAMESPACE && !fromStore) return undefined;
          if (/^react(?:-dom)?(?:\/|$)/.test(args.path)) {
            const name = args.path.startsWith("react-dom") ? "react-dom" : "react";
            if (await isInstalled(name)) {
              return {
                path: await readInstalledModule(name, args),
                namespace: options.installedNamespace ?? "file",
              };
            }
          }
          const url = ESM_SH_URL.test(args.path);
          const request = url
            ? await requestForUrl(args.path)
            : await requestForSpecifier(args.path, async () => {
              // Without the question, fall back to what the project installed.
              if (!build.resolve) return "external";
              const resolved = await build.resolve(args.path, {
                importer: args.importer,
                namespace: args.namespace,
                resolveDir: args.resolveDir,
                kind: args.kind,
                pluginData: RESOLVING_IN_PROJECT,
              });
              if ((resolved.errors?.length ?? 0) > 0 || !resolved.path) return "unresolved";
              return resolved.external ? "external" : "resolved";
            });
          if (request === null) return undefined;
          const source = selectSource(request, { url, store });
          if (source === "remote") return undefined;
          if (source === "store") return await link(request);
          if (!build.resolve) throw new Error(`Cannot link ${request.name} in this build`);
          return await build.resolve(source.specifier, { resolveDir: projectDir, kind: args.kind });
        } catch (error) {
          return failure(error, args.path);
        }
      });

      // An import map can send a specifier straight to the remote namespace.
      // It answers with a re-export of the stored module, so a mapped import
      // and a direct import of the same package share one module instance.
      build.onLoad({ filter: ESM_SH_URL, namespace: HTTP_URL_NAMESPACE }, async (args) => {
        try {
          const request = await requestForUrl(args.path);
          if (request === null) return undefined;
          const source = selectSource(request, { url: true, store });
          if (source === "remote") return undefined;
          if (source !== "store") {
            return {
              contents: `module.exports = require(${JSON.stringify(source.specifier)});\n`,
              loader: "js",
              resolveDir: projectDir,
            };
          }
          const entry = await load(request);
          storedUrls.add(args.path);
          const target = JSON.stringify(args.path);
          const contents = hasDefaultExport(entry.code)
            ? `export * from ${target};\nexport { default } from ${target};\n`
            : `export * from ${target};\n`;
          return { contents, loader: "js", resolveDir: projectDir };
        } catch (error) {
          return failure(error, args.path);
        }
      });

      build.onLoad({ filter: /.*/, namespace: DEPENDENCY_NAMESPACE }, (args) => {
        const entry = entries.get(args.path);
        if (!entry) return failure(new Error(`Dependency ${args.path} was not resolved`));
        // Peers left in the module resolve from the project when it installs them.
        return { contents: entry.code, loader: "js", resolveDir: projectDir };
      });
    },
  };
}
