import "../../_helpers/contract-init.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { CacheManager } from "#veryfront/data/data-fetching-cache.ts";
import type { CacheEntry } from "#veryfront/data/types.ts";
import {
  _setEnvironmentConfigForTesting,
  getEnvironmentConfig,
} from "#veryfront/config/environment-config.ts";
import { deleteEnv, getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { DATA_FETCHING_TTL_MS } from "#veryfront/utils/constants/cache.ts";

function createEntry(props: Record<string, unknown>): CacheEntry {
  return { data: { props }, timestamp: Date.now() };
}

describe("CacheManager timers", () => {
  it("does not leave recurring timers behind after request-owned caches are discarded", () => {
    const env = getEnvironmentConfig();
    const previousFlag = getHostEnv("VF_DISABLE_LRU_INTERVAL");
    const globals = globalThis as typeof globalThis & { __vfDisableLruInterval?: boolean };
    const previousGlobal = globals.__vfDisableLruInterval;
    const originalSetInterval = globalThis.setInterval;
    const intervals: ReturnType<typeof setInterval>[] = [];
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const timer = originalSetInterval(...args);
      intervals.push(timer);
      return timer;
    }) as typeof setInterval;
    try {
      setEnv("VF_DISABLE_LRU_INTERVAL", "0");
      globals.__vfDisableLruInterval = false;
      _setEnvironmentConfigForTesting({ ...env, disableLruInterval: false });
      for (let request = 0; request < 100; request++) {
        const cache = new CacheManager();
        cache.set("page", createEntry({ request }));
        assertExists(cache.get("page"));
      }
      assertEquals(intervals.length, 0);
    } finally {
      for (const timer of intervals) clearInterval(timer);
      globalThis.setInterval = originalSetInterval;
      if (previousFlag === undefined) deleteEnv("VF_DISABLE_LRU_INTERVAL");
      else setEnv("VF_DISABLE_LRU_INTERVAL", previousFlag);
      if (previousGlobal === undefined) delete globals.__vfDisableLruInterval;
      else globals.__vfDisableLruInterval = previousGlobal;
      _setEnvironmentConfigForTesting(env);
    }
  });

  it("still expires data on access without a recurring cleanup timer", () => {
    const env = getEnvironmentConfig();
    const globals = globalThis as typeof globalThis & { __vfDisableLruInterval?: boolean };
    const previousGlobal = globals.__vfDisableLruInterval;
    const originalNow = Date.now;
    try {
      globals.__vfDisableLruInterval = false;
      _setEnvironmentConfigForTesting({ ...env, disableLruInterval: false });
      let now = originalNow();
      Date.now = () => now;
      const cache = new CacheManager();
      cache.set("page", createEntry({ title: "Test" }));
      now += DATA_FETCHING_TTL_MS;
      assertEquals(cache.get("page"), null);
    } finally {
      Date.now = originalNow;
      if (previousGlobal === undefined) delete globals.__vfDisableLruInterval;
      else globals.__vfDisableLruInterval = previousGlobal;
      _setEnvironmentConfigForTesting(env);
    }
  });
});
