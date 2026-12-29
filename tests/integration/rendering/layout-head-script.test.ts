import { JSDOM } from "npm:jsdom@28.0.0";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { buildLayoutHeadScript } from "#veryfront/rendering/orchestrator/html-document-layout.ts";

/** React marks the elements it uses with a property like this one. */
const REACT_MARK = { __reactFiber$a: {} };

describe("the head of a layout that also runs in the browser", () => {
  let dom: JSDOM;
  let restoreGlobals: () => void;

  beforeEach(() => {
    const script = buildLayoutHeadScript({
      htmlTag: "<html>",
      bodyTag: "<body>",
      headContent: "",
      bodyContent: "",
      title: "Layout",
      head: [],
    }, undefined);
    dom = new JSDOM(`<head><title>Page</title><meta name="a" content="b">${script}</head>`, {
      runScripts: "dangerously",
    });
    restoreGlobals = installComponentDom(dom);
  });

  afterEach(() => {
    restoreGlobals();
    dom.window.close();
  });

  const settle = () => new Promise((done) => dom.window.setTimeout(done, 0));
  const add = (tagName: string, properties: Record<string, string>) => {
    const { document } = dom.window;
    const node = document.head.appendChild(document.createElement(tagName));
    Object.assign(node, properties, REACT_MARK);
  };
  const counts = () =>
    ["title", "meta"].map((name) => dom.window.document.head.querySelectorAll(name).length);

  it("loses the server's copies once, and shows the page's title first", async () => {
    await settle();
    add("title", { text: "Layout" });
    add("meta", { name: "a", content: "b" });
    await settle();
    assertEquals(dom.window.document.title, "Page");
    assertEquals(counts(), [2, 1]);

    add("meta", { name: "a", content: "b" });
    await settle();
    assertEquals(counts(), [2, 2]);
  });

  it("keeps a tag that React already uses", async () => {
    await settle();
    Object.assign(dom.window.document.querySelector("meta")!, REACT_MARK);
    add("meta", { name: "a", content: "b" });
    await settle();
    assertEquals(counts(), [1, 2]);
  });
});
