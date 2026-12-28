import { filterQueryParams } from "./keys/utils.ts";
import type { QueryParamCacheOptions } from "./keys/prefixes.ts";

/** Requests with inputs absent from their cache key must render independently. */
export function urlHasUnkeyedQueryParams(
  url: URL | undefined,
  options?: QueryParamCacheOptions,
): boolean {
  return url !== undefined &&
    filterQueryParams(url.searchParams, options).length !== url.searchParams.size;
}

/**
 * The request for the address that a shared cache entry stands for: without the query params
 * that its key leaves out. Returns null when the request already is for that address.
 */
export function getSharedCacheRequest(
  request: Request | undefined,
  url: URL,
  options?: QueryParamCacheOptions,
): { request: Request | undefined; url: URL } | null {
  if (!urlHasUnkeyedQueryParams(url, options)) return null;
  const address = new URL(url);
  address.search = new URLSearchParams(filterQueryParams(url.searchParams, options)).toString();
  return {
    url: address,
    request: request &&
      new Request(address, {
        method: request.method,
        headers: request.headers,
        signal: request.signal,
      }),
  };
}

const CACHE_NEUTRAL_COOKIES = new Set([
  "lb",
]);

export function requestHasCacheSensitiveState(req: Request): boolean {
  if (req.headers.has("authorization") || req.headers.has("x-api-key")) {
    return true;
  }

  const cookieHeader = req.headers.get("cookie");
  if (!cookieHeader) return false;

  return parseCookieNames(cookieHeader).some((name) => !isCacheNeutralCookieName(name));
}

export function isCacheNeutralCookieName(name: string): boolean {
  return CACHE_NEUTRAL_COOKIES.has(name.trim().toLowerCase());
}

function parseCookieNames(cookieHeader: string): string[] {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const separatorIndex = part.indexOf("=");
      return separatorIndex === -1 ? part : part.slice(0, separatorIndex).trim();
    })
    .filter(Boolean);
}
