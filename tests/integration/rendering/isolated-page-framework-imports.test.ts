import "#veryfront/schemas/_test-setup.ts";
/**
 * Framework components and `react-dom` in pages rendered in the project
 * worker (`WORKER_ISOLATION_SSR`). Each page is also rendered on the host,
 * and the two must give the same markup.
 *
 * @module tests/integration/rendering/isolated-page-framework-imports
 */

import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  __resetPoolForTests,
  isSSRIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { MAX_WORKER_MODULE_SOURCE_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { prepareRenderModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { RENDERED_FRAMEWORK_SPECIFIERS } from "#veryfront/routing/api/module-loader/worker-render-framework-imports.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

async function inProject(
  files: Record<string, string>,
  run: (projectDir: string) => Promise<void>,
): Promise<void> {
  await withTestContext("isolated-framework-imports", async ({ projectDir }) => {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    await run(projectDir);
  });
}

async function setIsolation(on: boolean): Promise<void> {
  for (const flag of ISOLATION_FLAGS) {
    if (on) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
  assertEquals(isSSRIsolationEnabled(), on);
}

/** The markup inside the page's `main`, rendered on the host or in the worker. */
async function renderMain(projectDir: string, isolated: boolean): Promise<string> {
  await setIsolation(isolated);
  return await (await rendererOf(projectDir))("");
}

async function rendererOf(projectDir: string): Promise<(slug: string) => Promise<string>> {
  const renderer = await createRenderer({ projectDir, mode: "production" });
  return async (slug) => {
    const url = new URL(`http://localhost/${slug}`);
    const { html } = await runWithExactSourceIntegrationPolicy(
      { schemaVersion: 1, mode: "unrestricted" },
      () =>
        renderer.renderPage(slug, {
          url,
          request: new Request(url),
          skipCacheCheck: true,
          skipCachePersist: true,
        }),
    );
    const main = /<main[^>]*>.*<\/main>/s.exec(html)?.[0];
    if (main === undefined) throw new Error(`The page has no main element: ${html}`);
    return main;
  };
}

async function assertSameAsHost(files: Record<string, string>): Promise<string> {
  let isolated = "";
  await inProject(files, async (projectDir) => {
    const host = await renderMain(projectDir, false);
    isolated = await renderMain(projectDir, true);
    assertEquals(isolated, host);
  });
  return isolated;
}

describe("framework imports of pages rendered in the project worker", () => {
  beforeEach(() => __resetPoolForTests());

  afterEach(() => setIsolation(false));

  it("renders a chat page as the host does", async () => {
    const main = await assertSameAsHost({
      "pages/index.tsx": `import { Chat, useChat } from "veryfront/chat";
export default function Page() {
  const chat = useChat({ api: "/api/ag-ui" });
  return <main><Chat {...chat} placeholder="Ask anything" /></main>;
}
`,
    });
    assertStringIncludes(main, "Ask anything");
  });

  it("shows readers of a production page no tool input or error", async () => {
    const previous = Deno.env.get("NODE_ENV");
    Deno.env.set("NODE_ENV", "production");
    try {
      const main = await assertSameAsHost({
        "pages/index.tsx": `import { Chat, ToolCall } from "veryfront/chat";
const tool = {
  type: "tool-search", toolCallId: "1", toolName: "search", state: "output-error",
  input: { query: "input-value" }, errorText: "error-value",
};
const messages = [{ id: "m1", role: "assistant", parts: [tool] }];
export default function Page() {
  return <main><ToolCall tool={tool} /><Chat messages={messages} /></main>;
}
`,
      });
      assertStringIncludes(main, "Search failed");
      assertEquals(main.includes("input-value") || main.includes("error-value"), false, main);
    } finally {
      if (previous === undefined) Deno.env.delete("NODE_ENV");
      else Deno.env.set("NODE_ENV", previous);
    }
  });

  it("shares a component's context between a layout and its page", async () => {
    const main = await assertSameAsHost({
      "layouts/default.tsx": `import { MarkdownRendererProvider } from "veryfront/markdown";
import { MDXProvider } from "veryfront/mdx";
const Renderer = ({ source }) => <em>{source}</em>;
export default function Layout({ children }) {
  return <main>
    <MDXProvider components={{ note: "aside" }}>
      <MarkdownRendererProvider renderer={Renderer}>{children}</MarkdownRendererProvider>
    </MDXProvider>
  </main>;
}
`,
      "pages/index.tsx": `import Layout from "../layouts/default.tsx";
import { Markdown } from "veryfront/markdown";
import { useMDXComponents } from "veryfront/mdx";
import { Button } from "veryfront/ui";
import { useWorkflowStart } from "veryfront/workflow";
function Body() {
  const start = useWorkflowStart({ workflowId: "example" });
  return <>
    <Markdown>hello</Markdown>
    <p id="mdx">{String(useMDXComponents().note)}</p>
    <Button>Save</Button>
    <p id="workflow">{typeof start.start}</p>
  </>;
}
export default function Page() { return <Layout><Body /></Layout>; }
`,
    });
    assertStringIncludes(main, "<em>hello</em>");
    assertStringIncludes(main, '<p id="mdx">aside</p>');
    assertStringIncludes(main, '<p id="workflow">function</p>');
  });

  it("links react-dom to the one the page is rendered with", async () => {
    await inProject({
      "pages/index.tsx": `import ReactDOM, { createPortal, preload, version } from "react-dom";
import { version as reactVersion } from "react";
export default function Page() {
  // Reaches the renderer only through its own copy of react-dom.
  preload("/hero.png", { as: "image" });
  return <main>{typeof createPortal} {String(ReactDOM.version === version)} {String(version === reactVersion)}</main>;
}
`,
    }, async (projectDir) => {
      await setIsolation(true);
      const url = new URL("http://localhost/");
      const renderer = await createRenderer({ projectDir, mode: "production" });
      const { html } = await runWithExactSourceIntegrationPolicy(
        { schemaVersion: 1, mode: "unrestricted" },
        () =>
          renderer.renderPage("", {
            url,
            request: new Request(url),
            skipCacheCheck: true,
            skipCachePersist: true,
          }),
      );
      assertStringIncludes(html, "<main>function<!-- --> <!-- -->true<!-- --> <!-- -->true</main>");
      assertStringIncludes(html, `<link rel="preload" href="/hero.png" as="image"/>`);
    });
  });

  it("builds every supported framework import within the module limit", async () => {
    // All of "veryfront" would include `getEnv`, which a render refuses.
    const specifiers = [...RENDERED_FRAMEWORK_SPECIFIERS].filter((name) => name !== "veryfront");
    await inProject({
      "pages/index.tsx": specifiers.map((specifier, index) =>
        `import * as M${index} from ${JSON.stringify(specifier)};`
      ).join("\n") + `
import { defineConfig, notFound } from "veryfront";
export default function Page() {
  const modules = [{ defineConfig, notFound }, ${
        specifiers.map((_, index) =>
          `M${index}`
        ).join(", ")
      }];
  return <main>{modules.filter((module) => typeof module === "object").length}</main>;
}
`,
    }, async (projectDir) => {
      await setIsolation(true);
      const { module } = await prepareRenderModule({
        projectDir,
        modulePath: join(projectDir, "pages/index.tsx"),
        adapter: denoAdapter,
        config: undefined,
      });
      const bytes = new TextEncoder().encode(module.source).byteLength;
      assertEquals(bytes < MAX_WORKER_MODULE_SOURCE_BYTES / 2, true, `${bytes} bytes`);
      assertEquals(await renderMain(projectDir, true), `<main>${specifiers.length + 1}</main>`);
    });
  });

  it("renders a page beside one that imports agent code", async () => {
    await inProject({
      "pages/index.tsx": "export default () => <main>plain</main>;\n",
      "pages/agent.tsx":
        'import { agent } from "veryfront/agent";\nexport default () => <main>{typeof agent}</main>;\n',
    }, async (projectDir) => {
      await setIsolation(true);
      const render = await rendererOf(projectDir);
      assertEquals(await render(""), "<main>plain</main>");
      const error = await assertRejects(() => render("agent"));
      assertStringIncludes(String(error), '"veryfront/agent"');
      assertEquals(await render(""), "<main>plain</main>");
    });
  });

  for (
    const specifier of [
      "veryfront/agent",
      "veryfront/platform/env",
      "veryfront/server",
      "veryfront/not-a-module",
      "react-dom/client",
      "react-dom/server",
    ]
  ) {
    it(`refuses ${specifier}, naming it`, async () => {
      await inProject({
        "pages/index.tsx": `import * as value from ${JSON.stringify(specifier)};
export default function Page() { return <main>{typeof value}</main>; }
`,
      }, async (projectDir) => {
        const error = await assertRejects(() => renderMain(projectDir, true)) as Error & {
          slug?: string;
        };
        assertStringIncludes(error.message, `"${specifier}"`);
        assertEquals(error.slug, "project-execution-unavailable");
      });
    });
  }
});
