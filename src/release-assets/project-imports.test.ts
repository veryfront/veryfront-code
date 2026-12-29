import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolveProjectImportAlias } from "./project-imports.ts";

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
