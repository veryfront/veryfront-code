import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  CONFIG_PACKAGE_TARGET_INVALID,
  CONFIG_PACKAGE_TARGET_INVALID_CONFIG,
  CONFIG_PACKAGE_TARGET_NO_MATCH,
  configPackageTarget,
  isValidConfigPackageTargetString,
} from "./loader-package-target.ts";

const conditions = ["node", "import"];

describe("config package targets", () => {
  it("selects active conditions in declaration order", () => {
    const target = { development: "./dev.js", default: "./default.js" };
    assertEquals(configPackageTarget(target, [...conditions, "development"]), "./dev.js");
    assertEquals(configPackageTarget(target, conditions), "./default.js");
    assertEquals(
      configPackageTarget({ browser: "./browser.js" }, conditions),
      CONFIG_PACKAGE_TARGET_NO_MATCH,
    );
    assertEquals(
      configPackageTarget({ default: "./first.js", node: "./second.js" }, conditions),
      "./first.js",
    );
  });

  it("preserves array fallback and terminal invalid configuration results", () => {
    assertEquals(configPackageTarget([], conditions), null);
    assertEquals(
      configPackageTarget(["../invalid.js", null, "./valid.js"], conditions),
      "./valid.js",
    );
    assertEquals(
      configPackageTarget([null, "../invalid.js"], conditions),
      CONFIG_PACKAGE_TARGET_INVALID,
    );
    assertEquals(configPackageTarget(["../invalid.js", null], conditions), null);
    assertEquals(
      configPackageTarget([{ browser: "./browser.js" }], conditions),
      CONFIG_PACKAGE_TARGET_NO_MATCH,
    );
    assertEquals(
      configPackageTarget([{ "1": "./numeric.js" }, "./valid.js"], conditions),
      CONFIG_PACKAGE_TARGET_INVALID_CONFIG,
    );
  });

  it("rejects integer index keys but accepts other numeric-looking conditions", () => {
    for (const key of ["0", "1", "4294967294"]) {
      assertEquals(
        configPackageTarget({ [key]: "./numeric.js" }, [key]),
        CONFIG_PACKAGE_TARGET_INVALID_CONFIG,
      );
    }
    for (const key of ["01", "-1", "4294967295", "9999999999", "10000000000"]) {
      assertEquals(configPackageTarget({ [key]: "./numeric.js" }, [key]), "./numeric.js");
    }
  });

  it("reads only own data properties", () => {
    const target = Object.create({ node: "./inherited.js" });
    Object.defineProperty(target, "import", {
      get() {
        throw new Error("getter invoked");
      },
    });
    target.default = "./default.js";
    target[Symbol("condition")] = "./symbol.js";
    assertEquals(configPackageTarget(target, conditions), "./default.js");
  });

  it("validates relative segments and encoded separators", () => {
    for (const target of ["./safe.js", "some-package", "./safe.js?query=%2f", "./safe.js#%5c"]) {
      assertEquals(isValidConfigPackageTargetString(target), true, target);
    }
    for (
      const target of [
        "../escape.js",
        "/absolute.js",
        "https://example.test/a",
        "./a/%2e%2e/b",
        "./node_modules/a",
        "./a%2fb",
        "./a%5Cb",
      ]
    ) {
      assertEquals(isValidConfigPackageTargetString(target), false, target);
      assertEquals(configPackageTarget(target, conditions), CONFIG_PACKAGE_TARGET_INVALID);
    }
    for (const value of [undefined, false, 1]) {
      assertEquals(configPackageTarget(value, conditions), CONFIG_PACKAGE_TARGET_INVALID);
    }
  });
});
