import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isProxy } from "./proxy.ts";

describe("isProxy", () => {
  it("recognizes even a revoked proxy without inspecting its target", () => {
    const target = {};
    const { proxy, revoke } = Proxy.revocable(target, {});
    assertEquals(isProxy(target), false);
    assertEquals(isProxy(proxy), true);
    revoke();
    assertEquals(isProxy(proxy), true);
  });
});
