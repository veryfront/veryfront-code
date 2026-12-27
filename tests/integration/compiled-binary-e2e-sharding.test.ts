import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  COMPILED_BINARY_E2E_SHARD_COUNT,
  shardCompiledBinaryE2ETests,
} from "./compiled-binary-e2e.test-helpers.ts";

function registrations(shard?: number): string[] {
  const names: string[] = [];
  const register = shardCompiledBinaryE2ETests((name: string) => names.push(name), shard);
  register("before");
  register.group(["data"], ["render"]);
  register("after");
  return names;
}

it("keeps isolation probes together without moving later tests or duplicating cases", () => {
  const shards = Array.from(
    { length: COMPILED_BINARY_E2E_SHARD_COUNT },
    (_, i) => registrations(i),
  );
  assertEquals(shards, [["before", "after"], ["data", "render"], []]);
  assertEquals(registrations(), ["before", "data", "render", "after"]);
});
