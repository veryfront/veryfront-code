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
import {
  registerManifestFetcherForRelease,
  type ReleaseAssetManifestFetchResult,
} from "#veryfront/release-assets/manifest-cache.ts";
import {
  __registerLogRecordEmitter,
  __resetLogRecordEmitterForTests,
} from "#veryfront/utils/logger/logger.ts";
import { RESOURCE_NOT_FOUND } from "#veryfront/errors";
import { dirname, join } from "#veryfront/compat/path/index.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { getReleaseManifestForPage } from "#veryfront/modules/server/project-browser-modules.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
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
  releaseId: string;
  manifest: ReleaseAssetManifest;
}

/** Load a module and everything it imports, as a browser does. Returns what does not load. */
async function findBroken(request: SiteRequest, address: string): Promise<string[]> {
  const seen = new Set([address]);
  const broken: string[] = [];
  for (const url of seen) {
    if (url.startsWith("/_vf/assets/")) continue;
    const response = await request(url);
    const code = await response.text();
    if (response.status !== 200) broken.push(`${response.status} ${url}`);
    for (const [, specifier] of code.matchAll(/(?:from|import|import\()\s*["']([^"']+)["']/g)) {
      const found = new URL(specifier!, `http://localhost${url}`);
      if (found.host !== "localhost" || !found.pathname.startsWith("/_v")) continue;
      if (!found.pathname.startsWith("/_vf_modules/_")) seen.add(found.pathname + found.search);
    }
  }
  return broken;
}

/** Whether a page's file belongs in the list of the page at an address. */
function isOwnFile(path: string, address: string): boolean {
  if (/Frame|layout/.test(path)) return true;
  if (address === "/") return /Shared|Later|index|chart|inner|^app\/page/.test(path);
  return address === "/other" ? /[Oo]ther|value/.test(path) : /echo/.test(path);
}

async function withSite(
  mode: Mode,
  files: Record<string, string>,
  visit: (site: Visit) => Promise<void>,
  setting = "*",
  options: {
    standalone?: boolean;
    app?: string;
    outDir?: string;
    unreadable?: ReadonlySet<string>;
  } = {},
): Promise<void> {
  const router = mode === "pages" ? "pages" : "app";
  const rsc = mode !== "app without RSC";
  const directories = options.app ? { app: options.app } : undefined;
  const release = await buildRelease({
    config: { router, directories, experimental: { rsc } },
    files,
  });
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
        directories,
        standalone: options.standalone,
        outDir: options.outDir,
        unreadable: options.unreadable,
      },
      async (request) =>
        await visit({
          request,
          modules: release.manifest.modules,
          projectId: release.projectId,
          releaseId: release.releaseId,
          manifest: release.manifest,
        }),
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
              if (isOwnFile(path, address)) continue;
              assert(!html.includes(contentHash), `${address} lists ${path}`);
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
            const address = mode === "pages"
              ? "/_veryfront/pages/left.js"
              : "/_veryfront/rsc/module?rel=app/left/page.tsx";
            const response = await request(address);
            const code = await response.text();
            assertEquals(response.status, 200, code);
            assertStringIncludes(code, "TEXT_left");
            answers.push([
              page.status,
              await findBroken(request, address),
              // What its computed import can name.
              await findBroken(request, "/_vf_modules/lib/widgets/chart.js"),
            ]);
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

  it("sends every browser file when an import can name any of them", async () => {
    const files = {
      ...makeFiles("pages"),
      "components/Frame.tsx": component(
        "TEXT_frame",
        "export const open = (name: string) => import(name);",
      ),
    };
    await withSite("pages", files, async ({ request }) => {
      const response = await request("/_vf_modules/components/Other.js");
      assertEquals(response.status, 200);
      await response.body?.cancel();
    });
  });

  it("sends a page's code at each address when project code can name any file", async () => {
    const load = { "lib/inner.ts": `export const inner = (name: string) => import(name);` };
    const named = { "lib/widgets/chart.tsx": `import "/_vf_modules/app/client/page.js";` };
    const cases = [
      ["pages", load, "/_veryfront/pages/other.js", "components/Other"],
      ["app", load, "/_veryfront/rsc/module?rel=app/client/page.tsx", "TEXT_client"],
      // The code holds what it imports, so it needs no other address.
      ["app", named, "/_veryfront/rsc/module?rel=app/client/page.tsx", "TEXT_client"],
    ] as const;
    for (const [mode, changed, address, text] of cases) {
      const broken: string[][] = [];
      for (const setting of ["", "*"]) {
        await withSite(mode, { ...makeFiles(mode), ...changed }, async ({ request }) => {
          const response = await request(address);
          const code = await response.text();
          assertEquals(response.status, 200, code);
          assertStringIncludes(code, text);
          broken.push(await findBroken(request, address));
        }, setting);
      }
      assertEquals(broken[1], broken[0]);
    }
  });

  it("imports a JSON file by hash as the JavaScript that the release holds", async () => {
    const files = {
      ...makeFiles("pages"),
      "lib/table.json": `{ "text": "TEXT_table" }`,
      "lib/widgets/chart.tsx":
        `import table from "../table.json" with { type: "json" };\nexport const later = () => import("../table.json", { with: { type: "json" } });\nexport default () => <i>{table.text}</i>;`,
    };
    for (const setting of ["", "*"]) {
      await withSite("pages", files, async ({ request, modules }) => {
        const response = await request("/_vf_modules/lib/widgets/chart.js");
        const code = await response.text();
        assertEquals(response.status, 200, code);
        const hashed = `/_vf/assets/${modules["lib/table.json"]!.contentHash}.js`;
        const isHashed = setting === "*";
        assertEquals(code.split(hashed).length - 1, isHashed ? 2 : 0, code);
        assertEquals(/type:\s*["']json["']/.test(code), !isHashed, code);
      }, setting);
    }
  });

  it("sends a file that is named with an alias", async () => {
    const files = {
      ...makeFiles("pages"),
      "pages/echo.tsx":
        `export default () => <script type="module" src="/_vf_modules/@/components/Other.js" />;`,
    };
    await withSite("pages", files, async ({ request }) => {
      for (const alias of ["", "@/"]) {
        const address = `/_vf_modules/${alias}components/Other.js`;
        const response = await request(address);
        const code = await response.text();
        assertEquals(response.status, 200, code);
        assertStringIncludes(code, "TEXT_");
        assertEquals(await findBroken(request, address), []);
      }
    });
  });

  it("keeps a page's frontmatter out of answers for its code", async () => {
    const files = {
      ...makeFiles("pages"),
      "pages/notes.mdx": "---\ntitle: Notes\nnote: TEXT_frontmatter\n---\n\n# TEXT_notes",
      "lib/widgets/chart.tsx": `import "/_vf_modules/pages/notes.js";`,
    };
    await withSite("pages", files, async ({ request }) => {
      const code = await (await request("/_vf_modules/pages/notes.js")).text();
      assertStringIncludes(code, "TEXT_notes");
      assert(!code.includes("TEXT_frontmatter"), code);
      const response = await request("/_veryfront/pages/notes.js");
      assertEquals(response.status, 404);
      await response.body?.cancel();
    });
  });

  it("sends no listed file while the release's list can't be read", async () => {
    for (const mode of ["pages", "app"] as const) {
      await withSite(mode, makeFiles(mode), async ({ request, releaseId }) => {
        registerManifestFetcherForRelease(releaseId, () => Promise.reject(new Error("no answer")));
        const addresses = ["/_vf_modules/components/Other.js", "/_veryfront/pages/other.js"];
        if (mode === "app") {
          addresses.push(
            "/_veryfront/rsc/module?rel=app/client/page.tsx",
            "/_veryfront/rsc/manifest",
          );
        }
        for (const address of addresses) {
          const response = await request(address);
          await response.body?.cancel();
          // The App Router never sends the code of a server component.
          const isServerPage = mode === "app" && address.endsWith("pages/other.js");
          assertEquals(response.status, isServerPage ? 404 : 503, address);
          if (!isServerPage) {
            assertEquals(response.headers.get("cache-control"), "no-store", address);
          }
        }
        assertEquals((await request("/other")).status, 200);
      });
    }
  });

  it("opens client pages as before when the release has no list", async () => {
    const missing = RESOURCE_NOT_FOUND.create({ detail: "missing", status: 404 });
    const fetchers: Array<() => Promise<ReleaseAssetManifestFetchResult | null>> = [
      () => Promise.resolve(null),
      () => Promise.resolve({ state: "building", manifest_version: 1, manifest: null }),
      () => Promise.reject(missing),
    ];
    for (const fetcher of fetchers) {
      await withSite("app", makeFiles("app"), async ({ request, releaseId }) => {
        registerManifestFetcherForRelease(releaseId, fetcher);
        for (
          const address of [
            "/client",
            "/_veryfront/rsc/module?rel=app/client/page.tsx",
            "/_veryfront/rsc/manifest",
          ]
        ) {
          const response = await request(address);
          assertEquals(response.status, 200, address);
          await response.body?.cancel();
        }
      });
    }
  });

  it("keeps other addresses closed while a file can't be read", async () => {
    const unreadable = new Set(["components/Other.tsx"]);
    const other = "/_vf_modules/components/Frame.js";
    const now = Date.now;
    const reported: unknown[] = [];
    __registerLogRecordEmitter((entry) => {
      if (entry.message === "Page file list is not whole") reported.push(entry.context);
    });
    try {
      await withSite("pages", makeFiles("pages"), async (healthy) => {
        await withSite(
          "pages",
          makeFiles("pages"),
          async ({ request, modules, projectId, releaseId }) => {
            const first = await request(other);
            assertEquals([first.status, first.headers.get("cache-control")], [503, "no-store"]);
            await first.body?.cancel();
            const html = await (await request("/")).text();
            assertStringIncludes(html, "TEXT_home");
            assert(names(listOf(html))?.includes("components/Shared.tsx"));
            assert(!html.includes(modules["components/Other.tsx"]!.contentHash));
            // Another release does not notice.
            assertEquals((await healthy.request(other)).status, 404);
            assertEquals((await healthy.request("/other")).status, 200);

            unreadable.clear();
            Date.now = () => now() + 3_000;
            assertEquals((await request(other)).status, 404);
            assertEquals(names(listOf(await (await request("/other")).text())), [
              "components/Frame.tsx",
              "components/Other.tsx",
              "lib/value.ts",
              "pages/layout.tsx",
              "pages/other.tsx",
            ]);
            // Once for the release, without the file.
            assertEquals(reported, [
              {
                projectId,
                releaseId,
                reason: "read",
                addresses: "closed",
              },
            ]);
          },
          "*",
          { unreadable },
        );
      });
    } finally {
      Date.now = now;
      __resetLogRecordEmitterForTests();
    }
  });

  it("keeps addresses closed when a file never compiles", async () => {
    const files = {
      ...makeFiles("pages"),
      "components/Bad.tsx": "export default function Bad( {",
      "pages/bad.tsx": OTHER("../").replace("Other.tsx", "Bad.tsx"),
    };
    await withSite("pages", files, async ({ request, modules }) => {
      for (const name of ["Frame", "Other", "Bad"]) {
        const response = await request(`/_vf_modules/components/${name}.js`);
        assertEquals(response.status, 404, name);
        await response.body?.cancel();
      }
      const html = await (await request("/")).text();
      assert(names(listOf(html))?.includes("components/Shared.tsx"));
      assert(!html.includes(modules["components/Other.tsx"]!.contentHash));
    });
  });

  it("lists files again as soon as their addresses close", async () => {
    await withSite("pages", makeFiles("pages"), async ({ request, releaseId, manifest }) => {
      let isReady = false;
      registerManifestFetcherForRelease(
        releaseId,
        () => Promise.resolve(isReady ? { state: "ready", manifest_version: 1, manifest } : null),
      );
      assertEquals(listOf(await (await request("/other")).text()), undefined);
      isReady = true;
      const now = Date.now;
      Date.now = () => now() + 6_000;
      try {
        const lists = listOf(await (await request("/")).text());
        assert(names(lists)?.includes("pages/index.tsx"), String(names(lists)));
        assertEquals((await request("/_vf_modules/pages/index.js")).status, 404);
      } finally {
        Date.now = now;
      }
    });
  });

  it("closes the same addresses on a standalone server", async () => {
    // A hosted release finds the first of these for `lib/inner.js`, a standalone server the other.
    const files = {
      ...makeFiles("pages"),
      "inner.ts": `export const inner = "TEXT_top";`,
      "lib/inner/index.ts": `export const inner = "TEXT_folder";`,
      "pages/both.tsx":
        `import { inner } from "../inner.ts"; import { inner as folder } from "../lib/inner/index.ts"; export default () => <b>{inner}{folder}</b>;`,
    };
    Reflect.deleteProperty(files, "lib/inner.ts");
    await withSite(
      "pages",
      files,
      async ({ request, modules }) => {
        for (const [name, status] of [["components/Other", 404], ["lib/widgets/chart", 200]]) {
          const response = await request(`/_vf_modules/${name}.js`);
          assertEquals(response.status, status, String(name));
          await response.body?.cancel();
        }
        const chart = await (await request("/_vf_modules/lib/widgets/chart.js")).text();
        assertStringIncludes(chart, modules["lib/inner/index.ts"]!.contentHash);
        // The release has no asset for this page, and the page imports files that it has.
        const code = await (await request("/_vf_modules/pages/left.js")).text();
        assertStringIncludes(code, "TEXT_left");
        assertStringIncludes(code, modules["components/Shared.tsx"]!.contentHash);
      },
      "*",
      { standalone: true },
    );
  });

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
    for (const outDir of [undefined, "dist/", "./dist/."]) {
      await withSite(
        "pages",
        files,
        async ({ request }) => {
          const lists = names(listOf(await (await request("/")).text()));
          assert(lists?.includes("components/Other.tsx"), String(lists));
        },
        "*",
        { outDir },
      );
    }
  });

  it("finds a release's own browser runtime on disk, also in a hidden folder", async () => {
    Deno.env.set(PAGE_FILE_LISTS_ENV, "*");
    const files = makeFiles("pages");
    const release = await buildRelease({ config: { router: "pages" }, files });
    try {
      for (const hasRuntime of [true, false]) {
        await withTempDir(async (projectDir) => {
          const all = hasRuntime
            ? { ...files, ".output/_veryfront/hydration-runtime.0123abcd.js": "export {};" }
            : files;
          for (const [path, content] of Object.entries(all)) {
            await Deno.mkdir(dirname(join(projectDir, path)), { recursive: true });
            await Deno.writeTextFile(join(projectDir, path), content);
          }
          const releaseId = `on-disk-${hasRuntime}`;
          const manifest = { ...release.manifest, releaseId };
          const remove = registerManifestFetcherForRelease(
            releaseId,
            () => Promise.resolve({ state: "ready", manifest_version: 1, manifest }),
          );
          try {
            const page = await getReleaseManifestForPage(releaseId, {
              adapter: denoAdapter,
              projectDir,
              projectId: release.projectId,
              config: { router: "pages", build: { outDir: ".output" } },
            });
            assert(page && Object.keys(page.modules).length > 0);
            assertEquals(page.links === undefined, hasRuntime);
          } finally {
            remove?.();
          }
        });
      }
    } finally {
      await release.dispose();
    }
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

  it("stores page data without a list only for a project that needs none", async () => {
    const { "middleware.ts": _, ...unprotected } = makeFiles("pages");
    const cases = [
      [unprotected, "", true],
      [unprotected, "*", true],
      [makeFiles("pages"), "", true],
      [makeFiles("pages"), "*", false],
    ] as const;
    for (const [files, setting, isStored] of cases) {
      await withSite("pages", files, async ({ request, releaseId }) => {
        registerManifestFetcherForRelease(releaseId, () => Promise.resolve(null));
        const response = await request("/_veryfront/page-data/other.json");
        const text = await response.text();
        assertEquals(response.status, 200, text);
        assertEquals(JSON.parse(text).releaseAssetModules, undefined);
        const caching = response.headers.get("cache-control") ?? "";
        assertEquals(caching.includes("public"), isStored, `${setting} ${caching}`);
      }, setting);
    }
  });

  it("leaves listed files out of the manifest of client components", async () => {
    const files = {
      ...makeFiles("app"),
      "app/Panel.tsx": component("TEXT_panel"),
      "app/panel/page.tsx":
        `import Panel from "../Panel.tsx";\nexport default function Page() { return <Panel />; }`,
    };
    for (
      const [setting, app, isNamed] of [
        ["", "app", true],
        ["*", "app", false],
        ["*", "app/.", false],
      ] as const
    ) {
      await withSite(
        "app",
        files,
        async ({ request }) => {
          const response = await request("/_veryfront/rsc/manifest");
          const text = await response.text();
          assertEquals(response.status, 200, text);
          assertEquals(text.includes("Panel.tsx"), isNamed, text);
        },
        setting,
        { app },
      );
    }
  });
});
