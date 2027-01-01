import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  resolveKnownModulePath,
  resolveKnownModulePathWithExtensions,
  resolveKnownServerModulePath,
  resolveProjectImportAlias,
} from "./project-imports.ts";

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
  it("resolves extensionless mjs browser imports before mdx", () => {
    assertEquals(
      resolveKnownModulePath(
        "components/counter",
        new Set(["components/counter.mjs", "components/counter.mdx"]),
      ),
      "components/counter.mjs",
    );
    assertEquals(
      resolveKnownModulePath("components/counter", new Set(["components/counter/index.mjs"])),
      "components/counter/index.mjs",
    );
  });

  it("resolves the named source before a sibling", () => {
    const paths = new Set(["lib/counter.ts", "lib/counter.tsx"]);
    assertEquals(resolveKnownModulePath("/_vf_modules/lib/counter.ts.js", paths), "lib/counter.ts");
    assertEquals(
      resolveKnownModulePath("/_vf_modules/lib/counter.tsx.js", paths),
      "lib/counter.tsx",
    );
  });

  it("falls back to the next source in lookup order when the named one is missing", () => {
    const paths = new Set(["lib/counter.tsx"]);
    for (const ending of ["ts", "jsx", "js"]) {
      assertEquals(
        resolveKnownModulePath(`/_vf_modules/lib/counter.${ending}.js`, paths),
        "lib/counter.tsx",
      );
    }
    assertEquals(
      resolveKnownModulePath("/_vf_modules/lib/counter.mjs.js", paths),
      null,
      "a native .mjs import names only .mjs files",
    );
  });

  it("falls back from a Markdown module address like the module server", () => {
    assertEquals(
      resolveKnownModulePath(
        "/_vf_modules/components/Note.md.js",
        new Set(["components/Note.tsx"]),
      ),
      "components/Note.tsx",
    );
    assertEquals(
      resolveKnownModulePath(
        "/_vf_modules/components/Note.md.js",
        new Set(["components/Note.md", "components/Note.tsx"]),
      ),
      "components/Note.md",
    );
  });

  it("does not let an extensionless file shadow a module", () => {
    assertEquals(
      resolveKnownModulePath(
        "/_vf_modules/lib/widget.js",
        new Set(["lib/widget", "lib/widget.tsx"]),
      ),
      "lib/widget.tsx",
    );
  });

  it("never resolves a script address to a stylesheet", () => {
    const known = new Set(["components/Button.css", "lib/Card.css"]);
    for (
      const address of [
        "components/Button.js",
        "Card.js",
        "components/Button.tsx.js",
        "components/Button.tsx",
        "components/Button.mdx",
        "lib/Card.json",
      ]
    ) {
      assertEquals(
        resolveKnownModulePathWithExtensions(`/_vf_modules/${address}`, known, [".css"]),
        null,
      );
    }
  });

  it("never resolves a JSON module address to a script", () => {
    assertEquals(
      resolveKnownModulePath("/_vf_modules/lib/data.json.js", new Set(["lib/data.tsx"])),
      null,
    );
    assertEquals(
      resolveKnownServerModulePath(
        "/_vf_modules/lib/data.json.js",
        new Set(["lib/data.json", "lib/data.tsx"]),
      ),
      "lib/data.json",
    );
  });

  it("uses the exact qualified source under src only after the root and index miss", () => {
    const address = "/_vf_modules/components/X.tsx.js";
    const files = new Set(["src/components/X.ts"]);
    assertEquals(resolveKnownModulePath(address, files), null);
    files.add("src/components/X.tsx");
    assertEquals(resolveKnownModulePath(address, files), "src/components/X.tsx");
    files.add("components/X/index.tsx");
    assertEquals(resolveKnownModulePath(address, files), "components/X/index.tsx");
    files.add("components/X.tsx");
    assertEquals(resolveKnownModulePath(address, files), "components/X.tsx");
  });

  it("finds only the named file or its folder's index file", () => {
    const resolve = (files: string[]) =>
      resolveKnownModulePath("/_vf_modules/components/X.js", new Set(files));
    assertEquals(resolve(["X.tsx", "components/X/index.tsx"]), "components/X/index.tsx");
    assertEquals(
      resolve(["components/X.tsx", "components/X/index.tsx"]),
      "components/X.tsx",
    );
    assertEquals(resolve(["X.tsx"]), null);
    assertEquals(resolve(["src/components/X.tsx"]), null);
  });

  it("resolves an import without ending in lookup order when files share a name", () => {
    for (const sibling of [".md", ".mdx", ".ts", ".js"]) {
      assertEquals(
        resolveKnownModulePath(
          "/_vf_modules/components/Button.js",
          new Set(["components/Button.tsx", `components/Button${sibling}`]),
        ),
        "components/Button.tsx",
      );
    }
  });
});

describe("authored release filenames", () => {
  for (const resolve of [resolveKnownModulePath, resolveKnownServerModulePath]) {
    for (const ending of ["ts", "tsx", "js", "jsx", "mjs", "mdx"]) {
      const authored = `lib/helper.${ending}.js`;
      const sibling = `lib/helper.${ending}`;
      for (const paths of [new Set([authored]), new Set([authored, sibling])]) {
        it(`preserves ${authored} with ${paths.size} source candidates via ${resolve.name}`, () => {
          assertEquals(resolve(authored, paths), authored);
          assertEquals(resolve(`/lib/./helper.${ending}.js?version=1`, paths), authored);
          assertEquals(
            resolveProjectImportAlias(
              "helper",
              new Map([["helper", `@/${authored}`]]),
              paths,
              resolve,
            ),
            { matched: true, path: authored },
          );
          assertEquals(resolve(`/_vf_modules/${authored}.js`, paths), authored);
          assertEquals(resolve(`_vf_modules/${authored}.js`, paths), authored);
          assertEquals(
            resolveProjectImportAlias(
              "helper",
              new Map([["helper", `/_vf_modules/${authored}.js`]]),
              paths,
              resolve,
            ),
            { matched: true, path: authored },
          );
        });
      }
      it(`rejects a missing transport target instead of ${authored} via ${resolve.name}`, () => {
        assertEquals(resolve(`/_vf_modules/${authored}`, new Set([authored])), null);
      });
    }
  }
});
