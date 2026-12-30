import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { JSDOM } from "#veryfront/testing/jsdom.ts";

describe("testing/jsdom", () => {
  it("builds and serializes a document through jsdom's ESM-only dependencies", () => {
    const dom = new JSDOM("<!doctype html><p id=a>x &amp; y</p>");
    try {
      assertEquals(dom.window.document.getElementById("a")?.textContent, "x & y");
      assertEquals(dom.window.document.body.innerHTML, '<p id="a">x &amp; y</p>');
    } finally {
      dom.window.close();
    }
  });
});
