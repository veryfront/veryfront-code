import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { FakeTime } from "#std/testing/time";
import { type Paused, ReleaseCheckQueue } from "./release-check-queue.ts";

const never = () => new Promise<void>(() => {});
const unexpected = (error: unknown) => {
  throw error;
};

describe("rendering/release-check-queue", () => {
  it("runs one release after the other and each only once", async () => {
    const queue = new ReleaseCheckQueue({ timeoutMs: 10_000, lateMs: 60_000, maxPending: 5 });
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
    const queue = new ReleaseCheckQueue({ timeoutMs: 5, lateMs: 60_000, maxPending: 5 });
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
    const queue = new ReleaseCheckQueue({ timeoutMs: 10_000, lateMs: 60_000, maxPending: 5 });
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
    const queue = new ReleaseCheckQueue({ timeoutMs: 10_000, lateMs: 60_000, maxPending: 1 });
    const first = Promise.withResolvers<void>();
    queue.add("a", () => first.promise, unexpected);
    assertEquals(queue.add("b", never, unexpected), false);
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = Promise.withResolvers<void>();
    assertEquals(queue.add("b", async () => second.resolve(), unexpected), true);
    await second.promise;
  });

  it("does not count what the work waits", async () => {
    using time = new FakeTime();
    const queue = new ReleaseCheckQueue({ timeoutMs: 100, lateMs: 10_000, maxPending: 5 });
    const wait = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    queue.add("a", async (_signal, paused: Paused) => {
      // Two waits at the same time count once.
      await Promise.all([paused(wait.promise), paused(wait.promise)]);
      await never();
    }, (error) => errors.push(error));
    await time.tickAsync(5_000);
    assertEquals(errors.length, 0);
    wait.resolve();
    await time.tickAsync(0);
    await time.tickAsync(99);
    assertEquals(errors.length, 0);
    await time.tickAsync(1);
    await time.tickAsync(0);
    assertEquals(errors.map((error) => (error as Error).name), ["TimeoutError"]);
  });

  it("reports once that a release is late or finds no place", async () => {
    using time = new FakeTime();
    const queue = new ReleaseCheckQueue({ timeoutMs: 100, lateMs: 10_000, maxPending: 1 });
    const late: string[] = [];
    const wait = Promise.withResolvers<void>();
    const add = (name: string, work: (signal: AbortSignal, paused: Paused) => Promise<void>) =>
      queue.add(name, work, unexpected, () => late.push(name));
    add("a", (_signal, paused) => paused(wait.promise));
    await time.tickAsync(9_999);
    assertEquals(late, []);
    await time.tickAsync(1);
    assertEquals(late, ["a"]);
    add("b", never);
    add("b", never);
    assertEquals(late, ["a", "b"]);
    wait.resolve();
    await time.tickAsync(0);
    add("c", () => Promise.resolve());
    await time.tickAsync(20_000);
    assertEquals(late, ["a", "b"]);
  });

  it("keeps no files of the request that added the release", async () => {
    const queue = new ReleaseCheckQueue({ timeoutMs: 10_000, lateMs: 60_000, maxPending: 5 });
    const seen = Promise.withResolvers<[string | undefined, number | undefined]>();
    await runWithRequestContext({ projectSlug: "one", token: "token" }, async () => {
      getCurrentRequestContext()?.fileCache?.set("a", "text");
      assertEquals(getCurrentRequestContext()?.fileCache?.size, 1);
      queue.add("a", async () => {
        const context = getCurrentRequestContext();
        seen.resolve([context?.projectSlug, context?.fileCache?.size]);
      }, unexpected);
      await Promise.resolve();
    });
    assertEquals(await seen.promise, ["one", 0]);
  });
});
