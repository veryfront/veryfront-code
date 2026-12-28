import { createProxyContextHeaders, type ProxyContext } from "./handler.ts";
import { type ProxyRequestInit, withProxyStreamingBodyDuplex } from "./request-init.ts";
import { getProxyRequestId } from "./logger.ts";
import { isControlPlaneRunDispatchPost } from "./retry.ts";
import { injectContext } from "./tracing.ts";

// A server can close an idle socket as the proxy reuses it. Losing the
// response does not prove that the runtime missed the POST. Pay for a fresh
// connection per execute or stream dispatch and keep other traffic pooled.
let runDispatchClient: Deno.HttpClient | undefined;

export function closeRunDispatchClient(): void {
  runDispatchClient?.close();
  runDispatchClient = undefined;
}

/**
 * Build the standalone proxy's renderer request from the canonical shared
 * context-header policy.
 *
 * Keeping the complete request-init boundary here prevents split mode from
 * drifting from combined mode when end-to-end or internal header policy
 * changes. Trace propagation is added only after untrusted hop-by-hop and
 * caller-supplied internal headers have been removed.
 */
export function createSplitForwardRequestInit(
  request: Request,
  context: ProxyContext,
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  pathname = new URL(request.url).pathname,
): ProxyRequestInit & { client?: Deno.HttpClient } {
  const headers = createProxyContextHeaders(request.headers, context);
  // The server adopts x-request-id as its own request ID. Sending the proxy's
  // makes a server error row share the ID of the proxy access row for the
  // same request, so a 5xx can be attributed to the component that failed.
  const requestId = getProxyRequestId();
  if (requestId) headers.set("x-request-id", requestId);
  injectContext(headers);
  const init = withProxyStreamingBodyDuplex({
    method: request.method,
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.any([signal, request.signal]),
  });
  if (
    isControlPlaneRunDispatchPost(request, pathname) &&
    typeof Deno !== "undefined" && typeof Deno.createHttpClient === "function"
  ) {
    runDispatchClient ??= Deno.createHttpClient({ poolMaxIdlePerHost: 0 });
    return { ...init, client: runDispatchClient };
  }
  return init;
}

/** Forward one attempt using the resolved upstream path for client selection. */
export function fetchSplitForwardRequest(
  serverUrl: URL,
  request: Request,
  context: ProxyContext,
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): Promise<Response> {
  const init = createSplitForwardRequestInit(request, context, body, signal, serverUrl.pathname);
  return fetch(serverUrl.toString(), init);
}
