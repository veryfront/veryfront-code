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
  const components = specifiers.map((specifier, index) =>
    `component(Module${index}, ${JSON.stringify(specifier)})`
  );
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
