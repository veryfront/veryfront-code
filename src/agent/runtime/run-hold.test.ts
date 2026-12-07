import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

type RunHoldModule = typeof import("./run-hold.ts");

const loadCopy = () =>
  import(new URL(`./run-hold.ts?instance=${crypto.randomUUID()}`, import.meta.url).href) as Promise<
    RunHoldModule
  >;

describe("run hold", () => {
  it("holds through a provider installed by another copy of the framework", async () => {
    const [installer, waiter] = await Promise.all([loadCopy(), loadCopy()]);
    const events: string[] = [];
    installer.setRunHoldProvider((runId) => {
      events.push(`hold ${runId}`);
      return () => events.push(`release ${runId}`);
    });
    try {
      waiter.holdRun("run-1")();
      assertEquals(events, ["hold run-1", "release run-1"]);
    } finally {
      installer.setRunHoldProvider(undefined);
    }
  });

  it("does nothing without a provider", async () => {
    const waiter = await loadCopy();
    waiter.setRunHoldProvider(undefined);
    assertEquals(typeof waiter.holdRun("run-1"), "function");
    waiter.holdRun("run-1")();
  });
});
