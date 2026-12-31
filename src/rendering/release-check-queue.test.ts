import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { ReleaseCheckQueue } from "./release-check-queue.ts";

const never = () => new Promise<void>(() => {});
const unexpected = (error: unknown) => {
  throw error;
};

describe("rendering/release-check-queue", () => {
  it("runs one release after the other and each only once", async () => {
    const queue = new ReleaseCheckQueue({ timeoutMs: 10_000, maxPending: 5 });
    const events: string[] = [];
    const done = Promise.withResolvers<void>();
    const work = (name: string) => async () => {
      events.push(`${name} starts`);
      await Promise.resolve();
      events.push(`${name} ends`);
      if (name === "b") done.resolve();
    };
    assertEquals(queue.add("a", work("a"), unexpected), true);
    assertEquals(queue.add("a", work("a"), unexpected), false);
    assertEquals(queue.add("b", work("b"), unexpected), true);
    await done.promise;
    assertEquals(events, ["a starts", "a ends", "b starts", "b ends"]);
    assertEquals(queue.add("a", work("a"), unexpected), false);
  });

  it("goes on after work that never ends, and stops that work", async () => {
    const queue = new ReleaseCheckQueue({ timeoutMs: 5, maxPending: 5 });
    const next = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const errors: unknown[] = [];
    queue.add("a", (signal) => {
      signals.push(signal);
      return never();
    }, (error) => errors.push(error));
    queue.add("b", async () => next.resolve(), unexpected);
    await next.promise;
    assertEquals(signals[0]!.aborted, true);
    assertEquals(errors.map((error) => (error as Error).name), ["TimeoutError"]);
  });

  it("gives a failed release a limited number of further turns", async () => {
    const queue = new ReleaseCheckQueue({ timeoutMs: 10_000, maxPending: 5 });
    const added: boolean[] = [];
    for (let turn = 0; turn < 4; turn++) {
      const failed = Promise.withResolvers<void>();
      const isAdded = queue.add(
        "a",
        () => Promise.reject(new Error("no")),
        () => failed.resolve(),
      );
      added.push(isAdded);
      if (isAdded) await failed.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assertEquals(added, [true, true, true, false]);
  });

  it("takes no more releases than it may hold, and takes one later", async () => {
    const queue = new ReleaseCheckQueue({ timeoutMs: 10_000, maxPending: 1 });
    const first = Promise.withResolvers<void>();
    queue.add("a", () => first.promise, unexpected);
    assertEquals(queue.add("b", never, unexpected), false);
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = Promise.withResolvers<void>();
    assertEquals(queue.add("b", async () => second.resolve(), unexpected), true);
    await second.promise;
  });
});
