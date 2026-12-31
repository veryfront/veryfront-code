import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
/**
 * Markdown and MDX pages and layouts rendered in the project worker
 * (`WORKER_ISOLATION_SSR`), compared with the host.
 *
 * @module tests/integration/rendering/isolated-content-pages
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { build } from "veryfront/extensions/bundler";
import { createIsolatedPageEntrySource } from "#veryfront/routing/api/module-loader/isolated-page-entry.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  __resetPoolForTests,
  getWorkerPool,
  isSSRIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import {
  type IsolatedPageRenderInput,
  renderPageInProjectWorker,
} from "../../../src/rendering/orchestrator/isolated-page-render.ts";
import { resolveSSRFailure } from "../../../src/rendering/ssr-outcome.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

const EVALUATED = "__isolatedContentPagesEvaluated";
/** Records, in the realm that evaluates it, that a module ran. */
const mark = (name: string) => `(globalThis.${EVALUATED} ??= []).push("${name}");\n`;

function takeEvaluatedOnHost(): string[] {
  const evaluated = Reflect.get(globalThis, EVALUATED) as string[] | undefined;
  Reflect.deleteProperty(globalThis, EVALUATED);
  return [...new Set(evaluated)].sort();
}

const ROOT_LAYOUT = `${mark("layout")}export default function RootLayout({ children }) {
  return <html lang="en"><body><main>{children}</main></body></html>;
}
`;

const CARD = `${mark("card")}import * as React from "react";
export function Card({ children }) { return <aside data-total={React.Children.count(children)}>{children}</aside>; }
`;

/** Shows what the page's frontmatter and headings are to the components around it. */
const CONTEXT_LAYOUT = `${mark("context layout")}import { usePageContext } from "veryfront/context";
export default function ContextLayout({ children }) {
  const { frontmatter, headings } = usePageContext();
  return <div><pre>{JSON.stringify({ frontmatter, headings })}</pre>{children}</div>;
}
`;

const PROVIDER_LAYOUT = `import { MDXProvider } from "veryfront/mdx";
const components = {
  h1: (props) => <h1 className="own" {...props} />,
  Notice: ({ children }) => <aside>{children}</aside>,
};
export default function ProviderLayout({ children }) {
  return <MDXProvider components={components}>{children}</MDXProvider>;
}
`;
const PROVIDED = ['<h1 class="own" id="guide">Guide</h1>', "<aside>Read this</aside>"];

async function setIsolation(on: boolean): Promise<void> {
  for (const flag of ISOLATION_FLAGS) {
    if (on) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
  assertEquals(isSSRIsolationEnabled(), on);
}

async function inProject(
  files: Record<string, string>,
  run: (projectDir: string) => Promise<void>,
): Promise<void> {
  await withTestContext("isolated-content-pages", async ({ projectDir }) => {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    await run(projectDir);
  });
}

async function withRenderer<T>(
  projectDir: string,
  slug: string,
  isolated: boolean,
  run: (
    renderer: Awaited<ReturnType<typeof createRenderer>>,
    options: { url: URL; request: Request },
  ) => Promise<T>,
): Promise<T> {
  await setIsolation(isolated);
  const url = new URL(`http://localhost/${slug}`);
  const renderer = await createRenderer({ projectDir, mode: "production" });
  return await runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () => run(renderer, { url, request: new Request(url) }),
  );
}

function render(
  projectDir: string,
  slug: string,
  isolated: boolean,
  extra: { studioEmbed?: boolean } = {},
): Promise<string> {
  return withRenderer(projectDir, slug, isolated, async (renderer, options) => {
    const { html } = await renderer.renderPage(slug.split("?")[0]!, {
      ...options,
      ...extra,
      skipCacheCheck: true,
      skipCachePersist: true,
    });
    return html;
  });
}

function pageData(projectDir: string, slug: string, isolated: boolean) {
  return withRenderer(
    projectDir,
    slug,
    isolated,
    (renderer, options) => renderer.resolvePageData(slug, options),
  );
}

describe("Markdown and MDX pages rendered in the project worker", () => {
  afterEach(async () => {
    takeEvaluatedOnHost();
    await setIsolation(false);
  });

  const PAGES: Array<[string, string, Record<string, string>, string[]?]> = [
    ["a Markdown page", "guide", {
      "app/layout.tsx": ROOT_LAYOUT,
      "app/guide/page.md":
        "---\ntitle: Guide\n---\n# First `$` step\n\n- one\n\n```ts\nconst a = 1;\n```\n",
    }],
    ["an MDX page with components, imports and expressions", "guide", {
      "app/layout.tsx": ROOT_LAYOUT,
      "ui/card.tsx": CARD,
      "app/guide/layout.tsx": CONTEXT_LAYOUT,
      "app/guide/page.mdx": `---
title: Guide
---
import { Card } from "../../ui/card.tsx";

# Hello {frontmatter.title}

<Card>**{1 + 2}** items</Card>
`,
    }],
    ["an MDX page with its own layout", "guide", {
      "app/layout.tsx": ROOT_LAYOUT,
      "app/guide/page.mdx": `export default function Shell({ children }) {
  return <section>{children}</section>;
}

# Inside
`,
    }],
    ["an MDX page in the pages directory", "guide", {
      "pages/guide.mdx": "---\ntitle: Guide\n---\n# {frontmatter.title}\n",
    }],
    ["an MDX page whose name starts with a dot", "docs/.draft", {
      "pages/docs/.draft.mdx": "# Draft\n",
    }],
    ["an MDX page inside an MDXProvider in the App Router", "guide", {
      "app/layout.tsx": ROOT_LAYOUT,
      "app/guide/layout.tsx": PROVIDER_LAYOUT,
      "app/guide/page.mdx": "# Guide\n\n<Notice>Read this</Notice>\n",
    }, PROVIDED],
    ["an MDX page inside an MDXProvider in the Pages Router", "guide", {
      "pages/layout.tsx": PROVIDER_LAYOUT,
      "pages/guide.mdx": "# Guide\n\n<Notice>Read this</Notice>\n",
    }, PROVIDED],
    ["nested MDX layouts", "docs/guide", {
      "app/layout.tsx": ROOT_LAYOUT,
      "app/docs/layout.mdx": `---
section: Docs
---
import { Card } from "../../ui/card.tsx";

<nav>{frontmatter.section}</nav>

{props.children}

<Card>end</Card>
`,
      "app/docs/guide/layout.mdx":
        `export const MainLayout = ({ children }) => <article>{children}</article>;
`,
      "ui/card.tsx": CARD,
      "app/docs/guide/page.tsx": `export default function Page() { return <h1>Guide</h1>; }`,
    }],
    ["a layout named in the frontmatter", "guide", {
      "components/layouts/Docs.mdx": "<nav>Docs</nav>\n\n{props.children}\n",
      "layouts/Docs.mdx": "<nav>Docs</nav>\n\n{props.children}\n",
      "pages/guide.mdx": "---\ntitle: Guide\nlayout: Docs\n---\n# Guide\n",
    }],
  ];

  for (const [name, slug, files, shown = []] of PAGES) {
    it(`renders ${name} as the host does`, async () => {
      await inProject(files, async (projectDir) => {
        // The host keeps the modules it evaluates, so the worker goes first.
        const isolated = await render(projectDir, slug, true);
        for (const markup of shown) assertStringIncludes(isolated, markup);
        const isolatedData = await pageData(projectDir, slug, true);
        assertEquals(takeEvaluatedOnHost(), []);
        assertEquals(isolated, await render(projectDir, slug, false));
        // The worker doesn't report which params a page reads, so only the host can tell.
        const { ignoresLeftOutParams, ...hostData } = await pageData(projectDir, slug, false);
        assertEquals(ignoresLeftOutParams, true);
        assertEquals(isolatedData, hostData);
        const marked = Object.values(files).some((source) => source.includes(EVALUATED));
        assertEquals(takeEvaluatedOnHost().length > 0, marked);
      });
    });
  }

  it("renders the functions, content modules, hooks and framework imports of an MDX page", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "components/title.tsx": `import { useState } from "react";
import { usePageContext } from "veryfront/context";
export function Title({ total }) {
  const [count] = useState(total);
  return <b>{usePageContext().frontmatter.title} {count}</b>;
}
`,
      "content/note.mdx": "---\nkind: shared\n---\n## A {frontmatter.kind} note\n",
      "app/guide/page.css": ".guide { color: red; }",
      "app/guide/page.mdx": `---
title: Guide
---
import "./page.css";
import { Title } from "../../components/title.tsx";
import Note from "../../content/note.mdx";

export const double = (value) => value * 2;

<Title total={double(2)} />

<Note />
`,
    }, async (projectDir) => {
      const html = await render(projectDir, "guide", true);
      assertStringIncludes(html, "<b>Guide<!-- --> <!-- -->4</b>");
      assertStringIncludes(html, "A <!-- -->shared<!-- --> note</h2>");
    });
  });

  it("refuses what it would render differently from the host", async () => {
    const pages = {
      registered: ["<Badge />\n", 'the component "Badge" without an import'],
      heading: ["# Title\n", 'the component "h1" without an import'],
      query: [`import note from "../../content/note.mdx?raw";\n\n{note}\n`, "?raw"],
      attribute: [`import { note } from "../../content/note.ts";\n\n{note}\n`, '"text"'],
      data: ["---\nlimit: .inf\n---\nText\n", "frontmatter values"],
    };
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "components/Badge.tsx": `export default function Badge() { return <b>new</b>; }`,
      "components/h1.tsx":
        `export default function Title({ children }) { return <h1>{children}</h1>; }`,
      "content/note.mdx": "Note\n",
      "content/note.ts": `import note from "./note.mdx" with { type: "text" };
export { note };
`,
      ...Object.fromEntries(
        Object.entries(pages).map(([slug, [source]]) => [`app/${slug}/page.mdx`, source!]),
      ),
    }, async (projectDir) => {
      for (const [slug, [, reason]] of Object.entries(pages)) {
        const error = await assertRejects(
          () => render(projectDir, slug, true),
          Error,
          undefined,
          slug,
        );
        const failure = resolveSSRFailure(error, { isLocalProject: false });
        assert(failure.kind === "overloaded", `${slug}: ${error}`);
        assertStringIncludes(failure.error.message, reason!);
      }
    });
  });

  it("renders a page whose elements only start like a registered component", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "components/p.tsx":
        `export default function Text({ children }) { return <p>{children}</p>; }`,
      "app/code/page.mdx": "```\nconst a = 1;\n```\n",
    }, async (projectDir) => {
      const isolated = await render(projectDir, "code", true);
      assertStringIncludes(isolated, "<pre");
      assertEquals(isolated, await render(projectDir, "code", false));
    });
  });

  it("marks the elements of the page only with their source, as the host does", async () => {
    await inProject({
      "app/guide/layout.mdx": "## Menu\n\n{props.children}\n",
      "app/guide/page.mdx": "# Guide\n",
    }, async (projectDir) => {
      const [host, isolated] = [
        await render(projectDir, "guide", false, { studioEmbed: true }),
        await render(projectDir, "guide", true, { studioEmbed: true }),
      ].map((html) => html.match(/<h[12][^>]*>/g));
      assertEquals(isolated, host);
      assertStringIncludes(String(host), "data-node-line");
    });
  });

  it("names an imported content file that does not compile", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "content/note.mdx": "<Open>\n",
      "app/guide/page.mdx": `import Note from "../../content/note.mdx";\n\n<Note />\n`,
    }, async (projectDir) => {
      const error = await assertRejects(() => render(projectDir, "guide", true), Error);
      assertStringIncludes(String(error), "Expected a closing tag for `<Open>`");
    });
  });

  /** The metadata of an MDX page, and whether its document must show it. */
  const METADATA: Array<[string, string, string]> = [
    [
      "a constant",
      `export const metadata = { title: "It's <Own> & 100%", description: "Näme 🙂" };`,
      ">It&#39;s &lt;Own&gt; &amp; 100%</title>",
    ],
    [
      "a function of the address",
      `export async function generateMetadata({ params, query, slug, path, frontmatter }) {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { title: [params.name, query.tab, slug, frontmatter.title].join("|"),
    description: path + String(frontmatter.date) };
}`,
      ">first|open|docs/first|Matter</title>",
    ],
    [
      "both, with the function's on top",
      `export const metadata = { title: "Constant", description: "Kept" };
export const generateMetadata = () => ({ title: "Generated" });`,
      ">Generated</title>",
    ],
    ["a shared module", `export * from "../../../lib/meta.ts";`, ">Shared</title>"],
    [
      "tags, dates, addresses and missing values",
      `export const metadata = {
  title: undefined,
  og: { image: new URL("https://example.com/a.png?b=1&c=2"), published: new Date(0) },
  meta: [{ name: "robots", content: "noindex" }],
  links: [{ rel: "canonical", href: "/docs" }],
  themeColor: null,
  updated: new Date(1000),
};`,
      'content="noindex"',
    ],
    [
      "a function that reads the module's other exports",
      `export const metadata = { title: "Own" };
export function generateMetadata() { return { title: this.metadata.title + "!" }; }`,
      ">Own!</title>",
    ],
    [
      "an object with a key that names the prototype",
      `export const metadata = { title: "Own" };
export const generateMetadata = () => JSON.parse('{ "__proto__": { "title": "Other" } }');`,
      ">Own</title>",
    ],
    [
      "a function that preloads",
      `import { preconnect, preload } from "react-dom";

export function generateMetadata() {
  preconnect("https://example.com");
  preload("https://example.com/a.css", { as: "style" });
  return { title: "Preloaded" };
}`,
      ">Preloaded</title>",
    ],
    [
      "values that are no objects",
      `export const metadata = "text"; export const generateMetadata = () => null;`,
      ">Matter</title>",
    ],
  ];

  for (const [name, code, expected] of METADATA) {
    it(`shows metadata from ${name} as the host does`, async () => {
      await inProject({
        "app/layout.tsx": ROOT_LAYOUT,
        "lib/meta.ts": `${mark("shared")}export const metadata = { title: "Shared" };`,
        "app/docs/[name]/page.mdx":
          `---\ntitle: Matter\ndate: 2024-05-06\n---\n${code}\n\n# Page\n`,
      }, async (projectDir) => {
        const isolated = await render(projectDir, "docs/first?tab=open", true);
        assertEquals(takeEvaluatedOnHost(), []);
        assertStringIncludes(isolated, expected);
        assertStringIncludes(isolated, "Page</h1>");
        assertEquals(isolated, await render(projectDir, "docs/first?tab=open", false));
      });
    });
  }

  it("shows the metadata of an MDX page in a layout without a document", async () => {
    await inProject({
      "pages/guide.mdx": `export const metadata = { title: "Own" };\n\n# Page\n`,
    }, async (projectDir) => {
      const isolated = await render(projectDir, "guide", true);
      assertStringIncludes(isolated, ">Own</title>");
      assertEquals(isolated, await render(projectDir, "guide", false));
    });
  });

  it("reads the metadata once per render", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/guide/page.mdx": `export const calls = { total: 0 };
export async function generateMetadata() {
  calls.total++;
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { title: "Read" };
}

calls: {calls.total}
`,
    }, async (projectDir) => {
      assertStringIncludes(await render(projectDir, "guide", true), "calls: <!-- -->1");
    });
  });

  it("renders the page in the module that generateMetadata prepared", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/guide/page.mdx": `export const settings = { state: "missing" };
export async function generateMetadata() {
  await new Promise((resolve) => setTimeout(resolve, 5));
  settings.state = "loaded";
  return { title: "Own" };
}

settings {settings.state}
`,
    }, async (projectDir) => {
      Deno.env.set("WORKER_MAX_REQUESTS_PER_WORKER", "3");
      try {
        // Every other render needs a new worker between its two requests.
        const pages = await withRenderer(projectDir, "guide", true, async (renderer, options) => {
          const states = [];
          for (let round = 0; round < 5; round++) {
            const { html } = await renderer.renderPage("guide", {
              ...options,
              skipCacheCheck: true,
              skipCachePersist: true,
            });
            states.push(/settings <!-- -->(\w+)/.exec(html)?.[1]);
          }
          return states;
        });
        assertEquals(pages, Array(5).fill("loaded"));
      } finally {
        Deno.env.delete("WORKER_MAX_REQUESTS_PER_WORKER");
      }
    });
  });

  /**
   * Render `pages/guide.mdx` without a source generation, so in a worker of its
   * own, with `content` as what the server compiled.
   */
  async function renderAlone(projectDir: string, content: string) {
    await setIsolation(true);
    let metadata: unknown;
    const assembleIsolatedDocument = (
      html: string,
      _head: unknown,
      context: { collectedMetadata: unknown },
    ) => {
      metadata = context.collectedMetadata;
      return Promise.resolve({ html });
    };
    const path = join(projectDir, "pages/guide.mdx");
    const input = {
      slug: "guide",
      pageInfo: { entity: { path, slug: "guide", content, frontmatter: {} } },
      nestedLayouts: [],
      options: {},
      layoutDataMap: new Map(),
      resolvedParams: {},
      projectDir,
      adapter: denoAdapter,
      pageRenderer: { getRegisteredComponentNames: () => [] },
      ssrOrchestrator: { assembleIsolatedDocument },
    } as unknown as IsolatedPageRenderInput;
    const { ssrResult } = await runWithExactSourceIntegrationPolicy(
      { schemaVersion: 1, mode: "unrestricted" },
      () => renderPageInProjectWorker(input),
    );
    return { document: JSON.stringify(ssrResult), metadata };
  }

  it("keeps a worker for one render until its page has rendered", async () => {
    const source = `export const generateMetadata = () => ({ title: "Own" });\n\n# Page\n`;
    await inProject({ "pages/guide.mdx": source }, async (projectDir) => {
      const { document, metadata } = await renderAlone(projectDir, source);
      assertStringIncludes(document, "Page</h1>");
      assertEquals(metadata, { title: "Own" });
      assertEquals(getWorkerPool().getStats().poolSize, 0);
    });
  });

  it("builds a page without metadata without warnings", async () => {
    const { warnings } = await build({
      stdin: { contents: createIsolatedPageEntrySource("./page.md", ["./layout.mdx"]) },
      bundle: true,
      write: false,
      format: "esm",
      logLevel: "silent",
      plugins: [{
        name: "content-modules",
        setup(plugin) {
          plugin.onResolve({ filter: /^\.\// }, ({ path }) => ({ path, namespace: "content" }));
          plugin.onResolve({ filter: /^react$/ }, () => ({ external: true }));
          plugin.onLoad({ filter: /.*/, namespace: "content" }, () => ({
            contents: "export default function MDXContent() { return null; }",
          }));
        },
      }],
    });
    assertEquals((warnings ?? []).map(({ text }) => text), []);
  });

  it("refuses a page whose metadata the server did not expect", async () => {
    await inProject({
      "pages/guide.mdx": `export const metadata = { title: "Own" };\n\n# Page\n`,
    }, async (projectDir) => {
      const error = await assertRejects(() => renderAlone(projectDir, "# Page\n"), Error);
      const failure = resolveSSRFailure(error, { isLocalProject: false });
      assert(failure.kind === "overloaded", String(error));
      assertStringIncludes(failure.error.message, "the way an MDX page exports its metadata");
    });
  });

  it("renders pages without generateMetadata when every request has a new worker", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/text/page.mdx": "# About metadata\n",
      "app/markdown/page.md": "# About metadata\n",
      "app/constant/page.mdx": `export const metadata = { title: "Own" };\n\n# About metadata\n`,
      "app/generated/page.mdx":
        `export const generateMetadata = () => ({ title: "Own" });\n\n# About metadata\n`,
    }, async (projectDir) => {
      Deno.env.set("WORKER_MAX_REQUESTS_PER_WORKER", "1");
      try {
        for (const slug of ["text", "markdown", "constant"]) {
          assertStringIncludes(await render(projectDir, slug, true), "About metadata</h1>");
        }
        const error = await assertRejects(() => render(projectDir, "generated", true), Error);
        const failure = resolveSSRFailure(error, { isLocalProject: false });
        assert(failure.kind === "overloaded", String(error));
        assertStringIncludes(failure.error.message, "replaced after so few requests");
      } finally {
        Deno.env.delete("WORKER_MAX_REQUESTS_PER_WORKER");
      }
    });
  });

  it("shows the metadata of a page whose error component replaces it", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/error.tsx": `export default function Failed() { return <p>Failed</p>; }`,
      "app/guide/page.mdx": `export const metadata = { title: "Own" };
export const Broken = () => { throw new Error("Broken"); };

<Broken />
`,
    }, async (projectDir) => {
      const error = await assertRejects(() => render(projectDir, "guide", true), Error);
      const failure = resolveSSRFailure(error, { isLocalProject: false });
      assertStringIncludes(JSON.stringify(failure), ">Own</title>");
    });
  });

  it("fails as the host does when the metadata of a page does", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/error.tsx": `export default function Failed() { return <p>Failed</p>; }`,
      "app/thrown/page.mdx":
        `export function generateMetadata() { throw new TypeError("No metadata"); }\n\n# Page\n`,
      "app/rejected/page.mdx":
        `export async function generateMetadata() { throw new TypeError("No metadata"); }\n\n# Page\n`,
      "app/waiting/page.mdx":
        `export function generateMetadata() { throw Promise.resolve("No metadata"); }\n\n# Page\n`,
      "app/thenable/page.mdx": `export function generateMetadata() {
  throw Object.assign(new Error("No metadata"), { then(resolve) { resolve(); } });
}

# Page
`,
    }, async (projectDir) => {
      for (const slug of ["thrown", "rejected", "waiting", "thenable"]) {
        for (const isolated of [false, true]) {
          const error = await assertRejects(() => render(projectDir, slug, isolated), Error);
          // The page never rendered, so its error component has nothing to replace.
          assertEquals(resolveSSRFailure(error, { isLocalProject: false }).kind, "server-error");
          if (slug !== "waiting") assertStringIncludes(String(error), "No metadata");
          else assert(!String(error).includes("timed out"), String(error));
        }
      }
    });
  });

  it("refuses metadata that cannot leave the project's process", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/function/page.mdx": `export const metadata = { title: () => "Own" };\n\n# Page\n`,
      "app/map/page.mdx": `export const metadata = { og: new Map() };\n\n# Page\n`,
      "app/cycle/page.mdx": `export function generateMetadata() {
  const own = { title: "Own" };
  return Object.assign(own, { own });
}

# Page
`,
    }, async (projectDir) => {
      for (const slug of ["function", "map", "cycle"]) {
        const error = await assertRejects(() => render(projectDir, slug, true), Error);
        const failure = resolveSSRFailure(error, { isLocalProject: false });
        assert(failure.kind === "overloaded", `${slug}: ${error}`);
        assertStringIncludes(failure.error.message, "metadata values other than plain data");
      }
    });
  });

  it("fails as the host does for a page that does not compile or misses a component", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/broken/page.mdx": "<Open>\n",
      "app/missing/page.mdx": "<Missing />\n",
    }, async (projectDir) => {
      for (const slug of ["broken", "missing"]) {
        const failures = [];
        for (const isolated of [false, true]) {
          const error = await assertRejects(() => render(projectDir, slug, isolated), Error);
          failures.push(resolveSSRFailure(error, { isLocalProject: false }).kind);
        }
        assertEquals(failures[1], failures[0], slug);
      }
    });
  });
});
