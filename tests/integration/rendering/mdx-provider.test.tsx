import "#veryfront/schemas/_test-setup.ts";
import "../../../src/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import "#veryfront/react/compat/ssr-adapter/test-setup.ts";
import { RSCRenderer } from "#veryfront/rendering/rsc/server-renderer/index.ts";
import React, { useEffect } from "react";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { compileMDXRuntime } from "#veryfront/transforms/mdx/compiler/index.ts";
import { MDXProvider } from "#veryfront/mdx/index.ts";
import { compileMdx } from "../../../extensions/ext-content-mdx/src/compiler/mdx-compile.ts";

async function component(source: string, router: string, target: "server" | "browser") {
  const { compiledCode } = await compileMDXRuntime(
    "production",
    "/project",
    source,
    undefined,
    `/project/${router}/page.mdx`,
    target,
    undefined,
    undefined,
    true,
  );
  const code = compiledCode.replace(
    /from "(react\/jsx-runtime|veryfront\/mdx)"/g,
    (_match, specifier) => `from ${JSON.stringify(import.meta.resolve(specifier))}`,
  );
  return (await import(`data:text/javascript,${encodeURIComponent(code)}`)).default;
}

const components = { h1: "h2", Card: "aside" } as const;
function tree(Page: React.ComponentType) {
  return (
    <MDXProvider components={components}>
      <Page />
    </MDXProvider>
  );
}

describe("runtime MDX provider", () => {
  for (const router of ["pages", "app"]) {
    it(`${router}: overrides elements and supplies components on server and hydration`, async () => {
      const source = "# Heading\n\n<Card>Card body</Card>\n";
      const ServerPage = await component(source, router, "server");
      const BrowserPage = await component(source, router, "browser");
      const html = renderToString(tree(ServerPage));
      assertStringIncludes(html, '<h2 id="heading">Heading</h2>');
      assertStringIncludes(html, "<aside>Card body</aside>");
      const dom = new JSDOM(`<div id="root">${html}</div>`, { url: "https://example.com" });
      const restore = installComponentDom(dom);
      const errors: unknown[] = [];
      let root: ReturnType<typeof hydrateRoot> | undefined;
      try {
        const container = document.getElementById("root")!;
        let hydrated!: () => void;
        const ready = new Promise<void>((resolve) => hydrated = resolve);
        function Hydrated() {
          useEffect(() => hydrated(), []);
          return tree(BrowserPage);
        }
        root = hydrateRoot(container, <Hydrated />, {
          onRecoverableError: (error) => errors.push(error),
        });
        await ready;
        assertEquals(container.innerHTML, html);
        assertEquals(errors, []);
      } finally {
        await unmountReactRoot(root);
        restore();
        dom.window.close();
      }
    });

    it(`${router}: preserves markup without a provider and explicit component precedence`, async () => {
      const source = "# Heading\n\nParagraph.\n";
      const Page = await component(source, router, "server");
      const legacy = await compileMdx({
        mode: "production",
        projectDir: "/project",
        content: source,
      });
      const code = legacy.compiledCode.replace(
        '"react/jsx-runtime"',
        JSON.stringify(import.meta.resolve("react/jsx-runtime")),
      );
      const LegacyPage = (await import(`data:text/javascript,${encodeURIComponent(code)}`)).default;
      assertEquals(renderToString(<Page />), renderToString(<LegacyPage />));
      assertStringIncludes(
        renderToString(
          <MDXProvider components={components}>
            <Page components={{ h1: "h3" }} />
          </MDXProvider>,
        ),
        '<h3 id="heading">Heading</h3>',
      );
    });
  }
});

describe("runtime MDX in the server component tree", () => {
  const renderer = new RSCRenderer({ clientManifest: new Map(), projectDir: "/project" });

  it("preserves server children inside client boundaries", async () => {
    const Page = await component("# Heading\n\n<Card>Body</Card>", "app", "server");
    const Client = Object.assign((_props: React.PropsWithChildren) => null, {
      __rsc_client: true,
      __rsc_id: "panel",
    });
    const payload = await renderer.renderToPayload(
      <Client>
        <Page components={components} />
      </Client>,
    );
    assertStringIncludes(payload.html, 'data-rsc-component="panel"');
    assertStringIncludes(payload.html, '<h2 id="heading">Heading</h2>');
    assertStringIncludes(payload.html, "<aside>Body</aside>");
  });

  it("applies a provider rendered inside the server component tree", async () => {
    const Page = await component("# Heading\n\n<Card>Body</Card>", "app", "server");
    const payload = await renderer.renderToPayload(tree(Page));
    assertStringIncludes(payload.html, '<h2 id="heading">Heading</h2>');
    assertStringIncludes(payload.html, "<aside>Body</aside>");
  });
});
