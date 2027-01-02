import { assertEquals } from "#std/assert";
import { describe, it } from "#std/testing/bdd";
import { documentedExports } from "./entry-statuses.ts";

describe("entry statuses in the API reference", () => {
  it("documents all stable and beta entry points, leaving internal paths out", () => {
    assertEquals(
      documentedExports(
        {
          "./stable": "stable.ts",
          "./beta": "beta.ts",
          "./internal/example": "internal.ts",
        },
        new Map([
          ["./stable", "stable"],
          ["./beta", "beta"],
          ["./internal/example", "internal"],
        ]),
      ),
      { "./stable": "stable.ts", "./beta": "beta.ts" },
    );
  });
});
