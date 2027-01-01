import { PermitSemaphore } from "#veryfront/utils/permit-semaphore.ts";

const loadAdmission = new PermitSemaphore(4, { maxQueueSize: 256 });

import type { ProxyContext, ProxyRequestOptions } from "./handler.ts";
import { createProxyErrorResponse } from "./error-response.ts";
import { isReleaseAssetPath } from "./asset-handler.ts";
import {
  contentTypeForExtension,
  RELEASE_ASSET_MAX_SIZE_BYTES,
} from "#veryfront/release-assets/constants.ts";
import { readProxyResponseBytes, settleProxyResponseBody } from "./response-body.ts";
import { computeHashBytes } from "#veryfront/utils/hash-utils.ts";

export function parseRoutedAssets(raw: string | undefined): boolean {
  if (raw === undefined || raw === "" || raw === "false") return false;
  if (raw === "true") return true;
  throw new TypeError("VERYFRONT_PROXY_ROUTED_ASSETS must be exactly true or false");
}

interface RoutedAssetOptions {
  apiBaseUrl: string;
  resolveContext: (req: Request, options: ProxyRequestOptions) => Promise<ProxyContext>;
  fetchImpl?: typeof fetch;
}

function empty(status: number): Response {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

/** Resolve a routed asset request and retain the upstream response policy. */
export async function handleRoutedAssetRequest(
  req: Request,
  url: URL,
  options: RoutedAssetOptions,
): Promise<Response | null> {
  if (!isReleaseAssetPath(url.pathname)) return null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    const response = empty(405);
    response.headers.set("Allow", "GET, HEAD");
    return response;
  }
  const match = /^\/_vf\/assets\/([0-9a-f]{64})\.(js|css)$/.exec(url.pathname);
  if (!match) return empty(400);
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]);
  let admitted = false;
  try {
    const context = await options.resolveContext(new Request(req, { signal }), { url });
    if (context.error) return createProxyErrorResponse(context.error, req);
    if (context.isLocalProject) return null;
    if (!context.projectId || !context.token) return empty(404);
    const base = new URL(options.apiBaseUrl);
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    const upstream = new URL(`release-assets/${match[1]}`, base);
    upstream.searchParams.set("project_id", context.projectId);
    admitted = await loadAdmission.tryAcquire(Number.POSITIVE_INFINITY, { signal });
    if (!admitted) return empty(503);
    const response = await (options.fetchImpl ?? fetch)(upstream, {
      headers: { Authorization: `Bearer ${context.token}` },
      signal,
      redirect: "error",
    });
    return await routedAssetResponse(
      response,
      req.method,
      match[1]!,
      match[2] as "js" | "css",
      signal,
    );
  } catch {
    if (req.signal.aborted) return empty(499);
    return empty(signal.aborted ? 504 : 502);
  } finally {
    if (admitted) loadAdmission.release();
  }
}

async function routedAssetResponse(
  response: Response,
  method: string,
  hash: string,
  extension: "js" | "css",
  signal: AbortSignal,
): Promise<Response> {
  if (!response.ok || response.headers.get("x-veryfront-asset-protocol") !== "1") {
    await settleProxyResponseBody(response);
    return empty(
      response.status === 401 || response.status === 403 || response.status === 404 ? 404 : 502,
    );
  }
  const expectedType = contentTypeForExtension(extension);
  if (response.headers.get("content-type")?.split(";")[0]?.trim() !== expectedType) {
    await settleProxyResponseBody(response);
    return empty(502);
  }
  const bytes = await readProxyResponseBytes(response, RELEASE_ASSET_MAX_SIZE_BYTES, signal);
  if (await computeHashBytes(bytes) !== hash) return empty(502);
  return new Response(method === "HEAD" ? null : bytes, {
    headers: {
      "Content-Type": expectedType!,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control":
        response.headers.get("cache-control") === "public, max-age=31536000, immutable"
          ? "public, max-age=31536000, immutable"
          : "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
