import { createRequire } from "node:module";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { createTestDom } from "#veryfront/testing/jsdom.ts";

describe("testing/jsdom", () => {
  it("loads jsdom on demand and serializes the document", async () => {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("jsdom");
    assertEquals(Boolean(require.cache[entry]), false, "jsdom loaded during module registration");
    const dom = await createTestDom("<!doctype html><p id=a>x &amp; y</p>");
    const restore = installComponentDom(dom);
    try {
      assertEquals(Boolean(require.cache[entry]), true);
      assertEquals(dom.window.document.getElementById("a")?.textContent, "x & y");
      assertEquals(dom.window.document.body.innerHTML, '<p id="a">x &amp; y</p>');
    } finally {
      restore();
    }
  });
});
