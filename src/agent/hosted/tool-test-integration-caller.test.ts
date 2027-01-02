import "#veryfront/schemas/_test-setup.ts";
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
        { apiBaseUrl: "http://api.example.test" },
        { apiBaseUrl: "https://user:password@api.example.test" },
        { apiBaseUrl: "https://api.example.test?redirect=elsewhere" },
      ]
    ) {
      assertThrows(() =>
        createToolTestIntegrationCaller({
          apiBaseUrl: baseUrl,
          token: grant,
          operations: [operation],
          ...patch,
        })
      );
    }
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
      assert(error instanceof Error);
      assert(!error.message.includes(grant));
      assertEquals(error.cause, undefined);
    });
    assertEquals(calls, 1);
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
      await assertRejects(
        () => create()(operation, {}),
        Error,
        "Tool test integration call refused",
      );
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
        JSON.stringify({ content: [], extra: "a".repeat(4 * 1024 * 1024) }),
      ]
    ) {
      await withMockHostTransport(() => Promise.resolve(new Response(body)), async () => {
        await assertRejects(
          () => create()(operation, {}),
          Error,
          "Tool test integration call refused",
        );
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
    let started!: () => void;
    const dispatched = new Promise<void>((resolve) => started = resolve);
    let calls = 0;
    await withMockHostTransport((_url, init) => {
      calls++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        started();
      });
    }, async () => {
      const call = create()(operation, {}, controller.signal);
      await dispatched;
      controller.abort();
      await assertRejects(() => call, DOMException);
    });
    assertEquals(calls, 1);
  });
});
