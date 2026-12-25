import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { beginRequestAttempt, startRequestTiming } from "./request-timing.ts";

describe("request deadline timing", () => {
  it("keeps a late response from overwriting the next attempt", () => {
    const { signal } = new AbortController();
    const timing = startRequestTiming(signal, 10_000);
    const first = beginRequestAttempt(signal);
    assertExists(first);
    first.dispatched();
    timing.retryWait();
    assertEquals(timing.snapshot().phase, "retry_wait");
    const second = beginRequestAttempt(signal);
    assertExists(second);
    second.dispatched(true);
    assertEquals(timing.snapshot().phase, "tunnel");
    assertEquals(timing.snapshot().headersMs, undefined);
    second.connecting();
    second.connected();
    first.headers();
    const snapshot = timing.snapshot();
    assertEquals(snapshot.attempt, 2);
    assertEquals(snapshot.phase, "headers");
    assertEquals(snapshot.bodyMs, undefined);
    assertEquals(snapshot.deadlineLagMs, 0);
  });

  it("only observes requests with their own registered deadline signal", () => {
    const { signal } = new AbortController();
    const timing = startRequestTiming(signal, 50);
    assertEquals(beginRequestAttempt(new AbortController().signal), undefined);
    assertEquals(timing.snapshot().phase, "pre_dispatch");
  });
});
