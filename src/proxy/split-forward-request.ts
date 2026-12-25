import { createProxyContextHeaders, type ProxyContext } from "./handler.ts";
import { type ProxyRequestInit, withProxyStreamingBodyDuplex } from "./request-init.ts";
import { isControlPlaneRunExecutePost } from "./retry.ts";
import { injectContext } from "./tracing.ts";

// A server can close an idle connection just as the proxy reuses it. Once
// written, an execute POST cannot safely be replayed, even if fetch reports
// "connection closed before message completed". Keep the default pool for
// other traffic and never retain idle sockets for these dispatches.
let runExecuteClient: Deno.HttpClient | undefined;

export function closeRunExecuteClient(): void {
  runExecuteClient?.close();
  runExecuteClient = undefined;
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
  injectContext(headers);
  const init = withProxyStreamingBodyDuplex({
    method: request.method,
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.any([signal, request.signal]),
  });
  if (
    isControlPlaneRunExecutePost(request, pathname) &&
    typeof Deno !== "undefined" && typeof Deno.createHttpClient === "function"
  ) {
    runExecuteClient ??= Deno.createHttpClient({ poolMaxIdlePerHost: 0 });
    return { ...init, client: runExecuteClient };
  }
  return init;
}
