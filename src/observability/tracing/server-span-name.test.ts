import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { serverSpanName } from "./server-span-name.ts";

describe("serverSpanName", () => {
  it("replaces identifiers with a placeholder", () => {
    for (
      const [path, route] of [
        ["/orders/1a1c8daa-09a0-4d09-a561-dcc9660c9cbf/items", "/orders/:id/items"],
        ["/orders/1234567", "/orders/:id"],
        ["/commits/0a53b1c7d9e8f6a4b2c0d1e2f3a4b5c6d7e8f9a0", "/commits/:id"],
        ["/threads/run_01hzy3k9qv7x2m4n", "/threads/:id"],
        ["/api/control-plane/runs/run_2/execute", "/api/control-plane/runs/:runId/execute"],
      ] as const
    ) {
      assertEquals(serverSpanName("GET", path), `GET ${route}`);
    }
  });

  it("gives every framework asset of a tree one name", () => {
    assertEquals(
      serverSpanName("GET", "/_vf_modules/_pins/on%3A54uvgwr2ih7p/chat/index.js"),
      "GET /_vf_modules/*",
    );
    assertEquals(serverSpanName("GET", "/_veryfront/chunks/a1.js"), "GET /_veryfront/*");
  });

  it("groups generated stylesheets by tree", () => {
    assertEquals(serverSpanName("GET", "/_vf/css/3f9a1c2b7d4e.css"), "GET /_vf/css/*");
  });

  it("groups generated assets by tree", () => {
    assertEquals(serverSpanName("GET", "/_vf/assets/chunk-AB12CD34.js"), "GET /_vf/assets/*");
  });

  it("preserves other framework routes", () => {
    for (
      const path of [
        "/_vf/api",
        "/_vf/page-data",
        "/_vf/csp-report",
        "/_vf/react",
        "/_vf/assets-v2/file.js",
      ]
    ) {
      assertEquals(serverSpanName("GET", path), `GET ${path}`);
    }
  });

  it("keeps the path of a page readable", () => {
    for (
      const path of [
        "/",
        "/blog/2026/12/nodejs-docker-best-practices",
        "/docs/v2",
        "/internationalization",
      ]
    ) {
      assertEquals(serverSpanName("GET", path), `GET ${path}`);
    }
  });
});
