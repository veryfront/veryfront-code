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
 * Prop with what `generateMetadata` receives. With it, the entry renders the
 * metadata its MDX page exports, as {@link readIsolatedPageMetadata} reads it,
 * instead of the page.
 */
export const ISOLATED_METADATA_KEY = "__veryfrontIsolatedMetadata";

/**
 * Prop set once the metadata of an MDX page was read. It names the loaded entry
 * when `generateMetadata` ran there: the page may use what that prepared in its
 * module, so another loaded entry refuses to render it with
 * {@link ISOLATED_ENTRY_REPLACED}. As on the host, all renders of a page share
 * its module, so it is no place for the values of one request.
 */
export const ISOLATED_ENTRY_ID_KEY = "__veryfrontIsolatedEntryId";
export const ISOLATED_ENTRY_REPLACED = "The page was loaded again after its metadata was read";

/** What `generateMetadata` of an MDX page receives. */
export interface PageMetadataContext {
  params: Record<string, string>;
  query: Record<string, string>;
  slug: string;
  path: string;
  frontmatter: Record<string, unknown>;
}

/**
 * A metadata value as JSON that keeps what JSON alone would lose: an
 * `undefined`, which replaces a frontmatter value, a date and a URL.
 */
function encodeMetadata(value: unknown): unknown {
  if (value === undefined) return ["undefined"];
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return ["date", value.getTime()];
  if (value instanceof URL) return ["url", value.href];
  if (Array.isArray(value)) return ["array", Array.from(value, encodeMetadata)];
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (
      prototype === null || prototype === Object.prototype ||
      Object.prototype.toString.call(value) === "[object Module]"
    ) {
      return ["object", Object.entries(value).map(([key, item]) => [key, encodeMetadata(item)])];
    }
  }
  throw new TypeError("Not plain data");
}

function decodeMetadata(encoded: unknown): unknown {
  if (!Array.isArray(encoded)) return encoded;
  const [kind, value] = encoded;
  if (kind === "undefined") return undefined;
  if (kind === "date") return new Date(value ?? NaN);
  if (kind === "url") return new URL(value);
  if (kind === "array") return value.map(decodeMetadata);
  if (kind === "object") {
    return Object.fromEntries(
      value.map(([key, item]: [string, unknown]) => [key, decodeMetadata(item)]),
    );
  }
  throw new TypeError("Unknown metadata value");
}

/**
 * The output of an entry rendered with {@link ISOLATED_METADATA_KEY}. Only a
 * page with a `generateMetadata` has an entry that it must render in.
 */
export function readIsolatedPageMetadata(
  html: string,
): { entryId?: string; metadata: Record<string, unknown> } {
  try {
    // React may add tags of its own, such as for a preload the page asked for.
    const encoded = /<p>([^<]*)<\/p>/.exec(html)![1]!;
    const [entryId, value] = JSON.parse(decodeURIComponent(encoded));
    const metadata = decodeMetadata(value);
    if (metadata && typeof metadata === "object") {
      return {
        ...(typeof entryId === "string" ? { entryId } : {}),
        metadata: metadata as Record<string, unknown>,
      };
    }
  } catch {
    // Reported below: the project's process wrote this, so its text stays out.
  }
  throw new Error("The page returned metadata that cannot be read");
}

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
 * and receives `components` instead of page props. An App component goes around
 * everything else and receives only what is inside it, also when it is MDX.
 * Specifiers are relative to the page's directory.
 */
export function createIsolatedPageEntrySource(
  pageSpecifier: string,
  layoutSpecifiers: readonly string[],
  appSpecifier?: string,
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
  const appImport = appSpecifier === undefined
    ? ""
    : `import * as AppModule from ${JSON.stringify(appSpecifier)};`;
  const appComponent = appSpecifier === undefined
    ? "undefined"
    : `component(AppModule, ${JSON.stringify(appSpecifier)})`;
  const key = JSON.stringify(ISOLATED_LAYOUT_PROPS_KEY);
  const errorKey = JSON.stringify(ISOLATED_ERROR_KEY);
  const loadingKey = JSON.stringify(ISOLATED_LOADING_KEY);
  const clientLayoutsKey = JSON.stringify(ISOLATED_CLIENT_LAYOUTS_KEY);
  const metadataKey = JSON.stringify(ISOLATED_METADATA_KEY);
  const entryIdKey = JSON.stringify(ISOLATED_ENTRY_ID_KEY);
  return `import { createElement, Suspense, use } from "react";
${imports.join("\n")}
${appImport}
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
  const Content = namespace.MDXContent || namespace.default;
  if (!Content) throw new Error("No content exported from " + specifier);
  return Content;
}
const entryId = crypto.randomUUID();
const encodeMetadata = ${encodeMetadata.toString()};
async function readMetadata(namespace, context) {
  let collected = {};
  let usedEntry = null;
  try {
    const { metadata } = namespace;
    if (metadata && typeof metadata === "object") collected = { ...metadata };
    if (typeof namespace.generateMetadata === "function") {
      usedEntry = entryId;
      const generated = await namespace.generateMetadata(context);
      if (generated && typeof generated === "object") collected = { ...collected, ...generated };
    }
  } catch (error) {
    // React waits for anything thrown that has a \`then\`, so throw an error of our own.
    const failure = new Error(error instanceof Error ? error.message : String(error));
    if (error instanceof Error) failure.stack = error.stack;
    throw failure;
  }
  try {
    // A quote is the one character that this leaves and markup escapes.
    return encodeURIComponent(JSON.stringify([usedEntry, encodeMetadata(collected)]))
      .replaceAll("'", "%27");
  } catch {
    throw new Error(${
    JSON.stringify(`${UNSUPPORTED_RENDER_PREFIX} metadata values other than plain data yet`)
  });
  }
}
// The parent starts the reading, so it runs once however often this one waits.
const Metadata = ({ reading }) => createElement("p", null, use(reading));
function contentLayout(namespace) {
  return namespace.MDXLayout || namespace.MainLayout || namespace.default;
}
// Read in a function: the bundler warns about a direct read of a missing export.
const hasMetadata = (namespace) => Boolean(namespace.metadata || namespace.generateMetadata);
const exportsMetadata = ${isContentModulePath(pageSpecifier)} && hasMetadata(Module0);
const [Page, ...layouts] = [${components.join(", ")}];
const App = ${appComponent};
// Content receives \`components\` in place of props. A layout may add props to
// the element it is given, so that element is the content itself.
const isContent = ${JSON.stringify(specifiers.map(isContentModulePath))};
export default function VeryfrontIsolatedPage(props) {
  if (props[${metadataKey}]) {
    return createElement(Metadata, { reading: readMetadata(Module0, props[${metadataKey}]) });
  }
  const {
    [${key}]: layoutProps = [],
    [${loadingKey}]: loading = false,
    [${clientLayoutsKey}]: clientLayouts,
    [${errorKey}]: error,
    [${entryIdKey}]: metadataEntryId,
    ...pageProps
  } = props;
  if (exportsMetadata && metadataEntryId === undefined) {
    throw new Error(${
    JSON.stringify(`${UNSUPPORTED_RENDER_PREFIX} the way an MDX page exports its metadata yet`)
  });
  }
  if (metadataEntryId && metadataEntryId !== entryId) throw new Error(${
    JSON.stringify(ISOLATED_ENTRY_REPLACED)
  });
  if (error) {
    const shown = new Error(error.message);
    shown.name = error.name;
    if (error.boundary) Object.assign(pageProps, { error: shown, reset() {} });
    else pageProps.err = shown;
  }
  let element = createElement(Page, isContent[0] ? { components: {} } : pageProps);
  if (error?.boundary && error.marker) {
    element = createElement("veryfront-client-boundary", error.marker, element);
  }
  const Loading = loading ? layouts.at(-1) : undefined;
  const count = Loading ? layouts.length - 1 : layouts.length;
  for (let index = 0; index <= count; index++) {
    if (index === clientLayouts) {
      element = createElement("div", { id: ${JSON.stringify(CLIENT_PAGE_ISLAND_ID)} }, element);
    }
    if (index === count) break;
    const props = isContent[index + 1] ? { components: {} } : layoutProps[index] ?? {};
    // A Markdown layout without content of its own adds nothing.
    if (layouts[index]) element = createElement(layouts[index], props, element);
  }
  if (App) element = createElement(App, { children: element });
  return Loading
    ? createElement(Suspense, { fallback: createElement(Loading, {}) }, element)
    : element;
}
`;
}
