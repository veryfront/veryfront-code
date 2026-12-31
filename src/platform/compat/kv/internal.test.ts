import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  deserializeKvKey,
  deserializeKvValue,
  isKvKeyPrefix,
  serializeKvKey,
  serializeKvValue,
  validateKvListLimit,
} from "./internal.ts";

describe("KV serialization and list boundaries", () => {
  it("round-trips string keys without delimiter collisions", () => {
    for (const key of [[], [""], ["a,b"], ["a", "b"], ["日本語", "\\", '"']]) {
      assertEquals(deserializeKvKey(serializeKvKey(key)), key);
    }
    assertEquals(serializeKvKey(["a,b"]) === serializeKvKey(["a", "b"]), false);
  });

  it("rejects malformed or non-string stored keys", () => {
    for (const value of ["null", "{}", "[1]", '["a",null]']) {
      assertThrows(() => deserializeKvKey(value), TypeError);
    }
    assertThrows(() => deserializeKvKey("["), SyntaxError);
    const sparse: string[] = [];
    sparse.length = 1;
    for (const key of [null, "key", [1], [undefined], sparse]) {
      assertThrows(() => serializeKvKey(key as string[]), TypeError);
    }
  });

  it("matches whole key segments and accepts the empty prefix", () => {
    assertEquals(isKvKeyPrefix([], ["a"]), true);
    assertEquals(isKvKeyPrefix(["a"], ["a", "b"]), true);
    assertEquals(isKvKeyPrefix(["a"], ["ab"]), false);
    assertEquals(isKvKeyPrefix(["a", "b"], ["a"]), false);
  });

  it("accepts only non-negative safe integer list limits", () => {
    assertEquals(validateKvListLimit(), undefined);
    assertEquals(validateKvListLimit({}), undefined);
    for (const limit of [0, 1, Number.MAX_SAFE_INTEGER]) {
      assertEquals(validateKvListLimit({ limit }), limit);
    }
    for (const limit of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assertThrows(() => validateKvListLimit({ limit }), RangeError);
    }
  });

  it("round-trips JSON values and rejects values with no JSON representation", () => {
    const value = { count: 0, enabled: false, nested: [null, ""] };
    assertEquals(deserializeKvValue(serializeKvValue(value)), value);
    for (const invalid of [undefined, Symbol("value"), () => {}, 1n]) {
      assertThrows(() => serializeKvValue(invalid), TypeError);
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const error = assertThrows(() => serializeKvValue(cyclic), TypeError) as TypeError;
    assertEquals(error.cause instanceof TypeError, true);
    assertThrows(() => deserializeKvValue("{"), SyntaxError);
  });
});
