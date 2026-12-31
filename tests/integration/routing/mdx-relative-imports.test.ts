import "#veryfront/schemas/_test-setup.ts";
import { MdxContentProcessor } from "@veryfront/ext-content-mdx";
import { TailwindCSSProcessor } from "@veryfront/ext-css-tailwind";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { mkdir, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { SSRHandler } from "#veryfront/server/handlers/request/ssr/ssr.handler.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { dirname } from "#veryfront/compat/path";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import type { HandlerContext } from "#veryfront/types";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const VALUE = "imported-value";
const ROUTERS = ["app", "pages"] as const;

/** What `lib/data.ts` contains: nothing else to load, or another project file. */
const DATA = {
  flat: `export const value = "${VALUE}";`,
  "nested relative": `import { more } from "./more.ts";\nexport const value = more;`,
  "nested alias": `import { more } from "@/lib/more.ts";\nexport const value = more;`,
};

const LOCAL_FORMS: Record<string, { specifier: string; files: Record<string, string> }> = {
  "a JavaScript file next to a TypeScript file": {
    specifier: "data.js",
    files: {
      "lib/data.js": `export const value = "${VALUE}";`,
      "lib/data.ts": `export const value = "other-value";`,
    },
  },
  "a TypeScript file by its .js name": {
    specifier: "data.js",
    files: { "lib/data.ts": DATA.flat },
  },
  "a file with an encoded space in its name": {
    specifier: "my%20data.ts",
    files: { "lib/my data.ts": DATA.flat },
  },
};

function siteFiles(router: "app" | "pages", data: string): Record<string, string> {
  const [page, specifier] = router === "app"
    ? ["app/text/page.mdx", "../../lib/data.ts"]
    : ["pages/text.mdx", "../lib/data.ts"];
  return {
    [page]: `import { value } from "${specifier}";\n\n# Text\n\n<p>Value {value}</p>\n`,
    "lib/data.ts": data,
    "lib/more.ts": `export const more = "${VALUE}";`,
  };
}

async function assertRendered(response: Response | null | undefined): Promise<void> {
  assertExists(response);
  const html = (await response.text()).replaceAll("<!-- -->", "");
  assertEquals(response.status, 200);
  assertStringIncludes(html, `<p>Value ${VALUE}</p>`);
}

/** Render `/text` of a project that lies in a folder, as local development does. */
async function renderLocalPage(
  router: "app" | "pages",
  rsc: boolean,
  files: Record<string, string>,
): Promise<void> {
  // The folder's unique name also keeps earlier runs' cached modules out.
  await withTempDir(async (projectDir) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(`${projectDir}/${path}`), { recursive: true });
      await writeTextFile(`${projectDir}/${path}`, content);
    }
    const context: HandlerContext = {
      projectDir,
      adapter: await runtime.get(),
      securityConfig: null,
      config: { router, experimental: { rsc } },
      isLocalProject: true,
    };
    const { response } = await new SSRHandler().handle(
      new Request("http://localhost/text"),
      context,
    );
    await assertRendered(response);
  }, { prefix: "vf-mdx-imports-" });
}

describe("relative imports in MDX pages", () => {
  const previous = new Map<string, unknown>();
  beforeAll(() => {
    for (
      const [name, processor] of [
        ["ContentProcessor", new MdxContentProcessor()],
        ["CSSProcessor", new TailwindCSSProcessor()],
      ] as const
    ) {
      previous.set(name, tryResolve(name));
      register(name, processor);
    }
  });
  afterAll(() => {
    for (const [name, processor] of previous) {
      if (processor === undefined) unregister(name);
      else register(name, processor);
    }
  });

  for (const router of ROUTERS) {
    for (const rsc of [false, true]) {
      for (const [form, { specifier, files }] of Object.entries(LOCAL_FORMS)) {
        it(`load ${form} (${router} router, server components ${rsc ? "on" : "off"})`, async () => {
          const site = siteFiles(router, "");
          const page = Object.keys(site)[0]!;
          const source = site[page]!.replace("data.ts", specifier);
          await renderLocalPage(router, rsc, { [page]: source, ...files });
        });
      }
      for (const [form, data] of Object.entries(DATA)) {
        const variant = `${router} router, ${form}, server components ${rsc ? "on" : "off"}`;

        it(`load in a local project (${variant})`, async () => {
          await renderLocalPage(router, rsc, siteFiles(router, data));
        });

        for (const environment of ["preview", "production"] as const) {
          it(`load in a stored ${environment} site (${variant})`, async () => {
            await withStoredSite({
              name: `mdx-imports-${crypto.randomUUID().slice(0, 8)}`,
              router,
              environment,
              rsc,
              files: siteFiles(router, data),
            }, async (request) => await assertRendered(await request("/text")));
          });
        }
      }
    }
  }
});
