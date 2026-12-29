import * as React from "react";
import type { Root } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { buildLayoutHeadScript } from "#veryfront/rendering/orchestrator/html-document-layout.ts";

const TAGS = [
  React.createElement("title", { key: "title" }, "Layout"),
  React.createElement("meta", { key: "meta", name: "a", content: "b" }),
];

describe("the head of a layout that also runs in the browser", () => {
  let dom: JSDOM;
  let root: Root;
  let restoreGlobals: () => void;

  beforeEach(() => start(`<title>Page</title><meta name="a" content="b">`));

  async function start(head: string): Promise<void> {
    const script = buildLayoutHeadScript({
      htmlTag: "<html>",
      bodyTag: "<body>",
      headContent: "",
      browserHeadContent: "",
      bodyContent: "",
      title: "Layout",
      isIsland: false,
      head: [],
    }, undefined);
    dom = new JSDOM(
      `<head>${head}${script}</head><div id="root"></div>`,
      { runScripts: "dangerously" },
    );
    restoreGlobals = installComponentDom(dom);
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
  }

  afterEach(stop);

  async function stop(): Promise<void> {
    await render(null);
    root.unmount();
    restoreGlobals();
    dom.window.close();
  }

  async function render(tree: React.ReactNode): Promise<void> {
    const { flushSync } = await import("react-dom");
    flushSync(() => root.render(tree));
    await new Promise((done) => dom.window.setTimeout(done, 0));
  }
  const counts = () =>
    ["title", "meta"].map((name) => dom.window.document.head.querySelectorAll(name).length);

  it("loses the server's copies once, and shows the page's title first", async () => {
    await render(TAGS);
    assertEquals(dom.window.document.title, "Page");
    assertEquals(counts(), [2, 1]);

    await render([TAGS, React.createElement(React.Fragment, { key: "later" }, TAGS)]);
    await render(TAGS);
    assertEquals(counts(), [2, 1]);
  });

  it("shows the inner layout's title when two layouts have one", async () => {
    await stop();
    await start("<title>Layout</title><title>Outer</title>");
    await render([React.createElement("title", { key: "outer" }, "Outer"), TAGS[0]]);
    assertEquals(dom.window.document.title, "Layout");
    assertEquals(counts(), [2, 0]);
  });

  it("shows the inner layout's title when React reuses the server's tags", async () => {
    await stop();
    await start("<title>Layout</title><title>Outer</title>");
    root.unmount();
    const { hydrateRoot } = await import("react-dom/client");
    const container = dom.window.document.createElement("div");
    root = hydrateRoot(container, [
      React.createElement("title", { key: "outer" }, "Outer"),
      TAGS[0],
    ]);
    await new Promise((done) => dom.window.setTimeout(done, 50));
    assertEquals(dom.window.document.title, "Layout");
  });

  it("waits for the layout when React first adds a stylesheet", async () => {
    const { document } = dom.window;
    const link = document.head.appendChild(document.createElement("link"));
    Object.assign(link, { rel: "preload", __reactMarker$a: true });
    await render(TAGS);
    assertEquals(counts(), [2, 1]);
  });

  it("keeps a tag that React already uses", async () => {
    const { document } = dom.window;
    Object.assign(document.querySelector("meta")!, { __reactFiber$a: {} });
    await render(TAGS);
    assertEquals(counts(), [2, 2]);
  });
});
