import * as React from "react";
import type { Root } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import {
  buildLayoutHeadScript,
  type OverriddenLayoutTag,
} from "#veryfront/rendering/orchestrator/html-document-layout.ts";
import { HEAD_SHELL_PROVENANCE_ATTRIBUTE } from "#veryfront/html/managed-head-protocol.ts";

const TAGS = [
  React.createElement("title", { key: "title" }, "Layout"),
  React.createElement("meta", { key: "meta", name: "a", content: "b" }),
];

describe("the head of a layout that also runs in the browser", () => {
  let dom: JSDOM;
  let root: Root;
  let restoreGlobals: () => void;

  beforeEach(() => start(`<title>Page</title><meta name="a" content="b">`));

  async function start(
    head: string,
    overridden: readonly OverriddenLayoutTag[] = [],
  ): Promise<void> {
    const script = buildLayoutHeadScript(
      {
        htmlTag: "<html>",
        bodyTag: "<body>",
        headContent: "",
        browserHeadContent: "",
        bodyContent: "",
        title: "Layout",
        isIsland: false,
        head: [],
        replacedHead: [],
      },
      undefined,
      overridden,
    );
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

  async function hydrate(tree: React.ReactNode, html = ""): Promise<void> {
    root.unmount();
    const { hydrateRoot } = await import("react-dom/client");
    const container = dom.window.document.createElement("div");
    container.innerHTML = html;
    root = hydrateRoot(container, tree);
    await new Promise((done) => dom.window.setTimeout(done, 50));
  }

  it("shows the inner layout's title when React starts from the server's tags", async () => {
    await stop();
    await start("<title>Layout</title><title>Outer</title>");
    await hydrate([React.createElement("title", { key: "outer" }, "Outer"), TAGS[0]]);
    assertEquals(dom.window.document.title, "Layout");
    assertEquals(counts(), [2, 0]);
  });

  it("keeps a title that only the server wrote", async () => {
    await hydrate(TAGS);
    assertEquals(dom.window.document.title, "Page");
    assertEquals(dom.window.document.querySelectorAll("[itemprop]").length, 0);
  });

  it("keeps the page's title when the layout's tags arrive late", async () => {
    let show = () => {};
    const ready = new Promise<void>((resolve) => show = resolve);
    const Late = React.lazy(async () => {
      await ready;
      return { default: () => React.createElement(React.Fragment, null, TAGS) };
    });
    await hydrate([
      React.createElement("meta", { key: "early", name: "early" }),
      React.createElement(React.Suspense, { key: "late" }, React.createElement(Late)),
    ], "<!--$--><!--/$-->");
    assertEquals(dom.window.document.title, "Page");

    show();
    await new Promise((done) => dom.window.setTimeout(done, 50));
    assertEquals(dom.window.document.title, "Page");
    assertEquals(counts(), [2, 2]);
    assertEquals(dom.window.document.querySelectorAll("[itemprop]").length, 0);
  });

  it("waits for the layout when React first adds a stylesheet", async () => {
    const { document } = dom.window;
    const link = document.head.appendChild(document.createElement("link"));
    Object.assign(link, { rel: "preload", __reactMarker$a: true });
    await render(TAGS);
    assertEquals(counts(), [2, 1]);
  });

  it("keeps the page's value when React adds a layout tag that the page replaced", async () => {
    await stop();
    const managed = `${HEAD_SHELL_PROVENANCE_ATTRIBUTE}="true"`;
    await start(
      `<title>Page</title><link rel="canonical" href="/page" ${managed}>` +
        `<meta name="description" content="page" ${managed}>`,
      [
        {
          tagName: "link",
          layout: [["rel", "canonical"], ["href", "/layout"]],
          winner: [["rel", "canonical"], ["href", "/page"]],
        },
        {
          tagName: "meta",
          layout: [["name", "description"], ["content", "layout"]],
          winner: [["name", "description"], ["content", "page"]],
        },
      ],
    );
    await render([
      TAGS[0],
      React.createElement("link", { key: "canonical", rel: "canonical", href: "/layout" }),
      React.createElement("meta", { key: "description", name: "description", content: "layout" }),
    ]);

    const { document } = dom.window;
    const canonicals = [...document.head.querySelectorAll('link[rel="canonical"]')];
    const descriptions = [...document.head.querySelectorAll('meta[name="description"]')];
    assertEquals(canonicals.map((link) => link.getAttribute("href")), ["/page"]);
    assertEquals(descriptions.map((meta) => meta.getAttribute("content")), ["page"]);
  });

  it("keeps the inner layout's tag when React adds the outer layout's one too", async () => {
    await stop();
    await start(`<title>Page</title><link rel="canonical" href="/inner">`, [
      {
        tagName: "link",
        layout: [["rel", "canonical"], ["href", "/outer"]],
        winner: [["rel", "canonical"], ["href", "/inner"]],
        replacedByLayout: true,
      },
    ]);
    await render([
      TAGS[0],
      React.createElement("link", { key: "outer", rel: "canonical", href: "/outer" }),
      React.createElement("link", { key: "inner", rel: "canonical", href: "/inner" }),
    ]);

    const canonicals = [...dom.window.document.head.querySelectorAll('link[rel="canonical"]')];
    assertEquals(canonicals.map((link) => link.getAttribute("href")), ["/inner"]);
  });

  describe("when two layouts declare a tag that the page replaced", () => {
    const attributes = (href: string) => [["rel", "canonical"], ["href", href]] as const;
    const link = (key: string, href: string) =>
      React.createElement("link", { key, rel: "canonical", href });
    const cases = [
      {
        name: "and the page has the outer layout's value",
        page: "/outer",
        overridden: [
          { tagName: "link", layout: attributes("/inner"), winner: attributes("/outer") },
          {
            tagName: "link",
            layout: attributes("/outer"),
            winner: attributes("/outer"),
            replacedByLayout: true,
          },
        ],
        tags: [link("outer", "/outer"), link("inner", "/inner")],
      },
      {
        name: "and both layouts have the same value",
        page: "/page",
        overridden: [
          { tagName: "link", layout: attributes("/layout"), winner: attributes("/page") },
        ],
        tags: [link("outer", "/layout"), link("inner", "/layout")],
      },
    ] as const;

    for (const { name, page, overridden, tags } of cases) {
      for (const mode of ["render", "hydrate"] as const) {
        it(`keeps the page's value once ${name} (${mode})`, async () => {
          await stop();
          await start(
            `<title>Page</title><link rel="canonical" href="${page}" ` +
              `${HEAD_SHELL_PROVENANCE_ATTRIBUTE}="true">`,
            overridden,
          );
          const tree = [TAGS[0], ...tags];
          await (mode === "render" ? render(tree) : hydrate(tree));

          const canonicals = dom.window.document.head.querySelectorAll("link[rel], link[href]");
          assertEquals([...canonicals].map((node) => node.getAttribute("href")), [page]);
        });
      }
    }
  });

  it("keeps a tag that React already uses", async () => {
    const { document } = dom.window;
    Object.assign(document.querySelector("meta")!, { __reactFiber$a: {} });
    await render(TAGS);
    assertEquals(counts(), [2, 2]);
  });
});
