import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createCtx } from "../../request/internal-agent-run.test-helpers.ts";
import { handleProjectsAPI } from "./api.ts";

describe("projects configuration", () => {
  const url = "http://localhost/_projects/api/config";

  it("reports credential presence and uses the request host without trusting forwarding headers", async () => {
    const response = handleProjectsAPI(
      new Request(url, {
        headers: { host: "example.com:8080", "x-forwarded-host": "other.example.com" },
      }),
      { ...createCtx(), proxyToken: "fixture" },
    );
    assertExists(response);
    assertEquals(response.headers.get("cache-control"), "no-cache");
    assertEquals(await response.json(), { domain: "example.com", port: "8080", hasToken: true });
  });

  it("leaves writes and other paths to the router", () => {
    assertEquals(handleProjectsAPI(new Request(url, { method: "POST" }), createCtx()), null);
    assertEquals(handleProjectsAPI(new Request(url + "/extra"), createCtx()), null);
  });
});
