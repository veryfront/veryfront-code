import { join } from "#veryfront/compat/path/index.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  configPackageExportsTarget,
  configPackageMapTarget,
  findConfigPackageScope,
  readConfigPackageRootImportTarget,
  stripConfigPackageManifestBom,
} from "./loader-package-manifest.ts";
import {
  CONFIG_PACKAGE_TARGET_INVALID,
  CONFIG_PACKAGE_TARGET_INVALID_CONFIG,
  CONFIG_PACKAGE_TARGET_NO_MATCH,
} from "./loader-package-target.ts";

const conditions = ["node", "import"];

describe("config package manifests", () => {
  it("strips only a leading byte order mark", () => {
    for (
      const [source, expected] of [
        ["", ""],
        ["{}", "{}"],
        ["\uFEFF", ""],
        ["\uFEFF{}", "{}"],
        ["\uFEFF\uFEFF{}", "\uFEFF{}"],
        [" \uFEFF{}", " \uFEFF{}"],
      ] as const
    ) {
      assertEquals(stripConfigPackageManifestBom(source), expected);
    }
  });

  it("uses the nearest manifest and accepts a leading byte order mark", () => {
    const readManifest = (path: string) => {
      if (path === join("project", "src", "package.json")) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      assertEquals(path, join("project", "package.json"));
      return '\uFEFF{"name":"project"}';
    };
    assertEquals(findConfigPackageScope(join("project", "src", "config.ts"), readManifest), {
      directory: "project",
      manifest: { name: "project" },
    });
  });

  it("does not fall back to a parent when the manifest is malformed", () => {
    const readManifest = () => "[]";
    assertThrows(() => findConfigPackageScope("config.ts", readManifest), TypeError, "JSON object");
  });

  it("prefers exact matches, then the longest prefix and suffix", () => {
    const imports = {
      "#lib/*": "./lib/*.js",
      "#lib/*.ts": { import: "./esm/*.js", default: "./default/*.js" },
      "#lib/util.ts": "./exact.js",
      "#*": "./*.js",
    };
    assertEquals(configPackageMapTarget(imports, "#lib/util.ts", conditions), "./exact.js");
    assertEquals(configPackageMapTarget(imports, "#lib/a.ts", conditions), "./esm/a.js");
    assertEquals(configPackageMapTarget(imports, "#lib/a", conditions), "./lib/a.js");
    assertEquals(
      configPackageMapTarget(imports, "#lib/../a", conditions),
      CONFIG_PACKAGE_TARGET_INVALID,
    );
  });

  it("distinguishes conditional root exports from subpath maps", () => {
    const root = { import: "./index.js" };
    assertEquals(configPackageExportsTarget(root, ".", conditions), "./index.js");
    assertEquals(
      configPackageExportsTarget(root, "./a", conditions),
      CONFIG_PACKAGE_TARGET_NO_MATCH,
    );
    assertEquals(configPackageExportsTarget({ "./*": "./src/*" }, "./a", conditions), "./src/a");
    assertEquals(
      configPackageExportsTarget({ ...root, "./a": "./a.js" }, ".", conditions),
      CONFIG_PACKAGE_TARGET_INVALID_CONFIG,
    );
  });

  it("returns the defining directory and distinguishes invalid from undefined imports", () => {
    const scope = {
      directory: "project",
      manifest: { imports: { "#a": "./a.js", "#bad": "../a.js" } },
    };
    assertEquals(readConfigPackageRootImportTarget("#a", scope, conditions), {
      target: "./a.js",
      directory: "project",
    });
    for (
      const [name, code] of [
        ["#/", "ERR_INVALID_MODULE_SPECIFIER"],
        ["#bad", "ERR_INVALID_PACKAGE_TARGET"],
        ["#missing", "ERR_PACKAGE_IMPORT_NOT_DEFINED"],
      ] as const
    ) {
      const error = assertThrows(() => readConfigPackageRootImportTarget(name, scope, conditions));
      assert(error instanceof Error && "code" in error);
      assertEquals(error.code, code);
    }
  });
});
