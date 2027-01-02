import { assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { ERROR_REGISTRY } from "#veryfront/errors/error-registry.ts";
import {
  DEPENDENCY_INTEGRITY_ERROR,
  DEPENDENCY_UNAVAILABLE_ERROR,
  OBJECT_STORE_CONFIGURATION_ERROR,
} from "./index.ts";

/** The error reference page is generated from the registry, and every reported error links to it. */
describe("dependency store errors", () => {
  for (
    const [slug, definition] of [
      ["dependency-integrity-mismatch", DEPENDENCY_INTEGRITY_ERROR],
      ["dependency-unavailable", DEPENDENCY_UNAVAILABLE_ERROR],
      ["dependency-store-misconfigured", OBJECT_STORE_CONFIGURATION_ERROR],
    ] as const
  ) {
    it(`registers ${slug}`, () => {
      assertStrictEquals((ERROR_REGISTRY as Record<string, unknown>)[slug], definition);
    });
  }
});
