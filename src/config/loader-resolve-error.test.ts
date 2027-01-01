import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { __serializeConfigResolveErrorForTests } from "./loader-resolve-error.ts";

describe("config/loader-resolve-error", () => {
  it("preserves error names, codes and nested causes", () => {
    const cause = new TypeError("inner package", { cause: "package path" });
    const error = Object.assign(new Error("missing package", { cause }), {
      code: "ERR_MODULE_NOT_FOUND",
    });

    assertEquals(__serializeConfigResolveErrorForTests(error), {
      constructorName: "Error",
      name: "Error",
      message: "missing package",
      code: "ERR_MODULE_NOT_FOUND",
      cause: {
        constructorName: "TypeError",
        name: "TypeError",
        message: "inner package",
        cause: "package path",
      },
    });
  });
});
