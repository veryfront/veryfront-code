import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { validateTempDirectoryPrefix } from "./temp-directory-prefix.ts";

describe("temporary directory prefixes", () => {
  it("preserves filename fragments including empty and Unicode prefixes", () => {
    for (const prefix of ["", "veryfront-", "日本語-", "..", "a b"]) {
      assertEquals(validateTempDirectoryPrefix(prefix), prefix);
    }
  });
  it("rejects paths, null bytes and non-string values", () => {
    for (const prefix of ["../escape", "a/b", "a\\b", "a\0b", null, undefined, 1, {}]) {
      assertThrows(() => validateTempDirectoryPrefix(prefix), TypeError);
    }
  });
});
