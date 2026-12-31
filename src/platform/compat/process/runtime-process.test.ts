import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { testHasRuntimeProcess } from "./runtime-process.ts";

describe("runtime process detection", () => {
  it("rejects browser shims and malformed version records", () => {
    for (
      const value of [undefined, null, false, 1, "node", {}, { env: {} }, { versions: {} }, {
        versions: { node: "" },
      }, { versions: { node: 22 } }]
    ) {
      assertEquals(testHasRuntimeProcess(value), false);
    }
  });
  it("accepts a process with a non-empty Node version", () => {
    assertEquals(testHasRuntimeProcess({ versions: { node: "22.0.0" } }), true);
  });
});
