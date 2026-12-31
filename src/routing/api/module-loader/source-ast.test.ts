import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isNode } from "./source-ast.ts";

describe("isNode", () => {
  it("recognizes parser nodes by their string type", () => {
    assertEquals(isNode({ type: "Identifier", name: "GET" }), true);
    for (const value of [null, undefined, "Identifier", {}, { type: 1 }]) {
      assertEquals(isNode(value), false);
    }
  });
});
