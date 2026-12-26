import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { createExecutorChannel } from "../executor/channel.ts";
import { createRunCredentialVault } from "./run-credential-vault.ts";
import { createRunCredentialEgressOperation } from "./run-credential-egress.ts";
import {
  createExecutorRunStopTransport,
  requestRunCredentialEgress,
} from "./run-credential-egress-client.ts";

describe("executor run credential egress client", () => {
  it("preserves host stop replies when project code replaces web and decoding globals", async () => {
    const signal = new AbortController().signal;
    const base64 = btoa('{"stop":true}');
    const stop = createExecutorRunStopTransport({
      async *stream(): AsyncGenerator<JsonValue> {
        yield { type: "head", status: 200, contentType: "application/json" };
        yield { type: "data", base64 };
      },
    }, null);
    const unavailable = () => {
      throw new Error("project replacement");
    };
    const replacements = [
      [globalThis, "atob", () => '{"stop":false}'],
      [Uint8Array, "from", unavailable],
      [globalThis, "Response", unavailable],
      [globalThis, "Headers", unavailable],
      [globalThis, "AbortController", unavailable],
      [globalThis, "ReadableStream", unavailable],
      [AbortSignal, "any", unavailable],
    ] as const;
    for (const [target, key, value] of replacements) {
      const original = Object.getOwnPropertyDescriptor(target, key);
      const replies = [];
      try {
        Object.defineProperty(target, key, { configurable: true, value });
        for (const call of [stop.acknowledgePause, stop.readStatus, stop.acknowledgeCancellation]) {
          const { status, body } = await call(signal);
          const reader = body!.getReader();
          const chunk = await reader.read();
          const end = await reader.read();
          replies.push([status, new TextDecoder().decode(chunk.value), end.done]);
        }
      } finally {
        if (original) Object.defineProperty(target, key, original);
        else Reflect.deleteProperty(target, key);
      }
      assertEquals(replies, Array(3).fill([200, '{"stop":true}', true]), key);
    }
  });
  it("requests only the three stop operations and never falls back on channel failure", async () => {
    const calls: unknown[] = [];
    const stop = createExecutorRunStopTransport({
      stream(name, input) {
        calls.push([name, input]);
        throw new Error("disconnected");
      },
    }, null);
    assertEquals(stop.expiresAt, undefined);
    const signal = new AbortController().signal;
    for (const call of [stop.readStatus, stop.acknowledgeCancellation, stop.acknowledgePause]) {
      await assertRejects(() => call(signal), Error, "Run credential egress unavailable");
    }
    assertEquals(calls, [
      ["vf.egress", { routeId: "run.cancellation-status" }],
      ["vf.egress", { routeId: "run.cancellation-ack" }],
      ["vf.egress", { routeId: "run.pause-ack" }],
    ]);
  });
  it("ignores inherited observation metadata on stop requests", async () => {
    const calls: unknown[] = [];
    const stop = createExecutorRunStopTransport({
      async *stream(_name, input): AsyncGenerator<JsonValue> {
        calls.push(input);
        yield { type: "head", status: 204, contentType: null };
      },
    }, null);
    const signal = new AbortController().signal;
    for (const key of ["observationDigest", "body"]) {
      const original = Object.getOwnPropertyDescriptor(Object.prototype, key);
      try {
        Object.defineProperty(Object.prototype, key, {
          configurable: true,
          value: "a".repeat(64),
        });
        await stop.readStatus(signal);
      } finally {
        if (original) Object.defineProperty(Object.prototype, key, original);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
    assertEquals(calls, [{ routeId: "run.cancellation-status" }, {
      routeId: "run.cancellation-status",
    }]);
  });
  it("round trips through the channel with credentials held only by the host", async () => {
    const binding = {
      allocationId: "allocation-test",
      invocationId: "invocation-test",
      generation: 1,
    };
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
    const requests: Request[] = [];
    const operation = createRunCredentialEgressOperation({
      vault,
      signal: owner.signal,
      allowedOrigins: ["https://api.example.test"],
      routes: [{
        id: "run.events",
        url: "https://api.example.test/runs/fixed/events",
        credential: "eventToken",
      }],
      fetch: (input) => {
        requests.push(input as Request);
        return Promise.resolve(
          new Response("hello 世界", {
            status: 201,
            headers: { "content-type": "text/plain", "set-cookie": "private" },
          }),
        );
      },
    });
    const forward = new TransformStream<Uint8Array, Uint8Array>();
    const backward = new TransformStream<Uint8Array, Uint8Array>();
    const caller = createExecutorChannel({
      binding,
      transport: { readable: backward.readable, writable: forward.writable },
    });
    const broker = createExecutorChannel({
      binding,
      transport: { readable: forward.readable, writable: backward.writable },
      operations: new Map([["vf.egress", operation]]),
    });
    const wire: unknown[] = [];
    try {
      const response = await requestRunCredentialEgress(
        {
          stream(name, input, options) {
            wire.push(input);
            return caller.stream(name, input, options);
          },
        },
        "run.events",
        { body: '{"event":"done"}' },
      );
      assertEquals(response.status, 201);
      assertEquals(response.headers.get("content-type"), "text/plain");
      assertEquals(response.headers.get("set-cookie"), null);
      assertEquals(await response.text(), "hello 世界");
      assertEquals(requests[0]!.headers.get("authorization"), "Bearer test-event");
      assertEquals(await requests[0]!.text(), '{"event":"done"}');
      assertEquals(wire, [{ routeId: "run.events", body: '{"event":"done"}' }]);
      assertEquals(requests[0]!.headers.has("Idempotency-Key"), false);

      const observationDigest = "ab".repeat(32);
      const body = '{"events":[{"type":"STEP_STARTED","stepId":"first"}]}';
      const options = { body, observationDigest };
      for (let attempt = 1; attempt <= 2; attempt++) {
        const reply = await requestRunCredentialEgress(caller, "run.events", options);
        assertEquals(await reply.text(), "hello 世界");
        const sent = requests[attempt]!;
        assertEquals(
          sent.headers.get("Idempotency-Key"),
          `project-runtime-observation:${observationDigest}`,
        );
        assertEquals(await sent.text(), body);
      }
    } finally {
      owner.abort();
      vault.close();
      caller.close();
      broker.close();
      await Promise.all([caller.settled, broker.settled]);
    }
  });
  it("fails closed and releases the call on malformed response heads", async () => {
    const heads: JsonValue[] = [
      null,
      { type: "data", base64: "eA==" },
      { type: "head", status: 302, contentType: null },
      { type: "head", status: 101, contentType: null },
      { type: "head", status: 200, contentType: "text/plain\ninvalid" },
      { type: "head", status: 200, contentType: null, extra: true },
    ];
    for (const head of heads) {
      let released = false;
      await assertRejects(
        () =>
          requestRunCredentialEgress({
            async *stream(): AsyncGenerator<JsonValue> {
              try {
                yield head;
              } finally {
                released = true;
              }
            },
          }, "events"),
        Error,
        "Run credential egress unavailable",
      );
      assert(released);
    }
  });

  it("rejects malformed or oversized data and releases the response stream", async () => {
    const frames: JsonValue[] = [
      { type: "head", status: 200, contentType: null },
      { type: "data", base64: "!!!!" },
      { type: "data", base64: "eA==", extra: true },
      { type: "data", base64: btoa("x".repeat(16 * 1024 + 1)) },
    ];
    for (const frame of frames) {
      let released = false;
      const response = await requestRunCredentialEgress({
        async *stream(): AsyncGenerator<JsonValue> {
          try {
            yield { type: "head", status: 200, contentType: null };
            yield frame;
          } finally {
            released = true;
          }
        },
      }, "events");
      await assertRejects(() => response.text(), Error, "Run credential egress unavailable");
      assert(released);
    }
  });

  it("preserves bodyless responses and rejects data after a bodyless head", async () => {
    for (const status of [204, 205]) {
      const response = await requestRunCredentialEgress({
        async *stream(): AsyncGenerator<JsonValue> {
          yield { type: "head", status, contentType: null };
        },
      }, "events");
      assertEquals(response.status, status);
      assertEquals(response.body, null);
      await assertRejects(() =>
        requestRunCredentialEgress({
          async *stream(): AsyncGenerator<JsonValue> {
            yield { type: "head", status, contentType: null };
            yield { type: "data", base64: "eA==" };
          },
        }, "events")
      );
    }
  });

  it("does not consume body frames before demand and aborts on cancellation", async () => {
    let bodyReads = 0, released = false;
    let signal: AbortSignal | undefined;
    const response = await requestRunCredentialEgress({
      async *stream(_name, _input, options): AsyncGenerator<JsonValue> {
        signal = options!.signal!;
        try {
          yield { type: "head", status: 200, contentType: null };
          bodyReads++;
          yield { type: "data", base64: "eA==" };
        } finally {
          released = true;
        }
      },
    }, "events");
    assertEquals(bodyReads, 0);
    await response.body!.cancel();
    assert(signal!.aborted);
    assert(released);
    assertEquals(bodyReads, 0);
  });

  it("sanitizes an unavailable hop without a direct HTTP fallback", async () => {
    await assertRejects(
      () =>
        requestRunCredentialEgress({
          stream() {
            throw new Error("private upstream failure");
          },
        }, "events"),
      Error,
      "Run credential egress unavailable",
    );
    await assertRejects(
      () =>
        requestRunCredentialEgress({
          async *stream(): AsyncGenerator<JsonValue> {/* No response head. */},
        }, "events"),
      Error,
      "Run credential egress unavailable",
    );
  });
  it("aborts a pending body read and releases its channel iterator", async () => {
    const controller = new AbortController();
    const reading = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const response = await requestRunCredentialEgress(
      {
        async *stream(_name, _input, options): AsyncGenerator<JsonValue> {
          try {
            yield { type: "head", status: 200, contentType: null };
            await new Promise<void>((_resolve, reject) => {
              options!.signal!.addEventListener("abort", () => reject(new Error("private error")), {
                once: true,
              });
              reading.resolve();
            });
          } finally {
            released.resolve();
          }
        },
      },
      "events",
      { signal: controller.signal },
    );
    const body = response.text();
    const rejected = assertRejects(() => body, Error, "Run credential egress unavailable");
    await reading.promise;
    controller.abort();
    await rejected;
    await released.promise;
  });

  it("bounds total response bytes as well as individual frames", async () => {
    const chunk = { type: "data", base64: btoa("x".repeat(16 * 1024)) };
    let released = false;
    const response = await requestRunCredentialEgress({
      async *stream(): AsyncGenerator<JsonValue> {
        try {
          yield { type: "head", status: 200, contentType: null };
          for (let i = 0; i < 2049; i++) yield chunk;
        } finally {
          released = true;
        }
      },
    }, "events");
    await assertRejects(() => response.arrayBuffer(), Error, "Run credential egress unavailable");
    assert(released);
  });
});
