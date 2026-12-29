import { assertEquals, assertInstanceOf, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

function abortedController(message: string): AbortController {
  const controller = new AbortController();
  // Leave the reason and signal wrapper unreferenced when this frame exits.
  controller.abort(new Error(message));
  return controller;
}

describe("integration/runtime/compat/abort-signal-reason", () => {
  it("exposes the supplied Error reason as soon as abort sets the signal state", () => {
    const controller = new AbortController();
    const reason = new Error("caller stopped waiting");

    controller.abort(reason);

    assertEquals(controller.signal.aborted, true);
    assertStrictEquals(
      controller.signal.reason,
      reason,
      "AbortSignal.reason must retain the supplied Error by identity immediately after abort()",
    );
  });

  it("preserves unread inline Error reasons across garbage collection", () => {
    const gc = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun?.gc;
    for (let i = 0; i < 1_000; i++) {
      const message = `caller stopped waiting ${i}`;
      // Bun 1.3.6 could lose the reason without a live signal wrapper
      // or independent Error reference (oven-sh/bun#32747).
      const controller = abortedController(message);
      gc?.(true);

      const signal = controller.signal;
      assertEquals(signal.aborted, true);
      const reason = signal.reason;
      assertInstanceOf(reason, Error, `AbortSignal lost the supplied reason at ${i}`);
      assertEquals(reason.message, message);
    }
  });
});
