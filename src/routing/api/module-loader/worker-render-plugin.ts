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

import type { Plugin } from "veryfront/extensions/bundler";
import * as pathHelper from "#veryfront/compat/path";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import {
  classifyComponentExport,
  selectComponentExport,
} from "#veryfront/modules/react-loader/extract-component.ts";
import type { CSSImportReference } from "#veryfront/modules/react-loader/css-import-collector.ts";
import { scopedCssModuleProxyExpression } from "#veryfront/transforms/pipeline/stages/ssr-css-strip.ts";
import { resolveCssModuleKey } from "#veryfront/transforms/css-modules/naming.ts";
import type { ProjectSourceSnapshot } from "./project-source-snapshot.ts";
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
export interface WorkerRenderStylesheetOptions {
  projectDir: string;
  /** The build's project view; it refuses any file outside the project. */
  sourceSnapshot: Pick<ProjectSourceSnapshot, "read">;
  /** Receives each stylesheet the module graph imports, for the document. */
  stylesheets: CSSImportReference[];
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
  stylesheetOptions?: WorkerRenderStylesheetOptions,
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
      build.onLoad({ filter: /.*/, namespace: STYLESHEET_NAMESPACE }, async (args) => {
        const { projectDir, sourceSnapshot, stylesheets } = stylesheetOptions!;
        const { specifier, importer } = args.pluginData as { specifier: string; importer: string };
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
        return { contents: stylesheetModuleSource(moduleKey), loader: "js" };
      });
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
