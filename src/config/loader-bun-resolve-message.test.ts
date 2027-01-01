import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isBunResolveMessageAccessorObject } from "./loader-bun-resolve-message.ts";

describe("Bun ResolveMessage recognition", () => {
  it("recognizes the reduced prototype without invoking accessors", () => {
    let reads = 0;
    const get = () => ++reads;
    const prototype = Object.defineProperties({}, {
      code: { get, enumerable: true },
      message: { get, set: () => {}, enumerable: true },
      name: { value: "ResolveMessage" },
    });
    const value = Object.create(prototype);
    assertEquals(isBunResolveMessageAccessorObject(value), true);

    Object.defineProperty(value, "code", { get });
    assertEquals(isBunResolveMessageAccessorObject(value), false);

    Object.defineProperty(prototype, Symbol("extra"), { get });
    assertEquals(isBunResolveMessageAccessorObject(Object.create(prototype)), false);
    assertEquals(reads, 0);
  });

  it("rejects objects when reflection fails", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    assertEquals(isBunResolveMessageAccessorObject(proxy), false);
  });
});
