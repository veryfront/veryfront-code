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
import {
  HEAD_PROVENANCE_ATTRIBUTE,
  HEAD_SHELL_PROVENANCE_ATTRIBUTE,
} from "#veryfront/html/managed-head-protocol.ts";
import { Head } from "#veryfront/react/components/Head.tsx";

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
    const script = buildLayoutHeadScript({ titles: ["Outer", "Layout"] }, undefined, overridden);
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

  /** A part of the page that shows its tags only when `show` is called. */
  function latePart(...tags: React.ReactNode[]) {
    let show = () => {};
    const ready = new Promise<void>((resolve) => show = resolve);
    const Late = React.lazy(async () => {
      await ready;
      return { default: () => React.createElement(React.Fragment, null, ...tags) };
    });
    const part = React.createElement(
      React.Suspense,
      { key: "late" },
      React.createElement(Late),
    );
    return { part, show };
  }
  const usesReact = (name: string) =>
    Object.keys(dom.window.document.head.querySelector(name)!).some((key) =>
      key.startsWith("__react")
    );
  // React shows late content no sooner than 300 ms after its fallback.
  const settle = () => new Promise((done) => dom.window.setTimeout(done, 400));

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
  });

  it("keeps the page's title when the layout's tags arrive late", async () => {
    const { part, show } = latePart(...TAGS);
    await hydrate([
      React.createElement("meta", { key: "early", name: "early" }),
      part,
    ], "<!--$--><!--/$-->");
    assertEquals(dom.window.document.title, "Page");

    show();
    await settle();
    assertEquals(dom.window.document.title, "Page");
    assertEquals(counts(), [2, 2]);
  });

  it("shows the inner layout's title while only the outer one's is there", async () => {
    await stop();
    await start("<title>Layout</title><title>Outer</title>");
    const { part, show } = latePart(TAGS[0]);
    await hydrate(
      [React.createElement("title", { key: "outer" }, "Outer"), part],
      "<!--$--><!--/$-->",
    );
    assertEquals(dom.window.document.title, "Layout");
    show();
    await settle();
    assertEquals(dom.window.document.title, "Layout");
    assertEquals(counts(), [2, 0]);
  });

  it("removes the server's copy of a late tag, and puts it back afterwards", async () => {
    const { part, show } = latePart(TAGS[1]);
    await render([TAGS[0], part]);
    show();
    await settle();
    assertEquals([counts(), usesReact("meta")], [[2, 1], true]);

    await render([TAGS[0]]);
    assertEquals([counts(), usesReact("meta")], [[2, 1], false]);
    assertEquals(dom.window.document.title, "Page");
  });

  it("keeps the page's title when the layout changes its own", async () => {
    const title = (text: string) => React.createElement("title", { key: "title" }, text);
    await hydrate([title("Layout")]);
    await render([title("Changed")]);
    assertEquals(dom.window.document.title, "Page");
  });

  it("keeps the title and the tags of the page's Head", async () => {
    await stop();
    const managed = `${HEAD_PROVENANCE_ATTRIBUTE}="true"`;
    await start(
      `<title ${managed}>Page</title><link rel="canonical" href="/page" ${managed}>`,
      [{ tagName: "link", attributes: [["rel", "canonical"], ["href", "/layout"]] }],
    );
    const canonical = (href: string) =>
      React.createElement("link", { key: href, rel: "canonical", href });
    const head = (title: string) =>
      React.createElement(
        Head as React.FC<React.PropsWithChildren>,
        { key: "head" },
        React.createElement("title", null, title),
        canonical("/page"),
      );
    const { part, show } = latePart(TAGS[0]);
    await render([canonical("/layout"), head("Page"), part]);
    const canonicals = () =>
      [...dom.window.document.head.querySelectorAll('link[rel="canonical"]')]
        .map((link) => link.getAttribute("href"));
    assertEquals([dom.window.document.title, ...canonicals()], ["Page", "/page"]);

    show();
    await settle();
    assertEquals([dom.window.document.title, ...canonicals()], ["Page", "/page"]);
    await render([canonical("/layout"), head("New"), part]);
    assertEquals([dom.window.document.title, ...canonicals()], ["New", "/page"]);
    await render([canonical("/layout"), head("New")]);
    assertEquals([dom.window.document.title, ...canonicals()], ["New", "/page"]);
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
          attributes: [["rel", "canonical"], ["href", "/layout"]],
        },
        {
          tagName: "meta",
          attributes: [["name", "description"], ["content", "layout"]],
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
        attributes: [["rel", "canonical"], ["href", "/outer"]],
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
    const overridden = (...hrefs: string[]) =>
      hrefs.map((href) => ({ tagName: "link", attributes: attributes(href) }));
    const cases = [
      {
        name: "and the page has the outer layout's value",
        page: "/outer",
        overridden: overridden("/inner", "/outer"),
        tags: [link("outer", "/outer"), link("inner", "/inner")],
      },
      {
        name: "and both layouts have the same value",
        page: "/page",
        overridden: overridden("/layout"),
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
