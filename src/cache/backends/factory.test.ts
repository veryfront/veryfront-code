import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import {
  CacheBackends,
  createCacheBackend,
  createDistributedCacheAccessor,
  isApiCacheAvailable,
  isDiskCacheConfigured,
  isDistributedBackend,
  isLocalDevDiskCacheEnabled,
  localDevCodeCacheBackend,
} from "./factory.ts";
import { DiskCacheBackend } from "./disk.ts";
import { MemoryCacheBackend } from "./memory.ts";

describe("cache backend factory", () => {
  it("uses host backend configuration inside an empty project environment", async () => {
    const keys = [
      "PROXY_MODE",
      "NODE_ENV",
      "VERYFRONT_API_BASE_URL",
      "VF_CACHE_BACKEND",
      "VF_DISK_CACHE_DIR",
      "REDIS_URL",
    ];
    const values = ["1", "production", "http://localhost:20000", "disk", "host-cache", ""];
    for (let i = 0; i < keys.length; i++) setEnv(keys[i]!, values[i]!);
    try {
      await runWithProjectEnv({}, async () => {
        assertEquals(isApiCacheAvailable(), true);
        assertEquals(isDiskCacheConfigured(), true);
        assertEquals(localDevCodeCacheBackend(), "disk");
        assertEquals((await createCacheBackend()).type, "api");
      });
      await runWithProjectEnv({
        VF_CACHE_BACKEND: "api",
        VF_DISK_CACHE_DIR: "project-cache",
        PROXY_MODE: "0",
        NODE_ENV: "test",
      }, async () => {
        assertEquals(isApiCacheAvailable(), true);
        assertEquals(localDevCodeCacheBackend(), "disk");
        assertEquals((await createCacheBackend({ preferredBackend: "disk" })).type, "disk");
      });
      deleteEnv("VF_CACHE_BACKEND");
      deleteEnv("VF_DISK_CACHE_DIR");
      await runWithProjectEnv(
        { VF_CACHE_BACKEND: "disk", VF_DISK_CACHE_DIR: "project-cache" },
        () => {
          assertEquals(isDiskCacheConfigured(), false);
          assertEquals(isLocalDevDiskCacheEnabled(), false);
          assertEquals(localDevCodeCacheBackend(), undefined);
        },
      );
    } finally {
      for (const key of keys) deleteEnv(key);
    }
  });

  it("reports whether disk caching is configured", () => {
    // Default state: no VF_CACHE_BACKEND or VF_DISK_CACHE_DIR
    const result = isDiskCacheConfigured();
    assertEquals(typeof result, "boolean");
  });

  it("creates an explicitly preferred disk backend", async () => {
    const backend = await createCacheBackend({ preferredBackend: "disk" });
    assertEquals(backend.type, "disk");
  });

  it("creates an explicitly preferred memory backend", async () => {
    const backend = await createCacheBackend({ preferredBackend: "memory" });
    assertEquals(backend.type, "memory");
  });

  it("classifies disk as distributed", () => {
    assertEquals(isDistributedBackend(new DiskCacheBackend()), true);
  });

  it("classifies memory as local", () => {
    assertEquals(isDistributedBackend(new MemoryCacheBackend()), false);
  });

  it("recognizes VF_CACHE_BACKEND=disk", () => {
    setEnv("VF_CACHE_BACKEND", "disk");
    try {
      assertEquals(isDiskCacheConfigured(), true);
    } finally {
      deleteEnv("VF_CACHE_BACKEND");
    }
  });

  it("keeps every default cache in memory when VF_CACHE_BACKEND=memory", async () => {
    const hosted = {
      PROXY_MODE: "1",
      VERYFRONT_API_BASE_URL: "https://api.example.com",
      REDIS_URL: "redis://127.0.0.1:1",
    };
    for (const [key, value] of Object.entries(hosted)) setEnv(key, value);
    try {
      assertEquals((await CacheBackends.transform()).type, "api");
      setEnv("VF_CACHE_BACKEND", "memory");
      for (
        const create of [
          CacheBackends.transform,
          CacheBackends.file,
          CacheBackends.module,
          CacheBackends.render,
          CacheBackends.httpModule,
          CacheBackends.ssrModule,
          CacheBackends.projectCSS,
        ]
      ) {
        assertEquals((await create()).type, "memory");
      }
      assertEquals((await CacheBackends.codeStore("TEST")).type, "memory");
      // A project variable of the same name cannot undo the operator's choice.
      await runWithProjectEnv({ VF_CACHE_BACKEND: "api" }, async () => {
        assertEquals((await CacheBackends.ssrModule()).type, "memory");
        assertEquals((await CacheBackends.transform()).type, "memory");
      });
      // A caller that names its backend stores data, not a cache, and keeps it.
      assertEquals((await CacheBackends.userKv()).type, "api");
    } finally {
      for (const key of [...Object.keys(hosted), "VF_CACHE_BACKEND"]) deleteEnv(key);
    }
  });

  it("recognizes VF_DISK_CACHE_DIR", () => {
    setEnv("VF_DISK_CACHE_DIR", "test-cache-dir");
    try {
      assertEquals(isDiskCacheConfigured(), true);
    } finally {
      deleteEnv("VF_DISK_CACHE_DIR");
    }
  });

  it("isolates memoized distributed backends by scope", async () => {
    const first = new DiskCacheBackend();
    const second = new DiskCacheBackend();
    let scope = "first";
    let callCount = 0;
    const accessor = createDistributedCacheAccessor(
      () => Promise.resolve(callCount++ === 0 ? first : second),
      "test-scoped",
      () => scope,
    );

    assertEquals(await accessor(), first);
    scope = "second";
    assertEquals(await accessor(), second);
    scope = "first";
    assertEquals(await accessor(), first);
    assertEquals(callCount, 2);
  });

  it("evicts the least recently used scope, not the oldest", async () => {
    const backend = new DiskCacheBackend();
    let scope = "";
    let callCount = 0;
    const accessor = createDistributedCacheAccessor(
      () => {
        callCount++;
        return Promise.resolve(backend);
      },
      "test-scoped-lru",
      () => scope,
    );

    for (let index = 0; index < 128; index++) {
      scope = `scope-${index}`;
      await accessor();
    }
    assertEquals(callCount, 128, "each distinct scope must initialize its own backend");

    scope = "scope-0";
    await accessor();
    assertEquals(callCount, 128, "a re-accessed scope must stay memoized");

    scope = "scope-128";
    await accessor();
    assertEquals(callCount, 129, "a scope beyond the capacity must initialize a backend");

    scope = "scope-0";
    await accessor();
    assertEquals(callCount, 129, "the most recently used scope must survive eviction");

    scope = "scope-1";
    await accessor();
    assertEquals(callCount, 130, "the least recently used scope must be the evicted one");
  });

  it("bounds scoped state while every factory is pending", async () => {
    const backend = new DiskCacheBackend();
    const resolveFactories: Array<() => void> = [];
    let scope = "";
    let callCount = 0;
    const accessor = createDistributedCacheAccessor(
      () => {
        callCount++;
        return new Promise((resolve) => {
          resolveFactories.push(() => resolve(backend));
        });
      },
      "test-scoped-capacity",
      () => scope,
    );

    const initial = Array.from({ length: 129 }, (_, index) => {
      scope = `scope-${index}`;
      return accessor();
    });
    assertEquals(callCount, 129);

    for (const resolve of resolveFactories.splice(0)) resolve();
    await Promise.all(initial);

    scope = "scope-0";
    const revisited = accessor();
    assertEquals(callCount, 130);
    resolveFactories.shift()?.();
    await revisited;
  });
});
