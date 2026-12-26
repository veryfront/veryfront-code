import { assertEquals, assertStringIncludes } from "#std/assert";
import { describe, it } from "#std/testing/bdd";
import { nameStatuses, stableNamesNote } from "./entry-statuses.ts";

describe("name statuses in the API reference", () => {
  it("reads both ways the policy limits a stable entry point", () => {
    const { stableNames, betaNames } = nameStatuses({
      entries: {
        "./listed": { status: "stable", stableExports: ["kept"] },
        "./marked": { status: "stable", unstableExports: ["early"] },
        "./plain": { status: "stable" },
      },
    });
    assertEquals([...stableNames], [["./listed", ["kept"]]]);
    assertEquals([...betaNames], [["./marked", new Set(["early"])]]);
  });

  it("names the stable exports and says the others can change", () => {
    const note = stableNamesNote(["kept", "alsoKept"], ["kept", "alsoKept", "other"]) ?? "";
    assertStringIncludes(note, "`kept`, `alsoKept`");
    assertStringIncludes(note, "can change or move in a minor release");
  });

  it("needs no note when every export is stable", () => {
    assertEquals(stableNamesNote(["kept", "alsoKept"], ["kept"]), undefined);
  });
});
