import { getLocalIslandTag } from "#veryfront/rendering/rsc/page-island.ts";
import { isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import "#veryfront/schemas/_test-setup.ts";
import { registerTailwindExtension } from "#veryfront/html/styles-builder/__tests__/css-processor-setup.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertMatch,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { unregister } from "#veryfront/extensions/contracts.ts";
import { CSSProcessorName } from "#veryfront/extensions/css/index.ts";
import {
  RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG,
} from "#veryfront/release-assets/constants.ts";
import {
  clearReleaseAssetManifestCache,
  registerManifestFetcherForRelease,
} from "#veryfront/release-assets/manifest-cache.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import { FSAdapterWrapper } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { clearCSSCache, getCSSByHash } from "#veryfront/html/styles-builder/index.ts";
import {
  HTMLGenerator,
  type HTMLGeneratorConfig,
  resolveErrorContentSourceEnvironment,
  resolveErrorContentSourceParameters,
  resolveRenderEnvironment,
} from "./html.ts";
import { buildHeadElements, mergeFrontmatter } from "./html-head.ts";
import {
  deserializeManagedHeadPayload,
  managedHeadDescriptorToTransportEntry,
} from "#veryfront/html/managed-head-protocol.ts";
import { mergeImportedCSS } from "./html-imported-css.ts";
import {
  getCSSImportReferences,
  registerCSSImport,
  runWithCSSCollector,
} from "#veryfront/modules/react-loader/css-import-collector.ts";
import { StreamTimeoutError } from "../utils/stream-utils.ts";
import { getProdHydrationModulePath } from "#veryfront/html/hydration-script-builder/prod-scripts.ts";
import { isProdHydrationModulePath } from "#veryfront/html/hydration-script-builder/prod-path.ts";
import {
  createHTMLContext,
  createHTMLGenerator,
  createMockAdapter,
  createSingleChunkStream,
} from "./html.test-helpers.ts";

type Head = {
  metas: Array<{ name?: string; property?: string; content?: string }>;
  links: Array<Record<string, string | null | undefined>>;
  styles: string[];
};

const REACT_HASH = "e".repeat(64);
const REACT_CDN_URL = "https://esm.sh/react@19.2.4?target=es2022&deps=csstype@3.2.3";
const PIN_KEY_A = "on:z7bg3qnfgtcb";
const PIN_KEY_B = "on:3w5e11264sgsf";

function releaseManifest(): ReleaseAssetManifest {
  return {
    schemaVersion: 2,
    projectId: "p",
    releaseId: "rel-1",
    releaseVersion: 1,
    manifestVersion: 1,
    builderVersion: "0.1.800",
    sourceContentHash: "a".repeat(64),
    createdAt: "2026-06-12T00:00:00.000Z",
    assetBasePath: "/_vf/assets",
    modules: {},
    css: [],
    routes: {},
    dependencies: {
      [REACT_CDN_URL]: {
        contentHash: REACT_HASH,
        size: 1,
        contentType: "text/javascript",
      },
    },
    dependencyMode: "immutable",
  };
}

describe("HTMLGenerator helpers", () => {
  const originalDependencyFlag = getHostEnv(RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG);

  afterEach(() => {
    setEnv(RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG, originalDependencyFlag ?? "");
    clearReleaseAssetManifestCache();
    clearCSSCache();
  });

  it("uses the configured production environment when a request omits it", () => {
    assertEquals(resolveRenderEnvironment(undefined, "production"), "production");
    assertEquals(resolveRenderEnvironment("preview", "production"), "preview");
  });

  it("uses a valid preview content identity for release-less hosted production errors", () => {
    assertEquals(
      resolveErrorContentSourceEnvironment(false, "production", undefined),
      "preview",
    );
    assertEquals(
      resolveErrorContentSourceEnvironment(false, "production", "release-1"),
      "production",
    );
    assertEquals(
      resolveErrorContentSourceEnvironment(true, "production", undefined),
      "production",
    );
  });

  it("derives hosted production error identity from a release content source", () => {
    assertEquals(
      resolveErrorContentSourceParameters(
        false,
        "production",
        undefined,
        { contentSourceId: "release-release-123" },
      ),
      {
        environment: "production",
        contentSourceEnvironment: "production",
        releaseId: "release-123",
      },
    );
  });

  describe("buildHeadElements", () => {
    it("should return empty string for undefined head", () => {
      assertEquals(buildHeadElements(undefined), { scripts: "", other: "" });
    });

    it("should return empty string for empty head", () => {
      assertEquals(buildHeadElements({ metas: [], links: [], styles: [], scripts: [] } as any), {
        scripts: "",
        other: "",
      });
    });

    it("should preserve description meta tags for exact Head adoption", () => {
      const head: Head = {
        metas: [{ name: "description", content: "A description" }],
        links: [],
        styles: [],
      };
      assertEquals(
        buildHeadElements({ ...head, scripts: [] } as any).other,
        '<meta data-vf-head="true" content="A description" name="description">',
      );
    });

    it("should render meta tags with name attribute", () => {
      const head: Head = {
        metas: [{ name: "viewport", content: "width=device-width" }],
        links: [],
        styles: [],
      };
      const result = buildHeadElements({ ...head, scripts: [] } as any).other;
      assertEquals(result.includes('name="viewport"'), true);
      assertEquals(result.includes('content="width=device-width"'), true);
    });

    it("should render meta tags with property attribute (OpenGraph)", () => {
      const head: Head = {
        metas: [{ property: "og:title", content: "My Page" }],
        links: [],
        styles: [],
      };
      const result = buildHeadElements({ ...head, scripts: [] } as any).other;
      assertEquals(result.includes('property="og:title"'), true);
      assertEquals(result.includes('content="My Page"'), true);
    });

    it("should render link tags filtering null values", () => {
      const head: Head = {
        metas: [],
        links: [{ rel: "stylesheet", href: "/style.css", integrity: null }],
        styles: [],
      };
      const result = buildHeadElements({ ...head, scripts: [] } as any).other;
      assertEquals(result.includes('rel="stylesheet"'), true);
      assertEquals(result.includes('href="/style.css"'), true);
      assertEquals(result.includes("integrity"), false);
    });

    it("escapes collected head attributes and neutralizes raw text closing tags", () => {
      const result = buildHeadElements({
        metas: [
          {
            name: `viewport" onmouseover="alert(1)`,
            content: `" < > &`,
          },
        ],
        links: [
          {
            rel: `stylesheet" onload="alert(1)`,
            href: `/style.css?x="<&`,
          },
        ],
        styles: [`body:after{content:"</style><style>body{color:red}</style>"}`],
        scripts: [
          {
            id: `head" onload="alert(1)`,
            content: `globalThis.value="</script><script>alert(1)</script>"`,
          },
        ],
      } as any);

      assertEquals(result.other.includes('name="viewport" onmouseover="alert(1)"'), false);
      assertEquals(result.other.includes('rel="stylesheet" onload="alert(1)"'), false);
      assertEquals(result.scripts.includes('id="head" onload="alert(1)"'), false);
      assertEquals(result.scripts.includes("</script><script>alert(1)</script>"), false);
      assertEquals(result.other.includes("</style><style>body{color:red}</style>"), false);
      assertEquals(result.other.includes('content="&quot; &lt; &gt; &amp;"'), true);
      assertEquals(
        result.other.includes('name="viewport&quot; onmouseover=&quot;alert(1)"'),
        true,
      );
      assertEquals(
        result.other.includes('rel="stylesheet&quot; onload=&quot;alert(1)"'),
        true,
      );
      assertEquals(result.scripts.includes('id="head&quot; onload=&quot;alert(1)"'), true);
      assertEquals(result.scripts.includes("<\\/script><script>alert(1)<\\/script>"), true);
      assertEquals(result.other.includes("<\\/style><style>body{color:red}<\\/style>"), true);
    });

    it("should render style tags", () => {
      const head: Head = {
        metas: [],
        links: [],
        styles: [".body { color: red; }", ".header { font-size: 2rem; }"],
      };
      const result = buildHeadElements({ ...head, scripts: [] } as any).other;
      assertEquals(
        result.includes('<style data-vf-head="true">.body { color: red; }</style>'),
        true,
      );
      assertEquals(
        result.includes(
          '<style data-vf-head="true">.header { font-size: 2rem; }</style>',
        ),
        true,
      );
    });

    it("should combine multiple metas, links, and styles", () => {
      const head: Head = {
        metas: [
          { name: "viewport", content: "width=device-width" },
          { property: "og:title", content: "Title" },
        ],
        links: [{ rel: "icon", href: "/favicon.ico" }],
        styles: [".body { margin: 0; }"],
      };
      const result = buildHeadElements({ ...head, scripts: [] } as any).other;
      assertEquals(result.includes("<meta"), true);
      assertEquals(result.includes("<link"), true);
      assertEquals(result.includes('<style data-vf-head="true">'), true);
    });
  });

  describe("mergeFrontmatter", () => {
    it("should merge page entity frontmatter, page bundle frontmatter, and collected metadata", () => {
      const context = {
        pageInfo: { entity: { frontmatter: { title: "Page Title" } } },
        pageBundle: { frontmatter: { author: "Author" } },
        collectedMetadata: { custom: "value" },
      };
      const result = mergeFrontmatter(context);
      assertEquals(result.title, "Page Title");
      assertEquals(result.author, "Author");
      assertEquals(result.custom, "value");
    });

    it("should let later sources override earlier ones", () => {
      const context = {
        pageInfo: { entity: { frontmatter: { title: "From Entity" } } },
        pageBundle: { frontmatter: { title: "From Bundle" } },
        collectedMetadata: { title: "From Metadata" },
      };
      const result = mergeFrontmatter(context);
      assertEquals(result.title, "From Metadata");
    });

    it("should handle missing frontmatter gracefully", () => {
      const context = {
        pageInfo: { entity: { frontmatter: undefined } },
        pageBundle: {},
        collectedMetadata: undefined,
      };
      const result = mergeFrontmatter(context);
      assertExists(result);
    });

    it("should handle empty objects", () => {
      const context = {
        pageInfo: { entity: { frontmatter: {} } },
        pageBundle: { frontmatter: {} },
        collectedMetadata: {},
      };
      const result = mergeFrontmatter(context);
      assertEquals(Object.keys(result).length, 0);
    });
  });

  describe("HTMLGeneratorConfig type", () => {
    it("should accept valid config", () => {
      const config: Partial<HTMLGeneratorConfig> = {
        projectDir: "/project",
        mode: "development",
      };
      assertEquals(config.projectDir, "/project");
      assertEquals(config.mode, "development");
    });

    it("should accept production mode", () => {
      const config: Partial<HTMLGeneratorConfig> = { mode: "production" };
      assertEquals(config.mode, "production");
    });
  });

  describe("HTMLGenerator constructor", () => {
    it("should create an instance with mock config", () => {
      const generator = createHTMLGenerator({
        mode: "development",
        readFile: async () => "",
      });

      assertExists(generator);
    });
  });

  describe("generateFullHTML", () => {
    it("uses the hydration runtime baked into an aged release", async () => {
      const agedRuntimePath = "/_veryfront/hydration-runtime.1a2b3c4d.js";
      const adapter = createMockAdapter(async (path: string) =>
        path.endsWith("/app/page.tsx") ? "'use client';" : ""
      );
      adapter.fs.readDir = async function* (path: string) {
        if (path !== "/project/custom-output/_veryfront") return;
        yield {
          name: agedRuntimePath.slice("/_veryfront/".length),
          isFile: true,
          isDirectory: false,
          isSymlink: false,
        };
      };
      const generator = new HTMLGenerator({
        projectDir: "/project",
        adapter: adapter as any,
        config: { build: { outDir: "custom-output" } } as any,
        mode: "production",
        isLocalProject: false,
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        html: "<main>Existing release</main>",
        options: {
          environment: "production",
          releaseId: "release-aged",
        },
      }));

      assertStringIncludes(html, `src="${agedRuntimePath}"`);
      assertStringIncludes(html, `rel="modulepreload" href="${agedRuntimePath}"`);
      assertEquals(html.includes(getProdHydrationModulePath()), false);
    });

    it("uses the hydration runtime baked into an aged release for full documents", async () => {
      const agedRuntimePath = "/_veryfront/hydration-runtime.2b3c4d5e.js";
      const adapter = createMockAdapter(async (path: string) =>
        path.endsWith("/app/page.tsx") ? "'use client';" : ""
      );
      adapter.fs.readDir = async function* (path: string) {
        if (path !== "/project/custom-output/_veryfront") return;
        yield {
          name: agedRuntimePath.slice("/_veryfront/".length),
          isFile: true,
          isDirectory: false,
          isSymlink: false,
        };
      };
      const generator = new HTMLGenerator({
        projectDir: "/project",
        adapter: adapter as any,
        config: { build: { outDir: "custom-output" } } as any,
        mode: "production",
        isLocalProject: false,
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        options: {
          environment: "production",
          releaseId: "release-aged",
        },
      }));

      assertStringIncludes(html, `src="${agedRuntimePath}"`);
      assertEquals(html.includes(getProdHydrationModulePath()), false);
    });

    it("keeps the RSC boot script for standalone production full documents", async () => {
      const generator = createHTMLGenerator({
        mode: "production",
        readFile: async (path) => path.endsWith("/app/page.tsx") ? "'use client';" : "",
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        options: {
          environment: "production",
          releaseId: "standalone-dev",
        },
      }));

      assertStringIncludes(html, 'src="/_veryfront/rsc/client.js"');
      assertEquals(html.includes(getProdHydrationModulePath()), false);
    });

    it("hydrates a local document with its layout providers and page data inside the body", async () => {
      const layout = "/project/app/layout.tsx";
      const html = await createHTMLGenerator({
        mode: "development",
        isLocalProject: true,
        readFile: async (path) => path.endsWith("/app/page.tsx") ? "'use client';" : "",
      }).generateFullHTML(createHTMLContext({
        html:
          '<!DOCTYPE html><html lang="de"><head><meta name="robots" content="all"/></head><body class="own"><main>Hello</main></body></html>',
        nestedLayouts: [{ kind: "tsx", path: layout, componentPath: layout }],
        options: {
          props: { greeting: "hello" },
          layoutProps: { "app/layout.tsx": { theme: "docs" } },
        },
      }));

      assertStringIncludes(html, '<body class="own"><script id="veryfront-hydration-data"');
      assertStringIncludes(html, '<div id="veryfront-page-island"><main>Hello</main></div>');
      assertStringIncludes(html, '<meta data-vf-shell-head="true" name="robots" content="all"/>');
      const payload = /<script id="veryfront-hydration-data"[^>]*>([\s\S]*?)<\/script>/.exec(html)
        ?.[1];
      assertExists(payload);
      const data = JSON.parse(payload);
      assertEquals(data.clientModuleStrategy, "fs");
      assertEquals(data.isolatedClientPage, true);
      assertEquals(data.props, { greeting: "hello" });
      assertEquals(data.layouts, [{ kind: "tsx", path: "app/layout.tsx" }]);
      assertEquals(data.layoutProps, { "app/layout.tsx": { theme: "docs" } });
      assertStringIncludes(html, 'src="/_veryfront/hmr.js"');
      assertEquals(html.includes("/_veryfront/rsc/client.js"), false);
    });

    it("keeps async layout markup and data outside the streamed client island", async () => {
      const generator = createHTMLGenerator({
        mode: "development",
        isLocalProject: true,
        readFile: async () => "'use client';",
      });
      const tag = getLocalIslandTag();
      const island = `<${tag} data-start="1"><main>Hello</main></${tag}>`;
      const context = createHTMLContext({
        nestedLayouts: ["app/layout.tsx", "app/docs/layout.tsx"].map((path) => ({
          kind: "tsx",
          componentPath: "/project/" + path,
        })),
        options: {
          layoutProps: {
            "app/layout.tsx": { title: "outer data" },
            "app/docs/layout.tsx": { title: "inner data" },
          },
        },
      });
      const stream = await generator.generateHTMLStream(
        createSingleChunkStream(
          `<!DOCTYPE html><html><head></head><body><header>Server</header>${island}</body></html>`,
        ),
        context,
      );
      const html = await new Response(stream).text();
      assertStringIncludes(
        html,
        '<header>Server</header><div id="veryfront-page-island"><main>Hello</main></div>',
      );
      assertEquals(html.includes(tag), false);
      assertEquals(html.includes("outer data"), false);
      assertStringIncludes(html, "inner data");
      assertStringIncludes(html, '"layouts":[{"kind":"tsx","path":"app/docs/layout.tsx"}]');

      const fragment = await generator.generateFullHTML({
        ...context,
        html: `<div>${island}</div>`,
      });
      assertStringIncludes(fragment, "<div><main>Hello</main></div>");
      assertEquals(fragment.includes(tag), false);
      assertEquals(fragment.includes('id="veryfront-page-island"'), false);
      assertStringIncludes(fragment, "outer data");
    });

    it("seeds full-document client boundaries with page context and no server layout props", async () => {
      const props = { greeting: "hello </script><b>" };
      const frontmatter = { title: "Introduction" };
      const headings = [{ id: "intro", text: "Introduction", level: 1 }];
      const html = await createHTMLGenerator().generateFullHTML(createHTMLContext({
        pageBundle: { compiledCode: "", frontmatter, headings },
        nestedLayouts: [{ kind: "tsx", path: "/project/app/layout.tsx" }],
        options: {
          clientBoundaries: true,
          params: { id: "7" },
          props,
          layoutProps: { "app/layout.tsx": { audience: "server" } },
        },
      }));

      const payload = /<script id="veryfront-hydration-data"[^>]*>([\s\S]*?)<\/script>/.exec(html);
      assertExists(payload?.[1]);
      const data = JSON.parse(payload[1]);
      assertEquals(data.props, props);
      assertEquals(data.frontmatter, frontmatter);
      assertEquals(data.headings, headings);
      assertEquals(data.params, { id: "7" });
      assertEquals(data.clientBoundaries, true);
      assertEquals(data.layoutProps, undefined);
      assertEquals(data.isolatedClientPage, undefined);
      assertStringIncludes(html, 'src="/_veryfront/rsc/client.js"');
    });

    it("starts a page island in a full document with the hydration runtime", async () => {
      for (const mode of ["production", "development"] as const) {
        const html = await createHTMLGenerator({
          mode,
          readFile: async (path) => path.endsWith("/app/page.tsx") ? "'use client';" : "",
        }).generateFullHTML(createHTMLContext({
          options: {
            environment: mode === "production" ? "production" : "preview",
            params: { id: "7" },
            props: { greeting: "hello", script: "</script><b>" },
            clientPageIsland: { clientLayoutPaths: [], hasServerLayouts: true },
          },
        }));

        const data =
          /<script id="veryfront-hydration-data" type="application\/json"[^>]*>([\s\S]*?)<\/script>/
            .exec(html);
        assertExists(data?.[1]);
        const hydrationData = JSON.parse(data[1]);
        assertEquals(hydrationData.isolatedClientPage, true);
        assertEquals(hydrationData.params, { id: "7" });
        assertEquals(hydrationData.props.greeting, "hello");
        assertEquals(hydrationData.props.script, "</script><b>");
        const scripts = Array.from(
          html.matchAll(/<script type="module" src="([^"]+)"/g),
          (m) => m[1]!,
        );
        assertEquals(scripts.filter(isProdHydrationModulePath).length, 1);
        assertEquals(html.includes("/_veryfront/rsc/client.js"), false);
        assertEquals(html.match(/<html/g)?.length, 1);
      }
    });

    const emptyHead = {
      title: undefined,
      description: undefined,
      metas: [],
      links: [],
      styles: [],
      scripts: [],
    };
    const documentWithHead = (head: string, body = "<main>Page</main>") =>
      `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
    const headOf = (html: string) => html.slice(html.indexOf("<head>"), html.indexOf("</head>"));

    it("adds React Head entries to the head of a full document", async () => {
      const html = await createHTMLGenerator().generateFullHTML(createHTMLContext({
        html: documentWithHead(
          '<title>Layout</title><meta name="description" content="Layout"><meta name="layout" content="kept">',
        ),
        collectedHead: {
          ...emptyHead,
          title: "Page & more",
          metas: [{ name: "description", content: "Page" }, { name: "page", content: "added" }],
          links: [{ rel: "canonical", href: "/page" }],
          styles: ["main { color: red }"],
          scripts: [{ content: "window.fromHead = true" }],
        },
        options: { nonce: "nonce-1" },
      }));
      const head = headOf(html);

      assertEquals(head.match(/<title[^>]*>[^<]*/g), [
        '<title data-vf-head="true">Page &amp; more',
      ]);
      assertEquals(head.match(/content="[^"]*" name="description"/g), [
        'content="Page" name="description"',
      ]);
      assertEquals(head.includes('content="Layout"'), false);
      assertStringIncludes(head, '<meta name="layout" content="kept">');
      assertStringIncludes(head, 'content="added" name="page"');
      assertStringIncludes(head, 'href="/page" rel="canonical"');
      assertStringIncludes(head, "main { color: red }");
      assertMatch(head, /<script [^>]*nonce="nonce-1"[^>]*>window\.fromHead = true<\/script>/);
      assertEquals(head.indexOf("importmap") < head.indexOf("window.fromHead"), true);
    });

    it("keeps the head valid when React Head is rendered inside it", async () => {
      const marker = '<div data-veryfront-head="1" style="display:none"></div>';
      const html = await createHTMLGenerator().generateFullHTML(createHTMLContext({
        html: documentWithHead(`${marker}<meta name="layout" content="kept">${marker}`),
        collectedHead: { ...emptyHead, title: "Page" },
      }));

      assertEquals(headOf(html).includes("<div"), false);
      assertStringIncludes(headOf(html), '<meta name="layout" content="kept">');
      assertStringIncludes(html, `<body>${marker}${marker}<main>Page</main>`);
    });

    it("shows the metadata of a page in a full document", async () => {
      const generate = (head: string, collectedMetadata: Record<string, unknown>) =>
        createHTMLGenerator().generateFullHTML(createHTMLContext({
          html: documentWithHead(head),
          collectedMetadata,
        })).then(headOf);
      const titles = (head: string) => head.match(/<title[^>]*>[^<]*/g);
      const shellTitle = '<title data-vf-shell-head="true">';

      const declared = await generate("<title>Layout</title>", {
        title: "Page",
        description: "About the page",
        og: { title: "Shared" },
        icons: [{ href: "/icon.png" }],
      });
      assertEquals(titles(declared), [`${shellTitle}Page`]);
      assertStringIncludes(declared, 'name="description" content="About the page"');
      assertStringIncludes(declared, 'property="og:title" content="Shared"');
      assertStringIncludes(declared, 'rel="icon" href="/icon.png"');
      assertStringIncludes(declared, 'name="viewport"');

      const authored = await generate(
        '<title>Layout</title><meta name="viewport" content="width=500">',
        {},
      );
      assertEquals(titles(authored), ["<title>Layout"]);
      assertEquals(authored.match(/name="viewport" content="[^"]*"/g), [
        'name="viewport" content="width=500"',
      ]);
      assertEquals(titles(await generate("", {})), [`${shellTitle}Veryfront App`]);
    });

    it("keeps the author's text around a placeholder", async () => {
      const head = headOf(
        await createHTMLGenerator().generateFullHTML(createHTMLContext({
          html: documentWithHead(
            '<title>{{title}} | Site</title><meta name="description" content="{{description}} on Site">',
          ),
          collectedMetadata: { title: "Page", description: "About $&" },
        })),
      );

      assertEquals(head.match(/<title[^>]*>[^<]*/g), ["<title>Page | Site"]);
      assertEquals(head.match(/name="description" content="[^"]*"/g), [
        'name="description" content="About $&amp; on Site"',
      ]);
    });

    it("replaces an authored script and theme color with the same identity", async () => {
      const head = headOf(
        await createHTMLGenerator().generateFullHTML(createHTMLContext({
          html: documentWithHead(
            '<script src="/a.js?x=1&#38;y=2"></script><script src="/b.js"></script><meta name="theme-color" media="(width &gt; 1px)" content="red">',
          ),
          collectedHead: {
            ...emptyHead,
            metas: [{ name: "theme-color", media: "(width > 1px)", content: "blue" }],
            scripts: [{ src: "/a.js?x=1&y=2", async: "" }],
          },
        })),
      );

      // The replacement stays before the script that may depend on it.
      assertEquals(head.match(/src="\/[ab]\.js/g), ['src="/a.js', 'src="/b.js']);
      assertEquals(head.match(/content="(?:red|blue)"/g), ['content="blue"']);
    });

    it("adds a module that replaces an authored script after the import map", async () => {
      const head = headOf(
        await createHTMLGenerator().generateFullHTML(createHTMLContext({
          html: documentWithHead('<script id="start"></script>'),
          collectedHead: {
            ...emptyHead,
            scripts: [{ id: "start", type: "module", content: 'import "react";' }],
          },
        })),
      );

      assertEquals(head.match(/id="start"/g)?.length, 1);
      assert(head.indexOf('type="importmap"') < head.indexOf('id="start"'));
    });

    it("lets a page island take over authored tags in the browser", async () => {
      const html = documentWithHead('<title>Layout</title><meta name="layout" content="kept">');
      const generate = (options: Record<string, unknown>) =>
        createHTMLGenerator().generateFullHTML(createHTMLContext({ html, options })).then(headOf);

      const island = await generate({ clientPageIsland: { clientLayoutPaths: [] } });
      assertStringIncludes(island, '<title data-vf-shell-head="true">Layout</title>');
      assertStringIncludes(island, '<meta name="layout" content="kept">');
      assertStringIncludes(await generate({}), "<title>Layout</title>");
    });

    it("keeps the head open when a placeholder stands before a Head entry", async () => {
      const marker = '<div data-veryfront-head="1" style="display:none"></div>';
      for (const name of ["meta", "links", "styles", "scripts"]) {
        const html = await createHTMLGenerator().generateFullHTML(createHTMLContext({
          html: documentWithHead(`{{${name}}}${marker}<link rel="canonical" href="/layout">`),
          collectedMetadata: {
            description: "About",
            links: [{ rel: "canonical", href: "/page" }],
          },
        }));

        assertEquals(headOf(html).includes("data-veryfront-head"), false, name);
        assertStringIncludes(html, `<body>${marker}<main>Page</main>`);
        assertEquals(headOf(html).includes('href="/layout"'), name === "links", name);
      }
    });

    it("does not repeat metadata that a placeholder shows", async () => {
      const html = await createHTMLGenerator().generateFullHTML(createHTMLContext({
        html: documentWithHead("<title>{{title}}</title>{{meta}}{{links}}{{styles}}{{scripts}}"),
        collectedMetadata: {
          title: "Page",
          description: "About",
          meta: [{ name: "extra", content: "one" }],
          links: [{ rel: "preconnect", href: "https://example.com" }],
          styles: [{ content: ".once {}" }],
          scripts: [{ content: "window.once = 1" }],
        },
      }));

      for (
        const text of [
          "<title",
          'name="description"',
          'name="extra"',
          "preconnect",
          ".once",
          ".once =",
        ]
      ) {
        assertEquals(headOf(html).split(text).length - 1, 1 + Number(text === ".once"), text);
      }
    });

    it("does not hydrate full documents for non-prologue use-client text", async () => {
      const serverSources = [
        "// 'use client';\nexport default function Page() {}",
        "export default function Page() {\n  'use client';\n}",
        "import React from 'react';\n'use client';\nexport default function Page() {}",
      ];

      for (const pageSource of serverSources) {
        const html = await createHTMLGenerator({
          readFile: async (path: string) => path.endsWith("/app/page.tsx") ? pageSource : "",
        }).generateFullHTML(createHTMLContext());

        assertEquals(html.includes('id="veryfront-hydration-data"'), false);
        assertEquals(html.includes("/_veryfront/hydration-runtime.js"), false);
      }
    });

    it("selects client modules from project trust instead of render mode", async () => {
      const readFile = async () => `'use client';`;
      const remoteDevelopmentHtml = await createHTMLGenerator({
        mode: "development",
        isLocalProject: false,
        readFile,
      }).generateFullHTML(createHTMLContext({ options: { environment: "preview" } }));
      const localProductionHtml = await createHTMLGenerator({
        mode: "production",
        isLocalProject: true,
        readFile,
      }).generateFullHTML(createHTMLContext({ options: { environment: "preview" } }));

      const parseHydrationData = (html: string) => {
        const payload = html.match(
          /<script id="veryfront-hydration-data" type="application\/json"[^>]*>([\s\S]*?)<\/script>/,
        )?.[1];
        assertExists(payload);
        return JSON.parse(payload) as { clientModuleStrategy?: string };
      };

      assertEquals(parseHydrationData(remoteDevelopmentHtml).clientModuleStrategy, "rsc-module");
      assertEquals(parseHydrationData(localProductionHtml).clientModuleStrategy, "fs");
    });

    it("publishes only client-owned layouts for an isolated page island", async () => {
      const generator = createHTMLGenerator({
        mode: "production",
        isLocalProject: false,
      });
      const serverLayoutPath = "/project/app/layout.tsx";
      const clientLayoutPath = "/project/app/dashboard/layout.tsx";

      const html = await generator.generateFullHTML(createHTMLContext({
        html:
          '<main id="server-layout"><div id="veryfront-page-island"><button>Count: 0</button></div></main>',
        nestedLayouts: [
          { kind: "tsx", path: serverLayoutPath, componentPath: serverLayoutPath },
          { kind: "tsx", path: clientLayoutPath, componentPath: clientLayoutPath },
        ],
        options: {
          environment: "production",
          clientPageIsland: {
            clientLayoutPaths: [clientLayoutPath],
            hasServerLayouts: true,
          },
          layoutProps: {
            "app/layout.tsx": { audience: "server" },
            "app/dashboard/layout.tsx": { theme: "docs" },
          },
        },
      }));

      const payload = html.match(
        /<script id="veryfront-hydration-data" type="application\/json"[^>]*>([\s\S]*?)<\/script>/,
      )?.[1];
      assertExists(payload);
      const hydrationData = JSON.parse(payload) as {
        isolatedClientPage?: boolean;
        layouts?: Array<{ kind?: string; path?: string }>;
        layoutProps?: Record<string, Record<string, unknown>>;
      };

      assertEquals(hydrationData.isolatedClientPage, true);
      assertEquals(hydrationData.layouts, [{
        kind: "tsx",
        path: "app/dashboard/layout.tsx",
      }]);
      assertEquals(hydrationData.layoutProps, {
        "app/dashboard/layout.tsx": { theme: "docs" },
      });
    });

    it("forwards nonce when injecting import maps into full HTML documents", async () => {
      const generator = createHTMLGenerator({
        readFile: async () => `'use client';`,
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        options: { nonce: "nonce-123" },
      }));

      assertEquals(html.includes('<script type="importmap" nonce="nonce-123">'), true);
    });

    it("keeps the import map and hydration payload on historical snapshot A after B", async () => {
      const generator = createHTMLGenerator({
        readFile: async (path: string) => path.endsWith("/app/page.tsx") ? `'use client';` : "",
      });
      const renderSnapshot = (
        key: string,
        react: string,
      ) =>
        generator.generateFullHTML(createHTMLContext({
          options: {
            environment: "production",
            dependencyPinningCacheKey: key,
            dependencyPinningDependencies: { react },
          },
        }));

      const snapshotBHtml = await renderSnapshot(PIN_KEY_B, "^19.0.0");
      const snapshotAHtml = await renderSnapshot(PIN_KEY_A, "^18.3.1");
      const parseImportMap = (html: string) => {
        const json = html.match(
          /<script type="importmap"[^>]*>([\s\S]*?)<\/script>/,
        )?.[1];
        assertExists(json);
        return JSON.parse(json).imports as Record<string, string>;
      };
      const parseHydrationData = (html: string) => {
        const json = html.match(
          /<script id="veryfront-hydration-data" type="application\/json"[^>]*>([\s\S]*?)<\/script>/,
        )?.[1];
        assertExists(json);
        return JSON.parse(json) as { dependencyPinningCacheKey?: string };
      };

      assertStringIncludes(
        parseImportMap(snapshotBHtml).react!,
        isNode || isBun ? "react@19.2.4" : "react@19.0.0",
      );
      assertStringIncludes(parseImportMap(snapshotAHtml).react!, "react@18.3.1");
      assertEquals(
        parseHydrationData(snapshotAHtml).dependencyPinningCacheKey,
        PIN_KEY_A,
      );
    });

    it("treats an undefined manifest option as absent for full HTML import maps", async () => {
      setEnv(RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG, "1");
      registerManifestFetcherForRelease(
        "rel-1",
        () => Promise.resolve({ state: "ready", manifest_version: 1, manifest: releaseManifest() }),
      );
      const generator = createHTMLGenerator({
        readFile: async (path: string) => path.endsWith("/app/page.tsx") ? `'use client';` : "",
        readDir: async function* () {
          yield {
            name: getProdHydrationModulePath().slice("/_veryfront/".length),
            isFile: true,
            isDirectory: false,
            isSymlink: false,
          };
        },
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        options: {
          environment: "production",
          releaseId: "rel-1",
          releaseAssetManifest: undefined,
        },
      }));

      assertStringIncludes(html, `/_vf/assets/${REACT_HASH}.js`);
    });

    it("injects preview utility CSS into full HTML documents for preview rendering", async () => {
      const mockAdapter = createMockAdapter(async () => `'use client';`);

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        options: { environment: "preview" },
      }));

      assertEquals(html.includes('id="vf-project-css"'), true);
      assertEquals(html.includes('/_vf_styles/styles.css"'), true);
    });

    it("uses configured preview rendering for full HTML when the request omits it", async () => {
      const generator = createHTMLGenerator({
        environment: "preview",
        readFile: async () => `'use client';`,
      });

      const html = await generator.generateFullHTML(createHTMLContext());

      assertEquals(html.includes('id="vf-project-css"'), true);
      assertEquals(html.includes('/_vf_styles/styles.css"'), true);
    });

    it("does not activate production CSS when a legacy request omits its environment", async () => {
      unregister(CSSProcessorName);
      try {
        const generator = createHTMLGenerator({
          environment: "production",
          readFile: async (path: string) => path.endsWith("/app/page.tsx") ? `'use client';` : "",
        });

        const html = await generator.generateFullHTML(createHTMLContext());

        assertEquals(html.includes('id="vf-project-css"'), false);
        assertEquals(html.includes("/_vf/css/"), false);
      } finally {
        await registerTailwindExtension();
      }
    });

    it("injects production project stylesheet links into full HTML documents", async () => {
      const mockAdapter = createMockAdapter(async (path: string) => {
        if (path.endsWith("/app/page.tsx")) return `'use client';`;
        if (path.endsWith("/globals.css")) {
          return "body { background: #0f172a; color: #f8fafc; }";
        }
        return "";
      });

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        options: { environment: "production" },
      }));

      assertEquals(/<link rel="stylesheet" href="\/_vf\/css\/[^"]+\.css">/.test(html), true);
      assertEquals(html.includes('id="vf-tailwind-css"'), false);
    });
    it("uses optional file reads when probing the global stylesheet", async () => {
      const calls: string[] = [];
      const generator = new HTMLGenerator({
        projectDir: "/project",
        adapter: {
          fs: {
            readFile: async (path: string) => {
              calls.push(`readFile:${path}`);
              if (path.endsWith("/app/page.tsx")) return "'use client';";
              throw new Error(`unexpected required read: ${path}`);
            },
            readOptionalTextFile: async (path: string) => {
              calls.push(`readOptionalTextFile:${path}`);
              if (path.endsWith("/globals.css")) return "";
              return "";
            },
            exists: async () => false,
            stat: async () => ({
              isFile: false,
              isDirectory: false,
              isSymlink: false,
              size: 0,
              mtime: null,
            }),
            readDir: async function* () {},
          },
        } as any,
        config: {} as any,
        mode: "production",
      });

      await generator.generateFullHTML(createHTMLContext({
        options: { environment: "production" },
      }));

      assertEquals(calls.includes("readOptionalTextFile:/project/globals.css"), true);
      assertEquals(calls.includes("readFile:/project/globals.css"), false);
    });

    it("uses wrapped optional file reads when probing the global stylesheet", async () => {
      const calls: string[] = [];
      const wrappedFs = new FSAdapterWrapper({
        readFile: async (path: string) => {
          calls.push(`underlyingReadFile:${path}`);
          if (path.endsWith("/app/page.tsx")) return "'use client';";
          throw new Error(`unexpected required read: ${path}`);
        },
        readOptionalTextFile: async (path: string) => {
          calls.push(`underlyingReadOptionalTextFile:${path}`);
          return "";
        },
        exists: async () => false,
        stat: async () => ({
          isFile: false,
          isDirectory: false,
          isSymlink: false,
          size: 0,
          mtime: null,
        }),
      });
      const generator = new HTMLGenerator({
        projectDir: "/project",
        adapter: { fs: wrappedFs } as any,
        config: {} as any,
        mode: "production",
      });

      await generator.generateFullHTML(createHTMLContext({
        options: { environment: "production" },
      }));

      assertEquals(
        calls.includes("underlyingReadOptionalTextFile:/project/globals.css"),
        true,
      );
      assertEquals(calls.includes("underlyingReadFile:/project/globals.css"), false);
    });

    it("preserves full-document layout head/body output for explicit dark-mode requests", async () => {
      const mockAdapter = createMockAdapter(async () => `'use client';`);

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html:
          '<!DOCTYPE html><html lang="en"><head><title>Layout Title</title><style>body{background:#0f172a;color:#f8fafc}</style></head><body class="theme-dark" style="background:#0f172a;color:#f8fafc"><main>Hello</main></body></html>',
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {},
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        options: {
          nonce: "nonce-123",
          colorScheme: "dark",
          colorSchemeFromParam: true,
        },
      });

      assertEquals(html.includes("<title>Layout Title</title>"), true);
      assertEquals(
        html.includes(
          '<body class="theme-dark" style="background:#0f172a;color:#f8fafc">',
        ),
        true,
      );
      assertEquals(html.includes('data-theme="dark"'), true);
      assertEquals(html.includes("color-scheme: dark;"), true);
      assertEquals(html.includes(`localStorage.setItem('theme','dark')`), true);
    });

    it("keeps a quoted > inside the html opening tag out of the theme injection", async () => {
      const mockAdapter = createMockAdapter(async () => `'use client';`);

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        html:
          '<!DOCTYPE html><html lang="en" data-x="a>b"><head><title>Layout Title</title></head><body><main>Hello</main></body></html>',
        options: {
          colorScheme: "dark",
          colorSchemeFromParam: true,
        },
      }));

      assertStringIncludes(
        html,
        'data-x="a>b"',
        "a quoted > must not truncate the html opening tag",
      );
      assertEquals(
        (html.match(/data-theme="dark"/g) ?? []).length,
        1,
        "theme is injected exactly once",
      );
      assertEquals(
        html.includes('data-x="a data-theme'),
        false,
        "attributes must not be spliced mid-value",
      );
    });

    it("keeps the values on the html tag unchanged when a theme is set", async () => {
      const theme = "color-scheme: dark;";
      for (
        const [authored, expected] of [
          [`style="--a:$&amp;b"`, `style="--a:$&amp;b; ${theme}" data-theme="dark"`],
          [`style="--a:$$b"`, `style="--a:$$b; ${theme}" data-theme="dark"`],
          [`style='--a:"b"'`, `style="--a:&quot;b&quot;; ${theme}" data-theme="dark"`],
          [`style=--a:b`, `style="--a:b; ${theme}" data-theme="dark"`],
          [
            `title="a style=" lang="b c"`,
            `title="a style=" lang="b c" data-theme="dark" style="${theme}"`,
          ],
          [
            `title="a data-theme=" lang="b c"`,
            `title="a data-theme=" lang="b c" data-theme="dark" style="${theme}"`,
          ],
        ]
      ) {
        const html = await createHTMLGenerator().generateFullHTML(createHTMLContext({
          html: `<!DOCTYPE html><html ${authored}><head></head><body>Hello</body></html>`,
          options: { colorScheme: "dark", colorSchemeFromParam: true },
        }));
        assertStringIncludes(html, `<html ${expected}>`);
      }
    });

    it("replaces a layout's own data-theme and color-scheme declarations", async () => {
      const mockAdapter = createMockAdapter(async () => `'use client';`);

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML(createHTMLContext({
        html:
          '<!DOCTYPE html><html lang="en" data-theme="light" style="color-scheme: light"><head><title>Layout Title</title></head><body><main>Hello</main></body></html>',
        options: {
          colorScheme: "dark",
          colorSchemeFromParam: true,
        },
      }));

      assertEquals(
        (html.match(/data-theme="/g) ?? []).length,
        1,
        "the layout's own data-theme must be replaced, not duplicated",
      );
      assertStringIncludes(html, 'data-theme="dark"', "the requested theme wins");
      assertEquals(
        html.includes('data-theme="light"'),
        false,
        "the stale light declaration must not survive",
      );
      assertEquals(
        (html.match(/color-scheme:\s*/g) ?? []).length,
        1,
        "the layout's own color-scheme must be replaced, not duplicated",
      );
      assertStringIncludes(
        html,
        "color-scheme: dark",
        "the requested color scheme wins",
      );
      assertEquals(
        html.includes("color-scheme: light"),
        false,
        "the stale light color scheme must not survive",
      );
    });

    it("injects dev scripts only for a development-mode generator", async () => {
      const devHtml = await createHTMLGenerator({
        mode: "development",
        readFile: async () => "",
      }).generateFullHTML(createHTMLContext());
      const prodHtml = await createHTMLGenerator({
        mode: "production",
        readFile: async () => "",
      }).generateFullHTML(createHTMLContext());

      assertStringIncludes(
        devHtml,
        '<script type="module" src="/_veryfront/hmr.js"></script>',
        "development shells carry the HMR client",
      );
      assertStringIncludes(
        devHtml,
        ".dev-indicator",
        "development shells carry the dev overlay styles",
      );
      assertEquals(
        prodHtml.includes("/_veryfront/hmr.js"),
        false,
        "production shells must not carry development instrumentation",
      );
      assertEquals(
        prodHtml.includes(".dev-indicator"),
        false,
        "production shells must not carry development overlay styles",
      );
    });

    it("escapes nonce values before injecting theme persistence scripts", async () => {
      const mockAdapter = createMockAdapter(async () => `'use client';`);

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html: "<!DOCTYPE html><html><head></head><body><main>Hello</main></body></html>",
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {},
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        options: {
          nonce: `nonce-"<&'`,
          colorScheme: "dark",
          colorSchemeFromParam: true,
        },
      });

      assertEquals(html.includes('nonce="nonce-&quot;&lt;&amp;&#39;"'), true);
      assertEquals(html.includes(`nonce="nonce-"<&'"`), false);
      assertEquals(html.includes(`localStorage.setItem('theme','dark')`), true);
    });

    it("does not grant the response nonce to rendered application markup", async () => {
      const mockAdapter = createMockAdapter(async () => "");

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html:
          `<div><style>.chat{color:red}</style><script>window.__vf=1</script><main>Hello</main></div>`,
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {},
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        options: { nonce: "nonce-123" },
      });

      assertEquals(html.includes('<style nonce="nonce-123">.chat{color:red}</style>'), false);
      assertEquals(html.includes('<script nonce="nonce-123">window.__vf=1</script>'), false);
      assertEquals(html.includes("<style>.chat{color:red}</style>"), true);
      assertEquals(html.includes("<script>window.__vf=1</script>"), true);
      assertEquals(html.includes('<script type="importmap" nonce="nonce-123">'), true);
    });

    it("adds nonce to collected head style and script tags", async () => {
      const mockAdapter = createMockAdapter(async () => "");

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html: "<div>Hello</div>",
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {},
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        options: { nonce: "nonce-123" },
        collectedHead: {
          title: "",
          description: "",
          metas: [{ charset: "utf-8" }],
          links: [],
          styles: [".from-head{color:blue}"],
          scripts: [{
            type: "module",
            content: "import React from 'react'; window.__HEAD_OK__=Boolean(React)",
          }],
        },
      });

      assertEquals(
        html.includes(
          '<style data-vf-head="true" nonce="nonce-123">.from-head{color:blue}</style>',
        ),
        true,
      );
      assertEquals(html.includes('<script data-vf-head="true"'), true);
      assertEquals(
        html.includes(
          `import React from 'react'; window.__HEAD_OK__=Boolean(React)</script>`,
        ),
        true,
      );
      assertEquals((html.match(/<meta charset=/gi) ?? []).length, 1);
      const charsetIndex = html.indexOf('<meta charset="UTF-8">');
      const importMapIndex = html.indexOf('<script type="importmap"');
      const importMapEnd = html.indexOf("</script>", importMapIndex);
      const collectedModuleIndex = html.indexOf('<script data-vf-head="true"');
      const collectedModuleOpenEnd = html.indexOf(">", collectedModuleIndex);
      const collectedModuleOpen = html.slice(collectedModuleIndex, collectedModuleOpenEnd + 1);
      const cssIndex = html.indexOf("<!-- Tailwind CSS:");
      assertEquals(collectedModuleOpen.includes('type="module"'), true);
      assertEquals(collectedModuleOpen.includes('nonce="nonce-123"'), true);
      assertEquals(
        charsetIndex < importMapIndex &&
          importMapIndex < importMapEnd &&
          importMapEnd < collectedModuleIndex &&
          collectedModuleIndex < cssIndex,
        true,
      );
    });

    it("merges collected Head singletons before shell serialization", async () => {
      const mockAdapter = createMockAdapter(async () => "");
      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html: "<div>Hello</div>",
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {
              title: "Frontmatter title",
              description: "Frontmatter description",
              viewport: "width=400",
              links: [{
                rel: "canonical",
                href: "https://example.com/frontmatter",
              }],
              scripts: [
                { id: "frontmatter", src: "/shared.js" },
                {
                  content: "globalThis.__headShared=(globalThis.__headShared||0)+1;",
                },
              ],
            },
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        collectedHead: {
          title: "Head title",
          description: "Head description",
          metas: [{ name: "viewport", content: "width=900" }],
          links: [{
            rel: "canonical",
            href: "https://example.com/head",
          }],
          styles: [],
          scripts: [
            { id: "head", src: "/shared.js" },
            {
              content: "globalThis.__headShared=(globalThis.__headShared||0)+1;",
            },
          ],
        },
      });

      assertEquals(
        html.includes(
          '<title data-vf-head="true">Head title</title>',
        ),
        true,
      );
      assertEquals(
        html.includes(
          '<meta data-vf-head="true" content="Head description" name="description">',
        ),
        true,
      );
      assertEquals(
        html.includes(
          '<meta data-vf-head="true" content="width=900" name="viewport">',
        ),
        true,
      );
      assertEquals(
        html.includes(
          '<link data-vf-head="true" href="https://example.com/head" rel="canonical">',
        ),
        true,
      );
      assertEquals(
        (html.match(/rel="canonical"/g) ?? []).length,
        1,
      );
      assertEquals(
        (html.match(/src="\/shared\.js"/g) ?? []).length,
        1,
      );
      assertEquals(
        (html.match(/<script\b[^>]*>globalThis\.__headShared=/g) ?? [])
          .length,
        1,
      );
      assertEquals(
        (html.match(/<meta[^>]+name="description"[^>]*>/g) ?? []).length,
        1,
      );
      assertEquals(
        (html.match(/<meta[^>]+name="viewport"[^>]*>/g) ?? []).length,
        1,
      );
      assertEquals(html.includes("data-vf-shell-head"), false);
    });

    it("publishes the complete committed React head through the server-owned payload", async () => {
      const generator = createHTMLGenerator();
      const html = await generator.generateFullHTML({
        html: "<main>Complete head</main>",
        pageInfo: {
          entity: { path: "/project/app/page.tsx", frontmatter: {} },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "complete-head",
        ssrHash: "head-hash",
        collectedHead: {
          title: "Committed title",
          metas: [
            { property: "og:image", content: "https://cdn.example/a.png" },
            { property: "og:image", content: "https://cdn.example/b.png" },
          ],
          links: [
            { rel: "preload", href: "/font-a.woff2", as: "font" },
            { rel: "preload", href: "/font-b.woff2", as: "font" },
          ],
          styles: [{ id: "route-style", content: ".route{}" }],
          scripts: [{ id: "route-script", src: "/route.js" }],
        },
      });

      const hydrationMatch = html.match(
        /<body\b[^>]*>\s*<!--[^]*?-->\s*<script id="veryfront-hydration-data" type="application\/json"[^>]*>([^]*?)<\/script>/i,
      );
      assertExists(hydrationMatch?.[1]);
      const hydrationData = JSON.parse(hydrationMatch[1]) as {
        managedHeadPayload: string;
      };
      const entries = deserializeManagedHeadPayload(hydrationData.managedHeadPayload)
        .map(managedHeadDescriptorToTransportEntry);

      assertEquals(
        entries.some((entry) => entry.tagName === "title" && entry.content === "Committed title"),
        true,
      );
      assertEquals(
        entries.filter((entry) =>
          entry.tagName === "meta" &&
          entry.attributes.some(([name, value]) => name === "property" && value === "og:image")
        ).map((entry) => entry.attributes.find(([name]) => name === "content")?.[1]),
        ["https://cdn.example/a.png", "https://cdn.example/b.png"],
      );
      assertEquals(
        entries.filter((entry) =>
          entry.tagName === "link" &&
          entry.attributes.some(([name, value]) => name === "rel" && value === "preload")
        ).map((entry) => entry.attributes.find(([name]) => name === "href")?.[1]),
        ["/font-a.woff2", "/font-b.woff2"],
      );
      assertEquals(
        entries.some((entry) =>
          entry.tagName === "style" && entry.content === ".route{}" &&
          entry.attributes.some(([name, value]) => name === "id" && value === "route-style")
        ),
        true,
      );
      assertEquals(
        entries.some((entry) =>
          entry.tagName === "script" &&
          entry.attributes.some(([name, value]) => name === "src" && value === "/route.js")
        ),
        true,
      );
    });

    it("preserves empty collected metadata and exact viewport attributes", async () => {
      const mockAdapter = createMockAdapter(async () => "");
      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html: "<div>Hello</div>",
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {
              title: "Fallback title",
              description: "Fallback description",
              viewport: "width=400",
            },
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        collectedHead: {
          title: "",
          description: "",
          metas: [
            {
              name: "description",
              content: "",
              "data-source": "react",
            },
            {
              name: "viewport",
              content: "",
              media: "screen",
            },
          ],
          links: [],
          styles: [],
          scripts: [],
        },
      });

      assertEquals(
        html.includes('<title data-vf-head="true"></title>'),
        true,
      );
      assertEquals(
        html.includes(
          '<meta data-vf-head="true" content="" data-source="react" name="description">',
        ),
        true,
      );
      assertEquals(
        html.includes(
          '<meta data-vf-head="true" content="" media="screen" name="viewport">',
        ),
        true,
      );
      assertEquals(
        (html.match(/<meta[^>]+name="description"[^>]*>/g) ?? []).length,
        1,
      );
      assertEquals(
        (html.match(/<meta[^>]+name="viewport"[^>]*>/g) ?? []).length,
        1,
      );
      assertEquals(html.includes("data-vf-shell-head"), false);
    });

    it("does not rewrite application-owned nonce attributes", async () => {
      const mockAdapter = createMockAdapter(async () => "");

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html:
          `<div><style nonce="existing-nonce">.chat{color:red}</style><script nonce="existing-nonce">window.__vf=1</script></div>`,
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {},
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        options: { nonce: "nonce-123" },
      });

      assertEquals(html.includes('<style nonce="existing-nonce">.chat{color:red}</style>'), true);
      assertEquals(
        html.includes('<script nonce="existing-nonce">window.__vf=1</script>'),
        true,
      );
      assertEquals(html.includes('nonce="existing-nonce"'), true);
      assertEquals(html.includes('nonce="nonce-123" nonce="existing-nonce"'), false);
    });

    it("escapes nonce values only on framework-generated tags", async () => {
      const mockAdapter = createMockAdapter(async () => "");

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html: `<div><style>.chat{color:red}</style><script>window.__vf=1</script></div>`,
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {},
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        options: { nonce: `nonce-"<&'` },
      });

      assertEquals(html.includes('<style nonce="nonce-&quot;&lt;&amp;&#39;">'), false);
      assertEquals(
        html.includes('<script nonce="nonce-&quot;&lt;&amp;&#39;">window.__vf=1</script>'),
        false,
      );
      assertEquals(html.includes("<style>.chat{color:red}</style>"), true);
      assertEquals(html.includes("<script>window.__vf=1</script>"), true);
      assertEquals(
        html.includes('<script type="importmap" nonce="nonce-&quot;&lt;&amp;&#39;">'),
        true,
      );
      assertEquals(html.includes('nonce="nonce-"<&\'"'), false);
    });

    it("leaves application script and style markup byte-for-byte unprivileged", async () => {
      const mockAdapter = createMockAdapter(async () => "");

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const html = await generator.generateFullHTML({
        html:
          `<div><script>window.tpl="<script>alert(1)";window.css="<style>.x{color:red}";</script><style>.chat{color:red}</style></div>`,
        pageInfo: {
          entity: {
            path: "/project/app/page.tsx",
            frontmatter: {},
          },
        } as any,
        pageBundle: {} as any,
        layoutBundle: undefined,
        nestedLayouts: [],
        collectedMetadata: {},
        slug: "test-page",
        ssrHash: "hash123",
        options: { nonce: "nonce-123" },
      });

      assertEquals(
        html.includes(
          '<script>window.tpl="<script>alert(1)";window.css="<style>.x{color:red}";</script>',
        ),
        true,
      );
      assertEquals(html.includes("<style>.chat{color:red}</style>"), true);
      assertEquals(html.includes('<script nonce="nonce-123">alert(1)'), false);
      assertEquals(html.includes('<style nonce="nonce-123">.x{color:red}'), false);
    });
  });

  describe("generateHTMLStream", () => {
    it("fails closed with the exact timeout instead of returning partial HTML", async () => {
      const generator = createHTMLGenerator();
      const timeout = new StreamTimeoutError(
        1,
        "<!DOCTYPE html><html><body>incomplete response",
      );
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(timeout);
        },
      });
      let responseStream: ReadableStream | undefined;
      let rejection: unknown;

      try {
        responseStream = await generator.generateHTMLStream(stream, createHTMLContext());
      } catch (error) {
        rejection = error;
      }

      assertStrictEquals(rejection, timeout);
      assertStrictEquals(responseStream, undefined);
      assertEquals(timeout.partialContent.includes("incomplete response"), true);
    });

    it("preserves full-document layout output when streaming app-router pages", async () => {
      const mockAdapter = createMockAdapter(async () => `'use client';`);

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const stream = createSingleChunkStream(
        '<!DOCTYPE html><html lang="en"><head><title>Stream Layout Title</title><style>body{background:#0f172a;color:#f8fafc}</style></head><body class="stream-dark" style="background:#0f172a;color:#f8fafc"><main>Hello</main></body></html>',
      );

      const responseStream = await generator.generateHTMLStream(
        stream,
        createHTMLContext({
          options: {
            nonce: "nonce-123",
            colorScheme: "dark",
            colorSchemeFromParam: true,
            environment: "preview",
          },
        }),
      );

      const html = await new Response(responseStream).text();

      assertEquals(html.includes("<title>Stream Layout Title</title>"), true);
      assertEquals(
        html.includes(
          '<body class="stream-dark" style="background:#0f172a;color:#f8fafc">',
        ),
        true,
      );
      assertEquals(html.includes('data-theme="dark"'), true);
      assertEquals(html.includes('id="vf-project-css"'), true);
      assertEquals(html.includes(`localStorage.setItem('theme','dark')`), true);
    });

    it("uses configured preview rendering for streams when the request omits it", async () => {
      const generator = createHTMLGenerator({
        environment: "preview",
        readFile: async () => `'use client';`,
      });
      const stream = createSingleChunkStream(
        "<!DOCTYPE html><html><head></head><body><main>Hello</main></body></html>",
      );

      const responseStream = await generator.generateHTMLStream(
        stream,
        createHTMLContext(),
      );
      const html = await new Response(responseStream).text();

      assertEquals(html.includes('id="vf-project-css"'), true);
      assertEquals(html.includes('/_vf_styles/styles.css"'), true);
    });

    it("keeps production project stylesheet links for streamed full-document pages", async () => {
      const mockAdapter = createMockAdapter(async (path: string) => {
        if (path.endsWith("/app/page.tsx")) return `'use client';`;
        if (path.endsWith("/globals.css")) {
          return "body { background: #0f172a; color: #f8fafc; }";
        }
        return "";
      });

      const generator = createHTMLGenerator({
        readFile: mockAdapter.fs.readFile,
      });

      const stream = createSingleChunkStream(
        "<!DOCTYPE html><html><head><title>Prod Layout</title></head><body><main>Hello</main></body></html>",
      );

      const responseStream = await generator.generateHTMLStream(
        stream,
        createHTMLContext({
          options: {
            environment: "production",
          },
        }),
      );

      const html = await new Response(responseStream).text();

      assertEquals(/<link rel="stylesheet" href="\/_vf\/css\/[^"]+\.css">/.test(html), true);
      assertEquals(html.includes('id="vf-tailwind-css"'), false);
      assertEquals(html.includes("/_veryfront/rsc/client.js"), true);
      assertEquals(html.includes("/_veryfront/hydration-runtime.js"), false);
      assertEquals(html.includes("/_veryfront/hydrate.js"), false);
    });

    it("builds streamed full-document CSS after component imports are collected", async () => {
      let cssImportReads = 0;
      let importsReady = false;
      const streamHtml =
        '<!DOCTYPE html><html><head><title>Imported CSS</title></head><body><div class="hero-banner">Hero</div></body></html>';
      const mockAdapter = createMockAdapter(async (path: string) => {
        if (path === "/project/globals.css") return '@import "tailwindcss";';
        if (path === "/project/components/hero.css") {
          return ".hero-banner { color: rgb(12 34 56); }";
        }
        return "";
      });
      const generator = new HTMLGenerator({
        projectDir: "/project",
        adapter: mockAdapter as any,
        config: {} as any,
        mode: "production",
      });
      const context = createHTMLContext({
        options: {
          environment: "production",
          projectSlug: "streamed-full-doc-css-import-test",
        },
      });
      Object.defineProperty(context, "cssImports", {
        configurable: true,
        enumerable: true,
        get() {
          cssImportReads += 1;
          return importsReady ? ["/project/components/hero.css"] : undefined;
        },
      });
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          importsReady = true;
          controller.enqueue(new TextEncoder().encode(streamHtml));
          controller.close();
        },
      });

      const responseStream = await generator.generateHTMLStream(stream, context);
      const html = await new Response(responseStream).text();

      assertEquals(cssImportReads, 1);
      const cssHash = html.match(/\/_vf\/css\/([^"/]+)\.css/)?.[1];
      assertExists(cssHash);
      const css = getCSSByHash(cssHash);
      assertExists(css);
      assertStringIncludes(css, ".hero-banner");
      assertStringIncludes(css, "rgb(12 34 56)");
    });
  });

  it("does not load an App error boundary for a Pages match under overlapping roots", async () => {
    let reads = 0;
    const adapter = createMockAdapter() as any;
    adapter.fs.stat = async () => {
      reads++;
      return { isDirectory: true };
    };
    const generator = new HTMLGenerator({
      projectDir: "/project",
      adapter,
      config: { directories: { app: "src", pages: "src/pages" } } as any,
      mode: "production",
    });
    const result = await generator.resolveErrorComponentPath(createHTMLContext({
      pageInfo: {
        resolvedRouter: "pages",
        entity: { path: "/project/src/pages/[id]/page.tsx" },
      } as any,
    }));
    assertEquals(result, null);
    assertEquals(reads, 0);
  });

  describe("cancellation", () => {
    it("stops waiting for a hanging error.tsx load when the request is aborted", async () => {
      const importStarted = Promise.withResolvers<void>();
      const adapter = createMockAdapter() as any;
      adapter.fs.stat = async (path: string) => ({
        isFile: path.endsWith("error.tsx"),
        isDirectory: path.endsWith("/app"),
        isSymlink: false,
      });
      Object.defineProperty(adapter, "moduleLoader", {
        value: {
          importModule: (reference: { kind: string }) => {
            if (reference.kind !== "source") return Promise.resolve({ version: "19.2.4" });
            importStarted.resolve();
            return new Promise(() => {});
          },
        },
      });
      const generator = new HTMLGenerator({
        projectDir: "/project",
        adapter,
        config: {} as any,
        mode: "production",
      });
      const owner = new AbortController();
      const reason = new Error("cancelled during error.tsx");
      const loading = generator.resolveErrorComponentPath(
        createHTMLContext({ options: { abortSignal: owner.signal } }),
      );
      const outcome = Promise.race([
        loading.then((value) => value, (error: unknown) => error),
        importStarted.promise.then(() =>
          new Promise((resolve) => setTimeout(resolve, 200, "hung"))
        ),
      ]);
      await importStarted.promise;
      owner.abort(reason);

      assertStrictEquals(await outcome, reason);
      await new Promise((resolve) => setTimeout(resolve, 210));
    });

    it("cancels the React stream when the request is aborted while it is buffered", async () => {
      const owner = new AbortController();
      const reason = new Error("cancelled while buffering");
      let cancelReason: unknown;
      const stream = new ReadableStream({
        cancel(value) {
          cancelReason = value;
        },
      });
      const { html: _html, ...context } = createHTMLContext({
        options: { abortSignal: owner.signal },
      });
      const pending = createHTMLGenerator().generateHTMLStream(stream, context);
      owner.abort(reason);

      const error = await assertRejects(() => pending);
      assertStrictEquals(error, reason);
      assertStrictEquals(cancelReason, reason);
    });
  });

  describe("mergeImportedCSS", () => {
    it("deduplicates only exact configured stylesheet path", async () => {
      const readPaths: string[] = [];
      const merged = await mergeImportedCSS({
        fs: {
          readFile: async (path: string) => {
            readPaths.push(path);
            if (path === "/project/styles/globals.css") return ".feature { color: red; }";
            if (path === "/project/globals.css") return ".duplicate { color: blue; }";
            return "";
          },
        },
        logger: { debug: () => {} },
        projectDir: "/project",
        globalCSS: "/* global */",
        cssImports: ["/project/styles/globals.css", "/project/globals.css"],
        stylesheetPath: "globals.css",
      });

      assertEquals(readPaths, ["/project/styles/globals.css"]);
      assertEquals(merged?.includes("/* global */"), true);
      assertEquals(merged?.includes(".feature { color: red; }"), true);
      assertEquals(merged?.includes(".duplicate { color: blue; }"), false);
    });

    it("orders imported css deterministically and rewrites module selectors", async () => {
      const merged = await mergeImportedCSS({
        fs: {
          readFile: async (path: string) => {
            if (path === "/project/b.css") return ".b { color: blue; }";
            if (path === "/project/a.module.css") return ".root { color: red; }";
            return "";
          },
        },
        logger: { debug: () => {} },
        projectDir: "/project",
        globalCSS: "/* global */",
        cssImports: ["/project/a.module.css", "/project/b.css"],
        stylesheetPath: "globals.css",
      });

      assertEquals(
        merged?.indexOf(".b { color: blue; }")! > merged?.indexOf("/* global */")!,
        true,
      );
      assertEquals(merged?.includes(".a_root__"), true);
      assertEquals(merged?.indexOf(".a_root__")! > merged?.indexOf(".b { color: blue; }")!, true);
    });

    it("sorts concurrently discovered imports while deduplicating repeats", async () => {
      const readPaths: string[] = [];
      const merged = await mergeImportedCSS({
        fs: {
          readFile: async (path: string) => {
            readPaths.push(path);
            if (path === "/project/z.css") return ".z { color: red; }";
            if (path === "/project/a.css") return ".a { color: blue; }";
            return "";
          },
        },
        logger: { debug: () => {} },
        projectDir: "/project",
        globalCSS: undefined,
        cssImports: ["/project/z.css", "/project/a.css", "/project/z.css"],
        stylesheetPath: "globals.css",
      });

      assertEquals(
        readPaths,
        ["/project/a.css", "/project/z.css"],
        "each import is read once in deterministic path order",
      );
      assertEquals(
        merged,
        ".a { color: blue; }\n.z { color: red; }",
        "concurrent discovery timing must not change the cascade",
      );
    });

    it("reads canonical CSS bytes with the authored module key", async () => {
      const readPaths: string[] = [];
      const { result: merged } = await runWithCSSCollector(async () => {
        registerCSSImport("/project/generated-theme", "/project/theme.module.css");
        return await mergeImportedCSS({
          fs: {
            readFile: (path: string) => {
              readPaths.push(path);
              return Promise.resolve(".root { color: red; }");
            },
          },
          logger: { debug: () => {} },
          projectDir: "/project",
          globalCSS: undefined,
          cssImports: getCSSImportReferences(),
          stylesheetPath: "globals.css",
        });
      });

      assertEquals(readPaths, ["/project/generated-theme"]);
      assertEquals(merged?.includes(".theme_root__"), true);
    });

    it("preserves distinct authored CSS identities for one canonical target", async () => {
      const { result: merged } = await runWithCSSCollector(async () => {
        const read = () => Promise.resolve(".root { color: red; }");
        registerCSSImport("/project/generated-theme", "/project/first.module.css", read);
        registerCSSImport("/project/generated-theme", "/project/second.module.css", read);
        return await mergeImportedCSS({
          fs: { readFile: () => Promise.reject(new Error("bound read must be used")) },
          logger: { debug: () => {} },
          projectDir: "/project",
          globalCSS: undefined,
          cssImports: getCSSImportReferences(),
          stylesheetPath: "globals.css",
        });
      });

      assertEquals(merged?.includes(".first_root__"), true);
      assertEquals(merged?.includes(".second_root__"), true);
    });
  });
});
