import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { type CacheBackend, createTokenizingGateway } from "./backend.ts";
import { CACHE_DIR_TOKEN } from "./paths.ts";

it("gateway raw batches preserve JSON tokens with and without backend batching", async () => {
  const raw = JSON.stringify({ code: `${CACHE_DIR_TOKEN}/bundle.js` });
  const backend: CacheBackend = {
    type: "api",
    get: () => Promise.resolve(raw),
    set: () => Promise.resolve(),
    del: () => Promise.resolve(),
  };
  const gateway = createTokenizingGateway(backend, "raw-test");
  assertEquals(await gateway.getBatch(["a", "b"]), new Map([["a", raw], ["b", raw]]));
  backend.getBatch = (keys) =>
    Promise.resolve(new Map(keys.map((key) => [key, key === "a" ? raw : null])));
  assertEquals(await gateway.getBatch(["a", "b"]), new Map([["a", raw], ["b", null]]));
  assertEquals(await gateway.getBatch([]), new Map());
});

it("isolates rejected raw reads when the backend has no batch endpoint", async () => {
  const calls: string[] = [];
  const gateway = createTokenizingGateway({
    type: "api",
    get: (key, options) => {
      calls.push(key);
      if (key === "broken") throw new Error("read failed");
      return Promise.resolve(options?.rejectOnBatchFailure ? "hit" : null);
    },
    set: () => Promise.resolve(),
    del: () => Promise.resolve(),
  }, "raw-fallback");
  const values = await gateway.getBatch(["broken", "ok"], { rejectOnBatchFailure: true });
  assertEquals(values, new Map([["broken", null], ["ok", "hit"]]));
  assertEquals(calls, ["broken", "ok"]);
});
