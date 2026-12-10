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
import type { Plugin } from "veryfront/extensions/bundler";
import * as pathHelper from "#veryfront/compat/path";
import { resolveBareSpecifier } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import { parseEsmShUrl } from "#veryfront/transforms/shared/esm-sh-specifier.ts";
import { NODE_BUILTINS } from "#veryfront/transforms/import-rewriter/route-adapter.ts";
import type {
  DependencyEntry,
  DependencyRequest,
  DependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";
import { isAllowedRemoteHost } from "./http-validator.ts";
import {
  type ProjectSourceSnapshot,
  rethrowProjectBoundaryViolation,
} from "./project-source-snapshot.ts";

const DEPENDENCY_NAMESPACE = "vf-dependency-store";
const HTTP_URL_NAMESPACE = "http-url";
const ESM_SH_URL = /^https?:\/\/esm\.sh\//i;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i;
/** A declared version the registry can resolve: not a path, URL or workspace link. */
const REGISTRY_VERSION = /^[0-9A-Za-z^~<>=*.|\s-]+$/;
const EMPTY_IMPORT_MAP = { imports: {} };
const BUILTIN_MODULES: ReadonlySet<string> = new Set(NODE_BUILTINS);

/** Packages the framework links itself; they never come from the store. */
function isFrameworkLinked(name: string): boolean {
  return name === "veryfront" || name === "zod" || name.startsWith("@opentelemetry/") ||
    BUILTIN_MODULES.has(name);
}

function canonicalQuery(search: string): string {
  const params = new URLSearchParams(search);
  params.delete("bundle");
  params.sort();
  return params.toString();
}

/** Whether the project's own `node_modules` holds a package. */
export function isPackageInstalled(
  sourceSnapshot: ProjectSourceSnapshot,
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

export interface DependencyStorePluginOptions {
  store: DependencyStore;
  projectDir: string;
  sourceSnapshot: ProjectSourceSnapshot;
  /** Every dependency `package.json` declares, with its declared version. */
  declaredDependencies: ReadonlyMap<string, string>;
  allowedHosts: string[];
}

export function createDependencyStorePlugin(options: DependencyStorePluginOptions): Plugin {
  const { store, projectDir, sourceSnapshot, declaredDependencies, allowedHosts } = options;
  const entries = new Map<string, DependencyEntry>();
  const installed = new Map<string, Promise<boolean>>();
  /** Remote URLs this plugin answered from the store. */
  const storedUrls = new Set<string>();

  function isInstalled(name: string): Promise<boolean> {
    let present = installed.get(name);
    if (!present) {
      present = isPackageInstalled(sourceSnapshot, projectDir, name);
      installed.set(name, present);
    }
    return present;
  }

  /** The store request for a bare or `npm:` specifier, or null to leave it alone. */
  async function requestForSpecifier(specifier: string): Promise<DependencyRequest | null> {
    const bare = specifier.startsWith("npm:") ? specifier.slice("npm:".length) : specifier;
    if (bare.startsWith(".") || bare.startsWith("/") || bare.startsWith("#")) return null;
    if (URL_SCHEME.test(bare)) return null;
    // The render path's resolver, so both builders read a specifier the same way.
    const parsed = parseEsmShUrl(resolveBareSpecifier(bare, EMPTY_IMPORT_MAP));
    if (parsed === null || !NPM_PACKAGE_NAME.test(parsed.packageName)) return null;
    const name = parsed.packageName;
    if (isFrameworkLinked(name)) return null;

    const inlineVersion = bare.startsWith(`${name}@`);
    if (!inlineVersion && !specifier.startsWith("npm:") && await isInstalled(name)) return null;

    const declared = declaredDependencies.get(name);
    if (!inlineVersion && declared !== undefined && !REGISTRY_VERSION.test(declared)) return null;
    return {
      name,
      // React has no inline version here, and resolves to the framework's.
      version: parsed.version ?? declared ?? null,
      subpath: parsed.subpath,
      query: "",
    };
  }

  function requestForUrl(url: string): DependencyRequest | null {
    const parsed = parseEsmShUrl(url);
    if (parsed === null || !NPM_PACKAGE_NAME.test(parsed.packageName)) return null;
    // A host the project does not allow is rejected by the remote import plugin.
    if (!isAllowedRemoteHost(new URL(url), allowedHosts)) return null;
    return {
      name: parsed.packageName,
      version: parsed.version,
      subpath: parsed.subpath,
      query: canonicalQuery(parsed.search),
    };
  }

  async function link(request: DependencyRequest): Promise<{ path: string; namespace: string }> {
    const entry = await store.load(request);
    const path = `${entry.name}@${entry.version}${entry.subpath}${
      entry.query ? `?${entry.query}` : ""
    }`;
    entries.set(path, entry);
    return { path, namespace: DEPENDENCY_NAMESPACE };
  }

  function failure(error: unknown): { errors: Array<{ text: string }> } {
    return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
  }

  return {
    name: "vf-dependency-store",
    setup(build): void {
      build.onResolve({ filter: /.*/ }, async (args) => {
        try {
          const fromStore = args.namespace === DEPENDENCY_NAMESPACE ||
            (args.namespace === HTTP_URL_NAMESPACE && storedUrls.has(args.importer));
          if (fromStore && (args.path.startsWith("node:") || BUILTIN_MODULES.has(args.path))) {
            return { path: args.path, external: true };
          }
          // Any other remote module's imports belong to the remote import plugin.
          if (args.namespace === HTTP_URL_NAMESPACE && !fromStore) return undefined;
          const request = ESM_SH_URL.test(args.path)
            ? requestForUrl(args.path)
            : await requestForSpecifier(args.path);
          return request === null ? undefined : await link(request);
        } catch (error) {
          return failure(error);
        }
      });

      // An import map can send a specifier straight to the remote namespace.
      build.onLoad({ filter: ESM_SH_URL, namespace: HTTP_URL_NAMESPACE }, async (args) => {
        try {
          const request = requestForUrl(args.path);
          if (request === null) return undefined;
          const entry = await store.load(request);
          storedUrls.add(args.path);
          return { contents: entry.code, loader: "js", resolveDir: projectDir };
        } catch (error) {
          return failure(error);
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
