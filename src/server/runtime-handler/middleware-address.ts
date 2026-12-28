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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Runs the project's middleware for a request, as if it came for `url`. */
export type AskMiddleware = (
  url: string,
  next: () => Promise<Response | undefined>,
) => Promise<Response | undefined>;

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

/**
 * Write a `Referer` as its page's own address. Middleware that sends a visitor back
 * then compares two addresses that are written the same way. Browsers send a full
 * address, so anything else is left out.
 */
export function normalizeReferer(headers: Headers): void {
  const referer = headers.get("referer");
  if (!referer) return;
  if (URL.canParse(referer)) headers.set("referer", getPageAddress(referer));
  else headers.delete("referer");
}

/** What a redirect that adds a slash to the page's own address changes besides. */
export type SlashRedirectChange = "origin" | "encoding" | "query";

interface SlashRedirect {
  changes: SlashRedirectChange[];
  /** Whether it leads to exactly the address that was requested. */
  isRequested: boolean;
}

/**
 * Whether middleware redirects to the page's own address with a slash.
 * The redirect starts from the address that middleware saw.
 */
function findSlashRedirect(
  response: Response | undefined,
  request: Request,
  pageAddress: string,
): SlashRedirect | undefined {
  const location = response?.headers.get("location");
  if (!response || !location || !REDIRECT_STATUSES.has(response.status)) return undefined;
  // This one always continues with another request.
  if (response.status === 303 && request.method !== "GET" && request.method !== "HEAD") {
    return undefined;
  }
  if (!URL.canParse(location, pageAddress)) return undefined;
  const target = new URL(location, pageAddress);
  const requested = new URL(request.url);
  const { pathname } = new URL(pageAddress);
  if (!target.pathname.endsWith("/") || normalizePath(target.pathname) !== pathname) {
    return undefined;
  }
  const changes: SlashRedirectChange[] = [];
  if (target.origin !== requested.origin || target.username !== "" || target.password !== "") {
    changes.push("origin");
  }
  if (target.pathname !== `${pathname}/`) changes.push("encoding");
  if (target.search !== requested.search) changes.push("query");
  return { changes, isRequested: !changes.length && target.pathname === requested.pathname };
}

/**
 * A browser reads a relative redirect from the address it requested, middleware
 * wrote it for the address it saw. Start the target from the root if the two differ.
 */
function resolveRedirect(
  response: Response | undefined,
  request: Request,
  pageAddress: string,
): Response | undefined {
  const location = response?.headers.get("location");
  if (!response || !location || !REDIRECT_STATUSES.has(response.status)) return response;
  if (!URL.canParse(location, pageAddress)) return response;
  const target = new URL(location, pageAddress);
  if (!URL.canParse(location, request.url)) return response;
  if (new URL(location, request.url).href === target.href) return response;
  const headers = new Headers(response.headers);
  // Two slashes at the start would name another host.
  const pathname = target.pathname.replace(/^\/+/, "/");
  headers.set("location", `${pathname}${target.search}${target.hash}`);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Ask middleware once, with the page's own address. If it answers with a redirect
 * that only adds the requested slash and keeps the query, ask again with the
 * requested address, and that answer is final. The browser would otherwise repeat
 * the request without end.
 */
export async function askForPageAddress(
  request: Request,
  ask: AskMiddleware,
  next: () => Promise<Response | undefined>,
  onOtherRedirect?: (path: string, changes: SlashRedirectChange[]) => void,
): Promise<Response | undefined> {
  const pageAddress = getPageAddress(request.url);
  if (pageAddress === request.url) return await ask(request.url, next);

  let continued = false;
  let pageLocation: string | null | undefined;
  const answer = await ask(pageAddress, async () => {
    continued = true;
    const response = await next();
    pageLocation = response?.headers.get("location");
    return response;
  });
  if (continued) {
    // The request must not reach its handler twice. The page wrote its own redirect
    // for the requested address, middleware wrote one for the address it saw.
    const isFromPage = answer?.headers.get("location") === pageLocation;
    return isFromPage ? answer : resolveRedirect(answer, request, pageAddress);
  }
  const redirect = findSlashRedirect(answer, request, pageAddress);
  if (redirect?.changes.length) {
    onOtherRedirect?.(new URL(pageAddress).pathname, redirect.changes);
  }
  if (!redirect?.isRequested) return resolveRedirect(answer, request, pageAddress);
  // Not awaited: a copy of a response can wait for whoever holds the other copy.
  answer?.body?.cancel().catch(() => {});
  return await ask(request.url, next);
}
