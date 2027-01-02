/**
 * `RedisSlotProvider` against a real Redis server.
 * Set `WORKFLOW_EVENT_TEST_REDIS_URL` to run these tests.
 */
import "#veryfront/schemas/_test-setup.ts";
import { RedisSlotProvider } from "#veryfront/agent/public.ts";
import { testMemorySlotProvider } from "#veryfront/agent/memory/slot-provider-contract.test-helpers.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createRedisRuntimeProvider } from "../../../extensions/ext-redis/src/redis-runtime-provider.ts";

const redisUrl = Deno.env.get("WORKFLOW_EVENT_TEST_REDIS_URL");
const ignore = !redisUrl;
const scope = { type: "team", key: "design" } as const;
const scopeKey = '["team","design"]';

/** Two connections that share one prefix, removed afterwards. */
async function withStore(
  run: (store: {
    keyPrefix: string;
    clients: [RedisClient, RedisClient];
    raw: (...args: string[]) => Promise<unknown>;
  }) => Promise<void>,
) {
  const keyPrefix = `memory-slots-test:${crypto.randomUUID()}:`;
  const first = await connect();
  const second = await connect();
  const raw = (...args: string[]) =>
    first.eval("return redis.call(unpack(ARGV))", { keys: [], arguments: args });
  try {
    await run({ keyPrefix, clients: [first, second], raw });
  } finally {
    const keys = await raw("KEYS", `${keyPrefix}*`) as string[];
    if (keys.length) await raw("DEL", ...keys);
    await first.close();
    await second.close();
  }
}

type RedisClient = Awaited<ReturnType<typeof connect>>;

async function connect() {
  const module = await createRedisRuntimeProvider().loadModule();
  const client = module.createClient({ url: redisUrl });
  await client.connect();
  return client;
}

testMemorySlotProvider(
  "RedisSlotProvider on a Redis server",
  (run) =>
    withStore(({ keyPrefix, clients: [client] }) =>
      run(new RedisSlotProvider({ client, keyPrefix }))
    ),
  { ignore },
);

describe("RedisSlotProvider on a Redis server", () => {
  it(
    { name: "shares slots between two connections that write at once", ignore },
    () =>
      withStore(async ({ keyPrefix, clients, raw }) => {
        const [first, second] = clients.map((client) =>
          new RedisSlotProvider({ client, keyPrefix })
        );
        await Promise.all(
          Array.from({ length: 200 }, (_, index) =>
            (index % 2 ? first! : second!).write(scope, {
              name: `slot-${index}`,
              value: `${index}`,
            })),
        );
        const slots = await first!.list(scope);
        assertEquals(slots.length, 200);
        assertEquals(await second!.list(scope), slots);
        assertEquals(await raw("TTL", `${keyPrefix}${scopeKey}`), -1);
        for (const { name } of slots) await second!.delete(scope, name);
        assertEquals(await raw("EXISTS", `${keyPrefix}${scopeKey}`), 0);
      }),
  );

  it(
    { name: "renews expiry on write and clears it without a ttl", ignore },
    () =>
      withStore(async ({ keyPrefix, clients: [client], raw }) => {
        const key = `${keyPrefix}${scopeKey}`;
        const expiring = new RedisSlotProvider({ client, keyPrefix, ttl: 60 });
        await expiring.write(scope, { name: "format", value: "bullets" });
        await raw("EXPIRE", key, "5");
        await expiring.read(scope, "format");
        await expiring.list(scope);
        await expiring.delete(scope, "missing");
        assertEquals(Number(await raw("TTL", key)) <= 5, true);
        await expiring.write(scope, { name: "owner", value: "Kim" });
        assertEquals(Number(await raw("TTL", key)) > 5, true);
        await raw("PEXPIREAT", key, "1");
        assertEquals(await expiring.list(scope), []);

        const longest = new RedisSlotProvider({ client, keyPrefix, ttl: Number.MAX_SAFE_INTEGER });
        await longest.write(scope, { name: "format", value: "bullets" });
        await new RedisSlotProvider({ client, keyPrefix })
          .write(scope, { name: "format", value: "outline" });
        assertEquals(await raw("TTL", key), -1);
      }),
  );

  it(
    { name: "raises Redis errors", ignore },
    () =>
      withStore(async ({ keyPrefix, clients: [client], raw }) => {
        await raw("SET", `${keyPrefix}${scopeKey}`, "not a hash");
        const provider = new RedisSlotProvider({ client, keyPrefix });
        await assertRejects(() => provider.list(scope), Error, "WRONGTYPE");
        await assertRejects(() => provider.read(scope, "format"), Error, "WRONGTYPE");
        await assertRejects(
          () => provider.write(scope, { name: "format", value: "bullets" }),
          Error,
          "WRONGTYPE",
        );
      }),
  );
});
