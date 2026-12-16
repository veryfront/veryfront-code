import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type RedisAdapter, RedisBackend } from "./index.ts";

/** Only SCAN is needed to discover stores; it pages two keys at a time like a real cursor. */
function scanOnlyClient(keys: string[]): RedisAdapter {
  return {
    scan(cursor: number, options?: { MATCH?: string }) {
      const pattern = new RegExp(
        `^${(options?.MATCH ?? "*").replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`,
      );
      const matching = keys.filter((key) => pattern.test(key));
      const next = cursor + 2 < matching.length ? cursor + 2 : 0;
      return Promise.resolve({ cursor: next, keys: matching.slice(cursor, cursor + 2) });
    },
  } as unknown as RedisAdapter;
}

describe("RedisBackend.listStoragePrefixes", () => {
  it("returns each store prefix that holds runs, once", async () => {
    const a = "vf:workflow:project:p1:target:preview_branch:environment::branch:b1:";
    const b = "vf:workflow:project:p2:target:main_branch:environment::branch::";
    const backend = new RedisBackend({
      client: scanOnlyClient([
        `${a}schema-v1:run:r1`,
        `${a}schema-v1:run:r2`,
        `${a}schema-v1:checkpoints:r1`,
        `${a}schema-v1:run-observation:r1`,
        `${b}schema-v1:run:r3`,
        `${b}schema-v1:index:terminal-completed-at`,
      ]),
    });

    assertEquals((await backend.listStoragePrefixes("vf:workflow:project:")).sort(), [b, a].sort());
  });

  it("ignores stores outside the requested prefix", async () => {
    const backend = new RedisBackend({
      client: scanOnlyClient(["vf:workflow:schema-v1:run:legacy", "other:schema-v1:run:x"]),
    });

    assertEquals(await backend.listStoragePrefixes("vf:workflow:project:"), []);
  });
});
