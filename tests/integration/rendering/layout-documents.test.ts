import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { deserializeManagedHeadPayload } from "#veryfront/html/managed-head-protocol.ts";
import { LAYOUT_DOCUMENTS_ENV } from "#veryfront/rendering/orchestrator/html-document-layout.ts";
import type { HTMLGenerationContext } from "#veryfront/rendering/orchestrator/html.ts";
import { createRenderContext } from "#veryfront/rendering/context/render-context.ts";
import type { HandlerContext } from "#veryfront/server/handlers/types.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { withTestContext } from "../../_helpers/context.ts";
import {
  createHTMLContext,
  createHTMLGenerator,
  createSingleChunkStream,
} from "#veryfront/rendering/orchestrator/html.test-helpers.ts";

const page = (head = "<title>Layout</title>", tags = { html: ` lang="de"`, body: "" }) =>
  `<html${tags.html}><head>${head}</head><body${tags.body}><main>Page</main></body></html>`;

/** What both ways of answering a request produce, which has to be the same. */
async function render(
  html: string,
  overrides: Partial<HTMLGenerationContext> = {},
  {
    on = true,
    environment = "production" as "production" | "preview",
    readFile = undefined as (() => Promise<string>) | undefined,
  } = {},
): Promise<string> {
  return await withEnv({ [LAYOUT_DOCUMENTS_ENV]: on ? "1" : "" }, async () => {
    const context = createHTMLContext({ html, ...overrides });
    const generator = createHTMLGenerator({ environment, readFile });
    const full = await generator.generateFullHTML(context);
    const stream = await generator.generateHTMLStream(createSingleChunkStream(html), context);
    // Only the first way marks elements for the editor.
    const streamed = await new Response(stream).text();
    if (!overrides.options?.studioEmbed) assertEquals(streamed, full);
    return full;
  });
}

const count = (html: string, pattern: RegExp) => [...html.matchAll(pattern)].length;
const openingTag = (html: string, name: string) =>
  new RegExp(`<${name}\\b[^>]*>`).exec(html)?.[0] ?? "";

describe("the render cache with layout documents", () => {
  it("keeps the renders of servers with and without the setting apart", async () => {
    const handler = {
      projectId: "proj_1",
      projectSlug: "project",
      projectDir: "/projects/project",
      adapter: {},
      config: { directories: {}, cache: {} },
      securityConfig: null,
      releaseId: "rel_1",
      requestContext: { mode: "production", slug: "project", branch: null, token: "" },
    } as unknown as HandlerContext;
    const prefix = (on: boolean) =>
      withEnv(
        { [LAYOUT_DOCUMENTS_ENV]: on ? "1" : "" },
        () => Promise.resolve(createRenderContext(handler).cachePrefix),
      );

    const off = await prefix(false);
    const on = await prefix(true);

    assertEquals(off === on, false, "the two settings render different HTML");
    assertEquals(on, `${off}:ld`);
  });
});

describe("a layout that renders its own document", () => {
  it("becomes the page's only document", async () => {
    const html = await render(page());
    for (const tag of ["html", "head", "body", "title"]) {
      assertEquals(count(html, new RegExp(`<${tag}[\\s>]`, "g")), 1, tag);
      assertEquals(count(html, new RegExp(`</${tag}>`, "g")), 1, tag);
    }
    assertEquals(html.startsWith('<!DOCTYPE html>\n<html lang="de"'), true);
    assertEquals(/<title[^>]*>([^<]*)/.exec(html)?.[1], "Layout");
    assertEquals(count(html, /charset=/gi), 1);
    assertStringIncludes(html, `><main>Page</main></div>`);
  });

  it("stays inside the framework's document without the setting", async () => {
    const html = await render(page(), {}, { on: false });
    assertEquals(count(html, /<html[\s>]/g), 2);
    assertStringIncludes(html, page());
  });

  it("keeps everything that the framework adds to a page", async () => {
    for (const environment of ["production", "preview"] as const) {
      const options = { studioEmbed: true, projectId: "p", nonce: "n" };
      const own = await render(page(""), { options }, { environment });
      const plain = await render("<main>Page</main>", { options }, { environment });
      const added = (html: string) =>
        [
          ...html.matchAll(/<(?:script|link)\b[^>]*>/g),
        ].map(([tag]) => tag);
      assertEquals(added(own), added(plain), environment);
    }
  });

  it("keeps the attributes of the layout and of the framework", async () => {
    const html = await render(
      page("", {
        html: ` lang="de" class="a" style="margin:0"`,
        body: ` class="b" data-x="1 &gt; 0"`,
      }),
      {
        options: { colorScheme: "dark", colorSchemeFromParam: true },
        pageBundle: { frontmatter: { bodyClass: "c", lang: "fr" } } as never,
      },
    );
    const root = openingTag(html, "html");
    assertStringIncludes(root, `lang="de"`);
    assertStringIncludes(root, `class="a"`);
    assertStringIncludes(root, `data-theme="dark"`);
    assertStringIncludes(root, `margin:0; color-scheme: dark;`);
    assertStringIncludes(openingTag(html, "body"), `class="b c" data-x="1 &gt; 0"`);
  });

  it("gives metadata and Head precedence over the layout, each once", async () => {
    const head = `<meta charSet="utf-8"/><title>Layout</title>` +
      `<meta name="description" content="layout"/><meta name="viewport" content="width=500"/>` +
      `<link rel="icon" href="/own.svg"/><script>first()</script><script>second()</script>`;
    const plain = await render(page(head));
    assertStringIncludes(plain, `content="layout"`);
    assertStringIncludes(plain, `content="width=500"`);
    assertEquals(count(plain, /name="viewport"/g), 1);
    assertEquals(plain.indexOf("first()") < plain.indexOf("second()"), true);
    assertEquals(plain.indexOf(`type="importmap"`) < plain.indexOf("first()"), true);

    const html = await render(page(head), {
      pageBundle: {
        frontmatter: { title: "Page", description: "page", links: [{ rel: "me", href: "/me" }] },
      } as never,
    });
    assertEquals(/<title[^>]*>([^<]*)/.exec(html)?.[1], "Page");
    assertEquals(count(html, /<title/g), 1);
    assertEquals(count(html, /name="description"/g), 1);
    assertStringIncludes(html, `content="page"`);
    assertEquals(count(html, /href="\/me"/g), 1);
    assertStringIncludes(html, `href="/own.svg"`);
  });

  it("tells the browser which head the page shows", async () => {
    const html = await render(
      page(
        `<title>Caf&#x27;s &amp; more</title><meta name="description" content="layout"/>` +
          `<meta name="viewport" content="width=500"/>`,
      ),
      { pageBundle: { frontmatter: { description: "page" } } as never },
    );
    const payload = /"managedHeadPayload":"([^"]+)"/.exec(html)?.[1] ?? "";
    const entries = Object.fromEntries(
      deserializeManagedHeadPayload(payload).map((entry) => [
        entry.singletonKey,
        entry.content ?? Object.fromEntries(entry.attributes),
      ]),
    );
    assertEquals(entries, {
      title: "Caf's & more",
      "meta:description": { name: "description", content: "page" },
      "meta:viewport": { name: "viewport", content: "width=500" },
    });
  });

  it("does not take a page with many entries over the limit", async () => {
    const metas = (name: string, length: number) =>
      Array.from({ length }, (_, index) => ({ property: `og:${name}${index}`, content: "x" }));
    const authored = metas("a", 200)
      .map(({ property }) => `<meta property="${property}" content="x"/>`).join("");
    const html = await render(page(authored), {
      pageBundle: { frontmatter: { meta: metas("b", 100) } } as never,
    });
    assertStringIncludes(html, "og:a199");
    assertStringIncludes(html, "og:b99");
  });

  it("can be inside the island of a layout that runs in the browser", async () => {
    const island = `<div id="veryfront-page-island">`;
    const html = await render(`<meta name="a" content="b"/>${island}${page()}</div>`);
    assertEquals(count(html, /<html[\s>]/g), 1);
    assertEquals(html.indexOf(`<meta name="a"`) < html.indexOf("</head>"), true);
    assertStringIncludes(html, `>${island}<main>Page</main></div></div>`);
  });

  it("stays the page's document without the setting if it has a doctype", async () => {
    const viewport = `<meta name="viewport" content="a"/>`;
    const html = await render(
      "<!DOCTYPE html>" + page(viewport),
      { collectedMetadata: { meta: [{ name: "viewport", content: "b" }] } },
      { on: false },
    );
    assertStringIncludes(html, `<meta name="viewport" content="a"/>`);
    assertEquals(html.includes('id="root"'), false);
  });

  it("is merged with or without a doctype", async () => {
    assertEquals(await render(`<!DOCTYPE html>${page()}`), await render(page()));
  });

  it("stays the page's document in local development", async () => {
    const html = await withEnv(
      { [LAYOUT_DOCUMENTS_ENV]: "1" },
      () =>
        createHTMLGenerator({ mode: "development", isLocalProject: true })
          .generateFullHTML(createHTMLContext({ html: `<!DOCTYPE html>${page()}` })),
    );
    assertEquals(html.includes('id="root"'), false);
  });

  it("gives way to the page's own title and viewport", async () => {
    const html = await render(page(`<title>Layout</title><meta name="viewport" content="a"/>`), {
      collectedMetadata: { title: "Page", meta: [{ name: "VIEWPORT", content: "b" }] },
      layoutBundle: { frontmatter: { metadata: { title: "Nested" } } } as never,
    });
    assertEquals([...html.matchAll(/<title[^>]*>([^<]*)/g)].map((match) => match[1]), ["Page"]);
    assertEquals(
      [...html.matchAll(/<meta[^>]*name="viewport"[^>]*>/gi)].map(([tag]) =>
        /content="([^"]*)"/.exec(tag)?.[1]
      ),
      ["b"],
    );
  });

  it("reads a title whose tag has an attribute with a bracket", async () => {
    const html = await render(page(`<title data-label=">">Layout</title>`));
    const payload = /"managedHeadPayload":\s*"([^"]+)"/.exec(html)?.[1];
    const title = deserializeManagedHeadPayload(payload!)?.find(({ tagName }) =>
      tagName === "title"
    );
    assertEquals(title?.content, "Layout");
  });

  it("keeps a style value as written when the address picks a theme", async () => {
    const html = await render(page("", { html: ` style="--a:x$&amp;y"`, body: "" }), {
      options: { colorScheme: "dark", colorSchemeFromParam: true },
    });
    assertStringIncludes(openingTag(html, "html"), `style="--a:x$&amp;y; color-scheme: dark;"`);
  });

  it("keeps the order of modules that follow the import map", async () => {
    const html = await render(
      page(`<script type="module" id="start"></script><script type="module" src="/b.js"></script>`),
      {
        collectedHead: {
          metaByKey: new Map(),
          linkByKey: new Map(),
          entries: [],
          scripts: [{ id: "start", type: "module", content: "start()" }],
        } as never,
      },
    );
    const [map, start, after] = ['type="importmap"', "start()", 'src="/b.js"']
      .map((text) => html.indexOf(text));
    assertEquals(map! > 0 && map! < start! && start! < after!, true);
  });

  it("runs a script from the page's metadata once, after the content", async () => {
    const html = await render(page(), {
      collectedMetadata: { scripts: [{ content: "ready()" }] },
    });
    assertEquals(count(html, />ready\(\)</g), 1);
    assertEquals(html.indexOf("<main>") < html.indexOf(">ready()<"), true);
  });

  it("runs a module after every import map, of the layout and of Head", async () => {
    const importMap = `<script type="importmap">{"imports":{}}</script>`;
    const start = { id: "start", type: "module", content: "start()" };
    const cases = [
      { layout: `<script id="start"></script>${importMap}`, scripts: [start] },
      {
        layout: `<script id="start"></script>`,
        scripts: [{ type: "importmap", content: `{"imports":{"a":"/a.js"}}` }, start],
      },
    ];
    for (const { layout, scripts } of cases) {
      const html = await render(page(layout), {
        collectedHead: {
          metaByKey: new Map(),
          linkByKey: new Map(),
          entries: [],
          scripts,
        } as never,
      });
      assertEquals(html.lastIndexOf('type="importmap"') < html.indexOf("start()"), true);
    }
  });

  it("keeps the inner layout's tag when two layouts set it", async () => {
    const viewport = (content: string) => `<meta name="viewport" content="${content}"/>`;
    const html = await render(
      page(`<title>Outer</title><title>Inner</title>${viewport("a")}${viewport("b")}`),
    );
    assertEquals([...html.matchAll(/<title[^>]*>([^<]*)/g)].map((match) => match[1]), ["Inner"]);
    assertEquals(count(html, /name="viewport"/g), 1);
    assertStringIncludes(html, `content="b"`);
  });

  it("asks for a document navigation, which carries over what is outside the root", async () => {
    const flag = (html: string) =>
      JSON.parse(
        /<script id="veryfront-hydration-data"[^>]*>([^<]*)<\/script>/.exec(html)?.[1] ?? "{}",
      ).requiresFullDocumentNavigation;

    // Attributes, scripts and stylesheets: none of them reach the browser through a soft one.
    assertEquals(flag(await render(page())), true);
    assertEquals(flag(await render(page(`<script src="/layout.js"></script>`))), true);
    assertEquals(flag(await render(page(`<link rel="stylesheet" href="/layout.css"/>`))), true);
    assertEquals(flag(await render(page(), {}, { on: false })), undefined);
  });

  it("leaves metadata styles and scripts in a complete document as they are with the setting off", async () => {
    const html = await render(
      `<!DOCTYPE html>${page()}`,
      {
        pageInfo: {
          entity: {
            path: "/project/pages/index.tsx",
            frontmatter: {
              styles: [{ content: ".x{}" }, { href: "/a.css" }],
              scripts: [{ src: "/a.js" }, { content: "a()" }],
            },
          },
        },
        options: { nonce: "n" },
      } as never,
      { on: false },
    );
    for (const text of [".x{}</style>", "/a.css", "/a.js", "a()</script>"]) {
      assertStringIncludes(html, text);
    }
    assertEquals(count(html, /<(?:style|link|script)[^>]*data-vf-shell-head[^>]*nonce/g), 0);
  });

  it("keeps the CSP nonce on metadata styles that it moves next to the layout's tags", async () => {
    const styles = [{ content: "main{color:red}" }, { href: "/theme.css" }];
    const html = await render(page(), {
      options: { nonce: "n" },
      pageBundle: { frontmatter: { styles } } as never,
    });

    assertEquals(count(html, /<style\b[^>]*>main\{color:red\}/g), 1);
    assertStringIncludes(openingTag(html, "style"), `nonce="n"`);
    assertStringIncludes(
      /<link\b[^>]*href="\/theme\.css"[^>]*>/.exec(html)?.[0] ?? "",
      `nonce="n"`,
    );
  });

  describe("whose layout also runs in the browser", () => {
    const layout = { kind: "tsx", path: "/project/app/layout.tsx" } as never;
    const overrides = {
      nestedLayouts: [layout],
      options: { nonce: "n" },
      pageInfo: { entity: { path: "/project/pages/index.tsx", frontmatter: {} } },
    } as never;

    it("leaves out an outer layout's tag that the inner layout replaced", async () => {
      const canonical = (href: string) => `<link rel="canonical" href="${href}"/>`;
      const html = await render(
        page(
          `<title>Layout</title>${canonical("/outer")}${canonical("/inner")}` +
            `<meta name="a" content="b"/><meta name="description" content="same"/>`.repeat(2),
        ),
        overrides,
      );
      const head = html.slice(0, html.indexOf("</head>"));
      assertEquals(
        [...head.matchAll(/<link\b[^>]*rel="canonical"[^>]*href="([^"]*)"/g)].map((m) => m[1]),
        [
          "/inner",
        ],
      );
      const script = head.slice(head.indexOf("layoutTitles"));
      const overridden = JSON.parse(/overridden=(\[.*?\]);/.exec(script)?.[1] ?? "[]") as Array<
        { attributes: string[][] }
      >;
      assertEquals(
        overridden.map(({ attributes }) => Object.fromEntries(attributes).href),
        ["/outer"],
      );
    });

    it("tells its script which of the layout's tags the page replaced", async () => {
      const html = await render(
        page(
          `<title>Layout</title><meta name="description" content="layout"/>` +
            `<link rel="canonical" href="/layout"/><meta name="author" content="kept"/>`,
        ),
        {
          ...(overrides as object),
          pageBundle: {
            frontmatter: { description: "page", links: [{ rel: "canonical", href: "/page" }] },
          },
        } as never,
      );
      const script = html.slice(html.indexOf("layoutTitles"), html.indexOf("</head>"));
      type Tag = { tagName: string; attributes: string[][] };
      // Attribute order is not part of the comparison in the browser either.
      const overridden = (JSON.parse(/overridden=(\[.*?\]);/.exec(script)?.[1] ?? "[]") as Tag[])
        .map(({ tagName, attributes }) => ({ tagName, ...Object.fromEntries(attributes) }));

      assertEquals(overridden, [
        { tagName: "meta", name: "description", content: "layout" },
        { tagName: "link", rel: "canonical", href: "/layout" },
      ]);
    });

    it("tells its script about the tags of all layouts, the innermost first", async () => {
      const canonicals = ["/outer", "/middle", "/inner"]
        .map((href) => `<link rel="canonical" href="${href}"/>`).join("");
      const html = await render(page(`<title>Layout</title>${canonicals}`), {
        ...(overrides as object),
        pageBundle: { frontmatter: { links: [{ rel: "canonical", href: "/page" }] } },
      } as never);
      const overridden = /overridden=(\[.*?\]);/.exec(html)?.[1] ?? "";
      assertEquals([...overridden.matchAll(/"href","([^"]*)"/g)].map((match) => match[1]), [
        "/inner",
        "/middle",
        "/outer",
      ]);
    });

    it("gets a script that text in the title can't end", async () => {
      const head = `<title>&lt;/script&gt;</title>`;
      const html = await render(page(head), overrides);
      const script = html.slice(html.indexOf("layoutTitles"), html.indexOf("</head>"));
      assertEquals([...script.matchAll(/<\/script>/g)].length, 1);
      assertEquals(script.trimEnd().endsWith("</script>"), true);
    });

    it("keeps every title, the inner first, and the inner layout's other tags", async () => {
      const viewport = (content: string) => `<meta name="viewport" content="${content}"/>`;
      const html = await render(
        page(`<title>Outer</title>${viewport("a")}<title>Inner</title>${viewport("b")}`),
        overrides,
      );
      const titles = [...html.matchAll(/<title[^>]*>([^<]*)/g)].map((match) => match[1]);
      assertEquals(titles, ["Inner", "Outer"]);
      assertEquals(/layoutTitles=(\[.*?\])/.exec(html)?.[1], '["Outer","Inner"]');
      // React adds the outer viewport again, and the script leaves its copy without effect.
      assertEquals([...html.matchAll(/name="viewport" content="(.)"/g)].map((m) => m[1]), ["b"]);
    });

    it("gets the script only if the browser renders its head", async () => {
      const releaseAssetManifest = {
        routes: {},
        css: [],
        dependencies: {},
        modules: {
          "app/page.tsx": {
            contentHash: "a".repeat(64),
            size: 1,
            contentType: "text/javascript",
          },
        },
      } as never;
      const island = `<div id="veryfront-page-island">${page()}</div>`;
      const clientPageIsland = { clientLayoutPaths: ["/project/app/layout.tsx"] };
      const hasScript = async (html: string, options: Record<string, unknown>, source: string) => {
        const context = { nestedLayouts: [layout], options: { releaseAssetManifest, ...options } };
        const readFile = () => Promise.resolve(source);
        return (await render(html, context as never, { readFile })).includes("layoutTitles");
      };

      assertEquals(await hasScript(page(), {}, `"use client";`), true);
      assertEquals(await hasScript(page(), {}, "export {};"), false);
      assertEquals(await hasScript(page(), { releaseAssetManifest: null }, `"use client";`), false);
      assertEquals(await hasScript(island, { clientPageIsland }, `"use client";`), true);
      assertEquals(await hasScript(page(), { clientPageIsland }, `"use client";`), false);
    });
  });

  it("is left as it is when it is not one complete document", async () => {
    for (
      const html of [
        "<html><main>No body</main></html>",
        "<html><body>One</body></html><p>After</p>",
        "<html-viewer></html-viewer>",
        `<p>Before</p><div id="veryfront-page-island">${page()}</div>`,
      ]
    ) {
      assertStringIncludes(await render(html), html);
      assertEquals(await render(html), await render(html, {}, { on: false }));
    }
  });
});

describe("page data with layout documents", () => {
  const ordinary = "export default function About() { return <main>About</main>; }";
  const document = 'export default () => <html lang="de"><body>About</body></html>';

  async function navigation(
    on: boolean,
    files: Record<string, string>,
  ): Promise<boolean | undefined> {
    return await withTestContext("layout-documents-page-data", async ({ projectDir }) => {
      for (const [path, source] of Object.entries(files)) {
        await mkdir(dirname(join(projectDir, path)), { recursive: true });
        await writeTextFile(join(projectDir, path), source);
      }
      return await withEnv({ [LAYOUT_DOCUMENTS_ENV]: on ? "1" : "" }, async () => {
        const url = new URL("http://localhost/about");
        const renderer = await createRenderer({ projectDir, mode: "production" });
        const data = await runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () => renderer.resolvePageData("about", { url, request: new Request(url) }),
        );
        return data.requiresFullDocumentNavigation;
      });
    });
  }

  function pageDataNavigation(on: boolean, layout: string) {
    return navigation(on, {
      "app/layout.tsx": `export default function RootLayout({ children }) { return ${layout}; }`,
      "app/about/page.tsx": ordinary,
    });
  }

  it("loads a document for a page with no layout or a pass-through layout", async () => {
    assertEquals(await navigation(true, { "pages/about.tsx": ordinary }), undefined);
    assertEquals(await navigation(true, { "pages/about.tsx": document }), true);
    assertEquals(
      await navigation(true, {
        "app/layout.tsx": "export default ({ children }) => <>{children}</>",
        "app/about/page.tsx": document,
      }),
      true,
    );
  });

  it("loads a document for a Pages Router App but ignores it for App Router pages", async () => {
    const wrapper = {
      "components/app.tsx": "export default ({ children }) => <html><body>{children}</body></html>",
    };
    assertEquals(await navigation(true, { ...wrapper, "pages/about.tsx": ordinary }), true);
    assertEquals(await navigation(false, { ...wrapper, "pages/about.tsx": ordinary }), undefined);
    assertEquals(await navigation(true, { ...wrapper, "app/about/page.tsx": ordinary }), undefined);
  });

  it("keeps ordinary layouts on the same document", async () => {
    assertEquals(await pageDataNavigation(true, "<>{children}</>"), undefined);
    assertEquals(await pageDataNavigation(true, "<main>{children}</main>"), undefined);
  });

  it("loads the layout's document only with the setting on", async () => {
    const layout = '<html lang="de"><body>{children}</body></html>';
    assertEquals(await pageDataNavigation(true, layout), true);
    assertEquals(await pageDataNavigation(false, layout), undefined);
  });
});
