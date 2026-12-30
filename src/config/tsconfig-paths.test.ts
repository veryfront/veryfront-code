import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolveTsconfigPath } from "./tsconfig-paths.ts";

describe("resolveTsconfigPath", () => {
  it("preserves literal dollar sequences in wildcard matches", () => {
    assertEquals(
      resolveTsconfigPath({ "@/*": "./src/*.ts" }, "@/$$/$&"),
      "./src/$$/$&.ts",
    );
  });
});
