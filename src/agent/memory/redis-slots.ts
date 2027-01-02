import { AGENT_ERROR, INVALID_ARGUMENT } from "#veryfront/errors";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { isWellFormedUtf16 } from "#veryfront/skill/string-safety.ts";
import type { RedisEvalOptions } from "./redis.ts";
import type { MemorySlot, MemorySlotProvider, MemorySlotScope } from "./slots.ts";

/** A connected Redis client that can run scripts: an ioredis or a node-redis client. */
export type RedisSlotClient =
  | { call(command: string, ...args: string[]): Promise<unknown> }
  | { eval(script: string, options: RedisEvalOptions): Promise<unknown> };

/** Configuration used by `RedisSlotProvider`. */
export interface RedisSlotProviderConfig {
  /** Connected client. Your application opens it, handles its errors and closes it. */
  client: RedisSlotClient;
  /**
   * Start of every Redis key. Use a different prefix for each application,
   * environment or tenant that shares a Redis database.
   * Defaults to `veryfront:agent:memory-slots:`.
   */
  keyPrefix?: string;
  /**
   * Seconds until a scope expires after its last write. Each write renews all
   * slots in the scope. Reads, lists and deletes do not.
   * Omit it to keep slots until your application deletes them.
   */
  ttl?: number;
}

const DEFAULT_KEY_PREFIX = "veryfront:agent:memory-slots:";

// Each scope is one Redis hash, so writers of different slots never replace each
// other's value, and Redis removes the key with its last slot. Scripts return the
// same reply shape from every client, where native hash commands do not.
const READ_SCRIPT = `return redis.call("HGET", KEYS[1], ARGV[1])`;
const LIST_SCRIPT = `return redis.call("HGETALL", KEYS[1])`;
const DELETE_SCRIPT = `return redis.call("HDEL", KEYS[1], ARGV[1])`;
const WRITE_SCRIPT = `
redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
if ARGV[3] == "" then
  return redis.call("PERSIST", KEYS[1])
end
return redis.call("EXPIRE", KEYS[1], ARGV[3])
`;

/** Keep slots in Redis for reuse across conversations, restarts and instances. */
export class RedisSlotProvider implements MemorySlotProvider {
  readonly #client: RedisSlotClient;
  readonly #keyPrefix: string;
  readonly #ttl: string;

  constructor({ client, keyPrefix = DEFAULT_KEY_PREFIX, ttl }: RedisSlotProviderConfig) {
    if (typeof client !== "object" || client === null || !("call" in client || "eval" in client)) {
      throw INVALID_ARGUMENT.create({ detail: "client must be an ioredis or node-redis client" });
    }
    // Redis would store different malformed prefixes as the same bytes.
    if (typeof keyPrefix !== "string" || !isWellFormedUtf16(keyPrefix)) {
      throw INVALID_ARGUMENT.create({ detail: "keyPrefix must be a well-formed string" });
    }
    if (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl <= 0)) {
      throw INVALID_ARGUMENT.create({
        detail: "ttl must be a positive whole number of seconds. Omit it for no expiry",
      });
    }
    this.#client = client;
    this.#keyPrefix = keyPrefix;
    this.#ttl = ttl === undefined ? "" : String(ttl);
  }

  read(scope: MemorySlotScope, name: string): Promise<string | undefined> {
    return this.#run("read", async () => {
      const value = await this.#runScript(READ_SCRIPT, scope, encode(name, "Slot name"));
      return value === null ? undefined : decode(value);
    });
  }

  write(scope: MemorySlotScope, { name, value }: MemorySlot): Promise<void> {
    return this.#run("write", async () => {
      await this.#runScript(
        WRITE_SCRIPT,
        scope,
        encode(name, "Slot name"),
        encode(value, "Slot value"),
        this.#ttl,
      );
    });
  }

  /** Return the slots of a scope, sorted by name. */
  list(scope: MemorySlotScope): Promise<MemorySlot[]> {
    return this.#run("list", async () => {
      const reply = await this.#runScript(LIST_SCRIPT, scope);
      if (!Array.isArray(reply) || reply.length % 2 !== 0) throw unreadable();
      const slots: MemorySlot[] = [];
      for (let index = 0; index < reply.length; index += 2) {
        slots.push({ name: decode(reply[index]), value: decode(reply[index + 1]) });
      }
      // Redis does not keep the order of hash fields. Keep prompts stable instead.
      return slots.sort((a, b) => a.name < b.name ? -1 : 1);
    });
  }

  delete(scope: MemorySlotScope, name: string): Promise<void> {
    return this.#run("delete", async () => {
      await this.#runScript(DELETE_SCRIPT, scope, encode(name, "Slot name"));
    });
  }

  #run<T>(operation: string, run: () => Promise<T>): Promise<T> {
    return withSpan(`agent.memory.redis_slots.${operation}`, run, { "memory.type": "redis" });
  }

  async #runScript(script: string, scope: MemorySlotScope, ...args: string[]): Promise<unknown> {
    const key = `${this.#keyPrefix}[${encode(scope.type, "Scope type")},${
      encode(scope.key, "Scope key")
    }]`;
    const client = this.#client;
    // ioredis also has eval(), with different arguments. Only ioredis has call().
    // ioredis 5 applies the client's own key prefix only to lowercase command names.
    if ("call" in client) return await client.call("eval", script, "1", key, ...args);
    return await client.eval(script, { keys: [key], arguments: args });
  }
}

/**
 * JSON keeps every string distinct, including lone surrogates that UTF-8 cannot
 * represent. A missing scope key must fail, or unrelated callers would share it.
 */
function encode(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw INVALID_ARGUMENT.create({ detail: `${label} must be a string` });
  }
  return JSON.stringify(value);
}

function decode(stored: unknown): string {
  let value: unknown;
  try {
    value = typeof stored === "string" ? JSON.parse(stored) : undefined;
  } catch {
    // The parser message can quote the stored value.
  }
  if (typeof value !== "string") throw unreadable();
  return value;
}

function unreadable(): Error {
  return AGENT_ERROR.create({ detail: "Redis returned a memory slot that cannot be read" });
}
