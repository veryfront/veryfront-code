import { assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import {
  createClientClosedRequestResponse,
  createDedicatedRuntimeUnavailableResponse,
  createUpstreamFailureResponse,
  createUpstreamNotStartedResponse,
  createUpstreamTimeoutResponse,
} from "./upstream-error-response.ts";

describe("proxy upstream error responses", () => {
  it("creates a gateway timeout response with the configured timeout", async () => {
    const response = createUpstreamTimeoutResponse(12_345);

    assertEquals(response.status, 504);
    assertEquals(response.headers.get("Content-Type"), "application/json; charset=utf-8");
    assertEquals(response.headers.get("Cache-Control"), "no-store");
    assertEquals(await response.json(), {
      error: "Gateway Timeout",
      message: "Server request timed out after 12345ms",
    });
  });

  it("returns a generic body that does not leak the upstream error message", async () => {
    const response = createUpstreamFailureResponse(
      new Error("connection refused to internal-host:5432"),
    );

    assertEquals(response.status, 502);
    assertEquals(response.headers.get("Content-Type"), "application/json; charset=utf-8");
    // The real error is logged server-side; the client body must stay generic.
    assertEquals(await response.json(), {
      error: "Bad Gateway",
      message: "Bad Gateway",
    });
  });

  it("uses the same generic body for non-Error upstream failures", async () => {
    const response = createUpstreamFailureResponse("bad failure");

    assertEquals(response.status, 502);
    assertEquals(await response.json(), {
      error: "Bad Gateway",
      message: "Bad Gateway",
    });
  });
});

describe("proxy client-closed response", () => {
  it("returns a non-cacheable 499 response", async () => {
    const response = createClientClosedRequestResponse();
    assertEquals(response.status, 499);
    assertEquals(response.headers.get("Cache-Control"), "no-store");
    assertEquals(await response.json(), { error: "Client Closed Request" });
  });

  it("answers a refused run dispatch with the runtime's not-started rejection", async () => {
    const response = createUpstreamNotStartedResponse();

    assertEquals(response.status, 503);
    assertEquals(response.headers.get("Connection"), "close");
    // The dispatcher redispatches only this exact code; the body names no upstream.
    assertEquals(await response.json(), {
      code: "RUNTIME_SHUTTING_DOWN",
      message: "Runtime is shutting down; retry against another instance",
    });
  });

  it("names a dedicated server that refused without changing the rejection", async () => {
    assertEquals(
      createUpstreamNotStartedResponse().headers.has("X-Veryfront-Proxy-Error-Code"),
      false,
    );
    const response = createUpstreamNotStartedResponse(true);
    assertEquals(
      response.headers.get("X-Veryfront-Proxy-Error-Code"),
      "DEDICATED_RUNTIME_UNAVAILABLE",
    );
    assertEquals((await response.json()).code, "RUNTIME_SHUTTING_DOWN");
  });
});

describe("proxy dedicated runtime unavailable response", () => {
  it("answers a non-cacheable 503 with a stable code", async () => {
    const response = createDedicatedRuntimeUnavailableResponse();
    assertEquals(response.status, 503);
    assertEquals(response.headers.get("Cache-Control"), "no-store");
    assertEquals(
      response.headers.get("X-Veryfront-Proxy-Error-Code"),
      "DEDICATED_RUNTIME_UNAVAILABLE",
    );
    assertEquals(await response.json(), {
      error: "Dedicated Runtime Unavailable",
      code: "DEDICATED_RUNTIME_UNAVAILABLE",
    });
  });
});
