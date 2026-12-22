import "#veryfront/schemas/_test-setup.ts";
/** @module transforms/esm/http-cache-batcher.test */

import { AsyncLocalStorage } from "node:async_hooks";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { CacheBackend, CacheSetBatchEntry } from "#veryfront/cache/types.ts";
import type { ResolvedCacheAuthority } from "#veryfront/cache/request-authority.ts";
import { VERSION } from "#veryfront/utils/version.ts";
import {
  __setDistributedCacheAccessorForTests,
  flushHttpBundleCacheWrites,
  httpBundleCache,
} from "./http-cache-wrapper.ts";
import {
  __resetHttpCacheBatcherForTests,
  enqueueDistributedWrites,
  getHttpCacheBatcherStats,
  readDistributedKey,
  readDistributedKeys,
  WRITE_QUEUE_MAX_CHARS,
} from "./http-cache-batcher.ts";

/** Requests the cache API would receive, counted the way the API backend sends them. */
interface RoundTrips {
  get: number;
  set: number;
  getBatch: number;
  setBatch: number;
}

function total(trips: RoundTrips): number {
  return trips.get + trips.set + trips.getBatch + trips.setBatch;
}

/**
 * A distributed cache with batch reads and writes, a little latency per
 * request, and a count of every request it serves.
 */
function createCountingBackend(options: {
  latencyMs?: number;
  writeGate?: Promise<void>;
  failWrites?: boolean;
} = {}): { backend: CacheBackend; entries: Map<string, string>; trips: RoundTrips } {
  const entries = new Map<string, string>();
  const trips: RoundTrips = { get: 0, set: 0, getBatch: 0, setBatch: 0 };
  // Zero latency settles in a microtask, which exposes drain hand-off races.
  const latency = () =>
    options.latencyMs === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => setTimeout(resolve, options.latencyMs ?? 2));
  const write = async (batch: CacheSetBatchEntry[]) => {
    await latency();
    await options.writeGate;
    if (options.failWrites) throw new Error("cache API unavailable");
    for (const { key, value } of batch) entries.set(key, value);
  };
  const backend: CacheBackend = {
    type: "memory",
    get: async (key) => {
      trips.get++;
      await latency();
      return entries.get(key) ?? null;
    },
    getBatch: async (keys) => {
      trips.getBatch += Math.ceil(keys.length / 100);
      await latency();
      return new Map(keys.map((key) => [key, entries.get(key) ?? null]));
    },
    set: async (key, value) => {
      trips.set++;
      await write([{ key, value }]);
    },
    setBatch: async (batch) => {
      trips.setBatch += Math.ceil(batch.length / 100);
      await write(batch);
    },
    del: (key) => {
      entries.delete(key);
      return Promise.resolve();
    },
  };
  return { backend, entries, trips };
}

describe("transforms/esm/http-cache-batcher", () => {
  afterEach(() => {
    __resetHttpCacheBatcherForTests();
  });

  describe("reads", () => {
    it("does not amplify a timed-out batch into individual reads", async () => {
      const { backend, trips } = createCountingBackend({ latencyMs: 0 });
      backend.getBatch = () => Promise.reject(new DOMException("Request timed out", "AbortError"));
      const keys = Array.from({ length: 16 }, (_, index) => `timeout-${index}`);

      assertEquals(
        await readDistributedKeys(backend, keys),
        new Map(keys.map((key) => [key, null])),
      );
      assertEquals(trips.get, 0, "an aborted batch must not start another round of cache requests");
    });

    it("coalesces concurrent reads into batch requests", async () => {
      const { backend, entries, trips } = createCountingBackend({ latencyMs: 5 });
      for (let index = 0; index < 60; index++) entries.set(`k${index}`, `v${index}`);

      const values = await Promise.all(
        Array.from({ length: 60 }, (_, index) => readDistributedKey(backend, `k${index}`)),
      );

      assertEquals(values, Array.from({ length: 60 }, (_, index) => `v${index}`));
      assert(total(trips) <= 8, `expected coalesced reads, got ${JSON.stringify(trips)}`);
    });

    it("returns this process's queued writes before they reach the backend", async () => {
      const gate = Promise.withResolvers<void>();
      const { backend, trips } = createCountingBackend({ writeGate: gate.promise });

      enqueueDistributedWrites(backend, [{ key: "fresh", value: "new", ttl: 60 }]);
      assertEquals(await readDistributedKey(backend, "fresh"), "new");
      assertEquals(trips.get + trips.getBatch, 0, "a queued write needs no request");

      gate.resolve();
      await flushHttpBundleCacheWrites();
    });

    it("serves a read queued as the previous read drains finish", async () => {
      for (let delay = 0; delay < 12; delay++) {
        let started = 0;
        let late: Promise<string | null> | undefined;
        const backend: CacheBackend = {
          type: "memory",
          get: (key) => {
            // Once every slot is busy, queue one more read `delay` ticks later,
            // which lands while the busy drains are finishing.
            if (++started === 4) {
              void (async () => {
                for (let tick = 0; tick < delay; tick++) await Promise.resolve();
                late = readDistributedKey(backend, "late");
              })();
            }
            return Promise.resolve(key);
          },
          set: () => Promise.resolve(),
          del: () => Promise.resolve(),
        };
        await Promise.all(
          Array.from({ length: 4 }, (_, index) => readDistributedKey(backend, `a${index}`)),
        );
        while (!late) await Promise.resolve();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stuck = new Promise<"stuck">((resolve) => {
          timer = setTimeout(() => resolve("stuck"), 1_000);
        });
        try {
          assertEquals(await Promise.race([late, stuck]), "late", `delay ${delay}`);
        } finally {
          clearTimeout(timer);
        }
      }
    });

    it("retries a failed batch read key by key", async () => {
      const backend: CacheBackend = {
        type: "memory",
        get: (key) => Promise.resolve(key === "big" ? Promise.reject(new Error("too large")) : key),
        // Like the API backend: a failed batch reads as misses unless the
        // caller asks for the failure.
        getBatch: (keys, options) =>
          options?.rejectOnBatchFailure
            ? Promise.reject(new Error("response too large"))
            : Promise.resolve(new Map(keys.map((key) => [key, null]))),
        set: () => Promise.resolve(),
        del: () => Promise.resolve(),
      };
      // Four single reads fill the in-flight slots; the next keys share a batch.
      const values = await Promise.all(
        ["w1", "w2", "w3", "w4", "big", "small"].map((key) => readDistributedKey(backend, key)),
      );
      assertEquals(values, ["w1", "w2", "w3", "w4", null, "small"]);
    });

    it("reports a failed read as a miss", async () => {
      const backend: CacheBackend = {
        type: "memory",
        get: () => Promise.reject(new Error("down")),
        getBatch: () => Promise.reject(new Error("down")),
        set: () => Promise.resolve(),
        del: () => Promise.resolve(),
      };

      assertEquals(await readDistributedKey(backend, "a"), null);
      assertEquals(
        await readDistributedKeys(backend, ["a", "b"]),
        new Map([["a", null], ["b", null]]),
      );
    });
  });

  describe("writes", () => {
    it("lands the last value queued for a key", async () => {
      const { backend, entries } = createCountingBackend();

      enqueueDistributedWrites(backend, [{ key: "k", value: "first", ttl: 60 }]);
      enqueueDistributedWrites(backend, [{ key: "k", value: "second", ttl: 60 }]);
      await flushHttpBundleCacheWrites();
      enqueueDistributedWrites(backend, [{ key: "k", value: "third", ttl: 60 }]);
      await flushHttpBundleCacheWrites();

      assertEquals(entries.get("k"), "third");
    });

    it("does not bring back a bundle deleted while its write was queued", async () => {
      const gate = Promise.withResolvers<void>();
      const { backend, entries, trips } = createCountingBackend({ writeGate: gate.promise });
      __setDistributedCacheAccessorForTests(() => Promise.resolve(backend));
      try {
        // The first write holds the drain; the bundle's writes wait in the queue.
        enqueueDistributedWrites(backend, [{ key: "other", value: "x", ttl: 60 }]);
        while (trips.setBatch === 0) await Promise.resolve();
        await httpBundleCache.setCode("abc", "export {};" as never, "https://esm.sh/a", 60);
        await httpBundleCache.deleteCode("abc");
        gate.resolve();
        await flushHttpBundleCacheWrites();

        assertEquals(entries.has(`${VERSION}:code:abc`), false);
        assertEquals(entries.get("other"), "x");
      } finally {
        __setDistributedCacheAccessorForTests(null);
      }
    });

    it("lands a delete after a write of the same bundle already on the wire", async () => {
      const gate = Promise.withResolvers<void>();
      const { backend, entries, trips } = createCountingBackend({ writeGate: gate.promise });
      __setDistributedCacheAccessorForTests(() => Promise.resolve(backend));
      try {
        await httpBundleCache.setCode("sent", "export {};" as never, "https://esm.sh/s", 60);
        while (trips.setBatch === 0) await Promise.resolve();
        // The bundle's batch write is in flight and blocked; delete it now.
        const deleting = httpBundleCache.deleteCode("sent");
        gate.resolve();
        assertEquals(await deleting, true);
        await flushHttpBundleCacheWrites();

        assertEquals(entries.has(`${VERSION}:code:sent`), false, "the delete must land last");
      } finally {
        __setDistributedCacheAccessorForTests(null);
      }
    });

    it("drops the older queued value when a newer one for the key does not fit", async () => {
      const gate = Promise.withResolvers<void>();
      const { backend, entries } = createCountingBackend({ writeGate: gate.promise });
      const half = Math.floor(WRITE_QUEUE_MAX_CHARS / 2);
      // The first write holds the drain so later writes stay queued.
      enqueueDistributedWrites(backend, [{ key: "hold", value: "x", ttl: 60 }]);
      await Promise.resolve();
      await Promise.resolve();
      enqueueDistributedWrites(backend, [{ key: "k", value: "old", ttl: 60 }]);
      enqueueDistributedWrites(backend, [{ key: "filler", value: "f".repeat(half), ttl: 60 }]);
      enqueueDistributedWrites(backend, [{ key: "k", value: "n".repeat(half + 10), ttl: 60 }]);

      assertEquals(await readDistributedKey(backend, "k"), null, "no stale value is served");
      gate.resolve();
      await flushHttpBundleCacheWrites();
      assertEquals(entries.has("k"), false, "neither value for the key is sent");
      assertEquals(getHttpCacheBatcherStats().queuedWriteChars, 0);
    });

    it("starts a new drain for writes queued as the previous drain finishes", async () => {
      for (let delay = 0; delay < 12; delay++) {
        const { backend, entries, trips } = createCountingBackend({ latencyMs: 0 });
        enqueueDistributedWrites(backend, [{ key: "first", value: "1", ttl: 60 }]);
        while (trips.setBatch === 0) await Promise.resolve();
        while (!entries.has("first")) await Promise.resolve();
        for (let tick = 0; tick < delay; tick++) await Promise.resolve();
        enqueueDistributedWrites(backend, [{ key: "late", value: "2", ttl: 60 }]);
        await flushHttpBundleCacheWrites();
        assertEquals(entries.get("late"), "2", `a write queued ${delay} ticks late is sent`);
      }
    });

    it("never sends one authority's entries under another authority", async () => {
      const authority = new AsyncLocalStorage<ResolvedCacheAuthority>();
      const sentUnder: Array<{ project: string | null; keys: string[] }> = [];
      const backend: CacheBackend = {
        type: "memory",
        cacheAuthority: () =>
          authority.getStore() ?? { token: null, projectRef: null, tokenSource: "none" },
        get: () => Promise.resolve(null),
        set: () => Promise.resolve(),
        setBatch: async (batch) => {
          const project = authority.getStore()?.projectRef ?? null;
          await new Promise((resolve) => setTimeout(resolve, 2));
          sentUnder.push({ project, keys: batch.map((entry) => entry.key) });
        },
        del: () => Promise.resolve(),
      };
      const as = (projectRef: string, run: () => void) =>
        authority.run({ token: `token-${projectRef}`, projectRef, tokenSource: "request" }, run);

      as("a", () => enqueueDistributedWrites(backend, [{ key: "a:1", value: "1", ttl: 60 }]));
      as("b", () => enqueueDistributedWrites(backend, [{ key: "b:1", value: "1", ttl: 60 }]));
      as("a", () => enqueueDistributedWrites(backend, [{ key: "a:2", value: "2", ttl: 60 }]));
      as("b", () => enqueueDistributedWrites(backend, [{ key: "b:2", value: "2", ttl: 60 }]));
      await flushHttpBundleCacheWrites();

      assertEquals(sentUnder.flatMap((sent) => sent.keys).sort(), ["a:1", "a:2", "b:1", "b:2"]);
      for (const sent of sentUnder) {
        assert(sent.project !== null);
        assert(
          sent.keys.every((key) => key.startsWith(`${sent.project}:`)),
          `batch ${JSON.stringify(sent)} mixes authorities`,
        );
      }
    });
  });
});
