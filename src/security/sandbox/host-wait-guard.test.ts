import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { HostWaitGuard } from "./host-wait-guard.ts";

const TURNS = 8;

/**
 * Seconds until a worker is stopped within `seconds`, or undefined. Turn `index` works in the
 * seconds `works` names. The worker reports its CPU time once a second, in milliseconds.
 */
function run(
  seconds: number,
  cpuMs: (second: number) => number,
  works: (second: number, index: number) => number = () => 0,
): number | undefined {
  const guard = new HostWaitGuard();
  const clocks = Array.from({ length: TURNS }, () => ({ waits: true, workedMs: 0 }));
  for (const clock of clocks) guard.add(clock);
  let used = 0;
  guard.overran(0, used, false);
  for (let second = 1; second <= seconds; second++) {
    used += cpuMs(second);
    clocks.forEach((clock, index) => clock.workedMs += works(second, index));
    if (guard.overran(second * 1_000, used, false)) return second;
  }
  return undefined;
}

describe("host wait guard", () => {
  it("stops a worker that computes while its turns wait, also with a part of a core", () => {
    assertEquals(run(60, () => 1_000), 10);
    assertEquals(run(60, () => 400), 20);
    assertEquals(run(60, () => 100), 60);
  });

  it("leaves a worker that waits, with a large answer or garbage collection now and then", () => {
    assertEquals(run(3_600, () => 20), undefined);
    assertEquals(run(3_600, (second) => second % 30 === 0 ? 1_500 : 20), undefined);
  });

  it("allows CPU time for work, of one turn or of several", () => {
    // One turn in eight works at a time, for a tenth of each second.
    const short = (second: number, index: number) => second % TURNS === index ? 100 : 0;
    assertEquals(run(3_600, () => 180, short), undefined);
    assertEquals(run(3_600, () => 1_800, () => 1_000), undefined);
  });

  it("does not count work in one minute for CPU time in another, nor the same second twice", () => {
    const early = (second: number) => second <= 60 ? 1_000 : 0;
    assertEquals(run(120, () => 1_000, early), 70);
    // All turns work in the same seconds, which explains no more than one turn does.
    assertEquals(run(60, () => 1_000, (second) => second % 5 === 0 ? 1_000 : 0), 10);
  });

  it("allows more when a late sample makes a window longer", () => {
    const guard = new HostWaitGuard();
    guard.add({ waits: true, workedMs: 0 });
    guard.overran(0, 0, false);
    // The server was held up for five minutes. What the worker used is normal for that time.
    assertEquals(guard.overran(300_000, 6_000, false), false);
    assertEquals(guard.overran(600_000, 300_000, false), true);
  });

  it("keeps the work of a turn that ended, and forgets the turn", () => {
    const guard = new HostWaitGuard();
    const clock = { waits: false, workedMs: 0 };
    const remove = guard.add(clock);
    guard.overran(0, 0, false);
    clock.workedMs = 9_000;
    remove();
    assertEquals([guard.size, guard.countWaiting()], [0, 0]);
    assertEquals(guard.overran(10_000, 18_000, false), false);
    assertEquals(guard.overran(20_000, 28_000, false), true);
  });
});
