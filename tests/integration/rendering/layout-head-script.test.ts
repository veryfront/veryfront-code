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
  HEAD_REACT_MANAGED_ATTRIBUTE,
  HEAD_SHELL_PROVENANCE_ATTRIBUTE,
} from "#veryfront/html/managed-head-protocol.ts";
import { Head } from "#veryfront/react/components/Head.tsx";

const TAGS = [
  React.createElement("title", { key: "title" }, "Layout"),
  React.createElement("meta", { key: "meta", name: "a", content: "b" }),
];

const title = (key: string, text: string) => React.createElement("title", { key }, text);

interface ShownTitle {
  key: string;
  text: string;
  isPage?: boolean;
}

/** Repeatable random whole numbers below a limit. */
function createRandom(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 48271) % 2147483647;
    return state % limit;
  };
}

/** Titles after a step: some layouts' leave, come or come back, and the page's may change. */
function changeTitles(
  before: readonly ShownTitle[],
  layouts: readonly string[],
  step: number,
  next: (limit: number) => number,
): ShownTitle[] {
  const isChanged = layouts.map(() => next(2) === 0);
  const kept = before.filter(({ key, isPage }) =>
    isPage ? next(2) === 0 : !isChanged[Number.parseInt(key)]
  );
  const added = layouts.flatMap((text, index) =>
    isChanged[index] && next(3) > 0 ? [{ key: `${index}-${step}`, text }] : []
  );
  if (next(2) === 0) added.reverse();
  const page = next(3) === 0 ? [{ key: `page-${step}`, text: `Tab ${step}`, isPage: true }] : [];
  return next(2) === 0 ? [...kept, ...added, ...page] : [...page, ...added, ...kept];
}

const newestPageTitle = (titles: readonly ShownTitle[]) =>
  titles.filter(({ isPage }) => isPage).map(({ text }) => text).sort().at(-1);

/** Whether a layout's title takes the place of the last title that React had for the page. */
function replacesPageTitle(before: readonly ShownTitle[], after: readonly ShownTitle[]): boolean {
  return before.some(({ isPage }) => isPage) && !after.some(({ isPage }) => isPage) &&
    after.some(({ key }) => !before.some((old) => old.key === key));
}

describe("the head of a layout that also runs in the browser", () => {
  let dom: JSDOM;
  let root: Root;
  let restoreGlobals: () => void;

  beforeEach(() =>
    start(
      `<title>Page</title><meta name="a" content="b" nonce="n" ` +
        `${HEAD_SHELL_PROVENANCE_ATTRIBUTE}="true">`,
    )
  );

  async function start(
    head: string,
    overridden: readonly OverriddenLayoutTag[] = [],
    titles: string[] = ["Outer", "Layout"],
  ): Promise<void> {
    const script = buildLayoutHeadScript({ titles }, undefined, overridden);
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
    dom.window.document.body.append(container);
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

  it("shows the inner layout's title when the outer one's arrives late", async () => {
    await stop();
    await start("<title>Layout</title><title>Outer</title>");
    const { part, show } = latePart(React.createElement("title", null, "Outer"));
    await render([part, TAGS[0]]);
    show();
    await settle();
    assertEquals(dom.window.document.title, "Layout");
    assertEquals(counts(), [2, 0]);
  });

  it("keeps the server's stylesheet, which React may still load", async () => {
    await stop();
    await start(`<link rel="stylesheet" href="/a.css">`);
    const { document } = dom.window;
    const link = document.createElement("link");
    Object.assign(link, { rel: "stylesheet", href: "/a.css", __reactMarker$a: true });
    document.head.append(link);
    await render(null);
    assertEquals(document.head.querySelectorAll("link").length, 2);
  });

  it("shows a title that React changes later", async () => {
    const title = (key: string, text: string) => React.createElement("title", { key }, text);
    const meta = TAGS[1];
    for (const [head, late] of [["Page", "Page"], ["Layout", "Layout"], ["Page", "Other"]]) {
      await stop();
      await start(`<title>${head}</title>`);
      const { part, show } = latePart(title("a", late!));
      await render([meta, part]);
      show();
      await settle();
      assertEquals(dom.window.document.title, late);

      await render([meta, title("b", "Tab 2")]);
      assertEquals(dom.window.document.title, "Tab 2");
      await render([meta, title("b", "Tab 3")]);
      assertEquals(dom.window.document.title, "Tab 3");
    }
  });

  it("keeps a newer title of the page when a layout's arrives late", async () => {
    const { part, show } = latePart(TAGS[0]);
    await render([TAGS[1], React.createElement("title", { key: "page" }, "Other"), part]);
    assertEquals(dom.window.document.title, "Other");
    show();
    await settle();
    assertEquals(dom.window.document.title, "Other");
  });

  it("shows the page's earlier title again once a newer one is gone", async () => {
    const { part, show } = latePart(React.createElement("title", null, "Layout"));
    const title = (text: string) => React.createElement("title", { key: text }, text);
    await render([TAGS[1], title("Other"), title("Newest"), part]);
    assertEquals(dom.window.document.title, "Newest");
    await render([TAGS[1], title("Other"), part]);
    await render([TAGS[1], part]);
    show();
    await settle();
    assertEquals(dom.window.document.title, "Page");
  });

  it("shows the inner layout's title when React adds the titles of both again", async () => {
    const title = (text: string, key = text) => React.createElement("title", { key }, text);
    for (
      const [head, first] of [
        ["<title>Layout</title><title>Outer</title>", [title("Outer"), title("Layout")]],
        ["<title>Page</title>", [title("Tab 1")]],
      ] as const
    ) {
      await stop();
      await start(head);
      await render([TAGS[1], ...first]);
      await render([TAGS[1], title("Outer", "o2"), title("Layout", "l2")]);
      assertEquals(dom.window.document.title, "Layout");
    }
  });

  it("shows the inner layout's title again after it was gone", async () => {
    const title = (text: string) => React.createElement("title", { key: text }, text);
    for (const texts of [["Loading"], ["Outer", "Layout"], ["Outer"], ["Outer", "Layout"]]) {
      await render([TAGS[1], ...texts.map(title)]);
      assertEquals(dom.window.document.title, texts.at(-1));
    }
  });

  it("shows the inner layout's title once it follows the outer one's", async () => {
    await stop();
    await start("<title>Layout</title><title>Outer</title>");
    const title = (text: string) => React.createElement("title", { key: text }, text);
    const { part, show } = latePart(title("Layout"));
    await render([TAGS[1], title("Loading")]);
    assertEquals(dom.window.document.title, "Loading");
    await render([TAGS[1], title("Outer"), part]);
    show();
    await settle();
    assertEquals(dom.window.document.title, "Layout");
  });

  const layoutTitles = [
    ["Outer", "Layout"],
    ["Outer", "Middle", "Layout"],
    ["Same", "Same"],
    ["Same", "Middle", "Same"],
  ];
  for (const layouts of layoutTitles) {
    for (const pageTitle of ["Page", undefined]) {
      const kind = `${layouts.join(", ")}, ${pageTitle ? "with" : "without"} a page title`;
      it(`shows the best title for any order of changes: ${kind}`, async () => {
        const next = createRandom(layouts.length * 2 + (pageTitle ? 1 : 0));
        for (let run = 0; run < 25; run++) {
          await stop();
          const serverTitles = [...(pageTitle ? [pageTitle] : []), ...layouts.toReversed()];
          await start(serverTitles.map((text) => `<title>${text}</title>`).join(""), [], layouts);
          let fromServer = pageTitle;
          let titles: ShownTitle[] = layouts.map((text, index) => ({ key: `${index}`, text }));
          const steps: string[] = [];
          for (let step = 0; step < 9; step++) {
            const before = titles;
            if (step > 0) titles = changeTitles(before, layouts, step, next);
            await render([TAGS[1], ...titles.map(({ key, text }) => title(key, text))]);
            steps.push(titles.map(({ text }) => text).join("+") || "none");
            if (replacesPageTitle(before, titles)) fromServer = undefined;
            const expected = newestPageTitle(titles) ?? fromServer ??
              layouts.findLast((text) => titles.some((shown) => shown.text === text));
            if (!expected) continue;
            assertEquals(dom.window.document.title, expected, `${run}: ${steps.join(" > ")}`);
          }
        }
      });
    }
  }

  const headWith = (text: string) =>
    React.createElement(
      Head as React.FC<React.PropsWithChildren>,
      { key: "head" },
      title("title", text),
    );

  it("shows the title of a Head that takes over the server's title later", async () => {
    for (const owner of [HEAD_PROVENANCE_ATTRIBUTE, HEAD_SHELL_PROVENANCE_ATTRIBUTE]) {
      await stop();
      await start(`<title ${owner}="true">Page</title>`);
      const others = [title("page", "Other"), title("layout", "Layout")];
      await render(others);
      assertEquals(dom.window.document.title, "Other");
      await render([...others, headWith("Managed")]);
      assertEquals(dom.window.document.title, "Managed");
      await render(others);
      assertEquals(dom.window.document.title, "Other");
    }
  });

  it("shows the title of a Head that starts together with a plain title", async () => {
    const { renderToString } = await import("react-dom/server");
    const marker = renderToString(headWith("Managed"));
    for (const serverTitle of ["Managed", "Plain"]) {
      for (const parts of [["head", "plain"], ["plain", "head"]]) {
        await stop();
        await start(
          `<title ${HEAD_PROVENANCE_ATTRIBUTE}="true">${serverTitle}</title><title>Layout</title>`,
        );
        const page = parts.map((part) =>
          part === "head" ? headWith("Managed") : title("plain", "Plain")
        );
        await hydrate([title("layout", "Layout"), ...page], marker);
        assertEquals(dom.window.document.title, "Managed");
      }
    }
  });

  it("shows the title of a Head that takes over a layout's title from the server", async () => {
    await stop();
    const shell = `${HEAD_SHELL_PROVENANCE_ATTRIBUTE}="true"`;
    await start(`<title ${shell}>Layout</title><title ${shell}>Outer</title>`);
    await render([title("layout", "Layout")]);
    await render([title("layout", "Layout"), headWith("Managed")]);
    assertEquals(dom.window.document.title, "Managed");
  });

  it("keeps a layout's title that was the same as the page's", async () => {
    await stop();
    const layouts = ["Outer", "Middle", "Inner"];
    await start("<title>Middle</title>", [], layouts);
    const outer = [title("outer", "Outer"), title("middle", "Middle")];
    await render([...outer, title("inner", "Inner"), title("page", "Tab")]);
    await render([...outer, title("inner again", "Inner")]);
    assertEquals(dom.window.document.title, "Inner");
    await render(outer);
    assertEquals(dom.window.document.title, "Middle");
  });

  it("shows a layout's title that comes together with a tag in the page's place", async () => {
    await render([title("page", "Tab")]);
    const meta = React.createElement("meta", { key: "late", name: "late", content: "b" });
    await render([title("layout", "Layout"), meta]);
    assertEquals(dom.window.document.title, "Layout");
  });

  it("shows a late title for the page after the inner layout's has gone", async () => {
    await stop();
    await start("<title>Layout</title><title>Outer</title>");
    const { part, show } = latePart(title("page", "Late"));
    let removeTitle = () => {};
    const Inner = () => {
      const [isShown, setIsShown] = React.useState(true);
      removeTitle = () => setIsShown(false);
      return isShown ? title("layout", "Layout") : null;
    };
    const outer = latePart(title("outer", "Outer"));
    await hydrate(
      [
        React.createElement(Inner, { key: "inner" }),
        part,
        React.cloneElement(outer.part, { key: "outer" }),
      ],
      "<!--$--><!--/$--><!--$--><!--/$-->",
    );
    removeTitle();
    await settle();
    show();
    await settle();
    outer.show();
    await settle();
    assertEquals(dom.window.document.title, "Late");
  });

  it("keeps the page's title from the server if it is the same as an outer layout's", async () => {
    await stop();
    await start("<title>Outer</title><title>Layout</title>");
    await render([title("layout", "Layout"), title("outer", "Outer")]);
    assertEquals(dom.window.document.title, "Outer");
    await render([title("layout", "Layout"), title("outer", "Outer"), TAGS[1]]);
    assertEquals(dom.window.document.title, "Outer");
  });

  it("keeps a title for the page whose text changes when an outer layout's arrives", async () => {
    await render([TAGS[1], title("page", "Tab"), title("layout", "Layout")]);
    await render([TAGS[1], title("page", "Tab 2"), title("layout", "Layout")]);
    await render([TAGS[1], title("page", "Tab 2"), title("layout", "Layout"), title("o", "Outer")]);
    assertEquals(dom.window.document.title, "Tab 2");
  });

  it("shows the page's title that React adds together with a layout's", async () => {
    const other = React.createElement("title", { key: "page" }, "Other");
    for (const titles of [[TAGS[0], other], [other, TAGS[0]]]) {
      for (const isLate of [false, true]) {
        await stop();
        await start("<title>Page</title>");
        const { part, show } = latePart(...titles);
        await render([TAGS[1], isLate ? part : titles]);
        if (isLate) {
          show();
          await settle();
        }
        assertEquals(dom.window.document.title, "Other");
      }
    }
  });

  it("keeps the server's title when React takes its own away at once", async () => {
    function ShortTitle() {
      const [isShown, setShown] = React.useState(true);
      React.useLayoutEffect(() => setShown(false), []);
      return isShown ? React.createElement("title", null, "Layout") : null;
    }
    await stop();
    await start("<title>Layout</title>");
    await render(TAGS[1]);
    await render([TAGS[1], React.createElement(ShortTitle, { key: "short" })]);
    assertEquals(dom.window.document.title, "Layout");
  });

  it("comes to rest when the page has two titles", async () => {
    const title = (text: string) => React.createElement("title", { key: text }, text);
    await render([TAGS[1], title("Tab 1")]);
    let changes = 0;
    const observer = new dom.window.MutationObserver(() => {
      // Ends a loop, so that the test fails instead of never ending.
      if (++changes === 20) dom.window.document.head.replaceChildren();
    });
    observer.observe(dom.window.document.head, { childList: true });
    await render([TAGS[1], title("Tab 1"), title("Layout"), title("Other")]);
    observer.disconnect();
    assertEquals(changes < 5, true, `${changes} changes`);
    assertEquals(dom.window.document.title, "Other");
  });

  it("shows a new title of the page that is the same as a layout's", async () => {
    const title = (text: string) => React.createElement("title", { key: text }, text);
    await render([TAGS[1], title("Tab 1")]);
    assertEquals(dom.window.document.title, "Tab 1");
    await render([TAGS[1], title("Layout")]);
    assertEquals(dom.window.document.title, "Layout");
  });

  it("shows the title of a layout that React moves and then changes", async () => {
    await stop();
    await start("<title>Layout</title>");
    const title = (text: string) => React.createElement("title", null, text);
    const parts = (first: React.ReactNode, second: React.ReactNode) => [
      TAGS[1],
      React.createElement("div", { key: "first" }, first),
      React.createElement("div", { key: "second" }, second),
    ];
    await render(parts(null, null));
    await render(parts(null, title("Layout")));
    await render(parts(title("Layout"), null));
    assertEquals(dom.window.document.title, "Layout");
    await render(parts(title("Tab 2"), null));
    assertEquals(dom.window.document.title, "Tab 2");
  });

  it("keeps a tag of the page that React also shows for a while", async () => {
    await render([TAGS[0]]);
    await render(TAGS);
    await render([TAGS[0]]);
    assertEquals(counts(), [2, 1]);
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

  /** The tags that have an effect. */
  const NAMED = ["rel", "name", "property"].map((name) => `[${name}]:not([${name}="vf-replaced"])`)
    .join();

  it("knows a tag of the page that names its kind in another way", async () => {
    const tags: [string, Record<string, string>][] = [
      ['<meta property="og:title" content="page">', { name: "og:title", content: "layout" }],
      ['<meta name=" DESCRIPTION " content="page">', { name: "description", content: "layout" }],
      [
        '<meta property="og:title" name="other" content="page">',
        { name: "og:title", content: "layout" },
      ],
      [
        '<meta name="theme-color" media="print " content="page">',
        { name: "theme-color", media: "print", content: "layout" },
      ],
    ];
    for (const [pageTag, layoutTag] of tags) {
      await stop();
      await start(pageTag, [{ tagName: "meta", attributes: Object.entries(layoutTag) }]);
      await render(React.createElement("meta", layoutTag));
      const metas = [...dom.window.document.head.querySelectorAll(NAMED)];
      assertEquals(metas.map((meta) => meta.getAttribute("content")), ["page"], pageTag);
    }
  });

  it("keeps a layout tag when the page has only a tag for another medium", async () => {
    await stop();
    const layoutTag = { name: "theme-color", media: "print", content: "layout" };
    await start('<meta name="theme-color" media="screen" content="page">', [
      { tagName: "meta", attributes: Object.entries(layoutTag) },
    ]);
    await render(React.createElement("meta", layoutTag));
    const metas = [...dom.window.document.head.querySelectorAll("meta[content]")];
    assertEquals(metas.map((meta) => meta.getAttribute("content")).sort(), ["layout", "page"]);
  });

  it("keeps a layout tag when the page has only another element with that name", async () => {
    await stop();
    const layoutTag = { name: "author", content: "layout" };
    await start('<link rel="author" href="/page">', [
      { tagName: "meta", attributes: Object.entries(layoutTag) },
    ]);
    await render(React.createElement("meta", layoutTag));
    assertEquals(dom.window.document.head.querySelector("meta")?.name, "author");
  });

  it("shows the outer layout's tag again once the inner layout is gone", async () => {
    await stop();
    await start(`<link rel="canonical" href="/inner"><link rel="icon" href="/icon">`, [
      { tagName: "link", attributes: [["rel", "canonical"], ["href", "/outer"]] },
    ]);
    const link = (href: string) =>
      React.createElement("link", { key: href, rel: "canonical", href });
    const canonicals = () =>
      [...dom.window.document.head.querySelectorAll('link[rel="canonical"]')]
        .map((node) => node.getAttribute("href"));
    await render([link("/outer"), link("/inner")]);
    assertEquals(canonicals(), ["/inner"]);
    await render(null);
    await render([link("/outer")]);
    assertEquals(canonicals(), ["/outer"]);
  });

  it("applies the page's tag again after a layout's, and then leaves both alone", async () => {
    await stop();
    const layoutTag = { name: "viewport", content: "layout" };
    await start('<meta name="viewport" content="page">', [
      { tagName: "meta", attributes: Object.entries(layoutTag) },
    ]);
    const { document, MutationObserver } = dom.window;
    const changed: (string | null)[] = [];
    new MutationObserver((records: MutationRecord[]) => {
      for (const { target } of records) {
        const tag = target as Element;
        if (tag.getAttribute("name") === "viewport") changed.push(tag.getAttribute("content"));
      }
    }).observe(document.head, { subtree: true, attributes: true });
    const viewport = React.createElement("meta", { key: "viewport", ...layoutTag });
    await render([viewport]);
    await settle();
    assertEquals(changed.at(-1), "page");
    changed.length = 0;
    await render([viewport, React.createElement("meta", { key: "a", name: "a", content: "b" })]);
    await settle();
    assertEquals(changed, []);
  });

  it("follows a name that React adds or empties in a tag without effect", async () => {
    await stop();
    const layoutTag = { name: "og:title", content: "layout" };
    await start("<title>Page</title>", [
      { tagName: "meta", attributes: Object.entries(layoutTag) },
    ]);
    const page = React.createElement("meta", { key: "p", property: "og:title", content: "page" });
    const layout = (names: Record<string, string> = {}) =>
      React.createElement("meta", { ...layoutTag, ...names, key: "l" });
    const named = () =>
      [...dom.window.document.head.querySelectorAll('[name="og:title"], [property="og:title"]')]
        .map((tag) => tag.getAttribute("content"));
    await render([page, layout()]);
    assertEquals(named(), ["page"]);
    await render([page, layout({ property: "og:title" })]);
    assertEquals(named(), ["page"]);
    await render([page, layout()]);
    await render([page, layout({ name: "" })]);
    await render([layout({ name: "" })]);
    assertEquals(named(), []);
    await render([layout()]);
    assertEquals(named(), ["layout"]);
  });

  it("keeps the place of a tag that moves in the head", async () => {
    await stop();
    const layoutTag = { name: "description", content: "layout" };
    await start("", [{ tagName: "meta", attributes: Object.entries(layoutTag) }]);
    await render([
      React.createElement("title", { key: "older" }, "Older"),
      React.createElement("title", { key: "newer" }, "Newer"),
      React.createElement("meta", { ...layoutTag, key: "l" }),
    ]);
    const { document } = dom.window;
    for (const tag of [...document.head.querySelectorAll("title, meta")].toReversed()) {
      document.head.append(tag);
    }
    await settle();
    assertEquals(document.title, "Newer");
    assertEquals(document.head.querySelector("meta")?.getAttribute("name"), "description");
  });

  it("prefers the inner of two tags that were equal at first", async () => {
    await stop();
    const layoutTag = { name: "description", content: "same" };
    await start("", [{ tagName: "meta", attributes: Object.entries(layoutTag) }]);
    const tag = (key: string, content: string) =>
      React.createElement("meta", { name: "description", content, key });
    const page = tag("page", "page");
    await render([page, tag("outer", "same"), tag("inner", "same")]);
    await render([page, tag("outer", "outer updated"), tag("inner", "same")]);
    await render([tag("outer", "outer updated"), tag("inner", "same")]);
    const named = dom.window.document.head.querySelector('[name="description"]');
    assertEquals(named?.getAttribute("content"), "same");
  });

  it("leaves other tags alone when a tag loses its name", async () => {
    await stop();
    const layoutTag = { name: "description", content: "layout" };
    await start('<meta charset="utf-8"><title>Page</title>', [
      { tagName: "meta", attributes: Object.entries(layoutTag) },
    ]);
    const page = React.createElement("meta", { key: "p", name: "description", content: "page" });
    await render([page, React.createElement("meta", { ...layoutTag, key: "l" })]);
    await render([page, React.createElement("meta", { httpEquiv: "x-a", content: "1", key: "l" })]);
    const charset = dom.window.document.head.querySelector("meta[charset]");
    assertEquals(charset?.hasAttribute("content"), false);
  });

  it("does not bring back a name that React removed", async () => {
    await stop();
    const layoutTag = { name: "og:title", property: "og:title", content: "layout" };
    await start("<title>Page</title>", [{
      tagName: "meta",
      attributes: Object.entries(layoutTag),
    }]);
    const page = React.createElement("meta", { key: "p", property: "og:title", content: "page" });
    const layout = (property?: string) =>
      React.createElement("meta", { ...layoutTag, key: "l", property });
    await render([page, layout("og:title")]);
    await render([page, layout()]);
    await render([layout()]);
    const [tag, ...others] = dom.window.document.head.querySelectorAll('meta[content="layout"]');
    assertEquals(others, []);
    assertEquals([tag!.getAttribute("name"), tag!.getAttribute("property")], ["og:title", null]);
  });

  it("shows the next layout's title from the server once the inner layout is gone", async () => {
    await stop();
    const titles = ["Outer", "Middle", "Inner"];
    await start(titles.toReversed().map((text) => `<title>${text}</title>`).join(""), [], titles);
    const { part } = latePart(title("middle", "Middle"));
    await render([title("outer", "Outer"), part, title("inner", "Inner")]);
    assertEquals(dom.window.document.title, "Inner");
    await render([title("outer", "Outer"), part]);
    assertEquals(dom.window.document.title, "Middle");
  });

  it("shows a title that Head adds before a late layout's", async () => {
    await stop();
    await start("<title>Layout</title>");
    const { part, show } = latePart(TAGS[0]);
    const title = dom.window.document.createElement("title");
    title.setAttribute(HEAD_REACT_MANAGED_ATTRIBUTE, "true");
    title.text = "Page";
    await render([TAGS[1], part]);
    dom.window.document.head.append(title);
    show();
    await settle();
    assertEquals(dom.window.document.title, "Page");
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

          const canonicals = dom.window.document.head.querySelectorAll(NAMED);
          assertEquals([...canonicals].map((node) => node.getAttribute("href")), [page]);
        });
      }
    }
  });

  for (const mode of ["render", "hydrate"] as const) {
    it(`uses one tag of a kind for any order of changes (${mode})`, async () => {
      const layouts = ["inner", "middle", "outer"];
      const replaced = layouts.map((content): OverriddenLayoutTag => ({
        tagName: "meta",
        attributes: [["name", "theme-color"], ["media", "screen"], ["content", content]],
      }));
      interface ShownTag {
        key: string;
        media: string;
        content: string;
      }
      const tree = (tags: readonly ShownTag[]) => [
        TAGS[1],
        ...tags.map((tag) => React.createElement("meta", { ...tag, name: "theme-color" })),
      ];
      const next = createRandom(mode === "render" ? 3 : 4);
      for (let run = 0; run < 20; run++) {
        await stop();
        await start(
          '<title>Page</title><meta name="theme-color" media="screen" content="page">',
          replaced,
        );
        let tags = ["page", ...layouts].map((content) => ({
          key: `${content} 0`,
          media: "screen",
          content,
        }));
        const steps: string[] = [];
        for (let step = 0; step < 9; step++) {
          if (step > 0) {
            tags = ["page", ...layouts].flatMap((name) => {
              const old = tags.find(({ key }) => key.startsWith(name));
              if (next(3) === 0) return [];
              const key = old && next(4) > 0 ? old.key : `${name} ${step}`;
              if (key !== old?.key) return [{ key, media: "screen", content: name }];
              // React changes the tag in place.
              return [{
                key,
                media: ["screen", "print"][next(2)]!,
                content: next(3) === 0 ? `${name} at ${step}` : old.content,
              }];
            });
          }
          const elements = tree(next(2) === 0 ? tags : tags.toReversed());
          await (step === 0 && mode === "hydrate" ? hydrate(elements) : render(elements));
          steps.push(tags.map(({ content, media }) => `${content} (${media})`).join(" + "));
          const shown = [...dom.window.document.querySelectorAll('meta[name="theme-color"]')]
            .map((tag) => `${tag.getAttribute("media")}: ${tag.getAttribute("content")}`).sort();
          const expected = ["print", "screen"].flatMap((media) => {
            const best = tags.find((tag) => tag.media === media);
            return best ? [`${media}: ${best.content}`] : [];
          });
          assertEquals(shown, expected, `${run}: ${steps.join(" > ")}`);
        }
      }
    });
  }

  it("keeps the page's title when another script adds one", async () => {
    const { document } = dom.window;
    document.head.append(Object.assign(document.createElement("title"), { text: "Script" }));
    await render(TAGS);
    assertEquals(document.title, "Page");
  });

  it("keeps a tag that React already uses", async () => {
    const { document } = dom.window;
    Object.assign(document.querySelector("meta")!, { __reactFiber$a: {} });
    await render(TAGS);
    assertEquals(counts(), [2, 2]);
  });
});
