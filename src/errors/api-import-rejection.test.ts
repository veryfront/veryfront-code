import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  createApiImportRejection,
  isApiImportRejection,
  wrapApiBuildError,
} from "./api-import-rejection.ts";

it("preserves legacy API responses and only propagates explicit import refusals", () => {
  const refusal = createApiImportRejection("Use a Map");
  assertEquals(refusal.name, "VeryfrontError[api]");
  assertEquals(refusal.message, "Use a Map");
  assertEquals(isApiImportRejection(refusal), true);
  const wrapped = wrapApiBuildError("Failed to prepare: Use a Map", refusal);
  assertEquals(wrapped.name, "VeryfrontError[api]");
  assertEquals(wrapped.message, "Failed to prepare: Use a Map");
  assertEquals(isApiImportRejection(wrapped), true);
  for (
    const fault of [new Error("Use a Map"), null, { name: refusal.name, message: refusal.message }]
  ) {
    assertEquals(isApiImportRejection(fault), false);
    assertEquals(isApiImportRejection(wrapApiBuildError("Failed to prepare", fault)), false);
  }
});
