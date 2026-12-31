import { FakeTime } from "#std/testing/time";
import { PRODUCTION_DISCOVERY_ERROR_RETRY_MS } from "../api/project-discovery.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery/discovery-utils.ts";
import { createCtx } from "../internal-agent-run.test-helpers.ts";
import { createDescribedModuleFinder } from "./described-modules.ts";

describe("described modules", () => {
  it("shares concurrent reads only within the same source discovery", async () => {
    const ctx = createCtx();
    const source = createEmptyDiscoveryResult();
    let reads = 0;
    const find = createDescribedModuleFinder(() =>
      Promise.resolve({ items: new Map([["task", ++reads]]), incomplete: false })
    );
    assertEquals(await Promise.all([find(ctx, source, "task"), find(ctx, source, "task")]), [1, 1]);
    assertEquals(await find(ctx, source, "missing"), undefined);
    assertEquals(await find(ctx, createEmptyDiscoveryResult(), "task"), 2);
  });

  it("keeps an incomplete release description only until the retry deadline", async () => {
    using time = new FakeTime();
    const ctx = { ...createCtx(), releaseId: "one", resolvedEnvironment: "production" as const };
    const source = createEmptyDiscoveryResult();
    let reads = 0;
    const find = createDescribedModuleFinder(() =>
      Promise.resolve({ items: new Map([["task", ++reads]]), incomplete: true })
    );
    assertEquals(await find(ctx, source, "task"), 1);
    time.tick(PRODUCTION_DISCOVERY_ERROR_RETRY_MS - 1);
    assertEquals(await find(ctx, source, "task"), 1);
    time.tick(1);
    assertEquals(await find(ctx, source, "task"), 2);
  });

  it("evicts rejected reads and refreshes partial preview results", async () => {
    const ctx = createCtx();
    const source = createEmptyDiscoveryResult();
    let reads = 0;
    const find = createDescribedModuleFinder(() => {
      if (++reads === 1) return Promise.reject(new Error("worker lost"));
      return Promise.resolve({ items: new Map([["task", reads]]), incomplete: reads === 2 });
    });
    await assertRejects(() => find(ctx, source, "task"), Error, "worker lost");
    assertEquals(await find(ctx, source, "task"), 2);
    assertEquals(await Promise.all([find(ctx, source, "task"), find(ctx, source, "task")]), [3, 3]);
  });
});
