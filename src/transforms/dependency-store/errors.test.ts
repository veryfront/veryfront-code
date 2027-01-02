import { assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DOCUMENTED_ERRORS } from "#veryfront/errors/documented-errors.ts";
import {
  DEPENDENCY_INTEGRITY_ERROR,
  DEPENDENCY_UNAVAILABLE_ERROR,
  OBJECT_STORE_CONFIGURATION_ERROR,
} from "./index.ts";

/** The error reference page is generated from these definitions, and every reported error links to it. */
describe("dependency store errors", () => {
  for (
    const [slug, definition] of [
      ["dependency-integrity-mismatch", DEPENDENCY_INTEGRITY_ERROR],
      ["dependency-unavailable", DEPENDENCY_UNAVAILABLE_ERROR],
      ["dependency-store-misconfigured", OBJECT_STORE_CONFIGURATION_ERROR],
    ] as const
  ) {
    it(`documents ${slug}`, () => {
      assertStrictEquals(DOCUMENTED_ERRORS[slug], definition);
    });
  }
});
