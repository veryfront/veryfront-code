/**
 * Link a page or layout module to the project worker's renderer.
 *
 * A module rendered in its project worker must use the renderer's own React
 * instance: hooks dispatch through the instance that renders them, so a second
 * copy of React fails at the first hook. React imports therefore resolve to the
 * namespace the worker publishes before it evaluates the module.
 *
 * The framework's React components (`veryfront/head`, `veryfront/chat` and
 * the rest of `worker-render-framework-imports.ts`) are bundled from framework
 * source against that same React. A page and its layouts are one module, so
 * they share each component's contexts; the router and page contexts, which
 * the worker provides, are keyed by `Symbol.for`. npm packages the project
 * does not install link from the dependency store against that same React.
 * `react-dom` is the renderer's own as well. Any other framework import and
 * any other React version are refused at build time with a clear reason, so an
 * unsupported page fails closed on the host before the worker is asked to run
 * it.
 *
 * @module routing/api/module-loader/worker-render-plugin
 */

import { getTrustedProjectEnvSnapshot } from "#veryfront/platform/compat/process/env.ts";
import type { OnLoadArgs, OnResolveArgs, Plugin } from "veryfront/extensions/bundler";
import * as pathHelper from "#veryfront/compat/path";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import type { CSSImportReference } from "#veryfront/modules/react-loader/css-import-collector.ts";
import {
  parseConfiguredExternalEsmShUrl,
  parseEsmShUrl,
} from "#veryfront/transforms/shared/esm-sh-specifier.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { parseImports } from "#veryfront/transforms/esm/lexer.ts";
import { versionAdmission } from "#veryfront/platform/compat/semver.ts";
import { scopedCssModuleProxyExpression } from "#veryfront/transforms/pipeline/stages/ssr-css-strip.ts";
import { resolveCssModuleKey } from "#veryfront/transforms/css-modules/naming.ts";
import {
  isPackageInstalled,
  isRegistryVersion,
  type PackageSourceSelector,
} from "./dependency-store-plugin.ts";
import {
  type ProjectSourceSnapshot,
  rethrowProjectBoundaryViolation,
} from "./project-source-snapshot.ts";
import { UNSUPPORTED_RENDER_PREFIX } from "./isolated-page-entry.ts";
import { wrapWithCurrentContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { createApiImportRejection } from "#veryfront/errors/api-import-rejection.ts";
import {
  isUnexportedFrameworkImport,
  unexportedFrameworkImportMessage,
} from "#veryfront/transforms/shared/unexported-framework-import.ts";
import { resolveFrameworkSourcePath } from "#veryfront/platform/compat/framework-source-resolver.ts";
import {
  environmentExportOf,
  FRAMEWORK_CONFIG_KEY,
  FRAMEWORK_CONFIG_SOURCE,
  generatedFrameworkSource,
  renderedFrameworkKey,
  resolveFrameworkImport,
} from "./worker-render-framework-imports.ts";

/** Global key the worker publishes the renderer's React namespace under. */
export const WORKER_RENDER_REACT_KEY = "veryfront.isolated-ssr.react.v1";

/** Global key the renderer publishes its `react-dom` under, beside its React. */
export const WORKER_RENDER_REACT_DOM_KEY = "veryfront.isolated-ssr.react-dom.v1";

const REACT_NAMESPACE = "vf-worker-render-react";
const FRAMEWORK_NAMESPACE = "vf-worker-render-framework";
const STYLESHEET_NAMESPACE = "vf-worker-render-stylesheet";

/** Framework entry points that only render, which a data module gets a stub for. */
export const BUNDLED_FRAMEWORK_SPECIFIERS: ReadonlySet<string> = new Set([
  "veryfront/head",
  "veryfront/router",
  "veryfront/context",
  "veryfront/react/head",
  "veryfront/react/router",
  "veryfront/react/context",
]);

function publishedModuleSource(name: string, key: string): string {
  return `
const published = globalThis[Symbol.for(${JSON.stringify(key)})];
if (!published) throw new Error("The project worker did not publish its renderer's ${name}");
module.exports = published;
`;
}

/**
 * The automatic JSX runtime expressed through \`createElement\`: \`props\`
 * already carries \`children\`, so no child arguments are passed.
 */
const JSX_RUNTIME_SOURCE = `
const React = require("react");
function jsx(type, props, key) {
  return React.createElement(type, key === undefined ? props : { ...props, key });
}
module.exports = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
`;

const REACT_MODULE_SOURCES: ReadonlyMap<string, string> = new Map([
  ["react", publishedModuleSource("react", WORKER_RENDER_REACT_KEY)],
  ["react-dom", publishedModuleSource("react-dom", WORKER_RENDER_REACT_DOM_KEY)],
  ["jsx-runtime", JSX_RUNTIME_SOURCE],
]);

function unsupportedMessage(what: string): string {
  return `${UNSUPPORTED_RENDER_PREFIX} ${what} yet`;
}

function unsupported(what: string): { errors: Array<{ text: string }> } {
  return { errors: [{ text: unsupportedMessage(what) }] };
}

/** Not a gap in the worker: no renderer can load this import, so the project must change it. */
export function refuseUnexportedFrameworkImport(): {
  errors: Array<{ text: string; detail: Error }>;
} {
  const text = unexportedFrameworkImportMessage();
  return { errors: [{ text, detail: createApiImportRejection(text) }] };
}

/** The React entry points the renderer's React provides. */
const RENDERER_REACT_SUBPATHS: ReadonlySet<string> = new Set([
  "",
  "/jsx-runtime",
  "/jsx-dev-runtime",
]);
const RENDERER_REACT_DOM_SUBPATHS: ReadonlySet<string> = new Set([""]);

/**
 * A module esm.sh has already built, such as `/es2022/swr.mjs`. It imports a
 * fixed copy of React by path, so the store cannot link it to the renderer's.
 */
const ESM_SH_BUILD_PATH = /^\/(?:X-[^/]+\/|(?:es\d{4}|esnext|deno|denonext|node)\/.*\.mjs$)/;

function decodedVersion(version: string): string {
  try {
    return decodeURIComponent(version);
  } catch {
    return version;
  }
}

/**
 * Where a package of a render build comes from. Every spelling of React with
 * a version (`react@19`, `npm:react`, an esm.sh URL) links to the renderer's
 * React, so a module never gets a second copy, and `react-dom` likewise. A
 * version the renderer does not satisfy is refused.
 */
export function renderPackageSourceSelector(
  reactVersion: string = REACT_DEFAULT_VERSION,
): PackageSourceSelector {
  return (request, { url, store }) => {
    const { name, version } = request;
    if (isReactPackage(name)) {
      const subpath = request.subpath.replace(/\.js$/, "");
      const provided = name === "react" ? RENDERER_REACT_SUBPATHS : RENDERER_REACT_DOM_SUBPATHS;
      if (!provided.has(subpath)) {
        throw new Error(unsupportedMessage(`"${name}${subpath}"`));
      }
      const range = version === null ? "*" : decodedVersion(version);
      if (versionAdmission(reactVersion, range) !== true) {
        throw new Error(unsupportedMessage(`"${name}@${range}"`));
      }
      return { specifier: `${name}${subpath}` };
    }
    const built = ESM_SH_BUILD_PATH.test(request.subpath);
    // The remote import plugin loads what the store cannot link by URL.
    if (url) return built || !store.acceptsVersion(version) ? "remote" : "store";
    if (built) throw new Error(unsupportedMessage(`"${name}${request.subpath}"`));
    if (!store.acceptsVersion(version)) {
      const what = `the package "${name}" at "${
        version ?? "latest"
      }", which is not an exact version,`;
      throw new Error(unsupportedMessage(what));
    }
    return "store";
  };
}

function isReactPackage(name: string | undefined): boolean {
  return name === "react" || name === "react-dom";
}

/** Where a worker render build reads stylesheets and reports them. */
export interface WorkerRenderProjectOptions {
  projectDir: string;
  /** The build's project view; it refuses any file outside the project. */
  sourceSnapshot: Pick<ProjectSourceSnapshot, "read" | "readTextFile">;
  /** Receives each stylesheet the module graph imports, for the document. */
  stylesheets: CSSImportReference[];
  /** The npm packages the project declares; the build leaves an installed one external. */
  userPackages?: ReadonlyMap<string, string>;
  /** Whether `userPackages` holds the versions the render must use. */
  pinned?: boolean;
  /** What the import map puts in place of a package's import, if anything. */
  mappedTarget?: (args: OnResolveArgs, name: string) => string | null;
}

/** An import map target the build leaves for the worker to load. */
const LEFT_EXTERNAL = /^(?!https?:|file:)[a-z][a-z\d+.-]*:/i;
const PACKAGE_IMPORT = /^(?:@[^/]+\/)?[^./@#][^/]*/;

/** React entry points a package can depend on. */
const REACT_PACKAGES: ReadonlySet<string> = new Set(["react", "react-dom", "preact"]);
/** Packages walked per question before the answer is "assume it does". */
const MAX_PACKAGES_WALKED = 500;

/** The package a bare specifier names (`@scope/name` or `name`). */
function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

interface PackageManifest {
  version?: unknown;
  dependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
}

async function readPackageManifest(
  sourceSnapshot: Pick<ProjectSourceSnapshot, "read">,
  directory: string,
): Promise<PackageManifest | null> {
  try {
    const file = await sourceSnapshot.read(pathHelper.join(directory, "package.json"));
    return JSON.parse(file.contents) as PackageManifest;
  } catch (error) {
    rethrowProjectBoundaryViolation(error);
    return null;
  }
}

type UnsupportedUse = "React" | "the framework";

function unsupportedDependencyOf(
  dependencies: readonly { name: string }[],
): UnsupportedUse | undefined {
  if (dependencies.some(({ name }) => REACT_PACKAGES.has(name))) return "React";
  return dependencies.some(({ name }) => name === "veryfront") ? "the framework" : undefined;
}

/**
 * What an installed package reaches through its dependencies that a render
 * cannot give it. The build leaves such a package external, so in the worker
 * it would load its own React rather than the renderer's, and its hooks would
 * fail; or it would load framework modules, which a page gets only from its
 * own build. A package that cannot be read, or a dependency tree too large to
 * walk, counts as using React: the render is refused rather than failing later.
 */
async function unsupportedUseOf(
  sourceSnapshot: Pick<ProjectSourceSnapshot, "read">,
  projectDir: string,
  name: string,
): Promise<UnsupportedUse | undefined> {
  const nodeModules = pathHelper.join(projectDir, "node_modules");
  const pending: PendingPackage[] = [
    { candidates: [pathHelper.join(nodeModules, name)], required: true },
  ];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const next = pending.shift()!;
    const found = await readFirstManifest(sourceSnapshot, next.candidates);
    if (!found) {
      if (next.required) return "React";
      continue;
    }
    if (seen.has(found.directory)) continue;
    seen.add(found.directory);
    if (seen.size > MAX_PACKAGES_WALKED) return "React";
    const dependencies = manifestDependencies(found.manifest);
    const use = unsupportedDependencyOf(dependencies);
    if (use !== undefined) return use;
    for (const dependency of dependencies) {
      pending.push({
        // Nested under its dependent first (a version it pinned), else hoisted.
        candidates: [
          pathHelper.join(found.directory, "node_modules", dependency.name),
          pathHelper.join(nodeModules, dependency.name),
        ],
        required: dependency.required,
      });
    }
  }
  return undefined;
}

/** Whether a declaration names a source other than the package's own registry versions. */
function isOtherSource(declared: string): boolean {
  // The registry pattern leaves out build metadata, as in `1.0.0+build`.
  return !isRegistryVersion(declared) && versionAdmission("0.0.0", declared) === null;
}

function otherSourceRefusal(name: string, declared: string): string {
  return `the package "${name}" at "${declared}", which is not a registry version,`;
}

/**
 * Refuse a built module that still imports a declared package from another
 * source (`npm:other@1`, `workspace:*`). The import is about to become a
 * registry specifier of the package's own name, which is a different package.
 */
export async function assertRegistryPackages(
  code: string,
  userPackages: ReadonlyMap<string, string>,
): Promise<void> {
  if (![...userPackages.values()].some(isOtherSource)) return;
  for (const { n: specifier } of await parseImports(code)) {
    if (typeof specifier !== "string") continue;
    const name = packageNameOf(specifier);
    const declared = userPackages.get(name);
    if (declared !== undefined && isOtherSource(declared)) {
      throw new Error(unsupportedMessage(otherSourceRefusal(name, declared)));
    }
  }
}

/** Refuse a built module that reads the environment when a render has none to give it. */
export function assertEnvironmentAvailable(code: string): void {
  if (getTrustedProjectEnvSnapshot() !== undefined) return;
  const name = environmentExportOf(code);
  if (name !== undefined) {
    throw new Error(
      unsupportedMessage(`the import "${name}" of "veryfront" without a project environment`),
    );
  }
}

/** Names why a package the project declares cannot be rendered, if it cannot. */
async function userPackageRefusal(
  sourceSnapshot: WorkerRenderProjectOptions["sourceSnapshot"],
  projectDir: string,
  { name, declared, pinned }: { name: string; declared: string; pinned: boolean },
): Promise<string | undefined> {
  // Both an installed and a linked package load from the registry by name.
  if (!await isPackageInstalled(sourceSnapshot, projectDir, name)) {
    return isRegistryVersion(declared)
      ? undefined
      : `the package "${name}" at "${declared}", which is not installed,`;
  }
  const use = await unsupportedUseOf(sourceSnapshot, projectDir, name);
  if (use !== undefined) return `the package "${name}", which uses ${use},`;
  return pinned
    ? await installedVersionRefusal(sourceSnapshot, projectDir, name, declared)
    : undefined;
}

/** Names an installed package whose version is not the pinned one. */
async function installedVersionRefusal(
  sourceSnapshot: WorkerRenderProjectOptions["sourceSnapshot"],
  projectDir: string,
  name: string,
  declared: string,
): Promise<string | undefined> {
  // Nothing says which version of another source is installed.
  if (isOtherSource(declared)) return otherSourceRefusal(name, declared);
  const directory = pathHelper.join(projectDir, "node_modules", name);
  const installed = (await readPackageManifest(sourceSnapshot, directory))?.version;
  return typeof installed === "string" && versionAdmission(installed, declared) !== false
    ? undefined
    : `the package "${name}" at "${declared}" with "${installed}" installed`;
}

/**
 * Refuses a pinned page's data build when its data functions use an installed
 * package at another version, as the page's own build does.
 */
export function createPinnedDataPackagesPlugin(
  options: Required<
    Pick<
      WorkerRenderProjectOptions,
      "projectDir" | "sourceSnapshot" | "userPackages" | "mappedTarget"
    >
  >,
): Plugin {
  const { mappedTarget, projectDir, sourceSnapshot, userPackages } = options;
  return {
    name: "vf-pinned-data-packages",
    setup(build): void {
      build.onResolve(
        { filter: PACKAGE_IMPORT },
        wrapWithCurrentContext(async (args: OnResolveArgs) => {
          const name = packageNameOf(args.path);
          const declared = userPackages.get(name);
          if (declared === undefined || mappedTarget(args, name) !== null) return undefined;
          if (!await isPackageInstalled(sourceSnapshot, projectDir, name)) return undefined;
          const what = await installedVersionRefusal(sourceSnapshot, projectDir, name, declared);
          return what === undefined ? undefined : unsupported(what);
        }),
      );
    },
  };
}

interface PendingPackage {
  /** Directories the package may be installed in, in lookup order. */
  candidates: string[];
  /** A required dependency that is not installed means "assume React". */
  required: boolean;
}

async function readFirstManifest(
  sourceSnapshot: Pick<ProjectSourceSnapshot, "read">,
  candidates: readonly string[],
): Promise<{ directory: string; manifest: PackageManifest } | null> {
  for (const directory of candidates) {
    const manifest = await readPackageManifest(sourceSnapshot, directory);
    if (manifest) return { directory, manifest };
  }
  return null;
}

function manifestDependencies(
  manifest: PackageManifest,
): Array<{ name: string; required: boolean }> {
  return [
    ...Object.keys(manifest.dependencies ?? {}).map((name) => ({ name, required: true })),
    ...Object.keys(manifest.peerDependencies ?? {}).map((name) => ({ name, required: false })),
    ...Object.keys(manifest.optionalDependencies ?? {}).map((name) => ({ name, required: false })),
  ];
}

/**
 * The module a stylesheet import binds. A plain stylesheet exports nothing.
 * A CSS module maps every class name to its scoped name, as on the host, for
 * default, namespace and named imports: it is CommonJS whose prototype is the
 * class map, so a named import (a property read on esbuild's interop object)
 * reaches the map without listing the classes.
 */
function stylesheetModuleSource(moduleKey: string | undefined): string {
  if (moduleKey === undefined) return "";
  return `
const classes = ${scopedCssModuleProxyExpression(moduleKey)};
const styles = new Proxy({}, {
  get(_target, key) {
    if (typeof key !== "string" || key === "__esModule" || key === "then") return undefined;
    return classes[key];
  },
  getPrototypeOf() { return styles; },
});
module.exports = styles;
`;
}

function stylesheetPath(specifier: string, resolveDir: string, projectDir: string): string | null {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return pathHelper.resolve(resolveDir, specifier);
  }
  if (specifier.startsWith("@/")) {
    return pathHelper.resolve(projectDir, specifier.slice(2).replace(/^\/+/, ""));
  }
  return null;
}

export function createWorkerRenderPlugin(
  stylesheetOptions?: WorkerRenderProjectOptions,
): Plugin {
  return {
    name: "vf-worker-render",
    setup(build) {
      // A stylesheet is read through the project view (which refuses a file
      // outside the project), reported for the document, and bound to a
      // module with no CSS in it. Package stylesheets are refused for now.
      build.onResolve({ filter: /\.css(?:\?[^/]*)?$/ }, (args) => {
        const specifier = args.path.replace(/\?.*$/s, "");
        const path = stylesheetOptions &&
          stylesheetPath(specifier, args.resolveDir, stylesheetOptions.projectDir);
        if (!path) return unsupported(`the stylesheet import "${args.path}"`);
        return {
          path,
          namespace: STYLESHEET_NAMESPACE,
          pluginData: { specifier, importer: args.importer || path },
        };
      });
      // Wrapped so the read sees the request's project: esbuild invokes
      // callbacks outside the caller's async context, and an adapter-backed
      // project resolves its files through that context.
      build.onLoad(
        { filter: /.*/, namespace: STYLESHEET_NAMESPACE },
        wrapWithCurrentContext(async (args: OnLoadArgs) => {
          const { projectDir, sourceSnapshot, stylesheets } = stylesheetOptions!;
          const { specifier, importer } = args.pluginData as {
            specifier: string;
            importer: string;
          };
          const file = await sourceSnapshot.read(args.path);
          const moduleKey = specifier.endsWith(".module.css")
            ? resolveCssModuleKey(specifier, importer, projectDir)
            : undefined;
          const contents = file.contents;
          stylesheets.push({
            readPath: file.readPath,
            moduleKey: moduleKey ?? file.readPath,
            read: () => Promise.resolve(contents),
          });
          return { contents: stylesheetModuleSource(moduleKey), loader: "js" as const };
        }),
      );
      // Content is linked as the component it compiles to, never as text.
      build.onLoad({ filter: /\.mdx?$/ }, (args) => {
        const asked = args.with?.type ?? args.suffix;
        return asked
          ? unsupported(`"${asked}" on the import of ${pathHelper.basename(args.path)}`)
          : undefined;
      });
      build.onResolve({ filter: /^react(?:\/index(?:\.js)?)?$/ }, () => ({
        path: "react",
        namespace: REACT_NAMESPACE,
      }));
      build.onResolve({ filter: /^react\/jsx-(?:dev-)?runtime(?:\.js)?$/ }, () => ({
        path: "jsx-runtime",
        namespace: REACT_NAMESPACE,
      }));
      build.onResolve({ filter: /^react-dom(?:\/index(?:\.js)?)?$/ }, () => ({
        path: "react-dom",
        namespace: REACT_NAMESPACE,
      }));
      build.onResolve({ filter: /^react(?:-dom)?\// }, (args) => unsupported(`"${args.path}"`));
      // React behind an esm.sh prefix (`/stable/react@19`) is a copy the
      // dependency store does not link, wherever it is imported from.
      build.onLoad({ filter: /^https?:\/\/esm\.sh\//i, namespace: "http-url" }, (args) => {
        const parsed = parseConfiguredExternalEsmShUrl(args.path);
        const name = parsed?.packageName;
        if (!isReactPackage(name) || parseEsmShUrl(args.path)?.packageName === name) {
          return undefined;
        }
        return unsupported(`"${name}@${parsed?.version ?? "latest"}" at that esm.sh path`);
      });
      build.onLoad({ filter: /.*/, namespace: REACT_NAMESPACE }, (args) => ({
        contents: REACT_MODULE_SOURCES.get(args.path)!,
        loader: "js",
      }));

      build.onResolve({ filter: /^veryfront\/head\/jsx-runtime$/ }, () => ({
        path: renderedFrameworkKey("veryfront/head")!,
        namespace: FRAMEWORK_NAMESPACE,
      }));
      build.onResolve({ filter: /^veryfront(?:\/|$)/ }, (args) => {
        if (isUnexportedFrameworkImport(args.path)) return refuseUnexportedFrameworkImport();
        const key = renderedFrameworkKey(args.path);
        if (key === undefined) return unsupported(`the framework import "${args.path}"`);
        return { path: key, namespace: FRAMEWORK_NAMESPACE };
      });
      build.onResolve({ filter: /^node:/, namespace: FRAMEWORK_NAMESPACE }, (args) => ({
        path: args.path,
        external: true,
      }));
      build.onResolve({ filter: /.*/, namespace: FRAMEWORK_NAMESPACE }, (args) => {
        const key = resolveFrameworkImport(args.path, args.importer);
        if (key === null) return unsupported(`the framework import "${args.path}"`);
        return { path: key, namespace: FRAMEWORK_NAMESPACE };
      });
      build.onLoad({ filter: /.*/, namespace: FRAMEWORK_NAMESPACE }, async (args) => {
        if (args.path === FRAMEWORK_CONFIG_KEY) {
          return { contents: FRAMEWORK_CONFIG_SOURCE, loader: "json" };
        }
        const generated = generatedFrameworkSource(args.path);
        if (generated !== undefined) return { contents: generated, loader: "js" };
        const found = await resolveFrameworkSourcePath(args.path, {
          includeIndexFallback: false,
        });
        if (!found) return unsupported(`the framework module "${args.path}"`);
        const contents = await createFileSystem().readTextFile(found.path);
        return { contents, loader: /\.tsx(?:\.src)?$/.test(found.path) ? "tsx" : "ts" };
      });

      // An installed package stays external, so React inside it would not be
      // the renderer's. One that reaches React is refused before the render.
      // One that is not installed links from the dependency store, whose
      // modules import React by name and get the renderer's.
      const userPackages = stylesheetOptions?.userPackages;
      if (!stylesheetOptions || !userPackages || userPackages.size === 0) return;
      const { mappedTarget, projectDir, sourceSnapshot } = stylesheetOptions;
      const refusals = new Map<string, Promise<string | undefined>>();
      build.onResolve(
        { filter: PACKAGE_IMPORT },
        wrapWithCurrentContext(async (args: OnResolveArgs) => {
          if (args.namespace === FRAMEWORK_NAMESPACE) return undefined;
          const name = packageNameOf(args.path);
          if (!userPackages.has(name) || REACT_PACKAGES.has(name)) return undefined;
          const target = mappedTarget?.(args, name) ?? null;
          // The build links a mapped project file or remote module itself.
          if (target !== null && !LEFT_EXTERNAL.test(target)) return undefined;
          // A mapping names its own version, so the installed one is not used.
          const pinned = stylesheetOptions.pinned === true && target === null;
          const key = `${pinned}:${name}`;
          let refusal = refusals.get(key);
          if (!refusal) {
            const declared = userPackages.get(name)!;
            refusal = userPackageRefusal(sourceSnapshot, projectDir, { name, declared, pinned });
            refusals.set(key, refusal);
          }
          const what = await refusal;
          return what === undefined ? undefined : unsupported(what);
        }),
      );
    },
  };
}
