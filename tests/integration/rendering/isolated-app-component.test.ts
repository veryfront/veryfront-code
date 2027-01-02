import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { withStoredSite } from "../routing/stored-site.test-helpers.ts";

const FLAGS = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_DATA", "WORKER_ISOLATION_SSR"];
const EVALUATED = "__isolatedAppComponentEvaluated";
const mark = (name: string) => `(globalThis.${EVALUATED} ??= []).push("${name}");\n`;

function takeEvaluatedOnHost(): string[] {
  const evaluated = Reflect.get(globalThis, EVALUATED) as string[] | undefined;
  Reflect.deleteProperty(globalThis, EVALUATED);
  return [...new Set(evaluated)].sort();
}

const PAGE = `${mark("page")}export default () => <p>the page</p>;\n`;
const SHELL = `${mark("app")}export default ({ children, ...rest }) =>
  <div data-app={Object.keys(rest).join() || "alone"}>{children}</div>;\n`;
const GIVING = `${mark("app")}import { cloneElement } from "react";
const components = {
  Card: () => <b>card</b>,
  h1: ({ children }) => <h1 data-own="yes">{children}</h1>,
};
export default ({ children }) => <main>{cloneElement(children, { components })}</main>;\n`;

interface Site {
  router?: "app" | "pages";
  files: Record<string, string>;
  app?: string | false;
  shows: readonly string[];
  hides?: string;
}

const SITES: Record<string, Site> = {
  "around a page": {
    files: { "pages/index.tsx": PAGE, "components/app.tsx": SHELL },
    shows: ['<div data-app="alone"><p>the page</p></div>'],
  },
  "around the layouts of a page with data": {
    files: {
      "pages/index.tsx": `export const getServerData = () => ({ props: { value: "from data" } });
export default ({ value }) => <p>{value}</p>;\n`,
      "pages/layout.tsx": "export default ({ children }) => <section>{children}</section>;\n",
      "components/app.jsx": SHELL,
    },
    shows: ['<div data-app="alone"><section><p>from data</p></section></div>'],
  },
  "named in the config": {
    files: {
      "pages/index.tsx": PAGE,
      "shell/root.tsx": SHELL,
      "components/app.tsx": "export default () => <p>the default one</p>;\n",
    },
    app: "shell/root.tsx",
    shows: ['<div data-app="alone"><p>the page</p></div>'],
    hides: "the default one",
  },
  "that is also a layout with data": {
    files: {
      "pages/index.tsx": PAGE,
      "pages/layout.tsx": `export const getServerData = () => ({ props: { extra: "yes" } });
${SHELL}`,
    },
    app: "pages/layout.tsx",
    shows: ['<div data-app="alone"><div data-app='],
  },
  "exported by name": {
    files: {
      "pages/index.tsx": PAGE,
      "components/app.tsx": "export const App = ({ children }) => <nav>{children}</nav>;\n",
    },
    shows: ["<nav><p>the page</p></nav>"],
  },
  "that passes components to an MDX page": {
    files: {
      "pages/index.mdx": "# Given\n\n<Card />\n",
      "components/app.tsx": GIVING,
    },
    shows: ['<h1 data-own="yes">Given</h1>', "<b>card</b>"],
  },
  "that provides components to an MDX page": {
    files: {
      "pages/index.mdx": "# Given\n\n<Card>inside</Card>\n",
      "components/app.tsx": `import { MDXProvider } from "veryfront/mdx";
export default ({ children }) =>
  <MDXProvider components={{ h1: "h2", Card: "aside" }}>{children}</MDXProvider>;\n`,
    },
    shows: ['<h2 id="given">Given</h2>', "<aside>inside</aside>"],
  },
  "that shares a context with the page and sets the head": {
    files: {
      "lib/theme.ts":
        'import { createContext } from "react";\nexport default createContext("none");\n',
      "pages/index.tsx": `import { useContext } from "react";
import Theme from "../lib/theme.ts";
export default () => <p>{useContext(Theme)}</p>;\n`,
      "components/app.tsx": `import { Head } from "veryfront/head";
import { useRouter } from "veryfront/router";
import Theme from "../lib/theme.ts";
import "./app.css";
export default ({ children }) => (
  <Theme.Provider value="shared">
    <Head><title>From the app</title></Head>
    <i>{useRouter().pathname}</i>{children}
  </Theme.Provider>
);\n`,
      "components/app.css": ".from-the-app { color: rgb(1, 2, 3); }\n",
    },
    shows: ["<p>shared</p>", "From the app</title>", "<i>/</i>"],
  },
  "switched off": {
    files: { "pages/index.tsx": PAGE, "components/app.tsx": SHELL },
    app: false,
    shows: ["<p>the page</p>"],
    hides: "data-app",
  },
  "that the App Router ignores": {
    router: "app",
    files: {
      "app/layout.tsx": "export default ({ children }) => <html><body>{children}</body></html>;\n",
      "app/page.tsx": PAGE,
      "components/app.tsx": SHELL,
    },
    shows: ["<p>the page</p>"],
    hides: "<div data-app",
  },
};

async function documentOf(
  { router = "pages", files, app }: Site,
  isolated: boolean,
  environment: "production" | "preview",
): Promise<{ status: number; html: string }> {
  for (const flag of FLAGS) {
    if (isolated) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  await __resetPoolForTests();
  // Each mode has its own site, so nothing one mode stored answers for the other.
  const name = `app-component-${crypto.randomUUID().slice(0, 8)}`;
  let status = 0;
  let html = "";
  await withStoredSite({ name, router, environment, rsc: false, files, app }, async (request) => {
    const response = await runWithExactSourceIntegrationPolicy(
      { schemaVersion: 1, mode: "unrestricted" },
      () => request("/", "GET", { accept: "text/html" }),
    );
    status = response.status;
    html = (await response.text())
      .replaceAll(name, "site")
      .replace(/nonce="[^"]*"/g, 'nonce=""')
      .replace(/"nonce":"[^"]*"/g, '"nonce":""')
      // Each render names its own head entries, which the hash covers too.
      .replace(/(data-vf-server-head-commit|data-ssr-hash)="[^"]*"/g, '$1=""');
  });
  return { status, html };
}

describe("App components in the project worker", () => {
  afterEach(async () => {
    for (const flag of FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
    takeEvaluatedOnHost();
  });

  for (const environment of ["production", "preview"] as const) {
    for (const [name, site] of Object.entries(SITES)) {
      it(`renders the same document with one ${name} (${environment})`, async () => {
        const server = await documentOf(site, false, environment);
        assertEquals(server.status, 200);
        takeEvaluatedOnHost();
        const worker = await documentOf(site, true, environment);
        assertEquals(takeEvaluatedOnHost(), []);
        assertEquals(worker.status, 200, worker.html.slice(0, 2000));
        // A preview also marks where each element comes from.
        const shown = worker.html.replace(/ data-node-[\w-]+="[^"]*"/g, "");
        for (const text of site.shows) assertStringIncludes(shown, text);
        if (site.hides) assertEquals(worker.html.includes(site.hides), false);
        assertEquals(worker.html, server.html);
      });
    }
  }

  for (const extension of ["md", "mdx"]) {
    it(`refuses one in a .${extension} file, which the server renders`, async () => {
      const app = "<main>{props.children}</main>\n";
      const site = {
        files: { "pages/index.tsx": PAGE, [`components/app.${extension}`]: app },
        shows: [],
      };
      const server = await documentOf(site, false, "production");
      assertStringIncludes(server.html, "<main><p>the page</p></main>");
      takeEvaluatedOnHost();
      const worker = await documentOf(site, true, "production");
      assertEquals(takeEvaluatedOnHost(), []);
      assertEquals(worker.status, 503);
      assertStringIncludes(worker.html, "an App component in Markdown or MDX");
    });
  }

  it("refuses one in MDX before the data of the page runs", async () => {
    const data = `export const getServerData = () => { throw new Error("the data ran"); };\n`;
    const files = { "pages/index.tsx": data + PAGE, "components/app.mdx": "{props.children}\n" };
    assertEquals((await documentOf({ files, shows: [] }, false, "production")).status, 500);
    assertEquals((await documentOf({ files, shows: [] }, true, "production")).status, 503);
  });

  for (
    const [name, files, app] of [
      ["throws", { "components/app.tsx": 'export default () => { throw new Error("no"); };\n' }],
      ["has no component", { "components/app.tsx": "export const size = 1;\n" }],
      ["does not build", { "components/app.tsx": "export default (\n" }],
      ["is configured but missing", {}, "shell/none.tsx"],
      ["is configured outside the project", {}, "../other/app.tsx"],
    ] as [string, Record<string, string>, string?][]
  ) {
    it(`fails like the server when one ${name}`, async () => {
      const site = { files: { "pages/index.tsx": PAGE, ...files }, app, shows: [] };
      const server = await documentOf(site, false, "production");
      takeEvaluatedOnHost();
      const worker = await documentOf(site, true, "production");
      assertEquals(takeEvaluatedOnHost(), []);
      assertEquals([server.status, worker.status], [500, 500]);
    });
  }
});
