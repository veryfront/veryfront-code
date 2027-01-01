import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolveEarlierFrameworkImport } from "./earlier-package-exports.ts";

const installed = "file:///runtime/node_modules/veryfront/esm/src/platform/compat/module.js";

describe("resolveEarlierFrameworkImport", () => {
  it("finds a path that left the exports in the installed package", () => {
    assertEquals(
      resolveEarlierFrameworkImport("veryfront/errors/general", installed),
      "file:///runtime/node_modules/veryfront/esm/src/errors/error-registry/general.js",
    );
  });

  it("loads the full module for an entry point that now exports less", () => {
    assertEquals(
      resolveEarlierFrameworkImport("veryfront/agent", installed),
      "file:///runtime/node_modules/veryfront/esm/src/agent/index.js",
    );
    assertEquals(
      resolveEarlierFrameworkImport("veryfront/agent", installed.replace(/\.js$/, ".ts")),
      "file:///runtime/node_modules/veryfront/esm/src/agent/index.ts",
    );
  });

  it("resolves security through the full compatibility barrel", () => {
    assertEquals(
      resolveEarlierFrameworkImport("veryfront/security", installed),
      "file:///runtime/node_modules/veryfront/esm/src/security/index.js",
    );
    assertEquals(
      resolveEarlierFrameworkImport("veryfront/security", installed.replace(/\.js$/, ".ts")),
      "file:///runtime/node_modules/veryfront/esm/src/security/index.ts",
    );
  });

  it("leaves every other import to the package exports", () => {
    assertEquals(resolveEarlierFrameworkImport("veryfront/prompt", installed), null);
    assertEquals(resolveEarlierFrameworkImport("veryfront/not-there", installed), null);
  });
});
