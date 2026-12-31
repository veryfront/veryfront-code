import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { setRendererInitializer } from "#veryfront/server/shared/renderer/adapter.ts";
import { ResponseBuilder } from "#veryfront/security";
import { createCtx } from "../internal-agent-run.test-helpers.ts";
import { handleVirtualModule } from "./virtual-module-handler.ts";

describe("virtual module failure", () => {
  it("keeps renderer failures out of the public response", async () => {
    const fail = (): never => {
      throw new Error("private renderer failure");
    };
    setRendererInitializer({
      isInitialized: () => true,
      get: fail,
      initialize: fail,
      destroy: () => Promise.resolve(),
    });
    try {
      const { response } = await handleVirtualModule(
        new Request("https://example.com/virtual/example"),
        createCtx(),
        () => new ResponseBuilder(),
        (response) => ({ response, continue: false }),
        () => "renderer unavailable",
      );
      assertExists(response);
      assertEquals(response.status, 500);
      const body = await response.text();
      assertStringIncludes(body, "Failed to load virtual module");
      assertEquals(body.includes("private renderer failure"), false);
    } finally {
      setRendererInitializer();
    }
  });
});
