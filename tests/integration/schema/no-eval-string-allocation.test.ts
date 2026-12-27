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
  it("does not enumerate unconstrained object properties", () => {
    const input = new Proxy(
      Object.fromEntries(Array.from({ length: 45_000 }, (_, index) => [`key${index}`, null])),
      {
        ownKeys() {
          throw new Error("Unconstrained object enumeration is unnecessary");
        },
      },
    );
    for (
      const child of [{}, { additionalProperties: true }, { additionalProperties: {} }, {
        additionalProperties: { description: "Unconstrained" },
      }]
    ) {
      const validate = compileNoEvalJsonSchema({ anyOf: Array.from({ length: 256 }, () => child) });
      assertEquals(validate(input), true);
    }
  });

  it("does not visit unconstrained array elements", () => {
    const input = new Proxy(Array.from({ length: 45_000 }, () => null), {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) {
          throw new Error("Unconstrained element traversal is unnecessary");
        }
        return Reflect.get(target, key, receiver);
      },
    });
    for (
      const child of [{}, { items: true }, { items: {} }, {
        items: { description: "Unconstrained" },
      }]
    ) {
      const validate = compileNoEvalJsonSchema({ anyOf: Array.from({ length: 256 }, () => child) });
      assertEquals(validate(input), true);
    }
  });
});
