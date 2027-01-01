import type { RunStopTransport } from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createRunPauseAcknowledger, createRunStopAcknowledger } from "./run-acknowledgements.ts";

function transport(overrides: Partial<RunStopTransport>): RunStopTransport {
  const unexpected = () => Promise.reject(new Error("Unexpected request"));
  return {
    expiresAt: undefined,
    readStatus: unexpected,
    acknowledgeCancellation: unexpected,
    acknowledgePause: unexpected,
    ...overrides,
  };
}

describe("project run acknowledgements", () => {
  it("requires settlement after cancellation and acknowledges once with a fresh signal", async () => {
    const controller = new AbortController();
    const signals: boolean[] = [];
    const stop = transport({
      acknowledgeCancellation(signal) {
        signals.push(signal.aborted);
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    const callbacks = createRunStopAcknowledger(
      new Request("https://example.test"),
      "run",
      stop,
      controller.signal,
    )!;
    controller.abort();
    assertEquals(signals, []);
    await Promise.all([callbacks.acknowledge(), callbacks.acknowledge()]);
    assertEquals(signals, [false]);
  });

  it("retries a transient failure and probes only a confirmed pause", async () => {
    const replies = [new Response(null, { status: 503 }), Response.json({ stop: true })];
    const calls: string[] = [];
    const acknowledge = createRunPauseAcknowledger(
      new Request("https://example.test"),
      "run",
      transport({ acknowledgePause: () => Promise.resolve(replies.shift()!) }),
      (ms) => {
        calls.push(`retry ${ms}`);
        return Promise.resolve();
      },
      () => {
        calls.push("probe");
        return Promise.resolve();
      },
    )!;
    assertEquals(await acknowledge(), true);
    assertEquals(calls, ["retry 100", "probe"]);
  });

  it("holds on rejection without probing and sends nothing after cancellation", async () => {
    const calls: string[] = [];
    const acknowledge = createRunPauseAcknowledger(
      new Request("https://example.test"),
      "run",
      transport({
        acknowledgePause() {
          calls.push("post");
          return Promise.resolve(new Response(null, { status: 403 }));
        },
      }),
      () => Promise.resolve(),
      () => {
        calls.push("probe");
        return Promise.resolve();
      },
    )!;
    assertEquals(await acknowledge(), true);
    assertEquals(await acknowledge(AbortSignal.abort()), true);
    assertEquals(calls, ["post"]);
  });
});
