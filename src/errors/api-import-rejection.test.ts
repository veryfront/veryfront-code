import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createApiImportRejection,
  isApiImportRejection,
  markApiImportRejection,
  wrapApiBuildError,
} from "./api-import-rejection.ts";

describe("api import rejection", () => {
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
      const fault of [
        new Error("Use a Map"),
        null,
        { name: refusal.name, message: refusal.message },
      ]
    ) {
      assertEquals(isApiImportRejection(fault), false);
      assertEquals(isApiImportRejection(wrapApiBuildError("Failed to prepare", fault)), false);
    }
  });

  it("keeps a separate fault reportable if it inherits a refusal marker", () => {
    const fault = new Error("storage failed");
    Object.setPrototypeOf(fault, markApiImportRejection(new Error("blocked")));
    assertEquals(isApiImportRejection(wrapApiBuildError("Failed to prepare", fault)), false);
  });

  it("wraps a server fault without calling a marker getter", () => {
    const fault = new Error("storage failed");
    Object.defineProperty(fault, Symbol.for("veryfront.errors.apiImportRejection"), {
      get() {
        throw new Error("unexpected marker read");
      },
    });
    const wrapped = wrapApiBuildError("Failed to prepare: storage failed", fault);
    assertEquals(wrapped.message, "Failed to prepare: storage failed");
    assertEquals(isApiImportRejection(wrapped), false);
  });

  it("classifies only the marked instance of a class it has to share", () => {
    // The remote-host allow-list check has to keep throwing the class its
    // callers and the egress guard branch on, so its refusal is branded rather
    // than subclassed. An unmarked error of that same class is a server fault
    // and must stay reportable.
    class SharedWithTheEgressGuard extends Error {}
    const refusal = markApiImportRejection(new SharedWithTheEgressGuard("blocked by allow-list"));
    assertEquals(isApiImportRejection(refusal), true);
    assertEquals(refusal instanceof SharedWithTheEgressGuard, true);
    assertEquals(refusal.message, "blocked by allow-list");
    assertEquals(
      isApiImportRejection(new SharedWithTheEgressGuard("blocked by allow-list")),
      false,
    );
    // The brand must not leak into a serialized error payload.
    assertEquals(Object.keys(refusal).length, 0);
    assertEquals(isApiImportRejection(wrapApiBuildError("Failed to prepare", refusal)), true);
  });
});
