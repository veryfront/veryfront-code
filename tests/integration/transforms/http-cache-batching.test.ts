import "#veryfront/schemas/_test-setup.ts";
/**
 * Cold renders of a module graph against a counting distributed cache: the
 * render must batch its cache traffic and never wait on a distributed write
 * (veryfront-issue-inbox#1510).
 */

import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, readTextFile, remove } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { CacheBackend, CacheSetBatchEntry } from "#veryfront/cache/types.ts";
import { VERSION } from "#veryfront/utils/version.ts";
import {
  __clearInFlightHttpFetches,
  __injectCachesForTests,
  cacheHttpImportsToLocal,
  ensureHttpBundlesExist,
} from "#veryfront/transforms/esm/http-cache.ts";
import {
  __setDistributedCacheAccessorForTests,
  flushHttpBundleCacheWrites,
} from "#veryfront/transforms/esm/http-cache-wrapper.ts";
import {
  __resetHttpCacheBatcherForTests,
  getHttpCacheBatcherStats,
} from "#veryfront/transforms/esm/http-cache-batcher.ts";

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
  const latency = () => new Promise<void>((resolve) => setTimeout(resolve, options.latencyMs ?? 2));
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

const ORIGIN = "https://93.184.216.34";
const CHILDREN = 10;
const GRANDCHILDREN_PER_CHILD = 3;
const GRAPH_MODULES = 1 + CHILDREN + CHILDREN * GRANDCHILDREN_PER_CHILD;

/** A root module with ten children, each importing three leaf modules. */
function graphModuleSource(url: URL): string {
  const path = url.pathname;
  if (path === "/graph/root.js") {
    return Array.from(
      { length: CHILDREN },
      (_, child) => `export * from "${ORIGIN}/graph/child-${child}.js";`,
    ).join("\n");
  }
  const child = /^\/graph\/child-(\d+)\.js$/.exec(path);
  if (child) {
    return [
      ...Array.from(
        { length: GRANDCHILDREN_PER_CHILD },
        (_, leaf) => `import "${ORIGIN}/graph/leaf-${child[1]}-${leaf}.js";`,
      ),
      `export const child${child[1]} = true;`,
    ].join("\n");
  }
  const leaf = /^\/graph\/leaf-(\d+)-(\d+)\.js$/.exec(path);
  if (leaf) return `export const leaf${leaf[1]}_${leaf[2]} = true;`;
  throw new Error(`unexpected fixture request ${path}`);
}

const graphFetch = ((input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return Promise.resolve(
    new Response(graphModuleSource(url), {
      headers: { "content-type": "application/javascript" },
    }),
  );
}) as typeof fetch;

async function renderGraph(
  backend: CacheBackend,
  run: (render: () => Promise<{ code: string }>, cacheDir: string) => Promise<void>,
): Promise<void> {
  const cacheDir = await makeTempDir({ prefix: "vf-esm-batching-" });
  try {
    await withMockFetch(graphFetch, async () => {
      __injectCachesForTests({
        cachedPaths: new Map(),
        processingStack: new Set(),
        lastDistributedRefresh: new Map(),
      });
      __setDistributedCacheAccessorForTests(() => Promise.resolve(backend));
      try {
        await run(
          () =>
            cacheHttpImportsToLocal(`import "${ORIGIN}/graph/root.js";`, {
              cacheDir,
              importMap: { imports: {}, scopes: {} },
            }),
          cacheDir,
        );
      } finally {
        await flushHttpBundleCacheWrites();
        __injectCachesForTests(null);
        __setDistributedCacheAccessorForTests(null);
        __clearInFlightHttpFetches();
      }
    });
  } finally {
    await remove(cacheDir, { recursive: true });
  }
}

function codeKeysIn(entries: Map<string, string>): string[] {
  return [...entries.keys()].filter((key) => key.startsWith(`${VERSION}:code:`));
}

describe("transforms/esm/http-cache-batcher cold render", () => {
  afterEach(() => {
    __resetHttpCacheBatcherForTests();
  });

  it("reads and writes the distributed cache in batches, not once per key", async () => {
    const { backend, entries, trips } = createCountingBackend();

    await renderGraph(backend, async (render) => {
      const result = await render();
      assert(result.code.includes("file://"));
      await flushHttpBundleCacheWrites();
    });

    assertEquals(codeKeysIn(entries).length, GRAPH_MODULES, "every module reaches the cache");
    // One read and five writes per module (url, code, hash, import map,
    // identity) used to cost six requests per module: 246 for this graph.
    assert(
      total(trips) <= GRAPH_MODULES,
      `expected at most ${GRAPH_MODULES} cache requests, got ${JSON.stringify(trips)}`,
    );
    assertEquals(trips.set, 0, "writes go through the batch write");
  });

  it("loads the full dependency set in one batch after the root URL hit", async () => {
    const { backend, entries, trips } = createCountingBackend();
    await renderGraph(backend, async (render) => {
      await render();
    });
    const before = trips.get + trips.getBatch;
    await renderGraph(backend, async (render, cacheDir) => {
      const result = await render();
      assert(result.code.includes(cacheDir));
      for (const key of codeKeysIn(entries)) {
        const hash = key.split(":").at(-1);
        assert((await readTextFile(`${cacheDir}/http-${hash}.mjs`)).length > 0);
      }
    });
    assertEquals(trips.get + trips.getBatch - before, 2, "root and one dependency batch");
  });

  it("recovers a cold root with one code and identity pass for its descendants", async () => {
    const { backend, entries, trips } = createCountingBackend();
    let hash = "";
    await renderGraph(backend, async (render) => {
      const result = await render();
      hash = /http-([a-f0-9]+)\.mjs/.exec(result.code)![1]!;
    });
    const before = trips.get + trips.getBatch;
    await renderGraph(backend, async (_, cacheDir) => {
      const path = `${cacheDir}/http-${hash}.mjs`;
      assertEquals(await ensureHttpBundlesExist([{ hash, path }], cacheDir), []);
      for (const key of codeKeysIn(entries)) {
        const id = key.split(":").at(-1);
        assert((await readTextFile(`${cacheDir}/http-${id}.mjs`)).length > 0);
      }
    });
    // Code, identity and the shared import map for the root and again for the graph.
    assertEquals(trips.get + trips.getBatch - before, 6);
  });

  for (const source of ["disk", "distributed"]) {
    it(`rebuilds missing root hints on a ${source} cache hit`, async () => {
      const { backend, entries } = createCountingBackend();
      let graphKey = "";
      await renderGraph(backend, async (render) => {
        const { code } = await render();
        const hash = /http-([a-f0-9]+)\.mjs/.exec(code)![1]!;
        graphKey = `${VERSION}:graph:${hash}`;
        await flushHttpBundleCacheWrites();
        assert(entries.delete(graphKey));
        if (source === "disk") {
          __injectCachesForTests({ cachedPaths: new Map() });
          await render();
        }
      });
      if (source === "distributed") {
        await renderGraph(backend, async (render) => {
          await render();
        });
      }
      assertEquals(entries.get(graphKey)?.split(":").length, GRAPH_MODULES - 1);
    });
  }

  for (const mode of ["validation", "recovery"]) {
    it(`reads only the missing subtree during ${mode}`, async () => {
      const { backend, entries } = createCountingBackend();
      await renderGraph(backend, async (render, cacheDir) => {
        await render();
        await flushHttpBundleCacheWrites();
        const expected: string[] = [];
        let root = "";
        for (const [key, url] of entries) {
          if (!key.startsWith(`${VERSION}:hash:`)) continue;
          const hash = key.split(":").at(-1)!;
          if (url.endsWith("/root.js")) root = hash;
          else if (!/\/(child-0|leaf-0-\d+)\.js$/.test(url)) continue;
          await remove(`${cacheDir}/http-${hash}.mjs`);
          if (hash !== root || mode === "recovery") expected.push(`${VERSION}:code:${hash}`);
        }
        assert(root);
        assertEquals(expected.length, mode === "recovery" ? 5 : 4);
        __injectCachesForTests({ cachedPaths: new Map() });
        const reads: string[] = [];
        const getBatch = backend.getBatch!;
        backend.getBatch = (keys, options) => {
          reads.push(...keys.filter((key) => key.startsWith(`${VERSION}:code:`)));
          return getBatch(keys, options);
        };
        if (mode === "recovery") {
          const path = `${cacheDir}/http-${root}.mjs`;
          assertEquals(await ensureHttpBundlesExist([{ hash: root, path }], cacheDir), []);
        } else {
          assert((await render()).code.includes(cacheDir));
        }
        assertEquals(reads.toSorted(), expected.toSorted());
      });
    });
  }

  it("does not wait for a slow distributed write before returning", async () => {
    const gate = Promise.withResolvers<void>();
    const { backend, entries } = createCountingBackend({ writeGate: gate.promise });

    await renderGraph(backend, async (render, cacheDir) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 5_000);
      });
      const rendering = render();
      try {
        const outcome = await Promise.race([rendering, deadline]);
        assert(outcome !== "timeout", "the render waited on a blocked distributed write");
        assert(outcome.code.includes("file://"));
        assertEquals(codeKeysIn(entries).length, 0, "the writes are still blocked");
        const rootPath = /file:\/\/([^"']+\.mjs)/.exec(outcome.code)?.[1];
        assert(rootPath, "the render points at a local bundle");
        assert((await readTextFile(rootPath)).length > 0);
        assert(rootPath.startsWith(cacheDir));
      } finally {
        clearTimeout(timer);
        gate.resolve();
        await rendering.catch(() => {});
      }
      await flushHttpBundleCacheWrites();
      assertEquals(codeKeysIn(entries).length, GRAPH_MODULES);
    });
  });

  it("completes the render when every distributed write fails", async () => {
    const { backend, entries } = createCountingBackend({ failWrites: true });

    await renderGraph(backend, async (render) => {
      const result = await render();
      assert(result.code.includes("file://"));
      await flushHttpBundleCacheWrites();
    });

    assertEquals(entries.size, 0);
    assertEquals(getHttpCacheBatcherStats().queuedWriteChars, 0, "failed writes are released");
    assertEquals(getHttpCacheBatcherStats().buckets, 0, "an idle backend holds no state");
  });
});
