import { ErrorPages } from "../server/utils/error-html.ts";
import type { ProxyContext } from "./handler.ts";

type ProxyError = NonNullable<ProxyContext["error"]>;

function createNonCacheableHeaders(contentType?: string): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (contentType) headers.set("Content-Type", contentType);
  return headers;
}

export function jsonErrorResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: createNonCacheableHeaders("application/json; charset=utf-8"),
  });
}

/** The weight a request's Accept header gives one exact media type; 0 when absent. */
function acceptQuality(accept: string, mediaType: string): { q: number; index: number } {
  const ranges = accept.split(",");
  for (let index = 0; index < ranges.length; index++) {
    const [type, ...params] = ranges[index]!.split(";").map((part) => part.trim().toLowerCase());
    if (type !== mediaType) continue;
    const qParam = params.find((param) => param.startsWith("q="));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    return { q: Number.isFinite(q) && q >= 0 && q <= 1 ? q : 0, index };
  }
  return { q: 0, index: -1 };
}

/**
 * Whether the response will be shown to a person as a page.
 *
 * A browser states it with `Sec-Fetch-Mode`, and that header decides whenever
 * it is present: `fetch()` and XHR never send `navigate`. Without it, only a
 * GET or HEAD that names `text/html` and ranks it above JSON counts, so a
 * client that accepts anything keeps the JSON body.
 */
export function isBrowserNavigation(request: Request): boolean {
  const fetchMode = request.headers.get("Sec-Fetch-Mode");
  if (fetchMode !== null) return fetchMode.trim().toLowerCase() === "navigate";

  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const accept = request.headers.get("Accept");
  if (!accept) return false;
  const html = acceptQuality(accept, "text/html");
  if (html.q <= 0) return false;
  const json = acceptQuality(accept, "application/json");
  return html.q > json.q || (html.q === json.q && (json.index === -1 || html.index < json.index));
}

export function createProxyErrorResponse(error: ProxyError, request?: Request): Response {
  if (error.redirectUrl) {
    const headers = createNonCacheableHeaders();
    headers.set("Location", error.redirectUrl);
    headers.set("Referrer-Policy", "no-referrer");
    return new Response(null, {
      status: 302,
      headers,
    });
  }

  if (error.slug === "release-not-found" || error.slug === "project-not-found") {
    return new Response(ErrorPages.notFound(undefined, { branded: true }), {
      status: 404,
      headers: createNonCacheableHeaders("text/html; charset=utf-8"),
    });
  }

  // A visitor the access gate refused. Navigations get a page with a way to
  // switch account; every other client keeps the JSON body. Both vary on
  // Accept because the same address answers in either form.
  if (error.status === 403 && error.switchAccountUrl) {
    if (request && isBrowserNavigation(request)) {
      const headers = createNonCacheableHeaders("text/html; charset=utf-8");
      headers.set("Vary", "Accept");
      headers.set("Referrer-Policy", "no-referrer");
      return new Response(ErrorPages.accessDenied(error.switchAccountUrl), {
        status: 403,
        headers,
      });
    }
    const response = jsonErrorResponse(error.status, {
      error: error.message,
      status: error.status,
    });
    response.headers.set("Vary", "Accept");
    return response;
  }

  return jsonErrorResponse(error.status, {
    error: error.message,
    status: error.status,
  });
}
