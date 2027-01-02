import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { NotJsonError, toJson } from "./worker-agent-json.ts";

describe("agent/hosted/worker-agent-json", () => {
  it("keeps every own field, also one named __proto__", () => {
    const text = '{"__proto__":{"answer":42},"list":[{"__proto__":1}],"ok":true}';
    const copy = toJson(JSON.parse(text));
    assertEquals(JSON.stringify(copy), text);
    assertEquals(Object.getPrototypeOf(copy), Object.prototype);
  });

  it("leaves out undefined fields and keeps null", () => {
    assertEquals(JSON.stringify(toJson({ a: undefined, b: null })), '{"b":null}');
  });

  it("refuses values without a JSON form", () => {
    for (const value of [undefined, () => 1, NaN, 1n, new Date(0), { a: new Map() }]) {
      assertThrows(() => toJson(value), NotJsonError);
    }
  });
});
