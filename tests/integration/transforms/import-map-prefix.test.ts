import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { resolveImportMapPrefix } from "#veryfront/transforms/shared/import-map-prefix.ts";

it("keeps alias and data URL lookup independent of mutable built-ins", () => {
  const regexp = Object.getOwnPropertyDescriptors(RegExp.prototype);
  const strings = Object.getOwnPropertyDescriptors(String.prototype);
  const hasOwn = Object.hasOwn;
  const imports = { "lib/": "/local/" };
  const data = "DaTa:text/plain," + "a/".repeat(5000);
  const unexpected = () => {
    throw new Error("unexpected lookup through a mutable built-in");
  };
  let alias, inline;
  try {
    RegExp.prototype.test = unexpected;
    RegExp.prototype.exec = unexpected;
    String.prototype.slice = unexpected;
    String.prototype.lastIndexOf = unexpected;
    Object.hasOwn = unexpected;
    alias = resolveImportMapPrefix("lib/sub/file.js", imports);
    inline = resolveImportMapPrefix(data, imports);
  } finally {
    Object.hasOwn = hasOwn;
    Object.defineProperties(String.prototype, strings);
    Object.defineProperties(RegExp.prototype, regexp);
  }
  assertEquals(alias, "/local/sub/file.js");
  assertEquals(inline, null);
});
