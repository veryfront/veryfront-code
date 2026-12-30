/**
 * Page data requested at the page's own address.
 *
 * The browser sends the cookies of the page there, also those that are limited to its
 * path. The query parameter keeps the address apart from the page's, and the header
 * tells a request of the browser's router from an address that a visitor opens.
 *
 * @module server/runtime-handler/page-data-request
 */

import {
  DOCUMENT_STATE_HEADER,
  DOCUMENT_STATE_REQUEST_HEADER,
  hasPageAddressParam,
  PAGE_ADDRESS,
  PAGE_DATA_HEADER,
  PAGE_DATA_REQUEST_HEADER,
  withoutPageAddressParam,
} from "#veryfront/routing/page-data-address.ts";
import { inheritIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import { inheritRequestPeerProvenance } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { getPageDataUrl } from "../handlers/request/requested-page.ts";

/** Whether page data is requested at the page's own address. */
export function isAtPageAddress(request: Request): boolean {
  return request.headers.get(PAGE_DATA_HEADER) === PAGE_ADDRESS;
}

function copyRequest(request: Request, url: string, isPageData = false): Request {
  const copy = new Request(url, request);
  const documentState = request.headers.get(DOCUMENT_STATE_REQUEST_HEADER);
  for (const name of [PAGE_DATA_REQUEST_HEADER, DOCUMENT_STATE_REQUEST_HEADER]) {
    copy.headers.delete(name);
  }
  copy.headers.delete(DOCUMENT_STATE_HEADER);
  if (isPageData) {
    copy.headers.set(PAGE_DATA_HEADER, PAGE_ADDRESS);
    if (documentState !== null) copy.headers.set(DOCUMENT_STATE_HEADER, documentState);
  } else copy.headers.delete(PAGE_DATA_HEADER);
  return inheritIngressCredentials(request, inheritRequestPeerProvenance(request, copy));
}

/**
 * The request to answer: for the page's data, or for the page if a visitor opens the
 * address. The parameter is gone in both. Every other request is returned as it is.
 */
export function readPageDataRequest(request: Request): Request {
  const isRead = request.method === "GET" || request.method === "HEAD";
  if (!isRead || !hasPageAddressParam(request.url)) {
    // Only the server may say that an address was the page's own.
    return request.headers.has(PAGE_DATA_HEADER) ? copyRequest(request, request.url) : request;
  }
  const pageUrl = withoutPageAddressParam(request.url);
  return request.headers.get(PAGE_DATA_REQUEST_HEADER) === PAGE_ADDRESS
    ? copyRequest(request, getPageDataUrl(pageUrl), true)
    : copyRequest(request, pageUrl);
}

/** Headers that let a browser or a CDN store an answer. */
const CACHE_HEADER =
  /^(?:etag|expires|last-modified|surrogate-(?:control|key)|(?:.+-)?cdn-cache-control|edge-control|x-accel-expires)$/;

/** Page data must never be stored under an address that also opens the page. */
export function keepOutOfCaches(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const name of response.headers.keys()) {
    if (CACHE_HEADER.test(name)) headers.delete(name);
  }
  headers.set("cache-control", "private, no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
