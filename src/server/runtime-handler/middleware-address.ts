/**
 * The address that a project's middleware checks: the page's own address.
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

/**
 * Whether the query names an address or a part of the path, for example a page to go
 * back to. The text is read as the path of a redirect would be.
 */
function isAddressInQuery(url: URL): boolean {
  const segments = new Set(normalizePath(url.pathname).split("/"));
  for (const text of [...url.searchParams].flat()) {
    if (text.includes("/") || text.includes("\\")) return true;
    const segment = text.replace(/[\t\r\n]/g, "").trim().replace(/^https?:/i, "");
    const { pathname } = new URL(`http://localhost/${segment}`);
    if (segment !== "" && segments.has(normalizePath(pathname).slice(1))) return true;
  }
  return false;
}

/**
 * Whether middleware wants the page at the address that was requested, for example
 * with a slash. The redirect starts from the address that middleware saw. The scheme can
 * differ behind a proxy, and middleware may leave out a query that names no address.
 */
function asksForRequestedAddress(
  response: Response | undefined,
  request: Request,
  pageAddress: string,
): response is Response {
  const location = response?.headers.get("location");
  if (!response || !location || !REDIRECT_STATUSES.has(response.status)) return false;
  // This one always continues with another request.
  if (response.status === 303 && request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  if (!URL.canParse(location, pageAddress)) return false;
  const target = new URL(location, pageAddress);
  const requested = new URL(request.url);
  const isSameQuery = target.search === requested.search ||
    (target.search === "" && !isAddressInQuery(requested));
  return target.host === requested.host && target.pathname === requested.pathname &&
    isSameQuery &&
    target.username === "" && target.password === "";
}

/**
 * Ask middleware once, with the page's own address. If it answers with a redirect
 * to the address that was requested, ask again with that address. The browser would
 * otherwise repeat the request without end.
 */
export async function askForPageAddress(
  request: Request,
  ask: AskMiddleware,
  next: () => Promise<Response | undefined>,
): Promise<Response | undefined> {
  const pageAddress = getPageAddress(request.url);
  if (pageAddress === request.url) return await ask(request.url, next);

  let continued = false;
  const answer = await ask(pageAddress, () => {
    continued = true;
    return next();
  });
  // The request must not reach its handler twice.
  if (continued || !asksForRequestedAddress(answer, request, pageAddress)) return answer;
  // Not awaited: a copy of a response can wait for whoever holds the other copy.
  answer.body?.cancel().catch(() => {});
  return await ask(request.url, next);
}
