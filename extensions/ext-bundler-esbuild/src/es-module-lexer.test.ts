/**
 * EsModuleLexer smoke tests.
 *
 * @module extensions/ext-bundler-esbuild/es-module-lexer.test
 */

import { assertEquals, assertThrows } from "@std/assert";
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

    it("leaves non-literal dynamic imports and import.meta unnamed", async () => {
      const code =
        `await import(name);\nawait import(\`./\${name}.ts\`);\nawait import("a" + "b");\nimport.meta.url;`;
      const { named, unnamed } = await parseUnnamed(code);
      restoreSpecifierNames(code, unnamed);
      assertEquals(named, [undefined, undefined, undefined, undefined]);
      assertEquals(unnamed.map((specifier) => specifier.n), named);
    });

    it("restores a specifier that contains the other quote character", async () => {
      const code = `import "it's.ts";\nawait import('say-"hi".ts');`;
      const { named, unnamed } = await parseUnnamed(code);
      restoreSpecifierNames(code, unnamed);
      assertEquals(unnamed.map((specifier) => specifier.n), named);
    });

    // Offsets are written by hand: where code generation from strings is
    // disallowed, parsing these sources is itself the failure under test.
    it("throws for a static specifier it cannot decode", () => {
      const code = `import "c\\x64";`;
      const unnamed = [{ n: undefined, s: code.indexOf('"') + 1, e: code.lastIndexOf('"'), d: -1 }];
      assertThrows(
        () => restoreSpecifierNames(code, unnamed),
        TypeError,
        "Cannot decode import specifier",
      );
    });

    it("throws for a literal dynamic specifier it cannot decode", () => {
      const code = `await import("a\\x62");`;
      const unnamed = [{ n: undefined, s: code.indexOf('"'), e: code.lastIndexOf('"') + 1, d: 6 }];
      assertThrows(
        () => restoreSpecifierNames(code, unnamed),
        TypeError,
        "Cannot decode import specifier",
      );
    });

    it("does not use the array iterator", () => {
      const code = `import "x";`;
      const specifiers = [{ n: undefined as string | undefined, s: 8, e: 9, d: -1 }];
      Object.defineProperty(specifiers, Symbol.iterator, {
        value: () => {
          throw new Error("array iterator used");
        },
      });
      restoreSpecifierNames(code, specifiers);
      assertEquals(specifiers[0]!.n, "x");
    });

    it("keeps a name the lexer already decoded", () => {
      const specifiers = [{ n: "decoded", s: 8, e: 9, d: -1 }];
      restoreSpecifierNames(`import "x";`, specifiers);
      assertEquals(specifiers[0]!.n, "decoded");
    });
  });
});
