import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { DEFAULT_MAX_BODY_SIZE_BYTES } from "#veryfront/utils/constants/index.ts";
import {
  describeUpstreamErrorCause,
  getReplayableRequestBodies,
  getUpstreamRetryCount,
  isConnectionRefusedError,
  isEveryAttemptUnconnected,
  isRefusedRunDispatch,
  isRetryableConnectionError,
  shouldRetryUpstreamRequest,
  waitForUpstreamRetryDelay,
} from "./retry.ts";

const RUN_STREAM_PATH = "/api/control-plane/runs/run_1/stream";
const RUN_STREAM_URL = `http://proxy.test${RUN_STREAM_PATH}`;

describe("isRetryableConnectionError", () => {
  it("returns false for non-Error values", () => {
    assertEquals(isRetryableConnectionError(null), false);
    assertEquals(isRetryableConnectionError(undefined), false);
    assertEquals(isRetryableConnectionError("string error"), false);
    assertEquals(isRetryableConnectionError(42), false);
  });

  it("returns true for connection reset errors", () => {
    assertEquals(isRetryableConnectionError(new Error("connection reset by peer")), true);
    assertEquals(
      isRetryableConnectionError(new Error("Connection reset by peer (os error 104)")),
      true,
    );
  });

  it("returns true for connection closed errors", () => {
    assertEquals(
      isRetryableConnectionError(new Error("connection closed before message completed")),
      true,
    );
    assertEquals(
      isRetryableConnectionError(new Error("client error (SendRequest): connection closed")),
      true,
    );
  });

  it("returns true for connection refused errors", () => {
    assertEquals(isRetryableConnectionError(new Error("connection refused")), true);
    assertEquals(
      isRetryableConnectionError(new Error("tcp connect error: Connection refused (os error 111)")),
      true,
    );
  });

  it("returns true for OS error codes", () => {
    assertEquals(isRetryableConnectionError(new Error("os error 104")), true);
    assertEquals(isRetryableConnectionError(new Error("os error 111")), true);
  });

  it("does not infer retryability from generic timeout messages", () => {
    assertEquals(isRetryableConnectionError(new Error("Request timeout")), false);
    assertEquals(isRetryableConnectionError(new Error("Gateway timeout")), false);
  });

  it("returns false for other errors", () => {
    assertEquals(isRetryableConnectionError(new Error("Not found")), false);
    assertEquals(isRetryableConnectionError(new Error("Internal server error")), false);
    assertEquals(isRetryableConnectionError(new TypeError("Cannot read property")), false);
  });

  it("handles real error messages from production logs", () => {
    // Actual error messages from production logs
    assertEquals(
      isRetryableConnectionError(
        new TypeError(
          "error sending request from 10.192.0.35:60358 for http://veryfront-server/ (10.193.189.155:80): client error (SendRequest): connection error: Connection reset by peer (os error 104)",
        ),
      ),
      true,
    );

    assertEquals(
      isRetryableConnectionError(
        new TypeError(
          "error sending request from 10.192.0.35:46166 for http://veryfront-server/ (10.193.189.155:80): client error (SendRequest): connection closed before message completed",
        ),
      ),
      true,
    );

    assertEquals(
      isRetryableConnectionError(
        new TypeError(
          "error sending request for url (http://veryfront-server/_vf_modules/components/Welcome.js): client error (Connect): tcp connect error: Connection refused (os error 111)",
        ),
      ),
      true,
    );
  });

  it("recognizes retryable codes in nested fetch causes", () => {
    const cause = Object.assign(new Error("read failed"), { code: "ECONNRESET" });
    const error = new TypeError("fetch failed", { cause });
    const timeout = Object.assign(new Error("request failed"), { code: "ETIMEDOUT" });
    const refused = Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });

    assertEquals(isRetryableConnectionError(error), true);
    assertEquals(isRetryableConnectionError(timeout), true);
    assertEquals(isConnectionRefusedError(new TypeError("fetch failed", { cause: refused })), true);
  });

  it("handles cyclic cause chains", () => {
    const error = new Error("fetch failed");
    Object.defineProperty(error, "cause", { value: error });

    assertEquals(isRetryableConnectionError(error), false);
    assertEquals(isConnectionRefusedError(error), false);
  });

  it("fails closed on hostile error and cause accessors", () => {
    const accessorError = new Error("fetch failed");
    Object.defineProperty(accessorError, "cause", {
      get() {
        throw new Error("cause getter must not run");
      },
    });
    const hostileCause = new Proxy(new Error("connection refused"), {
      ownKeys() {
        throw new Error("cause is unreadable");
      },
    });
    const wrappedHostileCause = new Error("fetch failed", {
      cause: hostileCause,
    });
    const hostileError = new Proxy(new Error("connection refused"), {
      getPrototypeOf() {
        throw new Error("prototype is unreadable");
      },
    });

    assertEquals(isRetryableConnectionError(accessorError), false);
    assertEquals(isRetryableConnectionError(wrappedHostileCause), false);
    assertEquals(isRetryableConnectionError(hostileError), false);
  });
});

describe("getUpstreamRetryCount", () => {
  it("retries idempotent requests", () => {
    assertEquals(getUpstreamRetryCount(new Request("http://proxy.test/"), "/", 1), 1);
    assertEquals(
      getUpstreamRetryCount(
        new Request("http://proxy.test/", { method: "HEAD" }),
        "/",
        2,
      ),
      2,
    );
  });

  it("does not retry ordinary POST requests", () => {
    const request = new Request("http://proxy.test/api/submit", {
      method: "POST",
      headers: { "content-length": "2" },
      body: "{}",
    });

    assertEquals(getUpstreamRetryCount(request, "/api/submit", 1), 0);
  });

  it("retries bounded signed control-plane run stream requests", () => {
    const request = new Request(RUN_STREAM_URL, {
      method: "POST",
      headers: { "content-length": "2" },
      body: "{}",
    });

    assertEquals(
      getUpstreamRetryCount(request, RUN_STREAM_PATH, 1),
      1,
    );
    assertEquals(
      getUpstreamRetryCount(request, RUN_STREAM_PATH, 3),
      1,
    );
  });

  it("keeps chunked, invalid, and oversized stream requests single-shot", () => {
    const requests = [
      new Request(RUN_STREAM_URL, {
        method: "POST",
        headers: { "transfer-encoding": "chunked" },
        body: "{}",
      }),
      new Request(RUN_STREAM_URL, {
        method: "POST",
        headers: { "content-length": "invalid" },
        body: "{}",
      }),
      new Request(RUN_STREAM_URL, {
        method: "POST",
        headers: { "content-length": String(DEFAULT_MAX_BODY_SIZE_BYTES + 1) },
        body: "{}",
      }),
    ];

    for (const request of requests) {
      assertEquals(getUpstreamRetryCount(request, RUN_STREAM_PATH, 1), 0);
    }
  });

  it("rejects malformed retry counts instead of deriving unsafe attempt counts", () => {
    for (const retryCount of [-1, 0.5, 6, Number.NaN, Number.POSITIVE_INFINITY]) {
      assertThrows(
        () =>
          getUpstreamRetryCount(
            new Request("http://proxy.test/"),
            "/",
            retryCount,
          ),
        RangeError,
        "retry count",
      );
    }
  });
});

describe("shouldRetryUpstreamRequest", () => {
  it("retries a bounded stream invocation only when connection is refused", () => {
    const request = new Request(RUN_STREAM_URL, {
      method: "POST",
      headers: { "content-length": "2" },
      body: "{}",
    });

    assertEquals(
      shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, new Error("connection refused")),
      true,
    );
    assertEquals(
      shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, new Error("os error 111")),
      true,
    );
    assertEquals(
      shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, new Error("connection reset")),
      false,
    );
    assertEquals(
      shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, new Error("connection closed")),
      false,
    );
  });

  it("retries a bodyless run stream invocation on any retryable connection error", () => {
    const request = new Request(RUN_STREAM_URL, {
      method: "POST",
      headers: { "content-length": "0" },
    });

    assertEquals(
      shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, new Error("connection reset")),
      true,
      "a bodyless run stream POST must fail over on a reset connection",
    );
    assertEquals(
      shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, new Error("connection closed")),
      true,
      "a bodyless run stream POST must fail over on a closed connection",
    );
    assertEquals(
      shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, new Error("connection refused")),
      true,
      "a bodyless run stream POST must fail over on a refused connection",
    );
    assertEquals(
      shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, new Error("Not found")),
      false,
      "a non-connection failure must not be replayed",
    );
    assertEquals(
      getUpstreamRetryCount(request, RUN_STREAM_PATH, 3),
      1,
      "a bodyless run stream POST gets exactly one retry",
    );
  });

  it("retains broad connection retries for bodyless idempotent requests", () => {
    const request = new Request("http://proxy.test/");
    assertEquals(
      shouldRetryUpstreamRequest(request, "/", new Error("connection reset")),
      true,
    );
  });

  it("never retries an ordinary POST", () => {
    const request = new Request("http://proxy.test/api/submit", {
      method: "POST",
      headers: { "content-length": "2" },
      body: "{}",
    });

    assertEquals(
      shouldRetryUpstreamRequest(request, "/api/submit", new Error("connection refused")),
      false,
    );
  });
});

describe("getReplayableRequestBodies", () => {
  async function readBodyBytes(body: ReadableStream<Uint8Array> | null): Promise<number[]> {
    const bytes = await new Response(body).arrayBuffer();
    return [...new Uint8Array(bytes)];
  }

  it("replays a multi-chunk body sequentially across retries", async () => {
    const encoder = new TextEncoder();
    const chunks = ["alpha", ":", "beta"].map((chunk) => encoder.encode(chunk));
    const expected = chunks.flatMap((chunk) => [...chunk]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const request = {
      method: "POST",
      headers: new Headers({ "content-length": "10" }),
      body,
    } as Request;

    const bodies = getReplayableRequestBodies(request, 3);

    assertEquals(bodies.length, 4);
    for (const replay of bodies) {
      assertEquals(await readBodyBytes(replay), expected);
    }
  });

  it("creates an independent signed payload stream for every attempt", async () => {
    const payload = JSON.stringify({ run: { runId: "run_1" } });
    const request = new Request(RUN_STREAM_URL, {
      method: "POST",
      headers: { "content-length": String(payload.length) },
      body: payload,
    });

    const bodies = getReplayableRequestBodies(request, 2);

    assertEquals(bodies.length, 3);
    assertEquals(await new Response(bodies[0]).text(), payload);
    assertEquals(await new Response(bodies[1]).text(), payload);
    assertEquals(await new Response(bodies[2]).text(), payload);
  });

  it("keeps every bodyless attempt bodyless", () => {
    const request = new Request(RUN_STREAM_URL, {
      method: "POST",
      headers: { "content-length": "0" },
    });

    assertEquals(getReplayableRequestBodies(request, 1), [null, null]);
  });

  it("does not tee chunked or oversized request bodies", () => {
    const requests = [
      new Request(RUN_STREAM_URL, {
        method: "POST",
        headers: { "transfer-encoding": "chunked" },
        body: "{}",
      }),
      new Request(RUN_STREAM_URL, {
        method: "POST",
        headers: { "content-length": String(DEFAULT_MAX_BODY_SIZE_BYTES + 1) },
        body: "{}",
      }),
    ];

    for (const request of requests) {
      const bodies = getReplayableRequestBodies(request, 1);
      assertEquals(bodies.length, 1);
      assertEquals(bodies[0], request.body);
    }
  });

  it("does not discard a body that contradicts a zero content length", () => {
    const request = new Request(RUN_STREAM_URL, {
      method: "POST",
      headers: { "content-length": "0" },
      body: "{}",
    });

    assertEquals(getUpstreamRetryCount(request, RUN_STREAM_PATH, 1), 0);
    assertEquals(getReplayableRequestBodies(request, 1), [request.body]);
  });

  it("rejects malformed retry counts before allocating replay bodies", () => {
    for (const retryCount of [-1, 0.5, 6, Number.NaN, Number.POSITIVE_INFINITY]) {
      assertThrows(
        () =>
          getReplayableRequestBodies(
            new Request("http://proxy.test/"),
            retryCount,
          ),
        RangeError,
        "retry count",
      );
    }
  });
});

describe("aborted upstream requests", () => {
  for (const method of ["GET", "POST"]) {
    it(`does not retry an aborted ${method} after a connection error`, () => {
      const client = new AbortController();
      const request = new Request(RUN_STREAM_URL, { method, signal: client.signal });
      client.abort(new Error("connection refused"));
      assertEquals(
        shouldRetryUpstreamRequest(request, RUN_STREAM_PATH, client.signal.reason),
        false,
      );
    });
  }
});

describe("upstream retry delay cancellation", () => {
  it("completes backoff for a live request", async () => {
    const client = new AbortController();
    await waitForUpstreamRetryDelay(0, client.signal);
    assertEquals(client.signal.aborted, false);
  });

  it("rejects without waiting when the request is already aborted", async () => {
    const client = new AbortController();
    // Bun 1.3.6 can collect an inline abort reason. Keep it alive through
    // the identity assertion: https://github.com/oven-sh/bun/pull/32747
    const reason = new Error("client disconnected");
    client.abort(reason);
    const error = await assertRejects(
      () => waitForUpstreamRetryDelay(60_000, client.signal),
      Error,
      "client disconnected",
    );
    assertStrictEquals(error, reason, "the cancellation reason must be forwarded unchanged");
  });

  it("stops pending backoff immediately and cleans up its timer", async () => {
    const client = new AbortController();
    const waiting = waitForUpstreamRetryDelay(60_000, client.signal);
    client.abort(new Error("client disconnected"));
    await assertRejects(() => waiting, Error, "client disconnected");
  });
});

describe("isEveryAttemptUnconnected", () => {
  const refused = Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
  const unresolved = new TypeError("fetch failed", {
    cause: new Error("dns error: failed to lookup address information: Name not known"),
  });

  it("accepts attempts that were refused or whose host did not resolve", () => {
    assertEquals(isEveryAttemptUnconnected([refused]), true);
    assertEquals(isEveryAttemptUnconnected([refused, unresolved]), true);
  });

  it("rejects any attempt that may have been delivered", () => {
    const reset = Object.assign(new Error("failed"), { code: "ECONNRESET" });
    assertEquals(isEveryAttemptUnconnected([]), false);
    assertEquals(isEveryAttemptUnconnected([reset, refused]), false);
    assertEquals(isEveryAttemptUnconnected([new Error("timed out")]), false);
  });
});

describe("isRefusedRunDispatch", () => {
  const EXECUTE_PATH = "/api/control-plane/runs/run_1/execute";
  const refused = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
    });
  const failed = (code?: string) =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("failed"), code ? { code } : {}),
    });
  const post = (path: string) =>
    new Request(`http://proxy.test${path}`, { method: "POST", body: "{}" });

  it("accepts a refused POST run execute dispatch", () => {
    assertEquals(isRefusedRunDispatch(post(EXECUTE_PATH), EXECUTE_PATH, [refused()]), true);
    assertEquals(
      isRefusedRunDispatch(post(EXECUTE_PATH), EXECUTE_PATH, [
        new TypeError("fetch failed", { cause: new Error("Connection refused (os error 111)") }),
      ]),
      true,
    );
  });

  it("accepts a resumed run stream refused on every attempt", () => {
    const stream = post(RUN_STREAM_PATH);
    assertEquals(isRefusedRunDispatch(stream, RUN_STREAM_PATH, [refused()]), true);
    assertEquals(isRefusedRunDispatch(stream, RUN_STREAM_PATH, [refused(), refused()]), true);
  });

  it("keeps every failure that may have reached the runtime terminal", () => {
    for (const path of [EXECUTE_PATH, RUN_STREAM_PATH]) {
      for (const code of ["ECONNRESET", "ETIMEDOUT", "EPIPE", undefined]) {
        assertEquals(isRefusedRunDispatch(post(path), path, [failed(code)]), false);
      }
      assertEquals(isRefusedRunDispatch(post(path), path, [null]), false);
      assertEquals(isRefusedRunDispatch(post(path), path, []), false);
    }
  });

  // A bodyless resumed stream is retried after a reset as well as a refusal,
  // so its last error alone does not prove that no attempt reached a runtime.
  it("keeps a resumed stream terminal when any attempt may have reached the runtime", () => {
    const stream = post(RUN_STREAM_PATH);
    assertEquals(
      isRefusedRunDispatch(stream, RUN_STREAM_PATH, [failed("ECONNRESET"), refused()]),
      false,
    );
    assertEquals(
      isRefusedRunDispatch(stream, RUN_STREAM_PATH, [refused(), failed("ETIMEDOUT")]),
      false,
    );
  });

  it("applies to no other method or path", () => {
    for (const path of [EXECUTE_PATH, RUN_STREAM_PATH]) {
      const get = new Request(`http://proxy.test${path}`);
      assertEquals(isRefusedRunDispatch(get, path, [refused()]), false);
    }
    for (
      const path of [
        "/api/control-plane/runs/run_1/execute/extra",
        "/api/control-plane/runs//execute",
        "/x/api/control-plane/runs/run_1/execute",
        "/api/control-plane/runs/run_1/stream/extra",
        "/api/control-plane/runs//stream",
        "/api/control-plane/runs/run_1/events",
      ]
    ) {
      assertEquals(isRefusedRunDispatch(post(path), path, [refused()]), false);
    }
  });

  // Run execute dispatches are single-shot: a reset that may have reached the
  // runtime is never retried into a later refusal.
  it("relies on run execute dispatches never being retried", () => {
    const signed = () =>
      new Request(`http://proxy.test${EXECUTE_PATH}`, {
        method: "POST",
        headers: { "content-length": "2" },
        body: "{}",
      });
    const reset = new TypeError("fetch failed", {
      cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    });
    for (const configured of [0, 1, 3, 5]) {
      assertEquals(getUpstreamRetryCount(signed(), EXECUTE_PATH, configured), 0);
    }
    assertEquals(shouldRetryUpstreamRequest(signed(), EXECUTE_PATH, refused()), false);
    assertEquals(shouldRetryUpstreamRequest(signed(), EXECUTE_PATH, reset), false);
  });

  it("does not replay a delivered body or report it as refused after a lost response", () => {
    const closed = new TypeError("fetch failed", {
      cause: new Error("client error (SendRequest): connection closed before message completed"),
    });
    for (const path of [EXECUTE_PATH, RUN_STREAM_PATH]) {
      const request = new Request(`http://proxy.test${path}`, {
        method: "POST",
        headers: { "content-length": "2" },
        body: "{}",
      });
      assertEquals(shouldRetryUpstreamRequest(request, path, closed), false);
      assertEquals(isRefusedRunDispatch(request, path, [closed]), false);
    }
  });
});

describe("describeUpstreamErrorCause", () => {
  it("names the socket-level code and message behind a fetch failure", () => {
    const cause = Object.assign(new Error("connection closed before message completed"), {
      code: "ECONNRESET",
    });
    const error = new TypeError("fetch failed", { cause });
    assertEquals(describeUpstreamErrorCause(error), {
      causeCode: "ECONNRESET",
      causeMessage: "connection closed before message completed",
    });
  });

  it("keeps the first code and the innermost message of a nested chain", () => {
    const root = new Error("Connection reset by peer (os error 54)");
    const middle = Object.assign(new Error("client error (SendRequest)", { cause: root }), {
      code: "ECONNRESET",
    });
    const error = new TypeError("fetch failed", { cause: middle });
    assertEquals(describeUpstreamErrorCause(error), {
      causeCode: "ECONNRESET",
      causeMessage: "Connection reset by peer (os error 54)",
    });
  });

  it("reports nothing for an error without a cause, or a non-error", () => {
    assertEquals(describeUpstreamErrorCause(new TypeError("fetch failed")), {});
    assertEquals(describeUpstreamErrorCause("fetch failed"), {});
    assertEquals(describeUpstreamErrorCause(null), {});
  });

  it("keeps the reason of a real Deno fetch failure but no URL, host or address", () => {
    const cause = new Error(
      "error sending request from 10.0.0.1:53122 for " +
        "http://upstream.internal.example/api/runs/run_1/execute?token=secret-value " +
        "(upstream.internal.example): client error (SendRequest): connection closed before message completed",
    );
    const { causeMessage } = describeUpstreamErrorCause(new TypeError("fetch failed", { cause }));
    assertEquals(
      causeMessage,
      "error sending request from <address> for <url>: client error (SendRequest): " +
        "connection closed before message completed",
    );
  });

  it("drops the whole URL even when its query values hold parentheses", () => {
    const cause = new Error(
      "error sending request for http://upstream.internal.example/api/x?q=(value)&token=secret-value " +
        "(upstream.internal.example): client error (SendRequest): connection reset",
    );
    const { causeMessage } = describeUpstreamErrorCause(new TypeError("fetch failed", { cause }));
    assertEquals(
      causeMessage,
      "error sending request for <url>: client error (SendRequest): connection reset",
    );
  });

  it("redacts an IPv6 socket address", () => {
    const cause = new Error("tcp connect error: [2001:db8::1]:8080: connection refused");
    const { causeMessage } = describeUpstreamErrorCause(new TypeError("fetch failed", { cause }));
    assertEquals(causeMessage, "tcp connect error: <address>: connection refused");
  });

  it("keeps the trailing reason when the message overruns the bound", () => {
    const cause = new Error(
      `${
        "detail ".repeat(60)
      }for http://upstream.internal.example/x?q=secret (upstream.internal.example): ` +
        "client error (SendRequest): connection closed before message completed",
    );
    const { causeMessage } = describeUpstreamErrorCause(new TypeError("fetch failed", { cause }));
    assertEquals((causeMessage ?? "").length, 300);
    assertEquals(
      (causeMessage ?? "").endsWith("connection closed before message completed"),
      true,
    );
    assertEquals((causeMessage ?? "").includes("upstream.internal.example"), false);
  });

  it("stops at a cyclic cause chain and bounds the message", () => {
    const a = new Error("x".repeat(1_000));
    const b = new Error("b", { cause: a });
    Object.defineProperty(a, "cause", { value: b });
    const result = describeUpstreamErrorCause(new TypeError("fetch failed", { cause: a }));
    assertEquals(result.causeCode, undefined);
    assertEquals(typeof result.causeMessage, "string");
    assertEquals((result.causeMessage ?? "").length <= 300, true);
  });
});
