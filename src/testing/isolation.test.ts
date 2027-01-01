import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { registerTestCleanup, resetAllTestState } from "./isolation.ts";
import {
  __setProjectBuildLimiterForTests,
  getProjectBuildLimiter,
  ProjectBuildLimiter,
} from "../routing/api/module-loader/source-analysis-pool.ts";

describe("isolation", () => {
  it("closes and replaces the shared API analysis pool on reset", async () => {
    let closed = 0;
    class TrackedLimiter extends ProjectBuildLimiter {
      override close(): void {
        closed++;
        super.close();
      }
    }
    const limiter = new TrackedLimiter({}, null);
    const previous = __setProjectBuildLimiterForTests(limiter);
    try {
      await resetAllTestState();
      assertEquals(closed, 1);
      assertEquals(getProjectBuildLimiter() === limiter, false);
      await resetAllTestState();
      assertEquals(closed, 1);
    } finally {
      __setProjectBuildLimiterForTests(previous)?.close();
      limiter.close();
    }
  });

  describe("registerTestCleanup", () => {
    it("runs registered sync and async cleanups, keeps going after failures, and clears them after reset", async () => {
      const calls: string[] = [];

      registerTestCleanup(() => {
        calls.push("sync");
      });

      registerTestCleanup(async () => {
        await Promise.resolve();
        calls.push("async");
      });

      registerTestCleanup(() => {
        calls.push("throws");
        throw new Error("expected cleanup failure");
      });

      registerTestCleanup(() => {
        calls.push("after-throw");
      });

      await resetAllTestState();
      await resetAllTestState();

      assertEquals(calls, ["sync", "async", "throws", "after-throw"]);
    });
  });
});
