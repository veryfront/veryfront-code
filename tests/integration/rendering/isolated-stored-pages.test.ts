import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { withStoredSite } from "../routing/stored-site.test-helpers.ts";

const FLAGS = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_DATA", "WORKER_ISOLATION_SSR"];
const EVALUATED = "__isolatedStoredPagesEvaluated";
const mark = (name: string) => `(globalThis.${EVALUATED} ??= []).push("${name}");\n`;

function takeEvaluatedOnHost(): string[] {
  const evaluated = Reflect.get(globalThis, EVALUATED) as string[] | undefined;
  Reflect.deleteProperty(globalThis, EVALUATED);
  return [...new Set(evaluated)].sort();
}

const NAMED = "---\ntitle: Title\nlayout: custom\n---\n\n# Named\n";
/** Address to source, and what the document shows. */
const PAGES: Record<string, [extension: string, source: string, shows: string]> = {
  code: ["tsx", `${mark("page")}export default () => <p>from code</p>;\n`, "from code"],
  data: [
    "tsx",
    `${mark("page")}export const getServerData = () => ({ props: { value: "from data" } });
export default ({ value }) => <p>{value}</p>;\n`,
    "from data",
  ],
  named: ["mdx", NAMED, 'data-layout="named"'],
  markdown: ["md", NAMED, 'data-layout="named"'],
  none: ["mdx", "---\nlayout: false\n---\n\n# Bare\n", "Bare"],
  "given/item": ["mdx", "# Given\n\n<Card />\n", '<h1 data-own="yes">Given</h1>'],
};
/** Passes components to the page inside it, which does not import them. */
const GIVING_LAYOUT = `import { cloneElement } from "react";
const components = {
  Card: () => <b>card</b>,
  h1: ({ children }) => <h1 data-own="yes">{children}</h1>,
};
export default ({ children }) => <div>{cloneElement(children, { components })}</div>;
`;
const LAYOUTS = {
  tsx: `${
    mark("layout")
  }export default ({ children }) => <section data-layout="named">{children}</section>;\n`,
  mdx: `<section data-layout="named">\n{props.children}\n</section>\n`,
};

function siteFiles(router: "app" | "pages", layout: "tsx" | "mdx"): Record<string, string> {
  const files: Record<string, string> = {
    [`layouts/custom.${layout}`]: LAYOUTS[layout],
    [`${router}/given/layout.tsx`]: GIVING_LAYOUT,
    [`${router}/layout.tsx`]: router === "app"
      ? "export default ({ children }) => <html><body>{children}</body></html>;\n"
      : 'export default ({ children }) => <div data-layout="folder">{children}</div>;\n',
  };
  for (const [name, [extension, source]] of Object.entries(PAGES)) {
    files[router === "app" ? `app/${name}/page.${extension}` : `pages/${name}.${extension}`] =
      source;
  }
  return files;
}

async function documents(
  router: "app" | "pages",
  layout: "tsx" | "mdx",
  isolated: boolean,
): Promise<Record<string, string>> {
  for (const flag of FLAGS) {
    if (isolated) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  await __resetPoolForTests();
  // Each mode has its own site, so nothing one mode stored answers for the other.
  const name = `stored-${layout}-${isolated ? "worker" : "server"}`;
  const files = siteFiles(router, layout);
  const result: Record<string, string> = {};
  await withStoredSite(
    { name, router, environment: "production", rsc: false, files },
    async (request) => {
      for (const [page, [, , shows]] of Object.entries(PAGES)) {
        const response = await runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () => request(`/${page}`, "GET", { accept: "text/html" }),
        );
        const html = await response.text();
        assertEquals(response.status, 200, page);
        assertStringIncludes(html, shows);
        result[page] = html
          .replaceAll(name, "site")
          .replace(/nonce="[^"]*"/g, 'nonce=""')
          .replace(/"nonce":"[^"]*"/g, '"nonce":""');
      }
    },
  );
  return result;
}

describe("rendering/isolated-stored-pages", () => {
  afterEach(async () => {
    for (const flag of FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
    takeEvaluatedOnHost();
  });

  for (const router of ["app", "pages"] as const) {
    for (const layout of ["tsx", "mdx"] as const) {
      it(`renders the same documents in the worker (${router}, ${layout} layout)`, async () => {
        const server = await documents(router, layout, false);
        takeEvaluatedOnHost();
        const worker = await documents(router, layout, true);
        assertEquals(takeEvaluatedOnHost(), []);
        assertEquals(worker, server);
      });
    }
  }
});

describe("MDX providers in stored pages", () => {
  afterEach(async () => {
    for (const flag of FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
  });

  for (const router of ["pages", "app"] as const) {
    for (const isolated of [false, true]) {
      it(`${router}: supplies MDX components with isolation ${isolated}`, async () => {
        for (const flag of FLAGS) {
          if (isolated) Deno.env.set(flag, "1");
          else Deno.env.delete(flag);
        }
        await __resetPoolForTests();
        const wrapper = `import { MDXProvider } from "veryfront/mdx";
export default ({ children }) => <MDXProvider components={{ h1: "h2", Card: "aside" }}>{children}</MDXProvider>;`;
        const wrapperPath = router === "pages" && !isolated
          ? "components/app.tsx"
          : `${router}/layout.tsx`;
        await withStoredSite({
          name: `mdx-provider-${isolated ? "worker" : "host"}`,
          router,
          environment: "production",
          rsc: false,
          files: {
            [router === "app" ? "app/page.mdx" : "pages/index.mdx"]:
              "# Heading\n\n<Card>Card body</Card>\n",
            [wrapperPath]: wrapper,
          },
        }, async (request) => {
          const response = await runWithExactSourceIntegrationPolicy(
            { schemaVersion: 1, mode: "unrestricted" },
            () => request("/", "GET", { accept: "text/html" }),
          );
          const html = await response.text();
          assertEquals(response.status, 200);
          assertStringIncludes(html, '<h2 id="heading">Heading</h2>');
          assertStringIncludes(html, "<aside>Card body</aside>");
        });
      });
    }
  }
});

describe("MDX in the server component endpoint", () => {
  for (const route of ["direct", "imported"]) {
    it(`renders a plain ${route} MDX page without a provider`, () =>
      withStoredSite({
        name: `mdx-rsc-${route}`,
        router: "app",
        environment: "production",
        rsc: true,
        files: {
          "app/layout.tsx":
            "export default ({ children }) => <html><body>{children}</body></html>;",
          "app/direct/page.mdx": "# Heading\n",
          "app/imported/page.tsx": `import Note from "../../content/note.mdx";
export default () => <Note />;`,
          "content/note.mdx": "# Heading\n",
        },
      }, async (request) => {
        const response = await request(`/_veryfront/rsc/render/${route}`);
        assertEquals(response.status, 200);
        const heading = '<h1 id="heading">Heading</h1>';
        assertEquals((await response.json()).html, heading);
        const stream = await request(`/_veryfront/rsc/stream/${route}`);
        assertEquals(stream.status, 200);
        assertStringIncludes(await stream.text(), JSON.stringify(heading));
      }));
  }
});
