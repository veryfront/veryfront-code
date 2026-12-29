import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import { register, unregister } from "#veryfront/extensions/contracts.ts";
import { cacheRegistry } from "#veryfront/cache/registry.ts";
import { RedisCacheBackend } from "#veryfront/cache/backends/redis.ts";
import type { RedisClientOptions } from "#veryfront/utils/redis-client.ts";
import type { RedisClient, RedisRuntimeProvider } from "#veryfront/extensions/distributed";
import { RedisRuntimeProviderName } from "#veryfront/extensions/distributed";
import { disconnectRedisClient, isRedisConfigured } from "#veryfront/utils/redis-client.ts";

function createClient(): RedisClient {
  return {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    get: () => Promise.resolve(null),
    mGet: (keys) => Promise.resolve(keys.map(() => null)),
    set: () => Promise.resolve("OK"),
    del: () => Promise.resolve(0),
    scan: () => Promise.resolve({ cursor: 0, keys: [] }),
    expire: () => Promise.resolve(1),
    eval: () => Promise.resolve([1, 1_000]),
    incr: () => Promise.resolve(1),
    pExpire: () => Promise.resolve(true),
    pTTL: () => Promise.resolve(1_000),
  };
}

function createProvider(
  id: string,
  operations: {
    getClient?: (options?: RedisClientOptions) => Promise<RedisClient>;
    disconnectClient?: () => Promise<void>;
  } = {},
): RedisRuntimeProvider {
  return {
    id,
    loadModule: () => Promise.resolve({ createClient: () => ({}) } as never),
    getClient: operations.getClient ?? (() => Promise.resolve(createClient())),
    disconnectClient: operations.disconnectClient ?? (() => Promise.resolve()),
    openClient: () => Promise.resolve({ client: createClient(), close: () => Promise.resolve() }),
    createEventPublisher: () =>
      Promise.resolve({
        publish: () => Promise.resolve(),
        subscribe: () => Promise.resolve(() => undefined),
        close: () => Promise.resolve(),
      }),
    close: () => Promise.resolve(),
  };
}

describe("host cache configuration", () => {
  it("detects the host Redis configuration regardless of project variables", () => {
    setEnv("REDIS_URL", "redis://127.0.0.1:6379");
    try {
      runWithProjectEnv({}, () => assertEquals(isRedisConfigured(), true));
      deleteEnv("REDIS_URL");
      runWithProjectEnv(
        { REDIS_URL: "redis://127.0.0.1:6380" },
        () => assertEquals(isRedisConfigured(), false),
      );
    } finally {
      deleteEnv("REDIS_URL");
    }
  });

  it("connects the cache backend with the host Redis URL", async () => {
    const hostUrl = "redis://127.0.0.1:6379";
    const optionsReceived: RedisClientOptions[] = [];
    const provider = createProvider("cache-host", {
      getClient: (options) => {
        optionsReceived.push(options!);
        return Promise.resolve(createClient());
      },
    });
    setEnv("REDIS_URL", hostUrl);
    setEnv("REDIS_USERNAME", "host-user");
    setEnv("REDIS_PASSWORD", "host-password");
    register(RedisRuntimeProviderName, provider);
    try {
      for (
        const projectEnv of [{}, {
          REDIS_URL: "redis://127.0.0.1:6380",
          REDIS_USERNAME: "project-user",
          REDIS_PASSWORD: "project-password",
        }]
      ) {
        await runWithProjectEnv(projectEnv, async () => {
          assertEquals(await new RedisCacheBackend().initialize(), true);
          await cacheRegistry.scanRedisKeys("*");
          await cacheRegistry.deleteRedisKeysForProject("project");
          await cacheRegistry.deleteAllKeysForProjectEnvironmentAsync("project", "preview");
        });
      }
      assertEquals(optionsReceived.length > 6, true);
      for (const options of optionsReceived) {
        assertEquals(options, {
          url: hostUrl,
          username: "host-user",
          password: "host-password",
          environmentFallback: false,
        });
      }
    } finally {
      deleteEnv("REDIS_URL");
      deleteEnv("REDIS_USERNAME");
      deleteEnv("REDIS_PASSWORD");
      unregister(RedisRuntimeProviderName);
      await disconnectRedisClient();
    }
  });
});
