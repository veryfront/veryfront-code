import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { missingPackageName, unresolvedConfigDependency } from "./loader-missing-dependency.ts";

describe("Config dependency diagnostics", () => {
  it("reports installable roots and excludes built-ins, aliases and subpaths", () => {
    assertEquals(missingPackageName("npm:@scope/pkg@1.2.3"), "@scope/pkg");
    assertEquals(missingPackageName("jsr:@scope/pkg"), "@scope/pkg");
    assertEquals(missingPackageName("fs"), undefined);
    assertEquals(missingPackageName("npm:fs"), "fs");
    assertEquals(missingPackageName("#local"), undefined);
    assertEquals(missingPackageName("pkg/feature"), undefined);
  });

  it("recognizes wrapped CommonJS errors and Bun resolution messages", () => {
    const cause = new Error("Cannot find module 'pkg'\nRequire stack:\n- /app/config.js");
    assertEquals(unresolvedConfigDependency(new Error("load", { cause })), "pkg");
    assertEquals(
      unresolvedConfigDependency({
        code: "ERR_MODULE_NOT_FOUND",
        message: "Cannot find package 'pkg' from '/app/config.ts'",
      }),
      "pkg",
    );
  });

  it("requires a runtime importer path for Node and Bun messages", () => {
    const message = "Cannot find package 'pkg'";
    assertEquals(unresolvedConfigDependency(new Error(message + " imported from /app.ts")), "pkg");
    assertEquals(unresolvedConfigDependency(new Error(message + " from 'setup'")), undefined);
    assertEquals(unresolvedConfigDependency(new Error(message)), undefined);
  });

  it("accepts Deno trailers but preserves application errors", () => {
    const message = 'Module not found "pkg".';
    const trailer = "\n  hint: try running `deno add`\n  at file:///app/config.ts:1:2";
    assertEquals(unresolvedConfigDependency(new Error(message + trailer)), "pkg");
    assertEquals(unresolvedConfigDependency(new Error(message + "\nsetup failed")), undefined);
  });

  it("stops at cyclic causes and throwing getters", () => {
    const error = new Error("load");
    error.cause = error;
    assertEquals(unresolvedConfigDependency(error), undefined);
    Object.defineProperty(error, "cause", {
      get() {
        throw new Error("unreadable cause");
      },
    });
    assertEquals(unresolvedConfigDependency(error), undefined);
  });
});
