import "#veryfront/schemas/_test-setup.ts";
import { createExecutorRunStopTransport } from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("ignores inherited observation metadata and deadlines on stop requests", async () => {
  const calls: unknown[] = [];
  const stop = createExecutorRunStopTransport({
    async *stream(_name, input, options): AsyncGenerator<JsonValue> {
      calls.push([input, options?.timeoutMs]);
      yield { type: "head", status: 204, contentType: null };
    },
  }, null);
  const signal = new AbortController().signal;
  for (const key of ["observationDigest", "stepKind", "body", "bodyRef", "timeoutMs"]) {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, key);
    try {
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        value: key === "timeoutMs" ? 1 : "a".repeat(64),
      });
      await stop.readStatus(signal);
      await stop.acknowledgeCancellation(signal);
      await stop.acknowledgePause(signal);
    } finally {
      if (original) Object.defineProperty(Object.prototype, key, original);
      else Reflect.deleteProperty(Object.prototype, key);
    }
    assertEquals(calls, [
      [{ routeId: "run.cancellation-status" }, undefined],
      [{ routeId: "run.cancellation-ack" }, undefined],
      [{ routeId: "run.pause-ack" }, undefined],
    ], key);
    calls.length = 0;
  }
});
