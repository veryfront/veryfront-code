import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  snapshotDataContext,
  snapshotPagesContext,
  snapshotPreparedWorkerModule,
  snapshotSerializedRequest,
} from "./worker-request-fields.ts";

describe("worker request field snapshots", () => {
  it("copies request headers and bytes", () => {
    const request = {
      url: "https://example.test/",
      method: "POST",
      headers: [["content-type", "text/plain"]],
      body: new Uint8Array([1, 2, 3]),
    };
    const snapshot = snapshotSerializedRequest(request);
    request.headers[0]![1] = "changed";
    request.body[0] = 4;
    assertEquals(snapshot.headers, [["content-type", "text/plain"]]);
    assertEquals(snapshot.body, new Uint8Array([1, 2, 3]));
  });

  it("copies Pages and data context fields", () => {
    const request = { url: "https://example.test/", method: "GET", headers: [], body: null };
    const params = { slug: "original" };
    const cookies = { theme: "dark" };
    const pages = snapshotPagesContext({ ...request, params, cookies });
    const data = snapshotDataContext({ request, params, query: "", url: request.url });
    params.slug = "changed";
    cookies.theme = "light";
    assertEquals(pages.params, { slug: "original" });
    assertEquals(pages.cookies, { theme: "dark" });
    assertEquals(data.params, { slug: "original" });
    assertEquals(data.applicationIdentity, null);
  });

  it("copies prepared module fields", () => {
    const module = { source: "export const value = 1;", sha256: "a".repeat(64) };
    const moduleSnapshot = snapshotPreparedWorkerModule(module);
    module.source = "export const value = 2;";
    assertEquals(moduleSnapshot, { source: "export const value = 1;", sha256: "a".repeat(64) });
    assertThrows(() => snapshotPreparedWorkerModule({ source: "", sha256: "invalid" }), TypeError);
  });
});
