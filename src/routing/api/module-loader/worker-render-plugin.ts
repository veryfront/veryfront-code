/**
 * Link a page or layout module to the project worker's renderer.
 *
 * A module rendered in its project worker must use the renderer's own React
 * instance: hooks dispatch through the instance that renders them, so a second
 * copy of React fails at the first hook. React imports therefore resolve to the
 * namespace the worker publishes before it evaluates the module.
 *
 * The framework's React runtime (`veryfront/head`, `veryfront/router`,
 * `veryfront/context`) is bundled from framework source against that same
 * React. Its contexts are keyed by `Symbol.for`, so every bundled copy shares
 * one provider identity. Any other framework or `react-dom` import is refused
 * at build time with a clear reason, so an unsupported page fails closed on
 * the host before the worker is asked to run it.
 *
 * @module routing/api/module-loader/worker-render-plugin
 */

import type { OnLoadArgs, OnResolveArgs, Plugin } from "veryfront/extensions/bundler";
import * as pathHelper from "#veryfront/compat/path";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import {
  classifyComponentExport,
  selectComponentExport,
} from "#veryfront/modules/react-loader/extract-component.ts";
import type { CSSImportReference } from "#veryfront/modules/react-loader/css-import-collector.ts";
import { scopedCssModuleProxyExpression } from "#veryfront/transforms/pipeline/stages/ssr-css-strip.ts";
import { resolveCssModuleKey } from "#veryfront/transforms/css-modules/naming.ts";
import {
  type ProjectSourceSnapshot,
  rethrowProjectBoundaryViolation,
} from "./project-source-snapshot.ts";
import { wrapWithCurrentContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  isSafeFrameworkSourceKey,
  resolveFrameworkSourcePath,
} from "#veryfront/platform/compat/framework-source-resolver.ts";

/** Global key the worker publishes the renderer's React namespace under. */
export const WORKER_RENDER_REACT_KEY = "veryfront.isolated-ssr.react.v1";

/** Prefix of the build error for an import isolated rendering cannot link yet. */
export const UNSUPPORTED_RENDER_IMPORT_PREFIX = "Isolated page rendering does not support";

const REACT_NAMESPACE = "vf-worker-render-react";
const FRAMEWORK_NAMESPACE = "vf-worker-render-framework";
const STYLESHEET_NAMESPACE = "vf-worker-render-stylesheet";

/** Framework entry points bundled into a worker-rendered module. */
const FRAMEWORK_RUNTIME_KEY = "react/runtime/core";
export const BUNDLED_FRAMEWORK_SPECIFIERS: ReadonlySet<string> = new Set([
  "veryfront/head",
  "veryfront/router",
  "veryfront/context",
  "veryfront/react/head",
  "veryfront/react/router",
  "veryfront/react/context",
]);

const REACT_SOURCE = `
const React = globalThis[Symbol.for(${JSON.stringify(WORKER_RENDER_REACT_KEY)})];
if (!React) throw new Error("The project worker did not publish its renderer's React");
module.exports = React;
`;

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

function unsupported(what: string): { errors: Array<{ text: string }> } {
  return { errors: [{ text: `${UNSUPPORTED_RENDER_IMPORT_PREFIX} ${what} yet` }] };
}

function stripSourceExtension(key: string): string {
  return key.replace(/\.(?:tsx|ts|jsx|js)$/, "");
}

/** Resolve an import made by bundled framework source to a framework key. */
function resolveFrameworkImport(specifier: string, importerKey: string): string | null {
  let key: string;
  if (specifier.startsWith("#veryfront/")) {
    key = specifier.slice("#veryfront/".length);
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    key = pathHelper.normalize(pathHelper.join(pathHelper.dirname(importerKey), specifier));
  } else {
    return null;
  }
  key = stripSourceExtension(key);
  return isSafeFrameworkSourceKey(key) && !key.startsWith("../") ? key : null;
}

/** Where a worker render build reads stylesheets and reports them. */
export interface WorkerRenderProjectOptions {
  projectDir: string;
  /** The build's project view; it refuses any file outside the project. */
  sourceSnapshot: Pick<ProjectSourceSnapshot, "read">;
  /** Receives each stylesheet the module graph imports, for the document. */
  stylesheets: CSSImportReference[];
  /** The project's own npm packages, which the build leaves external. */
  userPackages?: ReadonlySet<string>;
}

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

/**
 * Whether an installed package reaches React through its dependencies. The
 * build leaves such a package external, so in the worker it would load its
 * own React rather than the renderer's, and its hooks would fail. A package
 * that cannot be read, or a dependency tree too large to walk, counts as
 * using React: the render is refused rather than failing later.
 */
async function packageUsesReact(
  sourceSnapshot: Pick<ProjectSourceSnapshot, "read">,
  projectDir: string,
  name: string,
): Promise<boolean> {
  const nodeModules = pathHelper.join(projectDir, "node_modules");
  const pending: PendingPackage[] = [
    { candidates: [pathHelper.join(nodeModules, name)], required: true },
  ];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const next = pending.shift()!;
    const found = await readFirstManifest(sourceSnapshot, next.candidates);
    if (!found) {
      if (next.required) return true;
      continue;
    }
    if (seen.has(found.directory)) continue;
    seen.add(found.directory);
    if (seen.size > MAX_PACKAGES_WALKED) return true;
    const dependencies = manifestDependencies(found.manifest);
    if (dependencies.some((dependency) => REACT_PACKAGES.has(dependency.name))) return true;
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
  return false;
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
      build.onResolve({ filter: /^react(?:\/index(?:\.js)?)?$/ }, () => ({
        path: "react",
        namespace: REACT_NAMESPACE,
      }));
      build.onResolve({ filter: /^react\/jsx-(?:dev-)?runtime(?:\.js)?$/ }, () => ({
        path: "jsx-runtime",
        namespace: REACT_NAMESPACE,
      }));
      build.onResolve({ filter: /^react(?:-dom)?\// }, (args) => unsupported(`"${args.path}"`));
      build.onResolve({ filter: /^react-dom$/ }, () => unsupported(`"react-dom"`));
      build.onLoad({ filter: /.*/, namespace: REACT_NAMESPACE }, (args) => ({
        contents: args.path === "react" ? REACT_SOURCE : JSX_RUNTIME_SOURCE,
        loader: "js",
      }));

      build.onResolve({ filter: /^veryfront(?:\/|$)/ }, (args) => {
        if (BUNDLED_FRAMEWORK_SPECIFIERS.has(args.path)) {
          return { path: FRAMEWORK_RUNTIME_KEY, namespace: FRAMEWORK_NAMESPACE };
        }
        return unsupported(`the framework import "${args.path}"`);
      });
      build.onResolve({ filter: /.*/, namespace: FRAMEWORK_NAMESPACE }, (args) => {
        const key = resolveFrameworkImport(args.path, args.importer);
        if (key === null) return unsupported(`the framework import "${args.path}"`);
        return { path: key, namespace: FRAMEWORK_NAMESPACE };
      });
      build.onLoad({ filter: /.*/, namespace: FRAMEWORK_NAMESPACE }, async (args) => {
        const found = await resolveFrameworkSourcePath(args.path, {
          includeIndexFallback: false,
        });
        if (!found) return unsupported(`the framework module "${args.path}"`);
        const contents = await createFileSystem().readTextFile(found.path);
        return { contents, loader: /\.tsx(?:\.src)?$/.test(found.path) ? "tsx" : "ts" };
      });

      // A project package stays external, so React inside it would not be the
      // renderer's. One that reaches React is refused before the render.
      const userPackages = stylesheetOptions?.userPackages;
      if (!stylesheetOptions || !userPackages || userPackages.size === 0) return;
      const { projectDir, sourceSnapshot } = stylesheetOptions;
      const verdicts = new Map<string, Promise<boolean>>();
      build.onResolve(
        { filter: /^(?:@[^/]+\/)?[^./@#][^/]*/ },
        wrapWithCurrentContext(async (args: OnResolveArgs) => {
          if (args.namespace === FRAMEWORK_NAMESPACE) return undefined;
          const name = packageNameOf(args.path);
          if (!userPackages.has(name) || REACT_PACKAGES.has(name)) return undefined;
          let verdict = verdicts.get(name);
          if (!verdict) {
            verdict = packageUsesReact(sourceSnapshot, projectDir, name);
            verdicts.set(name, verdict);
          }
          return await verdict
            ? unsupported(`the package "${name}", which uses React,`)
            : undefined;
        }),
      );
    },
  };
}

/** Page prop carrying each layout's data props, innermost layout first. */
export const ISOLATED_LAYOUT_PROPS_KEY = "__veryfrontIsolatedLayoutProps";

/**
 * Source of one render entry that imports the page and its layouts, so they
 * share a single module graph: a context created in a shared project module
 * is the same object for the layout that provides it and the page that reads
 * it. Each module's component is chosen as on the host (`default`, else the
 * first renderable named export; see `selectComponentExport`). The default
 * export renders the page wrapped in its layouts (innermost first); it renders
 * no markup of its own. Specifiers are relative to the page's directory.
 */
export function createIsolatedPageEntrySource(
  pageSpecifier: string,
  layoutSpecifiers: readonly string[],
): string {
  const specifiers = [pageSpecifier, ...layoutSpecifiers];
  const imports = specifiers.map((specifier, index) =>
    `import * as Module${index} from ${JSON.stringify(specifier)};`
  );
  const components = specifiers.map((specifier, index) =>
    `component(Module${index}, ${JSON.stringify(specifier)})`
  );
  const key = JSON.stringify(ISOLATED_LAYOUT_PROPS_KEY);
  return `import { createElement } from "react";
${imports.join("\n")}
${classifyComponentExport.toString()}
const selectComponentExport = ${selectComponentExport.toString()};
function component(namespace, specifier) {
  // Every import has finished evaluating, so reading the exports at once
  // cannot meet an uninitialised binding.
  const named = Object.entries(namespace).map(([name, value]) => [name, () => value]);
  const found = selectComponentExport(namespace.default, named);
  if (!found) throw new Error("No component exported from " + specifier);
  return found;
}
const [Page, ...layouts] = [${components.join(", ")}];
export default function VeryfrontIsolatedPage(props) {
  const { [${key}]: layoutProps = [], ...pageProps } = props;
  let element = createElement(Page, pageProps);
  for (let index = 0; index < layouts.length; index++) {
    element = createElement(layouts[index], layoutProps[index] ?? {}, element);
  }
  return element;
}
`;
}
