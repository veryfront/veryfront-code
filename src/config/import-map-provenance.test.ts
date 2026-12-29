import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { authoredImports, recordDefaultImports } from "./import-map-provenance.ts";

describe("configuration import map provenance", () => {
  it("leaves untracked maps explicit", () => {
    assertEquals(authoredImports({ react: "custom" }), { react: "custom" });
  });
  it("retains explicit overrides equal to defaults and later edits", () => {
    const defaults = { react: "default", "react/": "default/", other: "default-other" };
    const imports = { ...defaults };
    recordDefaultImports(imports, defaults, { react: "default" });
    assertEquals(authoredImports(imports), { react: "default" });
    imports.other = "custom";
    assertEquals(authoredImports(imports), { react: "default", other: "custom" });
  });
  it("preserves provenance when merging a previously merged map", () => {
    const defaults = { react: "default" };
    const previous = { ...defaults };
    recordDefaultImports(previous, defaults);
    const imports = { ...previous };
    recordDefaultImports(imports, defaults, previous);
    assertEquals(authoredImports(imports), {});
  });
});
