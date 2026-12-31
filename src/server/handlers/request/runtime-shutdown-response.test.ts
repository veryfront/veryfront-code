import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { ResponseBuilder } from "#veryfront/security";
import { buildRuntimeShuttingDownResponse } from "./runtime-shutdown-response.ts";

describe("runtime shutdown", () => {
  it("closes keep-alive and returns a retryable failure on both response paths", async () => {
    for (const builder of [undefined, new ResponseBuilder()]) {
      const response = buildRuntimeShuttingDownResponse(builder);
      assertEquals(response.status, 503);
      assertEquals(response.headers.get("connection"), "close");
      assertEquals(response.headers.has("x-veryfront-runtime-owner-invoke-url"), false);
      assertEquals((await response.json()).code, "RUNTIME_SHUTTING_DOWN");
    }
  });
});
