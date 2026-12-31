import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getIndexHomeUrl, getPageDataUrl, getRequestedPageUrl } from "./requested-page.ts";

describe("page transport addresses", () => {
  const origin = "https://example.com";

  it("distinguishes the data home alias from a page named index", () => {
    const index = origin + "/index?lang=en";
    assertEquals(getRequestedPageUrl(origin + "/_veryfront/data/index.json"), origin + "/");
    assertEquals(getRequestedPageUrl(getPageDataUrl(index)), index);
    assertEquals(getIndexHomeUrl(getPageDataUrl(index)), origin + "/?lang=en");
  });

  it("honors the page query only for streams and rejects private or ambiguous names", () => {
    const rsc = origin + "/_veryfront/rsc/";
    assertEquals(getRequestedPageUrl(rsc + "stream/a?page=/docs"), origin + "/docs?page=/docs");
    assertEquals(getRequestedPageUrl(rsc + "page/a?page=/docs"), origin + "/a?page=/docs");
    for (const page of ["_internal", "a//b", "a/../b", "a%5Cb"]) {
      assertEquals(getRequestedPageUrl(rsc + "stream/a?page=" + page), undefined);
    }
    assertEquals(getRequestedPageUrl(rsc + "action"), undefined);
  });
});
