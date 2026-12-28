import "#veryfront/schemas/_test-setup.ts";
import { register, unregister } from "#veryfront/extensions/contracts.ts";
import type { RedisClient, RedisRuntimeProvider } from "#veryfront/extensions/distributed";
import { RedisRuntimeProviderName } from "#veryfront/extensions/distributed";
import { buildQueryAwareCacheKey, buildRenderCachePrefix } from "#veryfront/cache/keys.ts";
import { VERSION } from "#veryfront/utils/version.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { MemoryCacheStore, RedisCacheStore } from "../cache/stores/index.ts";
import type { CacheStore } from "../cache/types.ts";
import type { RenderContext } from "../context/render-context.ts";
import { ContextAwareCacheCoordinator } from "./context-aware-cache.ts";

const SOURCES = [
  ["project-a", "production", "release-1"],
  ["project-a", "production", "release-2"],
  ["project-a", "preview", "main"],
  ["project-a", "preview", "release-1"],
  ["project-b", "production", "release-1"],
  ["project-b", "preview", "main"],
] as const;

function makeContexts(): RenderContext[] {
  const prefixes = SOURCES.map(([project, environment, source]) =>
    buildRenderCachePrefix(project, environment, source, "production")
  );
  // A source may itself look like the key of another page.
  const afterMain = prefixes[2]!.slice("project-a:preview:".length);
  prefixes.push(
    buildRenderCachePrefix("project-a", "preview", `${afterMain}:page:a`, "production"),
    buildRenderCachePrefix("project-a", "preview", "main:page:a", "production"),
  );
  return prefixes.map((cachePrefix) => ({ cachePrefix }) as RenderContext);
}

function makeRedisClient(): RedisClient {
  const data = new Map<string, string>();
  return {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    get: (key) => Promise.resolve(data.get(key) ?? null),
    mGet: (keys) => Promise.resolve(keys.map((key) => data.get(key) ?? null)),
    set: (key, value) => {
      data.set(key, value);
      return Promise.resolve("OK");
    },
    del: () => Promise.resolve(0),
    scan: () => Promise.resolve({ cursor: 0, keys: [] }),
    expire: () => Promise.resolve(1),
    eval: () => Promise.resolve([1, 1_000]),
    incr: () => Promise.resolve(1),
    pExpire: () => Promise.resolve(true),
    pTTL: () => Promise.resolve(1_000),
    on: () => undefined,
  };
}

function makeRedisProvider(): RedisRuntimeProvider {
  const client = makeRedisClient();
  return {
    id: "page-cache-names-test",
    loadModule: () => Promise.resolve({ createClient: () => ({}) } as never),
    getClient: () => Promise.resolve(client),
    disconnectClient: () => Promise.resolve(),
    openClient: () => Promise.resolve({ client, close: () => Promise.resolve() }),
    createEventPublisher: () =>
      Promise.resolve({
        publish: () => Promise.resolve(),
        subscribe: () => Promise.resolve(() => undefined),
        close: () => Promise.resolve(),
      }),
    close: () => Promise.resolve(),
  };
}

/** Store every page in every source, then check that each one still finds its own. */
async function assertEveryPageIsItsOwn(store: CacheStore): Promise<void> {
  const cache = new ContextAwareCacheCoordinator({ store });
  const contexts = makeContexts();
  const prefixes = contexts.map((ctx) => ctx.cachePrefix);
  const slugs = [
    "",
    "index",
    "a",
    "page:a",
    "page:index",
    "a:q:b-1",
    "a:theme-dark",
    "a*3Aq",
    "a_3Aq",
    "page_3Aa",
    "a|b-1",
    "*",
    "../a",
    ...prefixes.flatMap((prefix) => [`${prefix}:page:a`, `a:${prefix}:page:a`, `page:${prefix}`]),
    ...prefixes.map((prefix) => `a:${prefix.split(":").slice(2).join(":")}:page:a`),
    `a:${VERSION}:cprod:page:a`,
    ...SOURCES.map((parts) => `${parts.join(":")}:page:a`),
  ];
  const queries = [
    "",
    "?b=1",
    "?b=1&c=2",
    "?b=1%26c=2",
    "?b=1_c-2",
    "?b-1=c",
    "?b=1-c",
    "?b=1:theme-dark",
    "?q=:page:a",
  ];
  const pages = contexts.flatMap((ctx) =>
    slugs.flatMap((slug) =>
      queries.flatMap((query) =>
        ([undefined, "dark"] as const).map((scheme) => ({
          ctx,
          slug,
          scheme,
          key: buildQueryAwareCacheKey(slug, new URL(`https://example.com/${query}`)),
          id: JSON.stringify([ctx.cachePrefix, slug, query, scheme]),
        }))
      )
    )
  );

  for (const { ctx, slug, scheme, key, id } of pages) {
    const result = { html: id, frontmatter: {}, stream: null };
    await cache.persistResult(result, slug, ctx, scheme, key, undefined, "route");
  }
  for (const { ctx, slug, scheme, key, id } of pages) {
    const found = await cache.checkCache(slug, ctx, scheme, key, undefined, "route");
    assertEquals(found.cachedResult?.html, id);
  }
  await cache.destroy();
}

describe("page cache names", () => {
  it("keeps every page of every project, release and branch apart in memory", async () => {
    await assertEveryPageIsItsOwn(new MemoryCacheStore({ maxEntries: 10_000 }));
  });

  it("keeps every page of every project, release and branch apart in Redis", async () => {
    register(RedisRuntimeProviderName, makeRedisProvider());
    try {
      await assertEveryPageIsItsOwn(new RedisCacheStore());
    } finally {
      unregister(RedisRuntimeProviderName);
    }
  });
});
