/**
 * Backend resolution and layering for the distributed cache initializers.
 *
 * `initializeDistributedCaches` picks its backend from the process
 * environment: a hosted API cache wins, then a configured Redis, then a
 * persistent local disk cache, and a plain memory runtime short-circuits
 * before any initializer runs. Those cases read and mutate real process env,
 * and the layering guard reads the module source off disk, so both live here
 * rather than in the colocated unit file: naming the Deno namespace or reading
 * a non-hermetic path from `src/cache/distributed-cache-init.test.ts` would
 * drop that file from the Node and Bun runners. The hermetic assertions about
 * the initializer fan-out stay there.
 */

import { assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { readTextFile } from "#veryfront/platform/compat/fs.ts";
import { fromFileUrl } from "#veryfront/platform/compat/path/index.ts";
import { initializeDistributedCaches } from "#veryfront/cache/distributed-cache-init.ts";

type DistributedCacheInitializers = Parameters<typeof initializeDistributedCaches>[0];

/** Env that makes every backend probe resolve from the values under test. */
const NEUTRAL_CACHE_ENV = {
  NODE_ENV: "",
  VERYFRONT_ENV: "",
  DENO_ENV: "",
  PROXY_MODE: "",
  REDIS_URL: "",
  VERYFRONT_API_BASE_URL: "",
  VF_CACHE_BACKEND: "",
  VF_DISK_CACHE_DIR: "",
} as const;

function createCountingInitializers(): {
  calls: Record<keyof DistributedCacheInitializers, number>;
  initializers: DistributedCacheInitializers;
} {
  const calls: Record<keyof DistributedCacheInitializers, number> = {
    transformCache: 0,
    ssrModuleCache: 0,
    fileCache: 0,
    projectCSSCache: 0,
    httpModuleCache: 0,
  };
  const track = (name: keyof DistributedCacheInitializers) => () => {
    calls[name] += 1;
    return Promise.resolve(true);
  };

  return {
    calls,
    initializers: {
      transformCache: track("transformCache"),
      ssrModuleCache: track("ssrModuleCache"),
      fileCache: track("fileCache"),
      projectCSSCache: track("projectCSSCache"),
      httpModuleCache: track("httpModuleCache"),
    },
  };
}

describe("distributed cache init layering", () => {
  it("does not import higher layers (rendering/transform/platform)", async () => {
    // Layering guard (#1987): src/cache is a low-level layer and must not reach
    // up into html / transforms / modules / platform. The concrete initializers
    // are injected from the server composition root instead. If this fails, a
    // cross-layer import was re-introduced into distributed-cache-init.ts.
    const source = await readTextFile(
      fromFileUrl(
        new URL("../../../src/cache/distributed-cache-init.ts", import.meta.url),
      ),
    );
    const forbidden = [
      "#veryfront/html/",
      "#veryfront/transforms/",
      "#veryfront/modules/",
      "#veryfront/platform/",
    ];

    for (const specifier of forbidden) {
      assertEquals(
        source.includes(specifier),
        false,
        `distributed-cache-init.ts must not import ${specifier} (inject initializers from the server layer instead)`,
      );
    }
  });
});

describe("distributed cache init backend resolution", () => {
  it("resolves the api backend when the hosted cache is available", async () => {
    await withEnv(
      {
        ...NEUTRAL_CACHE_ENV,
        VERYFRONT_API_BASE_URL: "https://api.example.com",
        NODE_ENV: "production",
      },
      async () => {
        const status = await initializeDistributedCaches(createCountingInitializers().initializers);

        assertEquals(status.backend, "api", "an available API cache wins");
      },
    );
  });

  it("resolves the redis backend when only redis is configured", async () => {
    await withEnv(
      { ...NEUTRAL_CACHE_ENV, REDIS_URL: "redis://localhost:6379" },
      async () => {
        const status = await initializeDistributedCaches(createCountingInitializers().initializers);

        assertEquals(
          status.backend,
          "redis",
          "a configured Redis wins when no API cache is available",
        );
      },
    );
  });

  it("lets an explicit memory backend win over the hosted cache and redis", async () => {
    await withEnv(
      {
        ...NEUTRAL_CACHE_ENV,
        VERYFRONT_API_BASE_URL: "https://api.example.com",
        NODE_ENV: "production",
        REDIS_URL: "redis://localhost:6379",
        VF_CACHE_BACKEND: "memory",
      },
      async () => {
        const { calls, initializers } = createCountingInitializers();

        const status = await initializeDistributedCaches(initializers);

        assertEquals(status.backend, "memory");
        assertEquals(Object.values(calls), [0, 0, 0, 0, 0]);
      },
    );
  });

  it("runs the initializers for a persistent local cache", async () => {
    await withEnv({ ...NEUTRAL_CACHE_ENV, VF_CACHE_BACKEND: "disk" }, async () => {
      const { calls, initializers } = createCountingInitializers();

      const status = await initializeDistributedCaches(initializers);

      assertEquals(
        status.backend,
        "disk",
        "a persistent local cache must still run the initializers",
      );
      assertEquals(calls, {
        transformCache: 1,
        ssrModuleCache: 1,
        fileCache: 1,
        projectCSSCache: 1,
        httpModuleCache: 1,
      }, "every injected initializer must run exactly once for a persistent backend");
    });
  });

  it("short-circuits a memory backend", async () => {
    await withEnv({ ...NEUTRAL_CACHE_ENV, VF_CACHE_BACKEND: "memory" }, async () => {
      const { calls, initializers } = createCountingInitializers();

      const status = await initializeDistributedCaches(initializers);

      assertEquals(status, {
        backend: "memory",
        transformCache: false,
        ssrModuleCache: false,
        fileCache: false,
        projectCSSCache: false,
        httpModuleCache: false,
      }, "a memory backend short-circuits before any initializer");
      assertEquals(calls, {
        transformCache: 0,
        ssrModuleCache: 0,
        fileCache: 0,
        projectCSSCache: 0,
        httpModuleCache: 0,
      }, "no initializer may run without a cache that outlives the process");
    });
  });
});
