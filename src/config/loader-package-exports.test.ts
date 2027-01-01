import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  assertSafeProjectPackageTarget,
  createProjectEsmExportConditions,
  InvalidProjectPackageTargetError,
  isExternalProjectPackageImportTarget,
  selectProjectPackageExport,
  selectProjectPackageImport,
} from "./loader-package-exports.ts";

const conditions = createProjectEsmExportConditions(false);

describe("project package export selection", () => {
  it("adds module-sync only when requested", () => {
    assertEquals([...conditions], ["deno", "node", "import"]);
    assertEquals([...createProjectEsmExportConditions(true)].includes("module-sync"), true);
  });

  it("selects the first matching condition and skips unknown ones", () => {
    const exports = { ".": { browser: "./b.js", import: "./i.js", default: "./d.js" } };
    assertEquals(selectProjectPackageExport(conditions, exports, "."), "./i.js");
  });

  it("matches the longest wildcard with a non-empty capture", () => {
    const exports = { "./*": "./a/*.js", "./feature/*": "./f/*.js", "./feature*": "./x*.js" };
    assertEquals(selectProjectPackageExport(conditions, exports, "./feature/one"), "./f/one.js");
    assertEquals(
      selectProjectPackageExport(conditions, { "./feature*": "./x*.js" }, "./feature"),
      undefined,
    );
  });

  it("rejects mixed condition and subpath keys and numeric condition keys", () => {
    assertThrows(() =>
      selectProjectPackageExport(conditions, { ".": "./a.js", import: "./b.js" }, ".")
    );
    assertThrows(() => selectProjectPackageExport(conditions, { "0": "./a.js" }, "."));
  });

  it("skips invalid array targets and keeps the next valid one", () => {
    const exports = { ".": ["./../escape.js", "./ok.js"] };
    assertEquals(selectProjectPackageExport(conditions, exports, "."), "./ok.js");
  });

  it("refuses wildcard captures that reach node_modules", () => {
    assertThrows(() =>
      selectProjectPackageExport(conditions, { "./*": "./*.js" }, "./node_modules/x")
    );
  });

  it("allows external import targets only for package imports", () => {
    const imports = { "#dep": "left-pad", "#rel": "../outside.js" };
    assertEquals(selectProjectPackageImport(conditions, imports, "#dep"), "left-pad");
    assertEquals(isExternalProjectPackageImportTarget("left-pad"), true);
    assertEquals(isExternalProjectPackageImportTarget("node:fs"), true);
    assertEquals(isExternalProjectPackageImportTarget("../outside.js"), false);
    assertEquals(isExternalProjectPackageImportTarget("#dep"), false);
  });

  it("reports unsafe targets with the invalid-target error", () => {
    assertThrows(
      () => assertSafeProjectPackageTarget("./a/../b.js", "pkg"),
      InvalidProjectPackageTargetError,
    );
  });
});
