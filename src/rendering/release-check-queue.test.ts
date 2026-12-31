import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { FakeTime } from "#std/testing/time";
import { type Paused, ReleaseCheckQueue } from "./release-check-queue.ts";

const ONE = { maxRunning: 1 };
const of = (release: string, project = release) => ({ project, release });
const never = () => new Promise<void>(() => {});
const unexpected = (error: unknown) => {
  throw error;
};

describe("rendering/release-check-queue", () => {
  it("runs one release after the other and each only once", async () => {
    const queue = new ReleaseCheckQueue({
      ...ONE,
      timeoutMs: 10_000,
      lateMs: 60_000,
      maxPending: 5,
    });
    const events: string[] = [];
    const done = Promise.withResolvers<void>();
    const work = (name: string) => async () => {
      events.push(`${name} starts`);
      await Promise.resolve();
      events.push(`${name} ends`);
      if (name === "b") done.resolve();
    };
    assertEquals(queue.add(of("a"), work("a"), unexpected), true);
    assertEquals(queue.add(of("a"), work("a"), unexpected), false);
    assertEquals(queue.add(of("b"), work("b"), unexpected), true);
    await done.promise;
    assertEquals(events, ["a starts", "a ends", "b starts", "b ends"]);
    assertEquals(queue.add(of("a"), work("a"), unexpected), false);
  });

  it("goes on after work that never ends, and stops that work", async () => {
    const queue = new ReleaseCheckQueue({ ...ONE, timeoutMs: 5, lateMs: 60_000, maxPending: 5 });
    const next = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const errors: unknown[] = [];
    queue.add(of("a"), (signal) => {
      signals.push(signal);
      return never();
    }, (error) => errors.push(error));
    queue.add(of("b"), async () => next.resolve(), unexpected);
    await next.promise;
    assertEquals(signals[0]!.aborted, true);
    assertEquals(errors.map((error) => (error as Error).name), ["TimeoutError"]);
  });

  it("gives a failed release a limited number of further turns", async () => {
    const queue = new ReleaseCheckQueue({
      ...ONE,
      timeoutMs: 10_000,
      lateMs: 60_000,
      maxPending: 5,
    });
    const added: boolean[] = [];
    for (let turn = 0; turn < 4; turn++) {
      const failed = Promise.withResolvers<void>();
      const isAdded = queue.add(
        of("a"),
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
    const queue = new ReleaseCheckQueue({
      ...ONE,
      timeoutMs: 10_000,
      lateMs: 60_000,
      maxPending: 1,
    });
    const first = Promise.withResolvers<void>();
    queue.add(of("a"), () => first.promise, unexpected);
    assertEquals(queue.add(of("b"), never, unexpected), false);
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = Promise.withResolvers<void>();
    assertEquals(queue.add(of("b"), async () => second.resolve(), unexpected), true);
    await second.promise;
  });

  it("does not count what the work waits", async () => {
    using time = new FakeTime();
    const queue = new ReleaseCheckQueue({ ...ONE, timeoutMs: 100, lateMs: 10_000, maxPending: 5 });
    const wait = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    queue.add(of("a"), async (_signal, paused: Paused) => {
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
    const queue = new ReleaseCheckQueue({ ...ONE, timeoutMs: 100, lateMs: 10_000, maxPending: 1 });
    const late: string[] = [];
    const wait = Promise.withResolvers<void>();
    const add = (name: string, work: (signal: AbortSignal, paused: Paused) => Promise<void>) =>
      queue.add(of(name), work, unexpected, () => late.push(name));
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

  it("does not count the time between two attempts as late", async () => {
    using time = new FakeTime();
    const queue = new ReleaseCheckQueue({ ...ONE, timeoutMs: 100, lateMs: 10_000, maxPending: 1 });
    let late = 0;
    const wait = Promise.withResolvers<void>();
    const add = (work: (signal: AbortSignal, paused: Paused) => Promise<void | "incomplete">) =>
      queue.add(of("a"), work, unexpected, () => late++);
    assertEquals(add(() => Promise.resolve("incomplete")), true);
    await time.tickAsync(3_600_000);
    assertEquals(add((_signal, paused) => paused(wait.promise)), true);
    await time.tickAsync(9_999);
    assertEquals(late, 0);
    await time.tickAsync(1);
    assertEquals(late, 1);
    wait.resolve();
    await time.tickAsync(0);
  });

  it("lets a few releases run side by side, so that a long one holds up no other", async () => {
    using time = new FakeTime();
    const queue = new ReleaseCheckQueue({
      timeoutMs: 100,
      lateMs: 10_000,
      maxPending: 5,
      maxRunning: 2,
    });
    const events: string[] = [];
    const wait = Promise.withResolvers<void>();
    queue.add(of("a"), (_signal, paused) => paused(wait.promise), unexpected);
    for (const name of ["b", "c"]) {
      queue.add(of(name), async () => {
        events.push(`${name} starts`);
        await Promise.resolve();
        events.push(`${name} ends`);
      }, unexpected);
    }
    await time.tickAsync(0);
    assertEquals(events, ["b starts", "b ends", "c starts", "c ends"]);
    wait.resolve();
    await time.tickAsync(0);
  });

  it("drops a waiting release for the one of its project visited last, and takes it again", async () => {
    using time = new FakeTime();
    const queue = new ReleaseCheckQueue({ ...ONE, timeoutMs: 100, lateMs: 10_000, maxPending: 3 });
    const ran: string[] = [];
    const late: string[] = [];
    const wait = Promise.withResolvers<void>();
    const add = (name: string, project: string) =>
      queue.add(
        of(name, project),
        async () => {
          ran.push(name);
        },
        unexpected,
        () => late.push(name),
      );
    queue.add(of("first", "p"), (_signal, paused) => paused(wait.promise), unexpected);
    add("old", "p");
    add("other", "q");
    await time.tickAsync(6_000);
    // The queue is full, but the old release makes room.
    assertEquals(add("new", "p"), true);
    await time.tickAsync(3_000);
    assertEquals(add("old", "p"), true);
    // It is late counted from when it first came.
    await time.tickAsync(1_000);
    assertEquals(late.toSorted(), ["old", "other"]);
    wait.resolve();
    await time.tickAsync(0);
    assertEquals(ran, ["other", "old"]);
  });

  it("runs each release for the request that added it", async () => {
    const queue = new ReleaseCheckQueue({
      ...ONE,
      timeoutMs: 10_000,
      lateMs: 60_000,
      maxPending: 5,
    });
    const seen: (string | undefined)[] = [];
    const done = Promise.withResolvers<void>();
    for (const project of ["one", "two"]) {
      await runWithRequestContext({ projectSlug: project, token: "token" }, async () => {
        queue.add(of(project), async () => {
          await Promise.resolve();
          seen.push(getCurrentRequestContext()?.projectSlug);
          if (project === "two") done.resolve();
        }, unexpected);
      });
    }
    await done.promise;
    assertEquals(seen, ["one", "two"]);
  });

  it("keeps no files of the request that added the release", async () => {
    const queue = new ReleaseCheckQueue({
      ...ONE,
      timeoutMs: 10_000,
      lateMs: 60_000,
      maxPending: 5,
    });
    const seen = Promise.withResolvers<[string | undefined, number | undefined]>();
    // What follows a check is registered where the queue starts it.
    const startedWith: (number | undefined)[] = [];
    const startNext = Reflect.get(queue, "startNext");
    Reflect.set(queue, "startNext", () => {
      startedWith.push(getCurrentRequestContext()?.fileCache?.size);
      Reflect.apply(startNext, queue, []);
    });
    await runWithRequestContext({ projectSlug: "one", token: "token" }, async () => {
      getCurrentRequestContext()?.fileCache?.set("a", "text");
      assertEquals(getCurrentRequestContext()?.fileCache?.size, 1);
      queue.add(of("a"), async () => {
        const context = getCurrentRequestContext();
        seen.resolve([context?.projectSlug, context?.fileCache?.size]);
      }, unexpected);
      await Promise.resolve();
    });
    assertEquals(await seen.promise, ["one", 0]);
    assertEquals(startedWith[0], 0);
  });
});
