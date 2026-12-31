import {
  assertEquals,
  assertExists,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createDashboardShellHtml } from "../dashboard/html-shell.ts";
import { serveDevUiBundle } from "./dev-ui-bundle-response.ts";

describe("dev UI assets", () => {
  const path = "/_dev/ui/index.js";
  const url = "http://localhost" + path;

  it("rejects malformed CSRF values before embedding dashboard metadata", () => {
    assertThrows(() => createDashboardShellHtml('" onclick="x'), TypeError, "CSRF");
    const value = "a".repeat(42) + "A";
    assertStringIncludes(createDashboardShellHtml(value), 'content="' + value + '"');
  });

  it("keeps HEAD status and headers consistent with GET even for an unavailable bundle", () => {
    for (const bundle of ["export {};", undefined]) {
      const get = serveDevUiBundle(new Request(url), path, bundle);
      const head = serveDevUiBundle(new Request(url, { method: "HEAD" }), path, bundle);
      assertExists(get);
      assertExists(head);
      assertEquals(get.status, bundle === undefined ? 503 : 200);
      assertEquals(head.status, get.status);
      assertEquals([...head.headers], [...get.headers]);
      assertEquals(head.headers.get("x-content-type-options"), "nosniff");
      assertEquals(head.headers.get("cache-control"), "no-store");
      assertEquals(head.body, null);
    }
  });

  it("rejects writes only on the exact asset path", () => {
    const post = serveDevUiBundle(new Request(url, { method: "POST" }), path, "");
    assertEquals(post?.status, 405);
    assertEquals(post?.headers.get("allow"), "GET, HEAD");
    assertEquals(serveDevUiBundle(new Request(url + ".map"), path, ""), null);
  });
});
