import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { listModuleSourceCandidates } from "./module-source-candidates.ts";

it("limits native MJS directory lookup to MJS sources", () => {
  const candidates = listModuleSourceCandidates("lib/a", "lib/a.mjs");
  assertEquals(candidates.groups[0], ["lib/a.mjs"]);
  assertEquals(candidates.groups.some((group) => group.includes("lib/a/index.mjs")), true);
  assertEquals(candidates.groups.flat().every((path) => path.endsWith(".mjs")), true);
});

it("tries the exact file first, then the lookup order", () => {
  for (const ext of ["ts", "tsx", "js", "jsx"]) {
    const candidates = listModuleSourceCandidates(`lib/a.${ext}`, `lib/a.${ext}.js`);
    assertEquals(candidates.exactPath, `lib/a.${ext}`);
    assertEquals(candidates.groups[0]?.filter((path) => !path.endsWith(".src")), [
      "lib/a.tsx",
      "lib/a.ts",
      "lib/a.jsx",
      "lib/a.js",
      "lib/a.mjs",
      "lib/a.mdx",
      "lib/a.md",
    ]);
  }
  const mjs = listModuleSourceCandidates("lib/a.mjs", "lib/a.mjs.js");
  assertEquals(mjs.exactPath, "lib/a.mjs");
  assertEquals(mjs.groups.flat().every((path) => path.endsWith(".mjs")), true);
});

it("never falls back from a JSON address to a script", () => {
  for (const requested of ["lib/a.json", "lib/a.json.js"]) {
    const candidates = listModuleSourceCandidates("lib/a.json", requested);
    assertEquals(candidates.exactPath, "lib/a.json");
    assertEquals(candidates.groups, []);
  }
});
