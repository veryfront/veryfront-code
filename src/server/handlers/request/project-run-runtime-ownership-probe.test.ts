import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  classifyRuntimeOwnershipProbeApiResponse,
  isRuntimeOwnershipProbeApiAuthorityError,
} from "./project-run-runtime-ownership-probe.ts";

describe("runtime ownership API response", () => {
  const problem = {
    status: 403,
    slug: "authorization-denied",
    detail: "Run no longer permits canonical indexing",
  };

  it("recognizes an exact rejection only on the matching operation", async () => {
    const failure = new Error("rejected");
    const result = await classifyRuntimeOwnershipProbeApiResponse(
      Response.json(problem, { status: 403 }),
      failure,
      "canonical-index",
    );
    assertStrictEquals(result, failure);
    assertEquals(isRuntimeOwnershipProbeApiAuthorityError(result, "canonical-index"), true);
    assertEquals(isRuntimeOwnershipProbeApiAuthorityError(result, "canonical-source"), false);
  });

  it("leaves mismatched status, operation and oversized responses unclassified", async () => {
    for (
      const body of [
        JSON.stringify({ ...problem, status: 409 }),
        JSON.stringify({ ...problem, detail: "Run no longer permits canonical source writes" }),
        JSON.stringify(problem).padEnd(16385),
      ]
    ) {
      const response = new Response(body, { status: 403 });
      const error = await classifyRuntimeOwnershipProbeApiResponse(
        response,
        new Error("failed"),
        "canonical-index",
      );
      assertEquals(isRuntimeOwnershipProbeApiAuthorityError(error, "canonical-index"), false);
      assertEquals(response.body?.locked, false);
    }
  });
});
