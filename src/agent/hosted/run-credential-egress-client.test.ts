import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { createExecutorChannel, type ExecutorChannel } from "../executor/channel.ts";
import { createRunCredentialVault } from "./run-credential-vault.ts";
import { createRunCredentialEgressOperation } from "./run-credential-egress.ts";
import {
  createExecutorRunEventTransport,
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
  it("uses only explicit egress options for cancellation and deadlines", async () => {
    const timeouts: (number | undefined)[] = [];
    const channel = {
      async *stream(_name, _input, options): AsyncGenerator<JsonValue> {
        timeouts.push(options?.timeoutMs);
        yield { type: "head", status: 204, contentType: null };
      },
    } satisfies Pick<ExecutorChannel, "stream">;
    const inherited = Object.create({ signal: AbortSignal.abort(), timeoutMs: 1 });
    await requestRunCredentialEgress(channel, "run.events", inherited);
    await requestRunCredentialEgress(channel, "run.events", { timeoutMs: 5000 });
    assertEquals(timeouts, [undefined, 5000]);
  });
  function pairedChannel(transport?: typeof fetch) {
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
      stream: (...args): AsyncIterableIterator<JsonValue> => broker.stream(...args),
      vault,
      signal: owner.signal,
      allowedOrigins: ["https://api.example.test"],
      routes: [{
        id: "run.events",
        url: "https://api.example.test/runs/fixed/events",
        credential: "eventToken",
      }, {
        id: "run.task-child",
        url: "https://api.example.test/runs",
        credential: "invocationToken",
      }],
      taskParent: { projectId: "project", canonicalRunId: "parent" },
      fetch: transport ?? ((input) => {
        requests.push(input as Request);
        return Promise.resolve(
          new Response("hello 世界", {
            status: 201,
            headers: { "content-type": "text/plain", "set-cookie": "private" },
          }),
        );
      }),
    });
    const forward = new TransformStream<Uint8Array, Uint8Array>();
    const backward = new TransformStream<Uint8Array, Uint8Array>();
    const events = createExecutorRunEventTransport({
      stream: (...args): AsyncIterableIterator<JsonValue> => caller.stream(...args),
    });
    const caller: ExecutorChannel = createExecutorChannel({
      operations: new Map([["project.run.event-body", events.bodyOperation]]),
      binding,
      transport: { readable: backward.readable, writable: forward.writable },
    });
    const broker: ExecutorChannel = createExecutorChannel({
      binding,
      transport: { readable: forward.readable, writable: backward.writable },
      operations: new Map([["vf.egress", operation]]),
    });
    const close = async () => {
      owner.abort();
      vault.close();
      caller.close();
      broker.close();
      await Promise.all([caller.settled, broker.settled]);
    };
    return { events, owner, requests, caller, broker, close };
  }

  for (const endpoint of ["task-child", "events"] as const) {
    it(`admits a large child alongside a large ${endpoint} write before either responds`, async () => {
      const bothSent = Promise.withResolvers<void>();
      const sent: Request[] = [];
      const { events, owner, close } = pairedChannel(async (request) => {
        sent.push(request as Request);
        if (sent.length === 2) bothSent.resolve();
        await bothSent.promise;
        return new Response(null, { status: 202 });
      });
      const target = { type: "task", id: "child" };
      const first = { target, input: "a".repeat(200_000) };
      const second = endpoint === "events"
        ? { events: [{ type: "TEXT_MESSAGE_CONTENT", delta: "b".repeat(200_000) }] }
        : { target, input: "b".repeat(200_000) };
      const parent = { project_id: "project", parent_run_id: "parent" };
      try {
        const replies = await Promise.all([
          events.append("task-child", JSON.stringify(first), owner.signal, "a".repeat(64)),
          events.append(endpoint, JSON.stringify(second), owner.signal, "b".repeat(64)),
        ]);
        for (const reply of replies) {
          assertEquals(reply.status, 202);
          await new Response(reply.body).text();
        }
        assertEquals(sent.length, 2);
        assertEquals(await sent[0]!.json(), { ...first, ...parent });
        assertEquals(
          await sent[1]!.json(),
          endpoint === "events" ? second : { ...second, ...parent },
        );
        assertEquals(sent[0]!.headers.get("Idempotency-Key"), "task-child:" + "a".repeat(64));
        const prefix = endpoint === "events" ? "project-runtime-observation" : "task-child";
        assertEquals(sent[1]!.headers.get("Idempotency-Key"), prefix + ":" + "b".repeat(64));
      } finally {
        bothSent.resolve();
        await close();
      }
    });
  }

  it("round trips through the channel with credentials held only by the host", async () => {
    const { events, owner, requests, caller, broker, close } = pairedChannel();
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
      const small = '{"events":[{"type":"STEP_STARTED","stepId":"first"}]}';
      const body = JSON.stringify({
        events: Array.from({ length: 10 }, (_, index) => ({
          type: "TEXT_MESSAGE_CONTENT",
          messageId: String(index),
          delta: "🌊".repeat(30_000),
        })),
      });
      for (const payload of [small, small, body, body]) {
        const reply = await events.append("events", payload, owner.signal, observationDigest);
        assertEquals(await new Response(reply.body).text(), "hello 世界");
        const sent = requests.at(-1)!;
        assertEquals(
          sent.headers.get("Idempotency-Key"),
          `project-runtime-observation:${observationDigest}`,
        );
        assertEquals(await sent.text(), payload);
      }
      await assertRejects(() =>
        events.append("events", "x".repeat(10 * 1024 * 1024 + 1), owner.signal, observationDigest)
      );
      await assertRejects(() => Array.fromAsync(broker.stream("project.run.event-body", 1)));
      assertEquals(requests.length, 5);
      for (const input of ["small", "🌊".repeat(300000)]) {
        const payload = { target: { type: "agent", id: "child" }, input };
        const reply = await events.append(
          "task-child",
          JSON.stringify(payload),
          owner.signal,
          observationDigest,
        );
        assertEquals(await new Response(reply.body).text(), "hello 世界");
        const sent = requests.at(-1)!;
        assertEquals(sent.url, "https://api.example.test/runs");
        assertEquals(sent.headers.get("authorization"), "Bearer test-invocation");
        assertEquals(sent.headers.get("X-Veryfront-Run-Event-Token"), "test-event");
        assertEquals(sent.headers.get("Idempotency-Key"), `task-child:${observationDigest}`);
        assertEquals(await sent.json(), {
          ...payload,
          project_id: "project",
          parent_run_id: "parent",
        });
      }
      for (
        const kind of ["task-child-start", "workflow-node-start", "workflow-node-finish"] as const
      ) {
        for (const payload of [small, body]) {
          const reply = await events.append(
            "events",
            payload,
            owner.signal,
            observationDigest,
            kind,
          );
          assertEquals(await new Response(reply.body).text(), "hello 世界");
          const sent = requests.at(-1)!;
          assertEquals(sent.headers.get("Idempotency-Key"), `${kind}:${observationDigest}`);
          assertEquals(sent.headers.get("authorization"), "Bearer test-event");
          assertEquals(await sent.text(), payload);
        }
      }
    } finally {
      await close();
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
