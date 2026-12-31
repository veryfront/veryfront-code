import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ExecutorChannel } from "#veryfront/agent/executor/channel.ts";
import { EXECUTOR_MAX_CONCURRENT_CALLS } from "#veryfront/agent/executor/protocol.ts";
import { projectToolChannelAdmission } from "./project-tool-channel-admission.ts";

const channel = (maxConcurrentCalls?: number) => ({ maxConcurrentCalls }) as ExecutorChannel;
const signal = () => new AbortController().signal;

/** Resolve whether the promise settled within a few turns of the event loop. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  promise.then(() => done = true, () => done = true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return done;
}

describe("agent/hosted/project-tool-channel-admission", () => {
  it("shares one admission per channel", () => {
    const shared = channel(8);
    assertStrictEquals(projectToolChannelAdmission(shared), projectToolChannelAdmission(shared));
  });

  it("refuses an invalid channel capacity", () => {
    for (const capacity of [0, -1, 1.5, EXECUTOR_MAX_CONCURRENT_CALLS + 1]) {
      assertThrows(
        () => projectToolChannelAdmission(channel(capacity)),
        TypeError,
        "Invalid project channel capacity",
      );
    }
  });

  it("supports approvals and person actions only with two or more calls", () => {
    assertEquals(projectToolChannelAdmission(channel(1)).supportsApproval, false);
    assertEquals(projectToolChannelAdmission(channel(1)).supportsPersonActions, false);
    assertEquals(projectToolChannelAdmission(channel(2)).supportsApproval, true);
    assertEquals(projectToolChannelAdmission(channel(2)).supportsPersonActions, true);
  });

  it("admits half the capacity after control headroom and queues the rest in order", async () => {
    // Capacity 8 leaves (8 - 2) / 2 = 3 concurrent tools.
    const admission = projectToolChannelAdmission(channel(8));
    const leases = await Promise.all([1, 2, 3].map(() => admission.acquire(signal())));
    const fourth = admission.acquire(signal());
    const fifth = admission.acquire(signal());
    assertEquals(await settled(fourth), false);

    leases[0]!();
    leases[0]!();
    assertEquals(await settled(fourth), true);
    assertEquals(await settled(fifth), false);

    leases[1]!();
    assertEquals(await settled(fifth), true);
    leases[2]!();
    (await fourth)();
    (await fifth)();
  });

  it("admits one tool at a time on a small channel", async () => {
    const admission = projectToolChannelAdmission(channel(3));
    const first = await admission.acquire(signal());
    const second = admission.acquire(signal());
    assertEquals(await settled(second), false);
    first();
    (await second)();
  });

  it("defaults to the executor's maximum when the channel reports no capacity", async () => {
    const admission = projectToolChannelAdmission(channel());
    const limit = Math.floor((EXECUTOR_MAX_CONCURRENT_CALLS - 2) / 2);
    const leases = await Promise.all(
      Array.from({ length: limit }, () => admission.acquire(signal())),
    );
    const next = admission.acquire(signal());
    assertEquals(await settled(next), false);
    leases[0]!();
    (await next)();
    for (const release of leases.slice(1)) release();
  });

  it("refuses an aborted signal and cancels a queued wait without leaking a lease", async () => {
    const admission = projectToolChannelAdmission(channel(3));
    await assertRejects(() => admission.acquire(AbortSignal.abort()));

    const held = await admission.acquire(signal());
    const controller = new AbortController();
    const cancelled = admission.acquire(controller.signal);
    const behind = admission.acquire(signal());
    controller.abort();
    await assertRejects(() => cancelled, TypeError, "Project channel admission cancelled");

    held();
    assertEquals(await settled(behind), true);
    (await behind)();
  });

  it("refuses a waiter once the queue is full", async () => {
    const admission = projectToolChannelAdmission(channel(3));
    const held = await admission.acquire(signal());
    const controller = new AbortController();
    const queued = Array.from(
      { length: EXECUTOR_MAX_CONCURRENT_CALLS * 2 },
      () => admission.acquire(controller.signal),
    );
    await assertRejects(
      () => admission.acquire(signal()),
      TypeError,
      "Project channel admission queue is full",
    );
    controller.abort();
    for (const wait of queued) await assertRejects(() => wait);
    held();
  });
});
