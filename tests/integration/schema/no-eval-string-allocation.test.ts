import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { compileNoEvalJsonSchema } from "../../../extensions/ext-schema-zod/src/no-eval-json-schema.ts";

// This regression changes a process global and belongs in the integration suite.
describe("interpreted JSON Schema string allocation", () => {
  it("does not materialize strings without length constraints", () => {
    const validate = compileNoEvalJsonSchema({ anyOf: Array.from({ length: 256 }, () => ({})) });
    const original = Array.from;
    try {
      Array.from = (() => {
        throw new Error("String materialization is unnecessary");
      }) as typeof Array.from;
      assertEquals(validate("x".repeat(1024 * 1024)), true);
    } finally {
      Array.from = original;
    }
  });
});
