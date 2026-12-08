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
  isSafeFrameworkSourceKey,
  resolveFrameworkSourcePath,
} from "#veryfront/platform/compat/framework-source-resolver.ts";

/** Global key the worker publishes the renderer's React namespace under. */
export const WORKER_RENDER_REACT_KEY = "veryfront.isolated-ssr.react.v1";

/** Prefix of the build error for an import isolated rendering cannot link yet. */
export const UNSUPPORTED_RENDER_IMPORT_PREFIX = "Isolated page rendering does not support";

const REACT_NAMESPACE = "vf-worker-render-react";
const FRAMEWORK_NAMESPACE = "vf-worker-render-framework";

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

export function createWorkerRenderPlugin(): Plugin {
  return {
    name: "vf-worker-render",
    setup(build) {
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
 * it. The default export renders the page wrapped in its layouts (innermost
 * first); it renders no markup of its own. Specifiers are relative to the
 * page's directory.
 */
export function createIsolatedPageEntrySource(
  pageSpecifier: string,
  layoutSpecifiers: readonly string[],
): string {
  const imports = [`import Page from ${JSON.stringify(pageSpecifier)};`];
  const names: string[] = [];
  layoutSpecifiers.forEach((specifier, index) => {
    names.push(`Layout${index}`);
    imports.push(`import Layout${index} from ${JSON.stringify(specifier)};`);
  });
  const key = JSON.stringify(ISOLATED_LAYOUT_PROPS_KEY);
  return `import { createElement } from "react";
${imports.join("\n")}
const layouts = [${names.join(", ")}];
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
