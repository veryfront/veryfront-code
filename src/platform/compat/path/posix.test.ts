import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { posix } from "./posix.ts";

describe("POSIX fallback paths", () => {
  it("normalizes traversal while preserving relative parents and trailing separators", () => {
    for (
      const [input, expected] of [
        ["", "."],
        ["a//b/../", "a/"],
        ["../../a", "../../a"],
        ["/../../a", "/a"],
        ["///", "/"],
        [".hidden/../a", "a"],
      ]
    ) {
      assertEquals(posix.normalize(input!), expected);
    }
    assertEquals(posix.join("/a", "", "b", "..", "c"), "/a/c");
    assertEquals(posix.join(), ".");
  });
  it("resolves from the rightmost root and computes path segments, not string prefixes", () => {
    assertEquals(posix.resolve("/ignored", "/root", "a", "..", "b"), "/root/b");
    assertEquals(posix.relative("/a/b", "/a/b"), "");
    assertEquals(posix.relative("/a/b", "/a/bc"), "../bc");
    assertEquals(posix.relative("/a/b", "/a/c/d"), "../c/d");
    assertEquals(posix.relative("/", "/a"), "a");
    assertEquals(posix.relative("/a", "/"), "..");
  });
  it("extracts components including hidden files and suffixes", () => {
    assertEquals(posix.dirname("/a/b/"), "/a");
    assertEquals(posix.dirname("file"), ".");
    assertEquals(posix.basename("/a/file.test.ts/", ".ts"), "file.test");
    assertEquals(posix.basename("file.ts", "file.ts"), "");
    for (
      const [input, expected] of [[".env", ""], ["..", ""], ["file.", "."], ["file.test.ts", ".ts"]]
    ) {
      assertEquals(posix.extname(input!), expected);
    }
    assertEquals(posix.isAbsolute("/a"), true);
    assertEquals(posix.isAbsolute("C:\\a"), false);
  });
  it("rejects non-string path arguments", () => {
    for (const value of [null, 1, {}, undefined]) {
      const path = value as unknown as string;
      for (
        const operation of [
          posix.normalize,
          posix.dirname,
          posix.basename,
          posix.extname,
          posix.isAbsolute,
        ]
      ) {
        assertThrows(() => operation(path), TypeError);
      }
      assertThrows(() => posix.join("a", path), TypeError);
      assertThrows(() => posix.resolve("/a", path), TypeError);
    }
  });
});
