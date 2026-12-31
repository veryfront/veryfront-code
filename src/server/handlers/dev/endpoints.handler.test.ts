import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "../types.ts";
import { createCtx } from "../request/internal-agent-run.test-helpers.ts";
import { DevEndpointsHandler } from "./endpoints.handler.ts";

describe("development scripts", () => {
  it("keeps local and preview scripts distinct and out of hosted pages without preview", async () => {
    const handler = new DevEndpointsHandler();
    for (
      const [path, prefix] of [
        ["hmr.js", "[HMR]"],
        ["preview-hmr.js", "[Preview HMR]"],
        ["error-overlay.js", "Veryfront Error Overlay"],
      ] as const
    ) {
      const req = new Request("http://localhost/_veryfront/" + path);
      assertEquals((await handler.handle(req, createCtx())).continue, true);
      const contexts: HandlerContext[] = [
        { ...createCtx(), isLocalProject: true },
        {
          ...createCtx(),
          requestContext: { token: "", slug: "demo-project", branch: "main", mode: "preview" },
        },
      ];
      for (const ctx of contexts) {
        const { response } = await handler.handle(req, ctx);
        assertExists(response);
        assertEquals(response.status, 200);
        assertStringIncludes(response.headers.get("cache-control") ?? "", "no-cache");
        assertStringIncludes(await response.text(), prefix);
      }
    }
  });
});
