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
 * Whether middleware answers with the page's own address plus a slash. Middleware sees
 * the same address again for that one, so the redirect repeats without end.
 */
export function addsSlash(response: Response | undefined, pageAddress: string): boolean {
  const location = response?.headers.get("location");
  if (!response || !location || !REDIRECT_STATUSES.has(response.status)) return false;
  if (!URL.canParse(location, pageAddress)) return false;
  const target = new URL(location, pageAddress).pathname;
  const { pathname } = new URL(pageAddress);
  return pathname !== "/" && target.endsWith("/") && normalizePath(target) === pathname;
}
