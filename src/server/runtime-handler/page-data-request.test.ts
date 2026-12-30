import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { buildPageAddressEndpoint } from "#veryfront/routing/page-data-address.ts";
import { keepOutOfCaches, readPageDataRequest } from "./page-data-request.ts";

const HOST = "https://example.com";
const ROUTER = { "x-vf-page-data": "page-address" };

describe("page data at the page's own address", () => {
  it("is read back as the page that the browser asked for", () => {
    const pages: [string, string][] = [
      ["/", "/_veryfront/page-data/.json"],
      ["/guide/", "/_veryfront/page-data/guide/.json"],
      ["/guide??a=1", "/_veryfront/page-data/guide.json??a=1"],
      ["/a%2Fb/c?q=%20+&q=2&empty", "/_veryfront/page-data/a%2Fb/c.json?q=%20+&q=2&empty"],
    ];
    for (const [page, data] of pages) {
      const address = buildPageAddressEndpoint(page, HOST);
      const headers = { ...ROUTER, cookie: "a=1", "x-vf-document-state": "{}" };
      const request = readPageDataRequest(new Request(address, { headers }));
      assertEquals([request.url, ...request.headers], [
        `${HOST}${data}`,
        ["cookie", "a=1"],
        ["x-veryfront-document-state", "{}"],
        ["x-veryfront-page-data", "page-address"],
      ]);
      assertEquals(readPageDataRequest(new Request(address)).url, `${HOST}${page}`);
    }
  });

  it("leaves other requests alone", () => {
    const requests = [
      new Request(`${HOST}/guide?a=1`, { headers: ROUTER }),
      new Request(`${HOST}/guide?a__vf_page_data=1`, { headers: ROUTER }),
      new Request(`${HOST}/guide?__vf_page_data=10`, { headers: ROUTER }),
      new Request(`${HOST}/guide?__vf_page_data=1`, { method: "POST", headers: ROUTER }),
    ];
    for (const request of requests) assertStrictEquals(readPageDataRequest(request), request);
  });

  it("can't be claimed for another address", () => {
    const address = `${HOST}/_veryfront/page-data/guide.json?a=1`;
    const request = readPageDataRequest(
      new Request(address, { headers: { "x-veryfront-page-data": "page-address" } }),
    );
    assertEquals([request.url, request.headers.get("x-veryfront-page-data")], [address, null]);
  });

  it("is never stored", async () => {
    const headers = new Headers({
      "cache-control": "public, max-age=60",
      "cdn-cache-control": "max-age=60",
      "content-type": "application/json",
      "example-cdn-cache-control": "max-age=60",
      "surrogate-control": "max-age=60",
      etag: '"a"',
      expires: "Thu, 01 Jan 2099 00:00:00 GMT",
      "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT",
    });
    headers.append("set-cookie", "a=1");
    headers.append("set-cookie", "b=2");
    const response = keepOutOfCaches(new Response("data", { status: 201, headers }));
    assertEquals([response.status, await response.text()], [201, "data"]);
    const names = [...new Set(response.headers.keys())];
    assertEquals(names, ["cache-control", "content-type", "set-cookie"]);
    assertEquals(response.headers.get("cache-control"), "private, no-store");
    assertEquals(response.headers.get("content-type"), "application/json");
    assertEquals(response.headers.getSetCookie(), ["a=1", "b=2"]);
  });
});
