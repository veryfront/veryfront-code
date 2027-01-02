import { assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { checkoutFolder, planChanges, selectFiles } from "./sync.ts";

describe("sandbox checkout", () => {
  it("uses a stable folder per root without exposing the local path", () => {
    const folder = checkoutFolder("/one/repo");
    assertEquals(checkoutFolder("/one/repo"), folder);
    assertNotEquals(checkoutFolder("/two/repo"), folder);
    assertEquals(folder.includes("/one"), false);
  });

  it("keeps literal Git paths, excludes ignored tracked files and skips nested repos", () => {
    const listed = "new file\0line\nbreak\0.env\0sub/\0tracked\0tracked\0";
    assertEquals(selectFiles(listed, ".env\0"), ["new file", "line\nbreak", "tracked"]);
  });

  it("sends no files on an unchanged run and selects just changes and deletions", () => {
    const before = new Map([["keep", "a"], ["edit", "b"], ["gone", "c"]]);
    assertEquals(planChanges(before, before), { changed: [], removed: [] });
    const after = new Map([["keep", "a"], ["edit", "d"], ["new", "e"]]);
    assertEquals(planChanges(before, after), { changed: ["edit", "new"], removed: ["gone"] });
  });
});
