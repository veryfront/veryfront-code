import "#veryfront/schemas/_test-setup.ts";
import { requestContextStore } from "#veryfront/utils/logger/request-context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { type CacheBackend, CacheBackends } from "#veryfront/cache/backend.ts";
import { SSRCacheManager } from "../ssr-cache-manager.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { runWithCacheBatching } from "#veryfront/cache/request-cache-batcher.ts";
import { MAX_BATCH_SIZE } from "#veryfront/utils/constants/limits.ts";
import { resolveCacheRequestAuthority } from "#veryfront/cache/request-authority.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";

const API_CACHE_KEY_MAX_LENGTH = 512;
const SSR_MODULE_CACHE_PREFIX = "ssr-module";
const CANONICAL_PIN_KEY = "on:z7bg3qnfgtcb";

describe("SSR distributed cache keys", () => {
  it("bounds long read and write keys with the same full SHA-256 identity", async () => {
    const readKeys: string[] = [];
    const writeKeys: string[] = [];
    const backend: CacheBackend = {
      type: "api",
      get(key) {
        readKeys.push(key);
        return Promise.resolve(null);
      },
      set(key) {
        writeKeys.push(key);
        return Promise.resolve();
      },
      del() {
        return Promise.resolve();
      },
    };
    const originalSSRModuleBackend = CacheBackends.ssrModule;
    CacheBackends.ssrModule = () => Promise.resolve(backend);

    try {
      const redis = await import("./redis.ts?bounded-key-test");
      const hostLabel = "a".repeat(50);
      const moduleServerOrigin = `https://${
        [hostLabel, hostLabel, hostLabel, hostLabel].join(".")
      }.example.test`;
      const manager = new SSRCacheManager({
        projectDir: "/project",
        projectId: "project-id",
        contentSourceId: "preview-main",
        adapter: denoAdapter,
        dev: true,
        reactVersion: "19.1.1",
        dependencyPinningCacheKey: CANONICAL_PIN_KEY,
        moduleServerOrigin,
      });
      const rawKey = manager.getCacheKey(
        `/project/${"nested/".repeat(90)}page.tsx:content-hash`,
      );
      const fullyPrefixedRawKey = `${SSR_MODULE_CACHE_PREFIX}:${rawKey}`;
      const unsafeRawKey = manager.getCacheKey(
        "/project/app/(marketing)/[slug].tsx:content-hash",
      );
      const fullyPrefixedUnsafeKey = `${SSR_MODULE_CACHE_PREFIX}:${unsafeRawKey}`;

      assertEquals(fullyPrefixedRawKey.length > API_CACHE_KEY_MAX_LENGTH, true);
      assertEquals(fullyPrefixedUnsafeKey.length <= API_CACHE_KEY_MAX_LENGTH, true);

      await redis.getFromRedis(rawKey);
      await redis.setInRedis(rawKey, "export default 1;");
      await redis.getFromRedis(unsafeRawKey);
      await redis.setInRedis(unsafeRawKey, "export default 1;");
      await redis.getFromRedis("short-key");
      await redis.setInRedis("short-key", "export default 1;");

      const expectedLongKey = `sha256:${await computeHash(fullyPrefixedRawKey)}`;
      const expectedUnsafeKey = `sha256:${await computeHash(fullyPrefixedUnsafeKey)}`;
      assertEquals(readKeys, [expectedLongKey, expectedUnsafeKey, "short-key"]);
      assertEquals(writeKeys, [expectedLongKey, expectedUnsafeKey, "short-key"]);
      assertEquals(
        `${SSR_MODULE_CACHE_PREFIX}:${expectedLongKey}`.length <= API_CACHE_KEY_MAX_LENGTH,
        true,
      );
    } finally {
      CacheBackends.ssrModule = originalSSRModuleBackend;
    }
  });
});

describe("SSR distributed cache batched reads", () => {
  function inProject<T>(projectId: string, token: string, fn: () => Promise<T>): Promise<T> {
    return runWithRuntimeRequestContext(
      { projectSlug: projectId, projectId, token, productionMode: true },
      fn,
    );
  }

  /** `failBatch`: how the batch endpoint fails, by rejecting or (as ApiCacheBackend does) with misses. */
  function scopedBackend(options: { failBatch?: "reject" | "misses" } = {}) {
    const calls: Array<{ project: string | null; keys: string[] }> = [];
    const backend: CacheBackend = {
      type: "api",
      get(key) {
        const { projectRef } = resolveCacheRequestAuthority();
        calls.push({ project: projectRef, keys: [key] });
        return Promise.resolve(`code of ${key} for ${projectRef}`);
      },
      getBatch(keys) {
        const { projectRef } = resolveCacheRequestAuthority();
        calls.push({ project: projectRef, keys: [...keys] });
        if (options.failBatch === "reject") {
          return Promise.reject(new Error("batch endpoint down"));
        }
        if (options.failBatch === "misses") {
          return Promise.resolve(new Map(keys.map((k) => [k, null])));
        }
        return Promise.resolve(
          new Map(keys.map((key) => [key, `code of ${key} for ${projectRef}`])),
        );
      },
      set: () => Promise.resolve(),
      del: () => Promise.resolve(),
    };
    return { backend, calls };
  }

  it("flushes request reads without consulting mutable logger context methods", async () => {
    const { backend } = scopedBackend();
    const originalBackend = CacheBackends.ssrModule;
    const originalGetStore = requestContextStore.getStore;
    CacheBackends.ssrModule = () => Promise.resolve(backend);
    try {
      const redis = await import("./redis.ts?logger-context-mutation-test");
      const codes = await inProject("project-a", "token-a", () =>
        runWithCacheBatching(async () => {
          requestContextStore.getStore = () => {
            throw new Error("project replaced logger context lookup");
          };
          const first = await redis.getFromRedis("k1");
          assertEquals(first, "code of k1 for project-a");
          return [first, await redis.getFromRedis("k1")];
        }));
      assertEquals(codes, ["code of k1 for project-a", "code of k1 for project-a"]);
    } finally {
      requestContextStore.getStore = originalGetStore;
      CacheBackends.ssrModule = originalBackend;
    }
  });

  it("batches and shares reads within one request and project", async () => {
    const { backend, calls } = scopedBackend();
    const original = CacheBackends.ssrModule;
    CacheBackends.ssrModule = () => Promise.resolve(backend);
    try {
      const redis = await import("./redis.ts?batched-read-test");
      const codes = await inProject("project-a", "token-a", () =>
        runWithCacheBatching(async () => {
          const first = await Promise.all(["k1", "k2", "k1"].map(redis.getFromRedis));
          return [...first, await redis.getFromRedis("k2")];
        }));

      assertEquals(codes, [
        "code of k1 for project-a",
        "code of k2 for project-a",
        "code of k1 for project-a",
        "code of k2 for project-a",
      ]);
      assertEquals(calls, [{ project: "project-a", keys: ["k1", "k2"] }]);
    } finally {
      CacheBackends.ssrModule = original;
    }
  });

  it("never serves one project's or credential's read to another", async () => {
    const { backend, calls } = scopedBackend();
    const original = CacheBackends.ssrModule;
    CacheBackends.ssrModule = () => Promise.resolve(backend);
    try {
      const redis = await import("./redis.ts?scoped-read-test");
      const [a, b, otherToken] = await runWithCacheBatching(() =>
        Promise.all([
          inProject("project-a", "token-a", () => redis.getFromRedis("shared-key")),
          inProject("project-b", "token-b", () => redis.getFromRedis("shared-key")),
          inProject("project-a", "token-c", () => redis.getFromRedis("shared-key")),
        ])
      );

      assertEquals(a, "code of shared-key for project-a");
      assertEquals(b, "code of shared-key for project-b");
      assertEquals(otherToken, "code of shared-key for project-a");
      assertEquals(calls.length, 3, "each authority must make its own read");
      assertEquals(calls.map((call) => call.project).sort(), [
        "project-a",
        "project-a",
        "project-b",
      ]);
    } finally {
      CacheBackends.ssrModule = original;
    }
  });

  it("splits a wide wave of reads at the backend batch limit", async () => {
    const batchSizes: number[] = [];
    const backend: CacheBackend = {
      type: "api",
      get: (key) => Promise.resolve(`code of ${key}`),
      getBatch(keys) {
        batchSizes.push(keys.length);
        if (keys.length > MAX_BATCH_SIZE) return Promise.reject(new Error("batch too large"));
        return Promise.resolve(new Map(keys.map((key) => [key, `code of ${key}`])));
      },
      set: () => Promise.resolve(),
      del: () => Promise.resolve(),
    };
    const original = CacheBackends.ssrModule;
    CacheBackends.ssrModule = () => Promise.resolve(backend);
    try {
      const redis = await import("./redis.ts?wide-wave-test");
      const keys = Array.from({ length: MAX_BATCH_SIZE + 50 }, (_, index) => `k${index}`);
      const codes = await inProject(
        "project-a",
        "token-a",
        () => runWithCacheBatching(() => Promise.all(keys.map(redis.getFromRedis))),
      );

      assertEquals(codes, keys.map((key) => `code of ${key}`));
      assertEquals(batchSizes, [MAX_BATCH_SIZE, 50]);
    } finally {
      CacheBackends.ssrModule = original;
    }
  });

  it("reads a write again from the backend, which applies its TTL", async () => {
    const store = new Map<string, string>();
    const backend: CacheBackend = {
      type: "api",
      get: (key) => Promise.resolve(store.get(key) ?? null),
      set(key, value, ttl) {
        if (ttl !== undefined && ttl <= 0) store.delete(key);
        else store.set(key, value);
        return Promise.resolve();
      },
      del: () => Promise.resolve(),
    };
    const original = CacheBackends.ssrModule;
    CacheBackends.ssrModule = () => Promise.resolve(backend);
    try {
      const redis = await import("./redis.ts?write-then-read-test");
      const reads = await inProject("project-a", "token-a", () =>
        runWithCacheBatching(async () => {
          await redis.setInRedis("k1", "export default 1;");
          const kept = await redis.getFromRedis("k1");
          // Another credential of the same project expires the shared entry.
          await inProject("project-a", "token-b", () =>
            redis.setInRedis("k1", "export default 2;", { ttlSeconds: 0 }));
          return [kept, await redis.getFromRedis("k1")];
        }));

      assertEquals(reads, ["export default 1;", null]);
    } finally {
      CacheBackends.ssrModule = original;
    }
  });

  for (const failBatch of ["reject", "misses"] as const) {
    it(`treats a failed batch (${failBatch}) as misses and lets a later read try again`, async () => {
      const { backend, calls } = scopedBackend({ failBatch });
      const original = CacheBackends.ssrModule;
      CacheBackends.ssrModule = () => Promise.resolve(backend);
      try {
        const redis = await import(`./redis.ts?failed-batch-${failBatch}-test`);
        const [failed, retried] = await inProject(
          "project-a",
          "token-a",
          () =>
            runWithCacheBatching(async () => [
              await Promise.all([redis.getFromRedis("k1"), redis.getFromRedis("k2")]),
              await redis.getFromRedis("k1"),
            ]),
        );

        assertEquals(failed, [null, null]);
        assertEquals(retried, "code of k1 for project-a");
        assertEquals(calls.map((call) => call.keys), [["k1", "k2"], ["k1"]]);
      } finally {
        CacheBackends.ssrModule = original;
      }
    });
  }
});

describe("SSR distributed cache availability", () => {
  it("reports disabled until initialization selects a backend", async () => {
    const redis = await import("./redis.ts?uninitialized-availability-test");
    assertEquals(redis.isSSRDistributedCacheEnabled(), false);
  });

  it("reports disabled when initialization finds no distributed backend", async () => {
    const originalSSRModuleBackend = CacheBackends.ssrModule;
    CacheBackends.ssrModule =
      (() => Promise.resolve(null)) as unknown as typeof CacheBackends.ssrModule;

    try {
      const redis = await import("./redis.ts?absent-backend-availability-test");
      assertEquals(await redis.initializeSSRDistributedCache(), false);
      assertEquals(redis.isSSRDistributedCacheEnabled(), false);
    } finally {
      CacheBackends.ssrModule = originalSSRModuleBackend;
    }
  });

  it("reports enabled once initialization resolves a backend", async () => {
    const backend: CacheBackend = {
      type: "api",
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
      del: () => Promise.resolve(),
    };
    const originalSSRModuleBackend = CacheBackends.ssrModule;
    CacheBackends.ssrModule = () => Promise.resolve(backend);

    try {
      const redis = await import("./redis.ts?present-backend-availability-test");
      assertEquals(redis.isSSRDistributedCacheEnabled(), false);
      assertEquals(await redis.initializeSSRDistributedCache(), true);
      assertEquals(redis.isSSRDistributedCacheEnabled(), true);
    } finally {
      CacheBackends.ssrModule = originalSSRModuleBackend;
    }
  });
});
