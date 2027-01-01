import "../../_helpers/context.ts";
import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import {
  getPageFileListVariant,
  PAGE_FILE_LISTS_ENV,
} from "#veryfront/release-assets/page-file-lists-setting.ts";
import { buildRenderCachePrefix } from "#veryfront/cache/keys/builders/render.ts";
import type { PageFileManifest } from "#veryfront/release-assets/client-module-map.ts";
import {
  buildRelease,
  registerBuildExtensions,
} from "../modules/page-module-imports.test-helpers.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

type Mode = "pages" | "app" | "app without RSC";
type Lists = Record<string, string>;

const MODES: Mode[] = ["pages", "app", "app without RSC"];
const MIDDLEWARE = { "middleware.ts": "export default async (_c, next) => await next();" };
const component = (text: string, before = "") =>
  `"use client";\n${before}\nexport default function View() { return <b onClick={() => 1}>${text}</b>; }`;

const COMMON: Record<string, string> = {
  "components/Shared.tsx": component("TEXT_shared"),
  "components/Later.tsx": component("TEXT_later"),
  "components/Frame.tsx": component("TEXT_frame"),
  "components/Other.tsx": component(
    "TEXT_other{value}",
    `import { value } from "../lib/value.ts";`,
  ),
  "lib/value.ts": `export const value = "TEXT_value";`,
  "lib/inner.ts": `export const inner = "TEXT_inner";`,
  "lib/widgets/chart.tsx":
    `import { inner } from "../inner.ts";\nexport const self = import.meta.url;\nexport default function Chart() { return <i>TEXT_chart{inner}</i>; }`,
  "components/Card.snippet.mdx":
    `import Shared from "@/components/Shared.tsx";\n\n# TEXT_snippet\n\n<Shared />\n`,
};

const HOME = (up: string) =>
  `import Shared from "${up}components/Shared.tsx";
const later = () => import("${up}components/Later.tsx");
export default function Page() { return <main>TEXT_home<Shared /><script type="module" src="/_vf_modules/lib/widgets/chart.js" /></main>; }`;
const OTHER = (up: string) =>
  `import Other from "${up}components/Other.tsx";
export default function Page() { return <main>TEXT_page<Other /></main>; }`;
// Shows what a visitor writes, which here looks like the markup of a client component.
const ECHO =
  `export function getServerData({ url }) { return { props: { name: new URL(url).searchParams.get("name") } }; }
export default function Page({ name }) { return <p title={name}>{name}</p>; }`;
const VISITOR_TEXT = encodeURIComponent(
  `<i data-rsc-module="/_vf_modules/components/Other.tsx.js#default" data-rel="components/Other.tsx"></i>`,
);
// A computed import keeps a page out of the release.
const LEFT_OUT = (up: string) =>
  `"use client";
import Shared from "${up}components/Shared.tsx";
const pick = (name) => import("${up}lib/widgets/" + name + ".tsx");
export default function Page() { return <main onClick={() => pick("chart")}>TEXT_left<Shared /></main>; }`;

function makeFiles(mode: Mode): Record<string, string> {
  if (mode === "pages") {
    return {
      ...COMMON,
      ...MIDDLEWARE,
      "pages/layout.tsx":
        `import Frame from "../components/Frame.tsx";\nexport default ({ children }) => <section><Frame />{children}</section>;`,
      "pages/index.tsx": HOME("../"),
      "pages/other.tsx": OTHER("../"),
      "pages/echo.tsx": ECHO,
      "pages/notes.mdx": "# TEXT_notes",
      "pages/left.tsx": LEFT_OUT("../"),
    };
  }
  return {
    ...COMMON,
    ...MIDDLEWARE,
    "app/layout.tsx":
      `import Frame from "../components/Frame.tsx";\nexport default function Layout({ children }) { return <html><body><Frame />{children}</body></html>; }`,
    "app/page.tsx": HOME("../"),
    "app/other/page.tsx": OTHER("../../"),
    "app/echo/page.tsx": ECHO,
    "app/notes/page.mdx": "# TEXT_notes",
    "app/left/page.tsx": LEFT_OUT("../../"),
    "app/client/page.tsx":
      `"use client";\nimport Shared from "../../components/Shared.tsx";\nexport default function Page() { return <main onClick={() => 1}>TEXT_client<Shared /></main>; }`,
  };
}

interface Visit {
  request: SiteRequest;
  modules: Record<string, { contentHash: string }>;
  projectId: string;
}

async function withSite(
  mode: Mode,
  files: Record<string, string>,
  visit: (site: Visit) => Promise<void>,
  setting = "*",
): Promise<void> {
  const router = mode === "pages" ? "pages" : "app";
  const rsc = mode !== "app without RSC";
  const release = await buildRelease({ config: { router, experimental: { rsc } }, files });
  Deno.env.set(PAGE_FILE_LISTS_ENV, setting === "own" ? release.projectId : setting);
  try {
    await withStoredSite(
      {
        name: `file-lists-${crypto.randomUUID()}`,
        router,
        rsc,
        environment: "production",
        files,
        release,
        allHandlers: true,
      },
      async (request) =>
        await visit({ request, modules: release.manifest.modules, projectId: release.projectId }),
    );
  } finally {
    await release.dispose();
  }
}

function listOf(html: string): Lists | undefined {
  const data = /<script[^>]*id="(?:veryfront-hydration-data|__veryfront[^"]*)"[^>]*>([^<]*)</.exec(
    html,
  );
  return data ? JSON.parse(data[1]!).releaseAssetModules : undefined;
}

const HASHED = /^\/_vf\/assets\/[0-9a-f]{64}\.js$/;
const names = (lists: Lists | undefined) => lists && Object.keys(lists).toSorted();

describe("files that a published page lists", () => {
  beforeAll(registerBuildExtensions);
  afterEach(() => Deno.env.delete(PAGE_FILE_LISTS_ENV));

  for (const mode of MODES) {
    describe(mode, () => {
      it("lists the page's own files only", async () => {
        await withSite(mode, makeFiles(mode), async ({ request, modules }) => {
          for (const address of ["/", "/other", `/echo?name=${VISITOR_TEXT}`]) {
            const response = await request(address);
            const html = await response.text();
            assertEquals(response.status, 200, html);
            if (address.startsWith("/echo")) assertStringIncludes(html, "components/Other.tsx");
            // The page names other files neither by address nor by hash.
            for (const [path, { contentHash }] of Object.entries(modules)) {
              const isOwn = /Frame|layout/.test(path) ||
                (address === "/"
                  ? /Shared|Later|index|chart|inner|^app\/page/.test(path)
                  : address === "/other"
                  ? /[Oo]ther|value/.test(path)
                  : /echo/.test(path));
              if (!isOwn) {
                assert(!html.includes(contentHash), `${address} lists ${path}`);
              }
            }
            const lists = listOf(html);
            for (const url of Object.values(lists ?? {})) assertMatch(url, HASHED);
            if (lists && address === "/") {
              assert("components/Shared.tsx" in lists);
              assert("components/Frame.tsx" in lists, "a layout's client component");
            }
          }
        });
      });

      it("answers for the address of a listed file as for a missing file", async () => {
        await withSite(mode, makeFiles(mode), async ({ request, modules }) => {
          const missing = await request("/_vf_modules/components/Missing.js");
          const text = await missing.text();
          assertEquals(missing.status, 404);
          const paths = Object.keys(modules).filter((path) => !path.startsWith("lib/widgets/"));
          assert(paths.includes("components/Other.tsx"));
          for (const path of paths) {
            const name = path.replace(/\.\w+$/, "");
            for (
              const address of [
                `${name}.js`,
                name,
                path,
                `${path}.js`,
                `@/${name}.js`,
                `/${name}.js`,
                `x/../${name}.js`,
                `${name}.js?v=1`,
                `${name}.js?studio_embed=true`,
                `${name}.js?vf_source=exact`,
                `${name}.js?ssr=true`,
              ]
            ) {
              const response = await request(`/_vf_modules/${address}`);
              assertEquals([response.status, await response.text()], [404, text], address);
              assertEquals(
                response.headers.get("cache-control"),
                missing.headers.get("cache-control"),
              );
            }
            for (const rel of [path, path.replace(/^app\//, "/")]) {
              const response = await request(
                `/_veryfront/rsc/module?rel=${encodeURIComponent(rel)}`,
              );
              assertEquals(response.status, 404, rel);
              await response.body?.cancel();
            }
          }
          for (const page of ["other", "index", "client", "notes"]) {
            const response = await request(`/_veryfront/pages/${page}.js`);
            assertEquals(response.status, 404, page);
            await response.body?.cancel();
          }
        });
      });

      it("sends a file that project code names by address", async () => {
        await withSite(mode, makeFiles(mode), async ({ request, modules }) => {
          const address = "/_vf_modules/lib/widgets/chart.js?size=2";
          const response = await request(address);
          const code = await response.text();
          assertEquals(response.status, 200, code);
          assertEquals(response.headers.get("cache-control"), "no-store");
          // It keeps its own address, and imports the files that pages load by hash.
          assertStringIncludes(code, "import.meta.url");
          assertStringIncludes(code, `/_vf/assets/${modules["lib/inner.ts"]!.contentHash}.js`);
          assert(!code.includes("_vf_modules/lib/inner"), code);
          const head = await request(address, "HEAD");
          assertEquals([head.status, await head.text()], [200, ""]);
          assertEquals(head.headers.get("cache-control"), "no-store");
          assertEquals(head.headers.get("content-type"), response.headers.get("content-type"));
        });
      });

      it("gives Studio's view and a snippet the same files", async () => {
        await withSite(mode, makeFiles(mode), async ({ request, modules }) => {
          const view = await (await request("/?studio_embed=true")).text();
          assert(!view.includes(modules["components/Other.tsx"]!.contentHash));
          const html = await (await request("/@/components/Card.snippet.mdx")).text();
          const address = /\/_vf_modules\/_snippets\/\w+\.js[^"'\\]*/.exec(html)![0];
          const code = await (await request(address)).text();
          assertStringIncludes(
            code,
            `/_vf/assets/${modules["components/Shared.tsx"]!.contentHash}.js`,
          );
        });
      });

      it("opens a page that the release leaves out as before", async () => {
        const answers: unknown[] = [];
        for (const setting of ["", "*"]) {
          await withSite(mode, makeFiles(mode), async ({ request, modules }) => {
            assertEquals(Object.keys(modules).some((path) => /left/.test(path)), false);
            const page = await request("/left");
            const html = await page.text();
            assertStringIncludes(html, "TEXT_left");
            const path = mode === "pages" ? "pages/left" : "app/left/page";
            const found = [page.status];
            for (
              const address of [`/_vf_modules/${path}.js`, `/_veryfront/rsc/module?rel=${path}.tsx`]
            ) {
              const response = await request(address);
              found.push(response.status);
              await response.body?.cancel();
            }
            answers.push(found);
          }, setting);
        }
        assertEquals(answers[1], answers[0]);
      });

      it("keeps the full list and every address without the setting or root middleware", async () => {
        const { "middleware.ts": _, ...unprotected } = makeFiles(mode);
        for (
          const [files, setting] of [
            [makeFiles(mode), ""],
            [makeFiles(mode), "another-project"],
            [unprotected, "*"],
          ] as const
        ) {
          await withSite(mode, files, async ({ request }) => {
            const response = await request("/_vf_modules/components/Other.js");
            assertEquals(response.status, 200);
            await response.body?.cancel();
          }, setting);
        }
      });
    });
  }

  it("keeps pages with each kind of list apart in the render cache", () => {
    const own = { links: { server: new Map(), browser: new Map() } } as unknown as PageFileManifest;
    const prefix = (setting: string, manifest: PageFileManifest | null) => {
      Deno.env.set(PAGE_FILE_LISTS_ENV, setting);
      const variant = getPageFileListVariant("project-1", manifest);
      return buildRenderCachePrefix(
        "project-1",
        "production",
        "release-1",
        "production",
        1,
        false,
        variant,
      );
    };
    const today = prefix("", null);
    assertEquals(prefix("project-2", own), today);
    assertEquals(new Set([today, prefix("project-1", own), prefix(" project-1 ,x", null)]).size, 3);
  });

  it("applies to the projects that the setting names", async () => {
    await withSite("pages", makeFiles("pages"), async ({ request }) => {
      const response = await request("/_vf_modules/components/Other.js");
      assertEquals(response.status, 404);
      await response.body?.cancel();
    }, "own");
  });

  it("lists everything for a release with its own browser runtime", async () => {
    const files = {
      ...makeFiles("pages"),
      "dist/_veryfront/hydration-runtime.0123abcd.js": "export {};",
    };
    await withSite("pages", files, async ({ request }) => {
      const lists = names(listOf(await (await request("/")).text()));
      assert(lists?.includes("components/Other.tsx"), String(lists));
    });
  });

  it("lists a page's own files in its page data", async () => {
    await withSite("pages", makeFiles("pages"), async ({ request }) => {
      const response = await request("/_veryfront/page-data/other.json");
      const text = await response.text();
      assertEquals(response.status, 200, text);
      assertEquals(names(JSON.parse(text).releaseAssetModules), [
        "components/Frame.tsx",
        "components/Other.tsx",
        "lib/value.ts",
        "pages/layout.tsx",
        "pages/other.tsx",
      ]);
    });
  });

  it("leaves listed files out of the manifest of client components", async () => {
    const files = {
      ...makeFiles("app"),
      "app/Panel.tsx": component("TEXT_panel"),
      "app/panel/page.tsx":
        `import Panel from "../Panel.tsx";\nexport default function Page() { return <Panel />; }`,
    };
    for (const [setting, isNamed] of [["", true], ["*", false]] as const) {
      await withSite("app", files, async ({ request }) => {
        const response = await request("/_veryfront/rsc/manifest");
        const text = await response.text();
        assertEquals(response.status, 200, text);
        assertEquals(text.includes("Panel.tsx"), isNamed, text);
      }, setting);
    }
  });
});
