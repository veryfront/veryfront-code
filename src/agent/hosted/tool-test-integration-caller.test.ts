import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import { VeryfrontError } from "#veryfront/errors";
import { INTEGRATION_REQUEST_TIMEOUT_MS } from "#veryfront/integrations/limits.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockHostTransport } from "#veryfront/testing/mock-fetch.ts";
import { createToolTestIntegrationCaller } from "./tool-test-integration-caller.ts";

const grant = "fixture-tool-test-grant";
const baseUrl = "https://api.example.test";
const operation = "github__list_issues";
const result = { content: [{ type: "text", text: "[]" }], isError: false };
const create = (operations = [operation]) =>
  createToolTestIntegrationCaller({ apiBaseUrl: baseUrl, token: grant, operations });

function pendingRequest(
  signal: AbortSignal | null | undefined,
  started: (signal: AbortSignal) => void,
) {
  if (!signal) throw new Error("Missing request signal");
  return new Promise<Response>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("Transport aborted")), { once: true });
    started(signal);
  });
}

async function assertUnknownOutcome(call: () => Promise<unknown>) {
  const error = await assertRejects(call, VeryfrontError, "outcome is unknown");
  assert(error instanceof VeryfrontError);
  assertEquals(error.slug, "api-client-error");
  assertEquals(error.status, 502);
  assert(!error.message.includes(grant));
  assertEquals(error.cause, undefined);
}

describe("host-private tool test integration caller", () => {
  it("sends only the dedicated grant to the fixed broker route on each call", async () => {
    let calls = 0;
    await withMockHostTransport((url, init) => {
      calls++;
      assertEquals(String(url), `${baseUrl}/internal/tool-test-integration-calls`);
      const headers = new Headers(init?.headers);
      assertEquals(headers.get("x-veryfront-tool-test-token"), grant);
      assertEquals(headers.has("Authorization"), false);
      assertEquals(init?.method, "POST");
      assertEquals(JSON.parse(String(init?.body)), { operation, arguments: { limit: 1 } });
      return Promise.resolve(Response.json(result));
    }, async () => {
      const call = create();
      assertEquals(await call(operation, { limit: 1 }), result);
      assertEquals(await call(operation, { limit: 1 }), result);
    });
    assertEquals(calls, 2);
  });

  it("snapshots admitted operations and refuses unknown calls before transport", async () => {
    const operations = [operation];
    const call = create(operations);
    operations.push("github__create_issue");
    let calls = 0;
    await withMockHostTransport(() => {
      calls++;
      return Promise.resolve(Response.json(result));
    }, async () => {
      for (const name of ["github__create_issue", "github__*", "../runs"]) {
        await assertRejects(() => call(name, {}), Error, "Tool test integration call refused");
      }
    });
    assertEquals(calls, 0);
  });

  it("rejects missing grants, invalid operation sets and insecure origins", () => {
    for (
      const patch of [
        { token: "" },
        { token: "bad\nheader" },
        { operations: [] },
        { operations: ["*"] },
        { operations: ["a__" + "b".repeat(126)] },
        { operations: Array(1025).fill(operation) },
        { apiBaseUrl: "https://user:password@api.example.test" },
        { apiBaseUrl: "https://api.example.test?redirect=elsewhere" },
      ]
    ) {
      assertThrows(
        () =>
          createToolTestIntegrationCaller({
            apiBaseUrl: baseUrl,
            token: grant,
            operations: [operation],
            ...patch,
          }),
        VeryfrontError,
        "Tool test integration call refused",
      );
    }
    assertThrows(
      () =>
        createToolTestIntegrationCaller({
          apiBaseUrl: "http://api.example.test",
          token: grant,
          operations: [operation],
        }),
      TypeError,
      "Host-private credentials require an HTTPS API endpoint",
    );
  });

  it("never retries or returns upstream refusal details", async () => {
    let calls = 0;
    await withMockHostTransport(() => {
      calls++;
      return Promise.resolve(new Response(`private ${grant}`, { status: 403 }));
    }, async () => {
      const error = await assertRejects(
        () => create()(operation, {}),
        Error,
        "Tool test integration call refused",
      );
      assert(error instanceof VeryfrontError);
      assertEquals(error.slug, "permission-denied");
      assertEquals(error.status, 403);
      assert(!error.message.includes(grant));
      assertEquals(error.cause, undefined);
    });
    assertEquals(calls, 1);
  });

  it("reports an unknown outcome after dispatch without leaking details or retrying", async () => {
    for (const status of [429, 500, 503, undefined]) {
      let calls = 0;
      await withMockHostTransport(() => {
        calls++;
        if (!status) return Promise.reject(new Error(grant));
        return Promise.resolve(new Response(grant, { status }));
      }, () => assertUnknownOutcome(() => create()(operation, {})));
      assertEquals(calls, 1);
    }
  });

  it("bounds the request deadline and reports an unknown outcome after dispatch", async () => {
    using time = new FakeTime();
    const started = Promise.withResolvers<AbortSignal>();
    await withMockHostTransport(
      (_url, init) => pendingRequest(init?.signal, started.resolve),
      async () => {
        const pending = assertUnknownOutcome(() => create()(operation, {}));
        const signal = await started.promise;
        time.tick(INTEGRATION_REQUEST_TIMEOUT_MS - 1);
        assertEquals(signal.aborted, false);
        time.tick(1);
        await pending;
        assertEquals(signal.reason.name, "TimeoutError");
      },
    );
  });

  it("preserves native tool errors for the caller", async () => {
    const failure = { content: [], isError: true };
    await withMockHostTransport(() => Promise.resolve(Response.json(failure)), async () => {
      assertEquals(await create()(operation, {}), failure);
    });
  });

  it("refuses redirects without sending the grant to the destination", async () => {
    let calls = 0;
    await withMockHostTransport(() => {
      calls++;
      return Promise.resolve(
        new Response(null, {
          status: 307,
          headers: { location: "https://other.example.test/steal" },
        }),
      );
    }, async () => {
      await assertUnknownOutcome(() => create()(operation, {}));
    });
    assertEquals(calls, 1);
  });

  it("enforces the broker's encoded request limit before dispatch", async () => {
    let calls = 0;
    await withMockHostTransport(() => {
      calls++;
      return Promise.resolve(Response.json(result));
    }, async () => {
      await assertRejects(() => create()(operation, { text: "é".repeat(33000) }), Error);
    });
    assertEquals(calls, 0);
  });

  it("refuses malformed and oversized successful responses without private diagnostics", async () => {
    for (
      const body of [
        "invalid JSON",
        "null",
        "{}",
        '{"content":' + "[".repeat(5000) + "]".repeat(5000) + "}",
        JSON.stringify({ content: [], isError: "true" }),
        JSON.stringify({ content: [], extra: "a".repeat(4 * 1024 * 1024) }),
      ]
    ) {
      await withMockHostTransport(() => Promise.resolve(new Response(body)), async () => {
        await assertUnknownOutcome(() => create()(operation, {}));
      });
    }
  });

  it("does not dispatch after caller cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await withMockHostTransport(() => {
      calls++;
      return Promise.resolve(Response.json(result));
    }, async () => {
      await assertRejects(() => create()(operation, {}, controller.signal), DOMException);
    });
    assertEquals(calls, 0);
  });

  it("cancels an active request without replaying it", async () => {
    const controller = new AbortController();
    const dispatched = Promise.withResolvers<AbortSignal>();
    let calls = 0;
    await withMockHostTransport((_url, init) => {
      calls++;
      return pendingRequest(init?.signal, dispatched.resolve);
    }, async () => {
      const call = create()(operation, {}, controller.signal);
      const signal = await dispatched.promise;
      controller.abort();
      assertEquals(signal.aborted, true);
      await assertRejects(() => call, DOMException);
    });
    assertEquals(calls, 1);
  });
});
