import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { wrapDataResponseMetadataError } from "#veryfront/data/response-metadata.ts";
import { SSRTimeoutError } from "#veryfront/react/compat/ssr-adapter/timeout.ts";
import { isCapacityError } from "./capacity-error.ts";
import { errorBoundaryRendered } from "./ssr-outcome.ts";

describe("rendering/capacity-error", () => {
  const late = new SSRTimeoutError("late");
  const broken = new Error("broken");
  const headers = { headers: { "x-a": "b" } };
  const cases: Array<[string, unknown, boolean]> = [
    ["a deadline", late, true],
    ["a deadline behind an error page", errorBoundaryRendered("", "", late), true],
    [
      "a deadline behind an error page and headers",
      wrapDataResponseMetadataError(errorBoundaryRendered("", "", late), headers),
      true,
    ],
    ["a page error", broken, false],
    ["a page error behind an error page", errorBoundaryRendered("", "", broken), false],
    ["a thrown value", "late", false],
  ];
  for (const [name, error, expected] of cases) {
    it(`${expected ? "matches" : "doesn't match"} ${name}`, () => {
      assertEquals(isCapacityError(error), expected);
    });
  }
});
