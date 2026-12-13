/**
 * EsModuleLexer smoke tests.
 *
 * @module extensions/ext-bundler-esbuild/es-module-lexer.test
 */

import { assertEquals } from "@std/assert";
import { describe, it } from "@std/testing/bdd";

import { EsModuleLexer, restoreSpecifierNames } from "./es-module-lexer.ts";

describe("EsModuleLexer", () => {
  it("parses static imports after init()", async () => {
    const lexer = new EsModuleLexer();
    await lexer.init();
    const imports = lexer.parse(`import x from "react";\nimport { y } from "vue";`);
    assertEquals(imports.length, 2);
    assertEquals(imports[0]!.n, "react");
    assertEquals(imports[1]!.n, "vue");
  });

  it("parses dynamic imports with d > -1", async () => {
    const lexer = new EsModuleLexer();
    await lexer.init();
    const imports = lexer.parse(`const mod = await import("lodash");`);
    assertEquals(imports.length, 1);
    assertEquals(imports[0]!.n, "lodash");
    assertEquals(imports[0]!.d > -1, true);
  });

  it("init() is idempotent", async () => {
    const lexer = new EsModuleLexer();
    await lexer.init();
    await lexer.init();
    const imports = lexer.parse(`import "./x.ts";`);
    assertEquals(imports.length, 1);
  });

  describe("restoreSpecifierNames", () => {
    /** What the lexer returns where its `eval` decode is refused: no names. */
    async function parseUnnamed(code: string) {
      const lexer = new EsModuleLexer();
      await lexer.init();
      const named = lexer.parse(code).map((specifier) => specifier.n);
      const unnamed = lexer.parse(code).map((specifier) => ({ ...specifier, n: undefined }));
      return { named, unnamed };
    }

    it("restores the names of static and literal dynamic imports", async () => {
      const code =
        `import x from "react";\nexport * from './local.ts';\nconst m = await import("lodash");\nawait import('./a.ts', { with: { type: "json" } });`;
      const { named, unnamed } = await parseUnnamed(code);
      restoreSpecifierNames(code, unnamed);
      assertEquals(named, ["react", "./local.ts", "lodash", "./a.ts"]);
      assertEquals(unnamed.map((specifier) => specifier.n), named);
    });

    it("leaves non-literal, escaped and import.meta specifiers unnamed", async () => {
      const code =
        `await import(name);\nawait import(\`./\${name}.ts\`);\nawait import("a\\x62");\nimport "c\\x64";\nimport.meta.url;`;
      const { unnamed } = await parseUnnamed(code);
      restoreSpecifierNames(code, unnamed);
      assertEquals(unnamed.map((specifier) => specifier.n), [
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });

    it("keeps a name the lexer already decoded", () => {
      const specifiers = [{ n: "decoded", s: 8, e: 9, d: -1 }];
      restoreSpecifierNames(`import "x";`, specifiers);
      assertEquals(specifiers[0]!.n, "decoded");
    });
  });
});
