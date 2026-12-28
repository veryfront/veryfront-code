import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolveImportMapPrefix } from "./import-map-prefix.ts";

describe("import-map prefix lookup", () => {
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

  it("uses the longest own prefix and observes later edits", () => {
    const imports = { "lib/": "/short/", "lib/nested/": "/long/" };
    assertEquals(resolveImportMapPrefix("lib/nested/file.js", imports), "/long/file.js");
    imports["lib/nested/"] = "/changed/";
    assertEquals(resolveImportMapPrefix("lib/nested/file.js", imports), "/changed/file.js");
    const inherited = Object.create({ "lib/": "/inherited/" });
    assertEquals(resolveImportMapPrefix("lib/file.js", inherited), null);
  });

  it("bounds prefix work on long separator sequences", () => {
    assertThrows(
      () => resolveImportMapPrefix("/".repeat(8193), {}),
      Error,
      "Import specifier exceeds 8192 characters",
    );
    assertEquals(resolveImportMapPrefix("/".repeat(8192), {}), null);
  });

  it("preserves empty prefix targets and root prefixes", () => {
    assertEquals(resolveImportMapPrefix("/file.js", { "/": "" }), "file.js");
    assertEquals(resolveImportMapPrefix("file.js", {}), null);
  });
});

it("passes long data URLs through without prefix work", () => {
  const source = "data:text/javascript;base64," + "a/".repeat(5000);
  assertEquals(resolveImportMapPrefix(source, {}), null);
  assertEquals(resolveImportMapPrefix(source.replace("data:", "DATA:"), {}), null);
  assertEquals(resolveImportMapPrefix(source, { "lib/": "/local/" }), null);
});
