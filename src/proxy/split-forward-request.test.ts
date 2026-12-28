import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { _resetShimForTests, propagation } from "#veryfront/observability/tracing/api-shim.ts";
import type { ProxyContext } from "./handler.ts";
import { runWithProxyRequestContext } from "./logger.ts";
import { createSplitForwardRequestInit } from "./split-forward-request.ts";

function previewContext(): ProxyContext {
  return {
    token: "trusted-token",
    projectSlug: "project",
    projectId: "project-id",
    environmentId: "environment-id",
    environmentName: "preview",
    environment: "preview",
    contentSourceId: "preview-main",
    host: "project.preview.veryfront.test",
    parsedDomain: {
      slug: "project",
      isVeryfrontDomain: true,
      environment: "preview",
      branch: null,
      isDraft: true,
      allowIframeEmbed: true,
    },
    isLocalProject: false,
  };
}

describe("split proxy forward request", () => {
  it("keeps the default HTTP client for other methods and paths", () => {
    const execute = "https://proxy.test/api/control-plane/runs/run_1/execute";
    for (
      const request of [
        new Request(execute),
        new Request(execute + "/extra", { method: "POST" }),
        new Request("https://proxy.test/api/control-plane/runs/run_1/stream"),
        new Request("https://proxy.test/api/control-plane/runs/run_1/events", { method: "POST" }),
      ]
    ) {
      const init = createSplitForwardRequestInit(request, previewContext(), null, request.signal);
      assertEquals(init.client, undefined);
    }
  });

  it("propagates incoming cancellation to the upstream signal", () => {
    const client = new AbortController();
    const timeout = new AbortController();
    const request = new Request("https://proxy.test/slow", { signal: client.signal });
    const init = createSplitForwardRequestInit(request, previewContext(), null, timeout.signal);
    client.abort(new Error("client disconnected"));
    assertEquals(init.signal?.aborted, true);
    assertStrictEquals(init.signal?.reason, client.signal.reason);
    assertEquals(timeout.signal.aborted, false);
  });

  it("still aborts the upstream request on timeout", () => {
    const client = new AbortController();
    const timeout = new AbortController();
    const request = new Request("https://proxy.test/slow", { signal: client.signal });
    const init = createSplitForwardRequestInit(request, previewContext(), null, timeout.signal);
    timeout.abort();
    assertEquals(init.signal?.aborted, true);
    assertStrictEquals(init.signal?.reason, timeout.signal.reason);
    assertEquals(client.signal.aborted, false);
  });

  it("preserves an incoming request that was already aborted", () => {
    const client = new AbortController();
    client.abort();
    const request = new Request("https://proxy.test/slow", { signal: client.signal });
    const init = createSplitForwardRequestInit(
      request,
      previewContext(),
      null,
      new AbortController().signal,
    );
    assertEquals(init.signal?.aborted, true);
  });

  it("uses the shared end-to-end header policy", () => {
    const body = new ReadableStream<Uint8Array>();
    const request = new Request(
      "https://project.preview.veryfront.test/upload",
      {
        method: "POST",
        headers: {
          Connection: "keep-alive, x-remove-me",
          Host: "attacker.test",
          "Keep-Alive": "timeout=5",
          "Proxy-Authorization": "Basic secret",
          "Transfer-Encoding": "chunked",
          "X-Content-Source-Id": "caller-controlled",
          "X-Remove-Me": "connection-owned",
          "X-Token": "caller-controlled",
          "X-Preserve-Me": "end-to-end",
        },
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" },
    );
    const context: ProxyContext = {
      token: "trusted-token",
      projectSlug: "project",
      projectId: "project-id",
      environmentId: "environment-id",
      environmentName: "preview",
      environment: "preview",
      contentSourceId: "preview-main",
      host: "project.preview.veryfront.test",
      parsedDomain: {
        slug: "project",
        isVeryfrontDomain: true,
        environment: "preview",
        branch: null,
        isDraft: true,
        allowIframeEmbed: true,
      },
      isLocalProject: false,
    };
    const signal = new AbortController().signal;

    const init = createSplitForwardRequestInit(request, context, request.body, signal);
    const headers = new Headers(init.headers);

    assertEquals(init.method, "POST");
    assertEquals(init.redirect, "manual");
    assertEquals(init.signal?.aborted, false);
    assertStrictEquals(init.body, request.body);
    assertEquals(init.duplex, "half");
    assertEquals(headers.get("connection"), null);
    assertEquals(headers.get("host"), null);
    assertEquals(headers.get("keep-alive"), null);
    assertEquals(headers.get("proxy-authorization"), null);
    assertEquals(headers.get("transfer-encoding"), null);
    assertEquals(headers.get("x-remove-me"), null);
    assertEquals(headers.get("x-preserve-me"), "end-to-end");
    assertEquals(headers.get("x-token"), "trusted-token");
    assertEquals(headers.get("x-content-source-id"), "preview-main");
    assertEquals(headers.get("x-project-id"), "project-id");
    assertEquals(headers.get("x-environment-id"), "environment-id");
    assertEquals(headers.get("x-environment-name"), "preview");
  });

  it("injects its own trace context after untrusted headers are removed", () => {
    const request = new Request("https://project.preview.veryfront.test/page", {
      headers: {
        traceparent: "00-deadbeefdeadbeefdeadbeefdeadbeef-1111111111111111-01",
      },
    });

    try {
      propagation.setGlobalPropagator({
        inject: (_ctx, carrier, setter) => {
          setter?.set(
            carrier,
            "traceparent",
            "00-11111111111111111111111111111111-2222222222222222-01",
          );
        },
        extract: (ctx) => ctx,
        fields: () => ["traceparent", "tracestate"],
      });

      const init = createSplitForwardRequestInit(
        request,
        previewContext(),
        null,
        new AbortController().signal,
      );
      const headers = new Headers(init.headers);

      assertEquals(
        headers.get("traceparent"),
        "00-11111111111111111111111111111111-2222222222222222-01",
        "the proxy must inject its own trace context into the renderer hop",
      );
      assertEquals(
        headers.get("traceparent")?.includes("deadbeef"),
        false,
        "a caller-supplied traceparent must be replaced, not forwarded",
      );
    } finally {
      _resetShimForTests();
    }
  });

  it("forwards the proxy request ID so server error rows join the proxy access row", () => {
    const request = new Request("https://project.preview.veryfront.test/api/items", {
      headers: { "x-request-id": "caller-controlled" },
    });

    const init = runWithProxyRequestContext(
      { requestId: "proxy-request-id" },
      () => createSplitForwardRequestInit(request, previewContext(), null, request.signal),
    );

    assertEquals(new Headers(init.headers).get("x-request-id"), "proxy-request-id");
  });

  it("leaves the request ID header alone outside a proxy request", () => {
    const request = new Request("https://project.preview.veryfront.test/api/items", {
      headers: { "x-request-id": "caller-id" },
    });

    const init = createSplitForwardRequestInit(request, previewContext(), null, request.signal);

    assertEquals(new Headers(init.headers).get("x-request-id"), "caller-id");
  });
});
