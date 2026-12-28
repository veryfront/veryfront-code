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

/** Characters that a URL path holds as they are. */
const PLAIN_CHARACTER = /[A-Za-z0-9\-._~!$&'()*+,;=:@[\]|]/;

function normalizeEncoding(encoded: string): string {
  const character = String.fromCharCode(Number.parseInt(encoded.slice(1), 16));
  return PLAIN_CHARACTER.test(character) ? character : encoded.toUpperCase();
}

/** The address as it is normally written, without the slashes that routes ignore. */
export function getPageAddress(requestUrl: string): string {
  const url = new URL(requestUrl);
  let pathname = url.pathname
    .replace(/%[0-9a-f]{2}/gi, normalizeEncoding)
    .replace(/\/{2,}/g, "/");
  if (pathname !== "/" && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
  if (pathname === url.pathname) return requestUrl;
  url.pathname = pathname;
  return url.href;
}

/** Whether the browser would only repeat the request. The scheme may change on the way here. */
function redirectsTo(response: Response | undefined, requestUrl: string): response is Response {
  const location = response?.headers.get("location");
  if (!response || !location || !REDIRECT_STATUSES.has(response.status)) return false;
  if (!URL.canParse(location, requestUrl)) return false;
  const target = new URL(location, requestUrl);
  const { host, pathname, search } = new URL(requestUrl);
  return target.host === host && target.pathname === pathname && target.search === search;
}

/**
 * Ask middleware once, with the page's own address. If it answers with a redirect
 * to the address that was requested, ask again with that address. The browser would
 * otherwise repeat the request without end.
 */
export async function askForPageAddress(
  requestUrl: string,
  ask: AskMiddleware,
  next: () => Promise<Response | undefined>,
): Promise<Response | undefined> {
  const pageAddress = getPageAddress(requestUrl);
  if (pageAddress === requestUrl) return await ask(requestUrl, next);

  let continued = false;
  const answer = await ask(pageAddress, () => {
    continued = true;
    return next();
  });
  // The request must not reach its handler twice.
  if (continued || !redirectsTo(answer, requestUrl)) return answer;
  await answer.body?.cancel();
  return await ask(requestUrl, next);
}
