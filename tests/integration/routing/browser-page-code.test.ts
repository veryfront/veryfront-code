import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

const LOADER = `import { load } from "@/lib/data.ts";
const table = "server constant";
export async function getServerData() {
  const query = "server function";
  return { props: { rows: await load(table, query) } };
}`;
const CONTENT_LOADER = LOADER.replace(
  'const table = "server constant"',
  `/* server comment */
export const other = 1, table = ["server constant"];
export const { extra } = { extra: ["server constant"] };
export { extra as more, load as again }`,
).replace("load(table", "load(extra, table");
const PAGE = `export default function Page() { return <p>Page text</p>; }`;
const LAYOUT =
  "export default function Layout({ children }) { return <html><body>{children}</body></html>; }";
const LIBRARY = 'export const load = async () => "server library";';
const FILES = {
  app: {
    "lib/data.ts": LIBRARY,
    "app/layout.tsx": LAYOUT,
    "app/server/page.tsx":
      `export default async function Page() { const query = "server component"; return <p>Page text {query}</p>; }`,
    "app/items/[id]/page.tsx":
      `export default async function Page() { const query = "server component"; return <p>Page text {query}</p>; }`,
    "app/client/page.tsx": `"use client";\nimport { Button } from "./button.tsx";\n${LOADER}
export default function Page() { return <p>Page text <Button /></p>; }`,
    "app/client/button.tsx": `${LOADER}\nexport const Button = () => <button>Button text</button>;`,
    "app/actions/page.tsx":
      `export default function Page() { const query = "server component"; return <p>Page text {query}</p>; }`,
    "app/shared/helper.ts": `const { NAME, OTHER } = { NAME: "server constant", OTHER: 1 };
export { load as getServerData } from "../../lib/data.ts";
export const getStaticData = () => NAME;
export const label = "Button text";`,
    "app/shared/page.tsx": `"use client";
import { label } from "./helper.ts";
export default function Page() { return <p>Page text {label}</p>; }`,
    "app/text/page.mdx": `${CONTENT_LOADER}\n\n# Page text\n`,
  },
  pages: {
    "lib/data.ts": LIBRARY,
    "pages/component.tsx": `${LOADER}\n${PAGE}`,
    "pages/text.mdx": `${CONTENT_LOADER}\n\n# Page text\n`,
  },
};

/** What an answer holds of the page and of the code that runs on the server. */
async function read(request: SiteRequest, address: string): Promise<string[]> {
  const response = await request(address);
  const body = await response.text();
  return [
    String(response.status),
    ...new Set(
      body.match(/server (?:constant|function|component|library|comment)|(?:Page|Button) text/g),
    ),
  ].sort();
}

describe("the code of a page for the browser", () => {
  for (const environment of ["production", "preview"] as const) {
    it(`leaves out server data functions in the Pages Router, ${environment}`, async () => {
      const site = { name: "page-code", router: "pages", environment, files: FILES.pages } as const;
      await withStoredSite(site, async (request) => {
        for (const page of ["component", "text"]) {
          assertEquals(await read(request, `/_veryfront/pages/${page}.js`), ["200", "Page text"]);
        }
      });
    });

    for (const rsc of [true, false]) {
      it(`leaves out server data functions in the App Router, ${environment}, RSC ${rsc}`, async () => {
        const site = {
          name: `page-code-${rsc}`,
          router: "app",
          environment,
          files: FILES.app,
          rsc,
        } as const;
        await withStoredSite(site, async (request) => {
          for (const page of ["client", "text"]) {
            assertEquals(await read(request, `/_veryfront/pages/${page}.js`), ["200", "Page text"]);
          }
          assertEquals(
            await read(request, "/_veryfront/rsc/module?rel=app/client/page.tsx"),
            ["200", "Button text", "Page text"],
          );
          assertEquals(
            await read(request, "/_veryfront/rsc/module?rel=app/shared/page.tsx"),
            ["200", "Button text", "Page text"],
          );
        });
      });
    }

    it(`has none for a server component, ${environment}`, async () => {
      const site = { name: "server-page", router: "app", environment, files: FILES.app } as const;
      await withStoredSite(site, async (request) => {
        for (const page of ["server", "items/7", "actions"]) {
          assertEquals(await read(request, `/_veryfront/pages/${page}.js`), ["404"]);
          assertEquals((await request(`/${page}`)).status, 200);
        }
      });
    });
  }

  for (const environment of ["production", "preview"] as const) {
    for (const rsc of [true, false]) {
      it(`follows the names of page files, ${environment}, RSC ${rsc}`, async () => {
        const page = `export default function Page() { return <p>Page text</p>; }`;
        const files = {
          "app/layout.tsx": LAYOUT,
          "app/about/page.tsx": page,
          "app/open.tsx": `"use client";\n${page}`,
          "app/mail/Welcome.tsx": page,
          "app/open.test.tsx": `"use client";\n${page}`,
          "app/open.spec.tsx": `"use client";\n${page}`,
          "app/team/_parts/index.tsx": `"use client";\n${page}`,
          "pages/news.tsx": page,
          "pages/news.test.tsx": page,
          "pages/team/_shared/row.tsx": page,
          "pages/team/_row.tsx": page,
        };
        const site = { name: `page-names-${rsc}`, router: "app", environment, files, rsc } as const;
        await withStoredSite(site, async (request) => {
          const status = async (name: string) => {
            const response = await request(`/_veryfront/pages/${name}.js`);
            await response.body?.cancel();
            return response.status;
          };
          assertEquals(await status("about"), rsc ? 404 : 200);
          assertEquals(await status("open"), 200);
          for (const name of ["mail/Welcome", "open.test", "open.spec", "team/_parts"]) {
            assertEquals([name, await status(name)], [name, 404]);
          }
          assertEquals((await request("/mail/Welcome")).status, 200);
        });
        await withStoredSite({ ...site, router: "pages" }, async (request) => {
          for (
            const [name, expected] of [
              ["news", 200],
              ["news.test", 404],
              ["team/_shared/row", 404],
              ["team/_row", 404],
            ] as const
          ) {
            const response = await request(`/_veryfront/pages/${name}.js`);
            await response.body?.cancel();
            assertEquals([name, response.status], [name, expected]);
          }
        });
      });
    }
  }

  for (const router of ["app", "pages"] as const) {
    it(`opens a page that shares a value with its data function, ${router}`, async () => {
      const code = `import { make } from "@/lib/make.tsx";
const { getServerData, Page } = make();
export { getServerData, Page as default };`;
      const files = {
        "lib/make.tsx": `export const make = () => ({
  getServerData: () => ({ props: { text: "text" } }),
  Page: ({ text }) => <p>Page {text}</p>,
});`,
        ...(router === "app"
          ? { "app/layout.tsx": LAYOUT, "app/shared/page.tsx": `"use client";\n${code}` }
          : { "pages/shared.tsx": code }),
      };
      const site = { name: "shared-value", router, environment: "production", files } as const;
      await withStoredSite(site, async (request) => {
        const response = await request("/shared");
        assertEquals(response.status, 200);
        assertStringIncludes((await response.text()).replaceAll("<!-- -->", ""), "Page text");
        assertEquals((await request("/_veryfront/pages/shared.js")).status, 200);
      });
    });
  }

  it("follows the names of page files in a project folder with the name of a router", async () => {
    const files = {
      "app/mail/Welcome.tsx": PAGE,
      "app/open.tsx": `"use client";\n${PAGE}`,
      "app/team/_parts/index.tsx": PAGE,
    };
    for (const environment of ["production", "preview"] as const) {
      const site = { name: "app", project: "app", router: "app", environment, files, rsc: false };
      await withStoredSite({ ...site, router: "app" }, async (request) => {
        assertEquals(await read(request, "/_veryfront/pages/open.js"), ["200", "Page text"]);
        for (const name of ["mail/Welcome", "team/_parts"]) {
          assertEquals([name, ...await read(request, `/_veryfront/pages/${name}.js`)], [
            name,
            "404",
          ]);
        }
      });
    }
  });

  it("opens a page of the App Router from the Pages Router in a Preview", async () => {
    const files = {
      "app/layout.tsx": LAYOUT,
      "app/about.tsx": `import { text } from "../lib/text.ts";
export default function About() { return <p>Page text {text.length}</p>; }`,
      "app/open.tsx": `"use client";\n${PAGE}`,
      "lib/text.ts": `export const text = "server constant";`,
      "pages/start.tsx": `export default () => <a href="/about">About</a>;`,
    };
    const site = { name: "both-routers", environment: "preview", files, rsc: false } as const;
    await withStoredSite(site, async (request) => {
      assertStringIncludes(await (await request("/start")).text(), 'href="/about"');
      assertEquals(await read(request, "/_vf_modules/pages/start.js"), ["200"]);
      // The link reloads the page when its file is not for the browser.
      const about = await request("/about");
      assertEquals(about.status, 200);
      assertStringIncludes((await about.text()).replaceAll("<!-- -->", ""), "Page text 15");
      for (
        const address of [
          "/_vf_modules/app/about.js",
          "/_vf_modules/lib/text.js",
          "/_veryfront/pages/about.js",
        ]
      ) assertEquals([address, ...await read(request, address)], [address, "404"]);
      assertEquals(await read(request, "/_vf_modules/app/open.js"), ["200", "Page text"]);
    });
  });

  for (
    const [directories, file] of [
      [{ app: "src", pages: "src" }, "src/about.tsx"],
      [{ pages: "." }, "app/about.tsx"],
      [{ app: "src/app", pages: "src" }, "src/app/about.tsx"],
    ] as const
  ) {
    it(`has the code of a Pages Router page in ${file}`, async () => {
      const site = {
        name: `directory-${file.replaceAll("/", "-")}`,
        router: "pages",
        environment: "preview",
        rsc: false,
        directories,
        files: {
          [file]: PAGE,
          [file.replace("about.tsx", "helper.ts")]: `import { text } from "@/lib/text.ts";
export default () => text;`,
          "lib/text.ts": `export const text = "server constant";`,
        },
      } as const;
      const slug = file.replace(`${directories.pages}/`, "").replace(".tsx", ".js");
      await withStoredSite(site, async (request) => {
        for (
          const address of [
            `/_veryfront/pages/${slug}`,
            `/_vf_modules/${file.replace("tsx", "js")}`,
          ]
        ) {
          assertEquals([address, ...await read(request, address)], [address, "200", "Page text"]);
          const helper = address.replace("about", "helper");
          assertEquals([helper, ...await read(request, helper)], [helper, "404"]);
        }
        // Every file is a page when the project folder is the pages directory.
        const lib = directories.pages === "." ? ["200", "server constant"] : ["404"];
        assertEquals(await read(request, "/_vf_modules/lib/text.js"), lib);
      });
    });
  }

  it("has the code of a Pages Router page inside the app directory", async () => {
    const site = {
      name: "nested-pages",
      router: "pages",
      environment: "preview",
      directories: { app: "src", pages: "src/pages" },
      files: {
        "src/pages/about.tsx": PAGE,
      },
    } as const;
    await withStoredSite(site, async (request) => {
      assertEquals(await read(request, "/_veryfront/pages/about.js"), ["200", "Page text"]);
    });
  });
});
