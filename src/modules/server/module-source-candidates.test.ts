import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { listModuleSourceCandidates } from "./module-source-candidates.ts";

it("limits native MJS directory lookup to MJS sources", () => {
  const candidates = listModuleSourceCandidates("lib/a", "lib/a.mjs");
  assertEquals(candidates.groups[0], ["lib/a.mjs"]);
  assertEquals(candidates.groups.some((group) => group.includes("lib/a/index.mjs")), true);
  assertEquals(candidates.groups.flat().every((path) => path.endsWith(".mjs")), true);
});

it("does not give exact client references directory or sibling fallbacks", () => {
  for (const ext of ["ts", "tsx", "js", "jsx", "mjs"]) {
    const candidates = listModuleSourceCandidates(`lib/a.${ext}`, `lib/a.${ext}.js`);
    assertEquals(candidates.exactPath, `lib/a.${ext}`);
    assertEquals(candidates.groups, []);
  }
});
