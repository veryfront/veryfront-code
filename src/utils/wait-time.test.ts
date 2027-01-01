import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { startWorkClock, WaitTime } from "./wait-time.ts";

describe("utils/wait-time", () => {
  it("leaves waits out of the time of work, and counts simultaneous ones once", async () => {
    using time = new FakeTime();
    const waits = new WaitTime();
    const wait = () => {
      time.tick(1_000);
      return Promise.resolve();
    };
    await waits.during(wait);
    const readClock = startWorkClock(waits);
    time.tick(30);
    const other = Promise.withResolvers<void>();
    const both = Promise.all([waits.during(() => other.promise), waits.during(wait)]);
    time.tick(500);
    assertEquals(readClock(), 30);
    other.resolve();
    await both;
    time.tick(12);
    assertEquals(readClock(), 42);
    assertEquals(waits.ms, 2_500);
  });
});
