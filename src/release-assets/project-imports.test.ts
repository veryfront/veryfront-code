import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolveKnownModulePath, resolveProjectImportAlias } from "./project-imports.ts";

describe("resolveProjectImportAlias", () => {
  it("lists the aliases once for many package imports", () => {
    class CountedAliases extends Map<string, string> {
      listings = 0;
      override [Symbol.iterator]() {
        this.listings++;
        return super[Symbol.iterator]();
      }
    }
    const aliases = new CountedAliases([["alias", "https://esm.sh/a"]]);
    for (let index = 0; index < 100; index++) {
      assertEquals(
        resolveProjectImportAlias(`https://esm.sh/p${index}`, aliases, new Set()),
        { matched: false, path: null },
      );
    }
    assertEquals(aliases.listings, 1);
  });
});

describe("source-qualified release imports", () => {
  it("resolves the named source before a sibling", () => {
    const paths = new Set(["lib/counter.ts", "lib/counter.tsx"]);
    assertEquals(resolveKnownModulePath("/_vf_modules/lib/counter.ts.js", paths), "lib/counter.ts");
    assertEquals(resolveKnownModulePath("lib/counter.tsx.js", paths), "lib/counter.tsx");
  });

  it("rejects a missing named source even when a sibling exists", () => {
    assertEquals(resolveKnownModulePath("lib/counter.ts.js", new Set(["lib/counter.tsx"])), null);
  });
});
