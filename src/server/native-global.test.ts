import { assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolveNativeGlobal } from "./native-global.ts";

describe("server/native-global", () => {
  it("returns the global object", () => {
    assertStrictEquals(resolveNativeGlobal(), globalThis);
  });

  it("returns the global object where code generation from strings is disallowed", () => {
    const denied = (): never => {
      throw new EvalError("Code generation from strings disallowed for this context");
    };
    assertStrictEquals(resolveNativeGlobal(denied), globalThis);
  });
});
