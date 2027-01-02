import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import {
  type MemorySlotScope,
  type RedisSlotClient,
  RedisSlotProvider,
} from "#veryfront/agent/public.ts";
import { testMemorySlotProvider } from "./slot-provider-contract.test-helpers.ts";

const scope = { type: "team", key: "design" } as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** Redis receives UTF-8, which cannot represent lone surrogates. */
const wire = (text: string) => decoder.decode(encoder.encode(text));

/** One Redis store with a manual clock, reached through either client shape. */
class FakeRedis {
  readonly hashes = new Map<string, Map<string, string>>();
  readonly expiresAt = new Map<string, number>();
  now = 0;

  readonly nodeRedis = {
    eval: (script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) =>
      this.run(script, keys, args),
  };

  /** ioredis 5 finds keys by lowercase command name, and prefixes only the keys it finds. */
  ioredis(clientPrefix = "") {
    return {
      call: (command: string, ...args: string[]) => {
        const [script = "", keyCount, key, ...rest] = args;
        assertEquals([command.toLowerCase(), keyCount], ["eval", "1"]);
        return this.run(script, [`${command === "eval" ? clientPrefix : ""}${key}`], rest);
      },
      eval: () => Promise.reject(new Error("ioredis eval() takes different arguments")),
    };
  }

  // Runs in one synchronous step, as Redis runs a script.
  private run(script: string, keys: string[], rawArgs: string[]): Promise<unknown> {
    const key = wire(keys[0]!);
    const [field = "", value = "", ttl = ""] = rawArgs.map(wire);
    if ((this.expiresAt.get(key) ?? Infinity) <= this.now) this.remove(key);
    const hash = this.hashes.get(key);
    if (script.includes('"HGETALL"')) return Promise.resolve([...hash ?? []].flat());
    if (script.includes('"HGET"')) return Promise.resolve(hash?.get(field) ?? null);
    if (script.includes('"HDEL"')) {
      const deleted = hash?.delete(field) ? 1 : 0;
      if (hash?.size === 0) this.remove(key);
      return Promise.resolve(deleted);
    }
    if (script.includes('"HSET"')) {
      this.hashes.set(key, (hash ?? new Map<string, string>()).set(field, value));
      if (ttl) this.expiresAt.set(key, this.now + Number(ttl));
      else this.expiresAt.delete(key);
      return Promise.resolve(1);
    }
    return Promise.reject(new Error("Unexpected script"));
  }

  private remove(key: string) {
    this.hashes.delete(key);
    this.expiresAt.delete(key);
  }
}

testMemorySlotProvider(
  "RedisSlotProvider with node-redis",
  (run) => run(new RedisSlotProvider({ client: new FakeRedis().nodeRedis })),
);
testMemorySlotProvider(
  "RedisSlotProvider with ioredis",
  (run) => run(new RedisSlotProvider({ client: new FakeRedis().ioredis() })),
);

describe("RedisSlotProvider", () => {
  it("shares slots between instances on the same store", async () => {
    const redis = new FakeRedis();
    const first = new RedisSlotProvider({ client: redis.nodeRedis });
    const second = new RedisSlotProvider({ client: redis.ioredis() });
    await first.write(scope, { name: "format", value: "bullets" });
    assertEquals(await second.read(scope, "format"), "bullets");
    assertEquals(await second.list(scope), [{ name: "format", value: "bullets" }]);
    await second.delete(scope, "format");
    assertEquals(await first.list(scope), []);
    assertEquals(redis.hashes.size, 0);
  });

  it("separates prefixes, even when one prefix looks like part of a scope", async () => {
    const redis = new FakeRedis();
    const prefixes = ["", "a", "a:", "b:", '["user","', '["team","design"]'];
    for (const keyPrefix of prefixes) {
      const provider = new RedisSlotProvider({ client: redis.nodeRedis, keyPrefix });
      for (const key of ["design", '["team","design"]']) {
        assertEquals(await provider.list({ type: "team", key }), []);
        await provider.write({ type: "team", key }, { name: "prefix", value: keyPrefix });
      }
    }
    assertEquals(redis.hashes.size, prefixes.length * 2);
  });

  it("keeps the key prefix of an ioredis client", async () => {
    const redis = new FakeRedis();
    const first = new RedisSlotProvider({ client: redis.ioredis("first:") });
    const second = new RedisSlotProvider({ client: redis.ioredis("second:") });
    await first.write(scope, { name: "format", value: "bullets" });
    assertEquals(await second.list(scope), []);
    assertEquals([...redis.hashes.keys()], [
      'first:veryfront:agent:memory-slots:["team","design"]',
    ]);
  });

  it("lists slots by name", async () => {
    const provider = new RedisSlotProvider({ client: new FakeRedis().nodeRedis });
    for (const name of ["b", "c", "a"]) await provider.write(scope, { name, value: name });
    assertEquals((await provider.list(scope)).map(({ name }) => name), ["a", "b", "c"]);
  });

  it("sets no expiry by default and removes one left by another instance", async () => {
    const redis = new FakeRedis();
    await new RedisSlotProvider({ client: redis.nodeRedis, ttl: 60 })
      .write(scope, { name: "format", value: "bullets" });
    assertEquals(redis.expiresAt.size, 1);
    const provider = new RedisSlotProvider({ client: redis.nodeRedis });
    await provider.write(scope, { name: "owner", value: "Kim" });
    assertEquals(redis.expiresAt.size, 0);
    redis.now = Number.MAX_SAFE_INTEGER;
    assertEquals((await provider.list(scope)).length, 2);
  });

  it("renews the expiry of the whole scope on write only", async () => {
    const redis = new FakeRedis();
    const provider = new RedisSlotProvider({ client: redis.nodeRedis, ttl: 60 });
    await provider.write(scope, { name: "format", value: "bullets" });
    await provider.write(scope, { name: "draft", value: "yes" });
    redis.now = 50;
    await provider.write(scope, { name: "owner", value: "Kim" });
    redis.now = 100;
    assertEquals(await provider.read(scope, "format"), "bullets");
    await provider.delete(scope, "draft");
    assertEquals((await provider.list(scope)).length, 2);
    redis.now = 110;
    assertEquals(await provider.read(scope, "format"), undefined);
    assertEquals(await provider.list(scope), []);
  });

  it("raises Redis failures from every operation", async () => {
    const failure = new Error("Connection lost");
    const provider = new RedisSlotProvider({ client: { eval: () => Promise.reject(failure) } });
    for (
      const run of [
        () => provider.read(scope, "format"),
        () => provider.list(scope),
        () => provider.write(scope, { name: "format", value: "bullets" }),
        () => provider.delete(scope, "format"),
      ]
    ) {
      assertEquals(await assertRejects(run), failure);
    }
  });

  it("raises unreadable replies without quoting them", async () => {
    for (const reply of [undefined, "secret", "{}", 1, ["secret"], ["secret", "secret"]]) {
      const provider = new RedisSlotProvider({ client: { eval: () => Promise.resolve(reply) } });
      for (const run of [() => provider.read(scope, "format"), () => provider.list(scope)]) {
        const error = await assertRejects(run, VeryfrontError);
        assertEquals((error as VeryfrontError).slug, "agent-error");
        assertEquals(String(error).includes("secret"), false);
      }
    }
  });

  it("rejects missing scope keys instead of sharing one scope", async () => {
    const redis = new FakeRedis();
    const provider = new RedisSlotProvider({ client: redis.nodeRedis });
    const missing = { type: "user", key: undefined } as unknown as MemorySlotScope;
    const error = await assertRejects(
      () => provider.write(missing, { name: "format", value: "bullets" }),
      VeryfrontError,
    );
    assertEquals((error as VeryfrontError).slug, "invalid-argument");
    await assertRejects(() => provider.list(missing), VeryfrontError);
    assertEquals(redis.hashes.size, 0);
  });

  it("rejects invalid configuration", () => {
    const client = new FakeRedis().nodeRedis;
    for (const ttl of [0, -1, 1.5, NaN, Infinity]) {
      assertThrows(() => new RedisSlotProvider({ client, ttl }), VeryfrontError);
    }
    assertThrows(() => new RedisSlotProvider({ client, keyPrefix: "\ud800" }), VeryfrontError);
    for (const invalid of [undefined, null, {}]) {
      assertThrows(
        () => new RedisSlotProvider({ client: invalid as unknown as RedisSlotClient }),
        VeryfrontError,
      );
    }
  });
});
