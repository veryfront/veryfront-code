/**
 * The entry module of a page rendered in its project worker.
 *
 * @module routing/api/module-loader/isolated-page-entry
 */

import {
  classifyComponentExport,
  selectComponentExport,
} from "#veryfront/modules/react-loader/extract-component.ts";
import { CLIENT_PAGE_ISLAND_ID } from "#veryfront/rendering/rsc/page-island.ts";
import { getExtensionName } from "#veryfront/utils/path-utils.ts";

/** The start of every message that refuses what a worker cannot render yet. */
export const UNSUPPORTED_RENDER_PREFIX = "Isolated page rendering does not support";

/** Whether a module is Markdown or MDX, which compiles to a component. */
export function isContentModulePath(path: string): boolean {
  const extension = getExtensionName(path);
  return extension === "md" || extension === "mdx";
}

/** Page prop carrying each layout's data props, innermost layout first. */
export const ISOLATED_LAYOUT_PROPS_KEY = "__veryfrontIsolatedLayoutProps";

/**
 * Page prop set for a client page: how many of the innermost layouts hydrate
 * with it, inside the element the browser takes over.
 */
export const ISOLATED_CLIENT_LAYOUTS_KEY = "__veryfrontIsolatedClientLayouts";

/** Page prop set when the last wrapper is the route's `loading` component. */
export const ISOLATED_LOADING_KEY = "__veryfrontIsolatedLoading";

/**
 * Prop carrying the name and message of the error an error page presents. An
 * `Error` cannot cross to the worker, so the entry rebuilds one as `err`, or as
 * the `error` and `reset` of an App Router error component with `boundary` set.
 */
export const ISOLATED_ERROR_KEY = "__veryfrontIsolatedError";

/**
 * Source of one render entry that imports the page and its layouts, so they
 * share a single module graph: a context created in a shared project module
 * is the same object for the layout that provides it and the page that reads
 * it. Each module's component is chosen as on the host (`default`, else the
 * first renderable named export; see `selectComponentExport`). The default
 * export renders the page wrapped in its layouts (innermost first), and all of
 * that in a Suspense boundary when the last one is the route's `loading`
 * component. The element around a client page is the only markup it adds.
 * A Markdown or MDX module exports its component under the names the host reads
 * and receives `components` instead of page props.
 * Specifiers are relative to the page's directory.
 */
export function createIsolatedPageEntrySource(
  pageSpecifier: string,
  layoutSpecifiers: readonly string[],
): string {
  const specifiers = [pageSpecifier, ...layoutSpecifiers];
  const imports = specifiers.map((specifier, index) =>
    `import * as Module${index} from ${JSON.stringify(specifier)};`
  );
  const components = specifiers.map((specifier, index) => {
    const chooseContent = index === 0 ? "contentPage" : "contentLayout";
    const choose = isContentModulePath(specifier) ? chooseContent : "component";
    return `${choose}(Module${index}, ${JSON.stringify(specifier)})`;
  });
  const key = JSON.stringify(ISOLATED_LAYOUT_PROPS_KEY);
  const errorKey = JSON.stringify(ISOLATED_ERROR_KEY);
  const loadingKey = JSON.stringify(ISOLATED_LOADING_KEY);
  const clientLayoutsKey = JSON.stringify(ISOLATED_CLIENT_LAYOUTS_KEY);
  return `import { createElement, Suspense } from "react";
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
function contentPage(namespace, specifier) {
  const { metadata, generateMetadata } = namespace;
  if ((metadata && typeof metadata === "object") || typeof generateMetadata === "function") {
    throw new Error(${
    JSON.stringify(`${UNSUPPORTED_RENDER_PREFIX} metadata exported by an MDX page yet`)
  });
  }
  const Content = namespace.MDXContent || namespace.default;
  if (!Content) throw new Error("No content exported from " + specifier);
  return () => createElement(Content, { components: {} });
}
function contentLayout(namespace) {
  const Layout = namespace.MDXLayout || namespace.MainLayout || namespace.default;
  return ({ children }) =>
    Layout ? createElement(Layout, { components: {} }, children) : children;
}
const [Page, ...layouts] = [${components.join(", ")}];
export default function VeryfrontIsolatedPage(props) {
  const {
    [${key}]: layoutProps = [],
    [${loadingKey}]: loading = false,
    [${clientLayoutsKey}]: clientLayouts,
    [${errorKey}]: error,
    ...pageProps
  } = props;
  if (error) {
    const shown = new Error(error.message);
    shown.name = error.name;
    if (error.boundary) Object.assign(pageProps, { error: shown, reset() {} });
    else pageProps.err = shown;
  }
  let element = createElement(Page, pageProps);
  if (error?.boundary && error.marker) {
    element = createElement("veryfront-client-boundary", error.marker, element);
  }
  const Loading = loading ? layouts.at(-1) : undefined;
  const count = Loading ? layouts.length - 1 : layouts.length;
  for (let index = 0; index <= count; index++) {
    if (index === clientLayouts) {
      element = createElement("div", { id: ${JSON.stringify(CLIENT_PAGE_ISLAND_ID)} }, element);
    }
    if (index < count) element = createElement(layouts[index], layoutProps[index] ?? {}, element);
  }
  return Loading
    ? createElement(Suspense, { fallback: createElement(Loading, {}) }, element)
    : element;
}
`;
}
