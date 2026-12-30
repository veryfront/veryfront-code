/**
 * The address that a project's middleware checks with `middleware.normalizeUrl`:
 * the page's own address.
 *
 * A route also opens with one trailing slash, with characters encoded that need no
 * encoding and, if it takes several segments, with doubled slashes. Middleware is
 * asked about the one normal way to write the address, so that a check on `/admin`
 * covers `/admin/` too.
 *
 * @module server/runtime-handler/middleware-address
 */

import { PAGE_ADDRESS, PAGE_DATA_HEADER } from "#veryfront/routing/page-data-address.ts";
import { isPageDataRequest } from "../handlers/request/requested-page.ts";
import { isFollowableRedirect } from "../handlers/request/module/page-data-endpoint-handler.ts";
import { DEPENDENCY_PINS_HEADER } from "../handlers/utils/dependency-snapshot-protocol.ts";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Characters that a URL path holds as they are, in every runtime. */
const PLAIN_CHARACTER = /[A-Za-z0-9\-._~!$&'()*+,;=:@[\]|]/;

function normalizeEncoding(encoded: string): string {
  const character = String.fromCharCode(Number.parseInt(encoded.slice(1), 16));
  return PLAIN_CHARACTER.test(character) ? character : encoded.toUpperCase();
}

/** A route gets a segment that can't be decoded as it is, so its `%` is plain text. */
function normalizeSegment(segment: string): string {
  try {
    decodeURIComponent(segment);
    return segment;
  } catch {
    return segment.replaceAll("%", "%25");
  }
}

function normalizePath(pathname: string): string {
  const normalized = pathname
    .split("/").map(normalizeSegment).join("/")
    .replaceAll("^", "%5E")
    .replace(/%[0-9a-f]{2}/gi, normalizeEncoding)
    .replace(/\/{2,}/g, "/");
  return normalized !== "/" && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/** The address as it is normally written, without the slashes that routes ignore. */
export function getPageAddress(requestUrl: string): string {
  const url = new URL(requestUrl);
  const pathname = normalizePath(url.pathname);
  if (pathname === url.pathname) return url.href;
  url.pathname = pathname;
  return url.href;
}

function isRedirect(response: Response | undefined): boolean {
  return response !== undefined && REDIRECT_STATUSES.has(response.status);
}

/** The answer to a request for page data that middleware does not let through. */
export function refusePageData(method: string): Response {
  return createPageDataResponse(method, 403, { error: "Page not available", status: 403 });
}

/** The browser's router asks at the page's own address instead. */
export function sendToPageAddress(method: string): Response {
  const response = refusePageData(method);
  response.headers.set(PAGE_DATA_HEADER, PAGE_ADDRESS);
  return response;
}

function createPageDataResponse(method: string, status: number, data: unknown): Response {
  return new Response(method === "HEAD" ? null : JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** A relative redirect counts from the address middleware was asked about. */
function resolveRelativeRedirect(location: string, pageUrl: string): string {
  if (/^(?:[a-z][a-z\d+.-]*:|[/\\])/i.test(location) || !URL.canParse(location, pageUrl)) {
    return location;
  }
  const { pathname, search, hash } = new URL(location, pageUrl);
  return `${pathname}${search}${hash}`;
}

/**
 * Sends the browser where middleware leads the page, with its cookies. The payload is the
 * one for a redirect of the page itself.
 */
function createPageDataRedirect(
  answer: Response,
  request: Request,
  pageUrl: string,
): Response | undefined {
  const location = answer.headers.get("location") ?? "";
  const destination = resolveRelativeRedirect(location, pageUrl);
  // `//host/x` is no way for a page's own data, but middleware may lead the page there. Only
  // as it is written: `.//host/x` is a path of this site.
  const isOtherHost = /^[/\\]{2}/.test(location);
  if (!isOtherHost && destination.startsWith("//")) return undefined;
  const target = isOtherHost && URL.canParse(location, pageUrl)
    ? new URL(location, pageUrl).href
    : destination;
  if (!isFollowableRedirect(target)) return undefined;
  const snapshot = request.headers.get(DEPENDENCY_PINS_HEADER);
  const response = createPageDataResponse(request.method, 200, {
    redirect: { destination, permanent: answer.status === 301 || answer.status === 308 },
    // The browser only takes a payload for the versions that its document has.
    ...(snapshot?.startsWith("on:") ? { dependencyPinningCacheKey: snapshot } : {}),
  });
  const cleared = answer.headers.get("clear-site-data");
  if (cleared) response.headers.set("clear-site-data", cleared);
  for (const cookie of answer.headers.getSetCookie()) {
    response.headers.append("set-cookie", cookie);
  }
  return response;
}

/**
 * The answer to a request for page data. Only an answer that comes from the page counts as
 * data. A redirect is passed on where the browser can follow it. Everything else that
 * middleware can answer is for the page itself: on 403 the browser loads that.
 */
export function toPageDataAnswer(
  answer: Response | undefined,
  isFromPage: boolean,
  request: Request,
  pageUrl: string,
): Response | undefined {
  if (!isFromPage || isRedirect(answer)) {
    const redirect = isPageDataRequest(request.url) && answer !== undefined && isRedirect(answer)
      ? createPageDataRedirect(answer, request, pageUrl)
      : undefined;
    return redirect ?? refusePageData(request.method);
  }
  const cacheControl = answer?.headers.get("cache-control");
  if (!answer || !cacheControl || !/\bpublic\b/i.test(cacheControl)) return answer;
  // Middleware may let only some visitors see the page, so no shared cache may keep it.
  const headers = new Headers(answer.headers);
  headers.set("cache-control", cacheControl.replace(/\bpublic\b/i, "private"));
  return new Response(answer.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  });
}

/** Whether a redirect leads to the address that the visitor requested. */
export function leadsToRequest(response: Response | undefined, requestUrl: string): boolean {
  const location = response?.headers.get("location");
  if (!location || !isRedirect(response) || !URL.canParse(location, requestUrl)) return false;
  const target = new URL(location, requestUrl);
  target.hash = "";
  return target.href === requestUrl;
}

/**
 * Whether a redirect leads to the page's own address plus a slash. Middleware sees the
 * same address again for that one, so the redirect repeats without end. A browser reads
 * a relative redirect from the address it requested.
 */
export function addsSlash(response: Response | undefined, requestUrl: string): boolean {
  const location = response?.headers.get("location");
  if (!location || !isRedirect(response)) return false;
  if (!URL.canParse(location, requestUrl)) return false;
  const target = new URL(location, requestUrl);
  const page = new URL(getPageAddress(requestUrl));
  return page.pathname !== "/" && target.origin === page.origin &&
    target.pathname.endsWith("/") && normalizePath(target.pathname) === page.pathname;
}
