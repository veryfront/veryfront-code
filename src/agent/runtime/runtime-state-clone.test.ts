import {
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { cloneRuntimeStateMutableData as runtimeClone } from "./index.ts";
import { cloneRuntimeStateMutableData } from "./runtime-state-clone.ts";

describe("runtime state cloning", () => {
  it("exposes the same clone function through the runtime entry", () => {
    assertStrictEquals(runtimeClone, cloneRuntimeStateMutableData);
  });

  it("detaches a cyclic graph while retaining shared references", () => {
    const shared = { count: 1 };
    const source = { first: shared, second: shared, self: {} };
    source.self = source;

    const clone = cloneRuntimeStateMutableData(source, true);
    assertNotStrictEquals(clone, source);
    assertStrictEquals(clone.self, clone);
    assertStrictEquals(clone.first, clone.second);
    clone.first.count++;
    assertEquals(shared.count, 1);
  });
});
