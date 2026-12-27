/**
 * The entry module of a page rendered in its project worker.
 *
 * @module routing/api/module-loader/isolated-page-entry
 */

import {
  classifyComponentExport,
  selectComponentExport,
} from "#veryfront/modules/react-loader/extract-component.ts";

/** Page prop carrying each layout's data props, innermost layout first. */
export const ISOLATED_LAYOUT_PROPS_KEY = "__veryfrontIsolatedLayoutProps";

/**
 * Prop carrying the name and message of the error an error page presents. An
 * `Error` cannot cross to the worker, so the entry rebuilds one as `err`.
 */
export const ISOLATED_ERROR_KEY = "__veryfrontIsolatedError";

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
  const errorKey = JSON.stringify(ISOLATED_ERROR_KEY);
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
  const { [${key}]: layoutProps = [], [${errorKey}]: error, ...pageProps } = props;
  if (error) {
    pageProps.err = new Error(error.message);
    pageProps.err.name = error.name;
  }
  let element = createElement(Page, pageProps);
  for (let index = 0; index < layouts.length; index++) {
    element = createElement(layouts[index], layoutProps[index] ?? {}, element);
  }
  return element;
}
`;
}
