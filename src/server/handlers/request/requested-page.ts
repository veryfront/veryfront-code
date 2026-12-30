/**
 * The page that a request for page data names. The handlers and the project's
 * middleware both read it here, so they mean the same page.
 *
 * @module server/handlers/request/requested-page
 */

import { isPageAddress } from "./route-visibility-policy.ts";

const DATA_PREFIX = "/_veryfront/data/";
const PAGE_DATA_PREFIX = "/_veryfront/page-data/";
const RSC_PREFIX = "/_veryfront/rsc/";

/** RSC endpoints without a page name that render the home page. */
const HOME_PAGE_TRANSPORTS = new Set(["render", "page", "payload"]);

function readName(pathname: string, prefix: string, extension: string): string | undefined {
  if (!pathname.startsWith(prefix)) return undefined;
  const name = pathname.slice(prefix.length);
  return name.endsWith(extension) ? name.slice(0, -extension.length) : name;
}

function readHomeAsIndex(name: string | undefined): string | undefined {
  return name === "index" ? "" : name;
}

/** The page of a `/_veryfront/data/` request. The home page is `index` there. */
export function readDataPage(pathname: string): string | undefined {
  return readHomeAsIndex(readName(pathname, DATA_PREFIX, ".json"));
}

/** The page of a `/_veryfront/page-data/` request. */
export function readPageDataPage(pathname: string): string | undefined {
  return readName(pathname, PAGE_DATA_PREFIX, ".json");
}

/** The page an RSC transport names, or undefined for the other endpoints. */
export function readRscPage(endpoint: string, searchParams: URLSearchParams): string | undefined {
  if (HOME_PAGE_TRANSPORTS.has(endpoint)) return "";
  const [, transport, page] = /^(render|page|stream)\/(.*)$/.exec(endpoint) ?? [];
  // A stream renders its `page` parameter when it has one, as a path.
  const streamed = transport === "stream" ? searchParams.get("page") : null;
  return streamed?.replace(/^\//, "") ?? page;
}

function readPage({ pathname, searchParams }: URL): string | undefined {
  if (pathname.startsWith(RSC_PREFIX)) {
    return readRscPage(pathname.slice(RSC_PREFIX.length), searchParams);
  }
  return readDataPage(pathname) ?? readPageDataPage(pathname);
}

/** Whether a request is for one of the RSC endpoints. */
export function isRscRequest(requestUrl: string): boolean {
  return new URL(requestUrl).pathname.startsWith(RSC_PREFIX);
}

/** Whether a request is for the data that the browser's router loads on a click. */
export function isPageDataRequest(requestUrl: string): boolean {
  const { pathname } = new URL(requestUrl);
  return pathname.startsWith(PAGE_DATA_PREFIX) || pathname.startsWith(DATA_PREFIX);
}

/** Where the data of a page is served. */
export function getPageDataUrl(pageUrl: string): string {
  const url = new URL(pageUrl);
  url.pathname = `${PAGE_DATA_PREFIX}${url.pathname.slice(1)}.json`;
  return url.href;
}

/**
 * The home page's address for the name `index`, which opens the home page unless there
 * is a page with that name. Undefined for other names.
 */
export function getIndexHomeUrl(requestUrl: string): string | undefined {
  const url = new URL(requestUrl);
  if (!/^index\/?$/.test(readPage(url) ?? "")) return undefined;
  url.pathname = "/";
  return url.href;
}

/**
 * The address of the page whose data is requested. Undefined for every other request,
 * and for a name that is no page address, which the handlers refuse.
 */
export function getRequestedPageUrl(requestUrl: string): string | undefined {
  const url = new URL(requestUrl);
  const page = readPage(url);
  if (page === undefined || !isPageAddress(page)) return undefined;
  url.pathname = `/${page}`;
  return url.href;
}
