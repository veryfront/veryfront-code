import { assertEquals, assertLess } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { waitForHostedChildStatusPoll } from "./child-status-poll.ts";

describe("agent/hosted/child-status-poll", () => {
  it("returns at once for a zero wait or an aborted signal", async () => {
    const started = performance.now();
    await waitForHostedChildStatusPoll(0);
    await waitForHostedChildStatusPoll(-5);
    await waitForHostedChildStatusPoll(60_000, AbortSignal.abort());
    assertLess(performance.now() - started, 1_000);
  });

  it("waits for the interval", async () => {
    const started = performance.now();
    await waitForHostedChildStatusPoll(20);
    assertEquals(performance.now() - started >= 15, true);
  });

  it("wakes promptly when the signal aborts and removes its listener", async () => {
    const controller = new AbortController();
    let removed = 0;
    const remove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      removed++;
      remove(...args);
    };
    const started = performance.now();
    const wait = waitForHostedChildStatusPoll(60_000, controller.signal);
    controller.abort();
    await wait;
    assertLess(performance.now() - started, 1_000);
    assertEquals(removed, 1);
  });

  it("removes its abort listener after a normal wake", async () => {
    const controller = new AbortController();
    let removed = 0;
    const remove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      removed++;
      remove(...args);
    };
    await waitForHostedChildStatusPoll(1, controller.signal);
    assertEquals(removed, 1);
  });
});
