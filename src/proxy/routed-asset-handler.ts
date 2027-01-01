import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { PermitSemaphore } from "#veryfront/utils/permit-semaphore.ts";

import type { ProxyContext, ProxyRequestOptions } from "./handler.ts";
import { buildReleaseAssetUpstreamUrl, isReleaseAssetPath } from "./asset-handler.ts";
import {
  contentTypeForExtension,
  RELEASE_ASSET_IMMUTABLE_MAX_AGE_SECONDS,
  RELEASE_ASSET_MAX_SIZE_BYTES,
} from "#veryfront/release-assets/constants.ts";
import { readProxyResponseBytes, settleProxyResponseBody } from "./response-body.ts";
import { computeHashBytes } from "#veryfront/utils/hash-utils.ts";

interface AssetResult {
  status: number;
  bytes?: Uint8Array<ArrayBuffer>;
  contentType?: string;
  public: boolean;
}
interface SharedLoad {
  controller: AbortController;
  promise: Promise<AssetResult>;
  consumers: number;
  settled: boolean;
}
class AssetLoadTimeoutError extends Error {}

const loads = new Map<string, SharedLoad>();
const publicPolicy = `public, max-age=${RELEASE_ASSET_IMMUTABLE_MAX_AGE_SECONDS}, immutable`;
const loadAdmission = new PermitSemaphore(4, { maxQueueSize: 256 });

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
  return new Response(null, {
    status,
    headers: { "Cache-Control": "no-store", ...(status === 503 ? { "Retry-After": "1" } : {}) },
  });
}

function routingErrorResponse(error: NonNullable<ProxyContext["error"]>): Response {
  if (error.redirectUrl) return empty(401);
  if (error.slug === "release-not-found" || error.slug === "project-not-found") return empty(404);
  return empty(error.status);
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
  const deadline = new AbortController();
  const timer = runOutsideRequests(() => setTimeout(() => deadline.abort(), 10_000));
  const signal = AbortSignal.any([req.signal, deadline.signal]);
  try {
    const context = await awaitAbortable(
      options.resolveContext(new Request(req, { signal }), { url }),
      signal,
    );
    if (context.error) return routingErrorResponse(context.error);
    if (context.isLocalProject) return null;
    if (!context.projectId || !context.token) return empty(404);
    const upstream = new URL(buildReleaseAssetUpstreamUrl(options.apiBaseUrl, match[1]!));
    upstream.searchParams.set("project_id", context.projectId);
    const key = JSON.stringify([upstream.toString(), context.token, match[2]]);
    const asset = await sharedAsset(
      key,
      signal,
      (loadSignal) =>
        loadAsset(
          upstream,
          context.token!,
          match[1]!,
          match[2] as "js" | "css",
          loadSignal,
          options.fetchImpl ?? fetch,
        ),
    );
    return assetResponse(asset, req.method, context.environmentProtected !== false);
  } catch (error) {
    if (req.signal.aborted) return empty(499);
    return empty(signal.aborted || error instanceof AssetLoadTimeoutError ? 504 : 502);
  } finally {
    clearTimeout(timer);
  }
}

function assetResponse(asset: AssetResult, method: string, gated: boolean): Response {
  if (asset.status !== 200 || !asset.bytes) return empty(asset.status);
  return new Response(method === "HEAD" ? null : asset.bytes, {
    headers: {
      "Content-Type": asset.contentType!,
      "Content-Length": String(asset.bytes.byteLength),
      "Cache-Control": asset.public && !gated ? publicPolicy : "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function createLoad(key: string, load: (signal: AbortSignal) => Promise<AssetResult>): SharedLoad {
  const controller = new AbortController();
  const timer = runOutsideRequests(() =>
    setTimeout(() => controller.abort(new AssetLoadTimeoutError()), 30_000)
  );
  const promise = Promise.resolve().then(() => load(controller.signal)).finally(() => {
    clearTimeout(timer);
    task.settled = true;
    if (loads.get(key) === task) loads.delete(key);
  });
  const task: SharedLoad = { controller, promise, consumers: 0, settled: false };
  loads.set(key, task);
  return task;
}

async function sharedAsset(
  key: string,
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<AssetResult>,
): Promise<AssetResult> {
  const task = loads.get(key) ?? createLoad(key, load);
  task.consumers++;
  try {
    return await awaitAbortable(task.promise, signal);
  } finally {
    task.consumers--;
    if (task.consumers === 0 && !task.settled) {
      if (loads.get(key) === task) loads.delete(key);
      task.controller.abort();
    }
  }
}

async function loadAsset(
  url: URL,
  token: string,
  hash: string,
  extension: "js" | "css",
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<AssetResult> {
  const admitted = await loadAdmission.tryAcquire(Number.POSITIVE_INFINITY, { signal });
  if (!admitted) return { status: 503, public: false };
  try {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
      redirect: "error",
    });
    return await readAsset(response, hash, extension, signal);
  } finally {
    loadAdmission.release();
  }
}

function isPublicPolicy(policy: string | null): boolean {
  const directives = policy?.toLowerCase().split(",").map((value) => value.trim()) ?? [];
  return directives.length === 3 &&
    ["public", "immutable", `max-age=${RELEASE_ASSET_IMMUTABLE_MAX_AGE_SECONDS}`].every((value) =>
      directives.includes(value)
    );
}

async function readAsset(
  response: Response,
  hash: string,
  extension: "js" | "css",
  signal: AbortSignal,
): Promise<AssetResult> {
  if (!response.ok || response.headers.get("x-veryfront-asset-protocol") !== "1") {
    await settleProxyResponseBody(response);
    return { status: [401, 403, 404].includes(response.status) ? 404 : 502, public: false };
  }
  const contentType = contentTypeForExtension(extension);
  if (response.headers.get("content-type")?.split(";")[0]?.trim() !== contentType) {
    await settleProxyResponseBody(response);
    return { status: 502, public: false };
  }
  const bytes = await readProxyResponseBytes(response, RELEASE_ASSET_MAX_SIZE_BYTES, signal);
  if (await computeHashBytes(bytes) !== hash) return { status: 502, public: false };
  return {
    status: 200,
    bytes,
    contentType,
    public: isPublicPolicy(response.headers.get("cache-control")),
  };
}
