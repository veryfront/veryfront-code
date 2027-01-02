import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { toFileUrl } from "#veryfront/compat/path/index.ts";
import {
  configRequireModulePath,
  configRequireModuleSource,
  configSourceLoader,
  isConfigSourceModule,
  isLocalProjectConfigSpecifier,
  resolveConfigImportMetaUrl,
} from "./loader-module-locations.ts";

describe("config module locations", () => {
  it("classifies local specifiers without treating package names as paths", () => {
    for (const specifier of [".", "..", "./a.ts", "../a.ts"]) {
      assertEquals(isLocalProjectConfigSpecifier(specifier), true);
    }
    for (const specifier of ["package", "#internal", "file:///a.ts", "https://example.test/a"]) {
      assertEquals(isLocalProjectConfigSpecifier(specifier), false);
    }
  });

  it("resolves URLs and preserves query and fragment suffixes", () => {
    const base = "file:///project/config.ts";
    for (const suffix of ["", "?raw", "#part", "?raw#part", "#part?raw"]) {
      assertEquals(
        resolveConfigImportMetaUrl(`./a.ts${suffix}`, base),
        `file:///project/a.ts${suffix}`,
      );
      assertEquals(
        resolveConfigImportMetaUrl(`/project/a.ts${suffix}`, base),
        `file:///project/a.ts${suffix}`,
      );
    }
    assertEquals(
      resolveConfigImportMetaUrl("https://example.test/a", base),
      "https://example.test/a",
    );
    assertEquals(resolveConfigImportMetaUrl("package", base), null);
    assertEquals(resolveConfigImportMetaUrl("http://[", base), null);
    assertEquals(resolveConfigImportMetaUrl("./a", "invalid"), null);
  });

  it("selects source loaders and recognizes source module extensions", () => {
    for (
      const [extension, loader] of [
        ["tsx", "tsx"],
        ["ts", "ts"],
        ["mts", "ts"],
        ["cts", "ts"],
        ["jsx", "jsx"],
        ["js", "js"],
        ["mjs", "js"],
        ["cjs", "js"],
      ]
    ) {
      assertEquals(configSourceLoader(`module.${extension}`), loader);
      assertEquals(isConfigSourceModule(`module.${extension}`), true);
    }
    for (const path of ["module.json", "module.node", "module.TS", "module"]) {
      assertEquals(configSourceLoader(path), "js");
      assertEquals(isConfigSourceModule(path), false);
    }
  });

  it("serializes require bindings and rejects malformed bindings", () => {
    const path = "/project/config.cjs";
    const specifier = 'package/"quoted"';
    const binding = configRequireModulePath(specifier, path);
    assertEquals(JSON.parse(binding), [specifier, toFileUrl(path).href]);
    assertEquals(
      configRequireModuleSource(binding),
      [
        'import { createRequire as __veryfrontCreateRequire } from "node:module";',
        `module.exports = __veryfrontCreateRequire(${
          JSON.stringify(toFileUrl(path).href).replaceAll("/", "\\u002f")
        })(${JSON.stringify(specifier).replaceAll("/", "\\u002f")});`,
      ].join("\n"),
    );
    for (const value of ["null", "{}", "[]", '["a"]', '[1,"a"]', '["a",1]', '["a","b","c"]']) {
      assertThrows(
        () => configRequireModuleSource(value),
        TypeError,
        "Staged CommonJS require binding is invalid",
      );
    }
    assertThrows(() => configRequireModuleSource("{"), SyntaxError);
  });
});
