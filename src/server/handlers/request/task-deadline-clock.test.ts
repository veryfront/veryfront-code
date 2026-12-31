import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { snapshotTaskDeadlineClock } from "./task-deadline-clock.ts";

describe("task deadline clock", () => {
  it("retains the original operations and their receiver after a project replaces them", () => {
    const clock = {
      current: 10,
      now() {
        return this.current;
      },
      setTimer(_callback: () => void, delay: number) {
        return this.current + delay;
      },
      clearTimer(handle: unknown) {
        if (handle === 15) this.current = 0;
      },
    };
    const trusted = snapshotTaskDeadlineClock(clock);
    clock.now = () => -1;
    clock.setTimer = () => -1;
    clock.clearTimer = () => {
      throw new Error("unexpected replacement");
    };
    assertEquals(trusted.now(), 10);
    const handle = trusted.setTimer(() => {}, 5);
    assertEquals(handle, 15);
    trusted.clearTimer(handle);
    assertEquals(trusted.now(), 0);
  });
});
