import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { createRunCredentialVault } from "./run-credential-vault.ts";
import {
  createRunCredentialEgressOperation,
  RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES,
} from "./run-credential-egress.ts";
import {
  encodeExecutorFrame,
  EXECUTOR_MAX_FRAME_BYTES,
  EXECUTOR_MAX_TIMEOUT_MS,
  EXECUTOR_PROTOCOL_VERSION,
} from "../executor/protocol.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";

const binding = { allocationId: "allocation-a", invocationId: "invocation-a", generation: 1 };
function setup(
  transport?: typeof fetch,
  expiresAtMs = Date.now() + 60_000,
  stream?: Parameters<typeof createRunCredentialEgressOperation>[0]["stream"],
) {
  const owner = new AbortController();
  const vault = createRunCredentialVault({
    binding,
    credentials: {
      signature: "test-signature",
      invocationToken: "test-invocation",
      eventToken: "test-event",
      stopToken: "test-stop",
    },
    expiresAtMs,
    signal: owner.signal,
  });
  const context = { binding, signal: new AbortController().signal, deadline: Date.now() + 30_000 };
  const requests: Request[] = [];
  const routes = [{
    id: "events",
    url: "https://api.example.test/runs/fixed/events",
    credential: "eventToken" as const,
  }, {
    id: "status",
    url: "https://api.example.test/runs/fixed/cancellation-status",
    credential: "stopToken" as const,
    method: "GET" as const,
  }, {
    id: "run.events",
    url: "https://api.example.test/runs/fixed/events",
    credential: "eventToken" as const,
  }, {
    id: "run.embedding-contexts",
    url: "https://api.example.test/runs/fixed/embedding-contexts",
    credential: "eventToken" as const,
  }];
  const operation = createRunCredentialEgressOperation({
    vault,
    stream,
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
  it("binds task child authority to the installation and rejects request overrides before fetch", async () => {
    const { vault, owner, context } = setup();
    const route = {
      id: "run.task-child",
      url: "https://api.example.test/runs",
      credential: "invocationToken" as const,
    };
    const requests: Request[] = [];
    const options = {
      vault,
      signal: owner.signal,
      allowedOrigins: ["https://api.example.test"],
      routes: [route],
      taskParent: { projectId: "project", canonicalRunId: "parent" },
      fetch: (request: RequestInfo | URL) => {
        requests.push(request as Request);
        return Promise.resolve(new Response(null, { status: 202 }));
      },
    };
    assertThrows(() => createRunCredentialEgressOperation({ ...options, taskParent: undefined }));
    for (
      const invalid of [{ credential: "eventToken" as const }, { method: "GET" as const }, {
        url: "https://api.example.test/other",
      }]
    ) {
      assertThrows(() =>
        createRunCredentialEgressOperation({ ...options, routes: [{ ...route, ...invalid }] })
      );
    }
    const operation = createRunCredentialEgressOperation(options);
    options.taskParent.canonicalRunId = "changed";
    const payload = { target: { type: "workflow", id: "child" }, input: null };
    const request = {
      routeId: route.id,
      body: JSON.stringify(payload),
      observationDigest: "a".repeat(64),
    };
    for (
      const invalid of [
        { routeId: route.id, body: request.body },
        { ...request, stepKind: "task-child-start" },
        { ...request, body: "not json" },
        { ...request, body: JSON.stringify({ target: payload.target }) },
        { ...request, body: JSON.stringify({ ...payload, parent_run_id: "other" }) },
        { ...request, body: JSON.stringify({ ...payload, project_id: "other" }) },
        {
          ...request,
          body: JSON.stringify({
            ...payload,
            target: { ...payload.target, url: "https://other.test" },
          }),
        },
        {
          ...request,
          body: JSON.stringify({ ...payload, target: { type: "schedule", id: "child" } }),
        },
        { ...request, body: JSON.stringify({ ...payload, node_id: "inherited" }) },
      ]
    ) await assertRejects(() => collect(operation, invalid, context));
    assertEquals(requests.length, 0);
    await collect(operation, request, context);
    assertEquals(requests.length, 1);
    const sent = requests[0]!;
    assertEquals(await sent.json(), { ...payload, project_id: "project", parent_run_id: "parent" });
    assertEquals(sent.headers.has("X-Veryfront-Run-Execution-Mode"), false);
    assertEquals(sent.redirect, "error");
    vault.close();
    await assertRejects(() => collect(operation, request, context));
    assertEquals(requests.length, 1);
  });
  it("allows only the host to select a bodyless GET", async () => {
    const { operation, context, requests, routes, vault, owner } = setup();
    const status = routes[1]!;
    for (const method of ["DELETE", null]) {
      assertThrows(() =>
        createRunCredentialEgressOperation({
          vault,
          signal: owner.signal,
          allowedOrigins: ["https://api.example.test"],
          routes: [{ ...status, method: method as never }],
        })
      );
    }
    for (const body of ["", "{}"]) {
      await assertRejects(() => collect(operation, { routeId: "status", body }, context));
    }
    await assertRejects(() => collect(operation, { routeId: "status", method: "POST" }, context));
    assertEquals(requests.length, 0);
    await collect(operation, { routeId: "status" }, context);
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "GET");
    assertEquals(requests[0]!.body, null);
    assertEquals(requests[0]!.headers.get("authorization"), "Bearer test-stop");
    await collect(operation, { routeId: "events" }, context);
    assertEquals(requests[1]!.method, "POST");
    assertEquals(requests[1]!.headers.get("content-type"), "application/json");
    assertEquals(await requests[1]!.text(), "{}");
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
  it("rejects malformed or misplaced observation keys before fetch", async () => {
    const { operation, context, requests } = setup();
    const observationDigest = "ab".repeat(32);
    const append = { routeId: "run.events", body: "{}", observationDigest };
    const invalid: JsonValue[] = [
      { ...append, stepKind: "task-child" },
      { ...append, stepKind: "workflow-node-start\r\nx-other: value" },
      { ...append, routeId: "run.embedding-contexts", stepKind: "task-child-start" },
      { routeId: "run.events", body: "{}", stepKind: "workflow-node-finish" },
      { ...append, observationDigest: "a".repeat(63) },
      { ...append, observationDigest: "g".repeat(64) },
      { ...append, observationDigest: observationDigest + "\r\nx-other: value" },
      { ...append, headers: { "Idempotency-Key": "other" } },
      { ...append, routeId: "events" },
      { routeId: "status", observationDigest },
      { routeId: "run.embedding-contexts", body: "{}" },
      { routeId: "run.events", observationDigest },
    ];
    for (const value of invalid) await assertRejects(() => collect(operation, value, context));
    assertEquals(requests.length, 0);
  });
  it("refuses incomplete, oversized, mixed or misrouted append streams before fetch", async () => {
    let chunks: JsonValue[] = [];
    let reads = 0;
    const { operation, context, requests } = setup(
      undefined,
      undefined,
      async function* (name, id) {
        assertEquals(name, "project.run.event-body");
        assertEquals(id, 1);
        reads++;
        yield* chunks;
      },
    );
    const bodyRef = { id: 1, bytes: 4 };
    const request = { routeId: "run.events", bodyRef };
    for (
      const invalid of [
        { ...request, routeId: "status" },
        { ...request, routeId: "events" },
        { ...request, routeId: "run.embedding-contexts" },
        { ...request, body: "{}" },
        { ...request, bodyRef: { id: 1, bytes: 10485761 } },
      ]
    ) {
      await assertRejects(() => collect(operation, invalid, context));
    }
    assertEquals(reads, 0);
    for (chunks of [[], [""], ["a"], ["a", "bcd"], ["🌊1"], [42], ["a".repeat(32769)]]) {
      await assertRejects(() => collect(operation, request, context));
    }
    assertEquals(requests.length, 0);
    chunks = ["🌊"];
    await collect(operation, {
      ...request,
      routeId: "run.embedding-contexts",
      observationDigest: "a".repeat(64),
    }, context);
    assertEquals(await requests[0]!.text(), "🌊");
    assertEquals(requests[0]!.url, "https://api.example.test/runs/fixed/embedding-contexts");
  });
  it("drops cancelled waiters and releases the reader after a truncated body", async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const reads: JsonValue[] = [];
    const { operation, context, requests } = setup(undefined, undefined, async function* (_, id) {
      reads.push(id);
      if (id === 1) {
        started.resolve();
        await resume.promise;
        yield "{";
      } else {
        yield "{}";
      }
    });
    const read = (id: number, signal = context.signal) =>
      collect(operation, {
        routeId: "run.events",
        bodyRef: { id, bytes: 2 },
      }, { ...context, signal });
    const first = assertRejects(() => read(1));
    await started.promise;
    const controller = new AbortController();
    const cancelled = assertRejects(() => read(2, controller.signal));
    const last = read(3);
    controller.abort();
    await cancelled;
    assertEquals(reads, [1]);
    resume.resolve();
    await Promise.all([first, last]);
    assertEquals(reads, [1, 3]);
    assertEquals(requests.length, 1);
  });

  it("cancels a pending append read on revocation without fetching", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const { operation, context, requests, vault } = setup(
      undefined,
      undefined,
      async function* (_name, _id, options) {
        const signal = options!.signal!;
        started.resolve(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
        yield "{}";
      },
    );
    const rejected = assertRejects(() =>
      collect(operation, { routeId: "run.events", bodyRef: { id: 1, bytes: 2 } }, context)
    );
    const signal = await started.promise;
    vault.close();
    await rejected;
    assert(signal.aborted);
    assertEquals(requests.length, 0);
  });
  it("budgets request bodies by encoded channel-frame bytes, not UTF-16 units", async () => {
    // Worst-case envelope: binding strings at their length limit that JSON-escape to six
    // bytes per character, maximal numeric identities and the longest operation name.
    const worstFrame = (value: JsonValue) =>
      encodeExecutorFrame({
        version: EXECUTOR_PROTOCOL_VERSION,
        binding: {
          allocationId: "\u0001".repeat(128),
          invocationId: "\u0001".repeat(128),
          generation: Number.MAX_SAFE_INTEGER,
        },
        sequence: Number.MAX_SAFE_INTEGER,
        message: {
          type: "request",
          id: Number.MAX_SAFE_INTEGER,
          operation: "o".repeat(128),
          mode: "stream",
          timeoutMs: EXECUTOR_MAX_TIMEOUT_MS,
          value,
        },
      });
    const requestBytes = (value: JsonValue) =>
      new TextEncoder().encode(JSON.stringify(value)).length;
    const { operation, context, requests } = setup();
    // Within the former 1_048_576-unit schema limit, but none fits in one request frame.
    for (const body of ["a".repeat(1_048_576), '"'.repeat(600_000), "\u4e2d".repeat(400_000)]) {
      assertThrows(() => worstFrame({ routeId: "events", body }));
      await assertRejects(() => collect(operation, { routeId: "events", body }, context));
    }
    assertEquals(requests.length, 0);
    assert(RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES < EXECUTOR_MAX_FRAME_BYTES);
    const routeId = "r".repeat(128);
    const fixed = requestBytes({ routeId, body: "" });
    for (const unit of ["a", '"', "\u4e2d", "\u0001"]) {
      const unitBytes = requestBytes(unit) - 2;
      const count = Math.floor((RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES - fixed) / unitBytes);
      const largest = { routeId, body: unit.repeat(count) };
      assert(requestBytes(largest) <= RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES);
      assert(worstFrame(largest).byteLength <= EXECUTOR_MAX_FRAME_BYTES);
    }
    const atLimit = "a".repeat(
      RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES - requestBytes({ routeId: "events", body: "" }),
    );
    assertEquals(
      requestBytes({ routeId: "events", body: atLimit }),
      RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES,
    );
    await collect(operation, { routeId: "events", body: atLimit }, context);
    assertEquals(requests.length, 1);
    const unkeyed = { routeId: "run.events", body: "" };
    unkeyed.body = "a".repeat(RUN_CREDENTIAL_EGRESS_MAX_REQUEST_BYTES - requestBytes(unkeyed));
    const keyed = { ...unkeyed, observationDigest: "a".repeat(64) };
    await assertRejects(() => collect(operation, keyed, context));
    await assertRejects(() =>
      collect(operation, { routeId: "events", body: `${atLimit}a` }, context)
    );
    await assertRejects(() =>
      collect(operation, { routeId: "events", body: `${atLimit.slice(1)}"` }, context)
    );
    assertEquals(requests.length, 1);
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
  it("aborts a pending fetch when the vault closes", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => started = resolve);
    let signal!: AbortSignal;
    const { operation, context, vault, owner } = setup((request) => {
      signal = (request as Request).signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("private abort detail")), {
          once: true,
        });
        started();
      });
    });
    const result = assertRejects(() => collect(operation, { routeId: "events" }, context));
    try {
      await ready;
      vault.close();
      assertEquals(signal.aborted, true);
      await result;
    } finally {
      owner.abort();
      await result;
    }
  });
  it("cancels a pending response read when the vault closes", async () => {
    let cancelled = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let pulling!: () => void;
    const ready = new Promise<void>((resolve) => pulling = resolve);
    const { operation, context, vault, owner } = setup(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(value) {
              controller = value;
            },
            pull() {
              pulling();
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
      )
    );
    const stream = operation.handle({ routeId: "events" }, context)[Symbol.asyncIterator]();
    await stream.next();
    const pending = stream.next();
    const result = assertRejects(() => pending, Error, "Run credential egress unavailable");
    try {
      await ready;
      vault.close();
      await Promise.resolve();
      assertEquals(cancelled, true);
      await result;
    } finally {
      owner.abort();
      if (!cancelled) controller.close();
      await result;
    }
  });
  for (const routeId of ["events", "status"]) {
    it(`cancels a pending ${routeId} response read when credentials expire`, async () => {
      let cancelled = false;
      const { operation, context, vault, owner } = setup(
        () =>
          Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                cancel() {
                  cancelled = true;
                },
              }),
            ),
          ),
        Date.now() + 100,
      );
      // Node unrefs AbortSignal.timeout. The mock stream has no socket to keep the
      // pending read alive, so bound the assertion independently of the 30s RPC deadline.
      const stalled = Promise.withResolvers<never>();
      const timer = setTimeout(
        () => stalled.reject(new Error("Expiry did not cancel the read")),
        2000,
      );
      try {
        const stream = operation.handle({ routeId }, context)[Symbol.asyncIterator]();
        await stream.next();
        await Promise.race([
          assertRejects(() => stream.next(), Error, "Run credential egress unavailable"),
          stalled.promise,
        ]);
        assertEquals(cancelled, true);
      } finally {
        clearTimeout(timer);
        vault.close();
        owner.abort();
      }
    });
  }
  it("does not return sensitive transport errors", async () => {
    const { operation, context } = setup(() => {
      throw new Error("test-event private transport detail");
    });
    const error = await assertRejects(() => collect(operation, { routeId: "events" }, context));
    assert(error instanceof Error);
    assertEquals(error.message, "Run credential egress unavailable");
  });
});
