import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { createRunCredentialVault } from "./run-credential-vault.ts";
import { createRunCredentialEgressOperation } from "./run-credential-egress.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";

const binding = { allocationId: "allocation-a", invocationId: "invocation-a", generation: 1 };
function setup(transport?: typeof fetch) {
  const owner = new AbortController();
  const vault = createRunCredentialVault({
    binding,
    credentials: {
      signature: "test-signature",
      invocationToken: "test-invocation",
      eventToken: "test-event",
    },
    expiresAtMs: Date.now() + 60_000,
    signal: owner.signal,
  });
  const context = { binding, signal: new AbortController().signal, deadline: Date.now() + 30_000 };
  const requests: Request[] = [];
  const routes = [{
    id: "events",
    url: "https://api.example.test/runs/fixed/events",
    credential: "eventToken" as const,
  }];
  const operation = createRunCredentialEgressOperation({
    vault,
    signal: owner.signal,
    allowedOrigins: ["https://api.example.test"],
    routes,
    fetch: transport ?? ((request) => {
      requests.push(request as Request);
      return Promise.resolve(
        new Response("hello", {
          headers: { "content-type": "text/plain", "set-cookie": "private" },
        }),
      );
    }),
  });
  return { owner, vault, operation, context, requests, routes };
}
async function collect(
  operation: ReturnType<typeof setup>["operation"],
  value: JsonValue,
  context: ReturnType<typeof setup>["context"],
) {
  const output = [];
  for await (const part of operation.handle(value, context)) output.push(part);
  return output;
}

describe("host run credential egress", () => {
  it("attaches only the selected host credential and streams bounded wire data", async () => {
    const { operation, context, requests } = setup();
    const output = await collect(operation, { routeId: "events", body: "{}" }, context);
    assertEquals(requests.length, 1);
    assert(requests[0]);
    assertEquals(requests[0].url, "https://api.example.test/runs/fixed/events");
    assertEquals(requests[0].headers.get("authorization"), "Bearer test-event");
    assertEquals(requests[0].redirect, "error");
    assertEquals(await requests[0].text(), "{}");
    assertEquals(output, [{ type: "head", status: 200, contentType: "text/plain" }, {
      type: "data",
      base64: "aGVsbG8=",
    }]);
    assertEquals(JSON.stringify(output).includes("test-event"), false);
  });
  it("rejects URLs, headers, methods, unknown routes and oversized bodies before fetch", async () => {
    const { operation, context, requests } = setup();
    const invalid: JsonValue[] = [
      { routeId: "unknown" },
      { routeId: "https://other.test" },
      { routeId: "events", url: "https://other.test" },
      { routeId: "events", headers: { authorization: "replacement" } },
      { routeId: "events", method: "GET" },
      { routeId: "events", body: "a".repeat(1_048_577) },
    ];
    for (const value of invalid) await assertRejects(() => collect(operation, value, context));
    assertEquals(requests.length, 0);
  });
  it("validates exact HTTPS origins at host admission", () => {
    const { vault, owner } = setup();
    for (
      const url of [
        "http://api.example.test/x",
        "https://api.example.test.evil/x",
        "https://user:pass@api.example.test/x",
        "https://api.example.test/x#fragment",
      ]
    ) {
      assertThrows(() =>
        createRunCredentialEgressOperation({
          vault,
          signal: owner.signal,
          allowedOrigins: ["https://api.example.test"],
          routes: [{ id: "events", url, credential: "eventToken" }],
        })
      );
    }
  });
  it("snapshots routes before project requests arrive", async () => {
    const { operation, context, routes, requests } = setup();
    assert(routes[0]);
    routes[0].url = "https://other.test/";
    await collect(operation, { routeId: "events" }, context);
    assert(requests[0]);
    assertEquals(requests[0].url, "https://api.example.test/runs/fixed/events");
  });
  it("fails closed for foreign bindings and revocation", async () => {
    const { operation, context, vault, requests } = setup();
    await assertRejects(() =>
      collect(operation, { routeId: "events" }, {
        ...context,
        binding: { ...binding, generation: 2 },
      })
    );
    vault.close();
    await assertRejects(() => collect(operation, { routeId: "events" }, context));
    assertEquals(requests.length, 0);
  });
  it("refuses an unavailable credential without fetching", async () => {
    const { vault, owner, context } = setup();
    let calls = 0;
    const operation = createRunCredentialEgressOperation({
      vault,
      signal: owner.signal,
      allowedOrigins: ["https://api.example.test"],
      routes: [{
        id: "inference",
        url: "https://api.example.test/inference",
        credential: "inferenceToken",
      }],
      fetch: () => {
        calls++;
        return Promise.resolve(new Response());
      },
    });
    await assertRejects(() => collect(operation, { routeId: "inference" }, context));
    assertEquals(calls, 0);
  });
  it("refuses redirects without exposing the location or following it", async () => {
    let calls = 0;
    const { operation, context } = setup(() => {
      calls++;
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://other.test/private" } }),
      );
    });
    const error = await assertRejects(() => collect(operation, { routeId: "events" }, context));
    assert(error instanceof Error);
    assertEquals(error.message, "Run credential egress unavailable");
    assertEquals(calls, 1);
  });
  it("bounds frames and stops a revoked stream before its next chunk", async () => {
    const { operation, context, vault } = setup(() =>
      Promise.resolve(new Response(new Uint8Array(50_000)))
    );
    const stream = operation.handle({ routeId: "events" }, context)[Symbol.asyncIterator]();
    assertEquals((await stream.next()).value?.type, "head");
    const first = (await stream.next()).value as { type: string; base64: string };
    assertEquals(first.type, "data");
    assertEquals(first.base64.length <= 21_848, true);
    vault.close();
    await assertRejects(() => stream.next());
  });
  it("aborts an in-flight host fetch with the allocation", async () => {
    const { operation, context, owner } = setup((request) =>
      new Promise((_resolve, reject) => {
        const signal = (request as Request).signal;
        signal.addEventListener("abort", () => reject(new Error("private abort detail")), {
          once: true,
        });
        owner.abort();
      })
    );
    await assertRejects(
      () => collect(operation, { routeId: "events" }, context),
      Error,
      "Run credential egress unavailable",
    );
  });
  it("cancels the host request when the consumer stops reading", async () => {
    let signal: AbortSignal | undefined;
    const { operation, context } = setup((request) => {
      signal = (request as Request).signal;
      return Promise.resolve(new Response("data"));
    });
    for await (const _part of operation.handle({ routeId: "events" }, context)) break;
    assertEquals(signal?.aborted, true);
  });
  it("does not return sensitive transport errors", async () => {
    const { operation, context } = setup(() => {
      throw new Error("test-event private transport detail");
    });
    const error = await assertRejects(() => collect(operation, { routeId: "events" }, context));
    assert(error instanceof Error);
    assertEquals(error.message, "Run credential egress unavailable");
  });
});
