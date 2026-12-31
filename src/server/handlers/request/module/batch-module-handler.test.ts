import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { handleBatchModuleEndpoint } from "./batch-module-handler.ts";

describe("removed batch module endpoint", () => {
  it("returns a non-cacheable tombstone for reads and a method error for writes", async () => {
    for (const method of ["GET", "HEAD", "POST"]) {
      const { response } = await handleBatchModuleEndpoint(
        new Request("https://example.com", { method }),
        (response) => ({ response, continue: false }),
      );
      assertExists(response);
      assertEquals(response.status, method === "POST" ? 405 : 410);
      assertEquals(response.headers.get("cache-control"), "no-store");
      if (method === "POST") assertEquals(response.headers.get("allow"), "GET, HEAD");
      if (method === "HEAD") assertEquals(response.body, null);
      if (method === "GET") assertStringIncludes(await response.text(), "removed");
    }
  });
});
