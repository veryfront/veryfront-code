import "#veryfront/schemas/_test-setup.ts";
import { createHostAgentHandoffResponse } from "#veryfront/agent/ag-ui/host-agent-handoff.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createWorkerJsonResponse,
  createWorkerTextResponse,
  serializeResponse,
  settleRouteResponse,
} from "./worker-route-outcome.ts";
import { MAX_WORKER_BODY_BYTES } from "./worker-types.ts";

describe("worker route outcomes", () => {
  it("buffers JSON with the supplied status and headers", async () => {
    const response = createWorkerJsonResponse({ ok: true }, {
      status: 201,
      headers: { "x-test": "created", "content-length": "11" },
    });
    const result = await settleRouteResponse(response, "POST");
    assert(result.kind === "response");
    assertEquals(result.response.status, 201);
    const headers = new Headers(result.response.headers);
    assertEquals(headers.get("content-type"), "application/json");
    assertEquals(headers.get("x-test"), "created");
    assertEquals(result.response.body, new TextEncoder().encode('{"ok":true}'));
  });

  it("omits text for null-body statuses and HEAD requests", async () => {
    for (const status of [204, 205, 304]) {
      const response = createWorkerTextResponse("unused", { status });
      assertEquals(response.body, null);
      assertEquals(response.headers.get("content-type"), "text/plain");
    }
    const head = await serializeResponse(createWorkerTextResponse("unused"), "HEAD");
    assertEquals(head.body, null);
  });

  it("returns an open body to the stream sender", async () => {
    const response = new Response(new ReadableStream<Uint8Array>(), { status: 202 });
    const result = await settleRouteResponse(response, "GET");
    assert(result.kind === "stream");
    const { reader, head } = result.streamed;
    try {
      assertEquals(head.status, 202);
      assertEquals(response.body?.locked, true);
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  });

  it("hands off the original request once and releases its body reader", async () => {
    const url = "https://example.test/agent";
    const body = new Uint8Array([0, 1, 255]);
    const request = new Request(url, { method: "POST", headers: { "x-test": "one" }, body });
    const response = createHostAgentHandoffResponse({
      agentId: "test",
      context: { value: 42 },
      request,
    });

    const result = await settleRouteResponse(response, "POST");
    assert(result.kind === "handoff");
    assertEquals(result.handoff, {
      agentId: "test",
      context: { value: 42 },
      request: { url, method: "POST", headers: [["x-test", "one"]], body },
    });
    assertEquals(request.body?.locked, false);
    const fallback = await settleRouteResponse(response, "HEAD");
    assert(fallback.kind === "response");
    assertEquals(fallback.response.status, 404);
  });

  it("preserves a bodyless handoff without optional fields", async () => {
    const url = "https://example.test/agent";
    const response = createHostAgentHandoffResponse({ request: new Request(url) });
    assertEquals(await settleRouteResponse(response, "GET"), {
      kind: "handoff",
      handoff: { request: { url, method: "GET", headers: [], body: null } },
    });
  });

  function handoffRequest(...sizes: number[]): Request {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of sizes) controller.enqueue(new Uint8Array(size));
        controller.close();
      },
    });
    const init = { method: "POST", body, duplex: "half" as const };
    return new Request("https://example.test/agent", init);
  }

  it("rejects an oversized handoff chunk and releases its body reader", async () => {
    const request = handoffRequest(MAX_WORKER_BODY_BYTES + 1);
    const response = createHostAgentHandoffResponse({ request });
    await assertRejects(
      () => settleRouteResponse(response, "POST"),
      TypeError,
      "Invalid worker request agent handoff body",
    );
    assertEquals(request.body?.locked, false);
  });

  it("rejects a handoff whose chunks together exceed the limit", async () => {
    const request = handoffRequest(MAX_WORKER_BODY_BYTES, 1);
    const response = createHostAgentHandoffResponse({ request });
    await assertRejects(
      () => settleRouteResponse(response, "POST"),
      Error,
      "Agent request body exceeds the worker limit",
    );
    assertEquals(request.body?.locked, false);
  });
});
