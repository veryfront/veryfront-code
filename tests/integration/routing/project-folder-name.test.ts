import "../../_helpers/context.ts";
import { assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { trackMessageChannels } from "../../_helpers/in-process-project.ts";

const page = (name: string, directive = "") =>
  `${directive}export default function Page() { return <p>Page ${name}</p>; }`;
const CLIENT = '"use client";\n';
const LAYOUT =
  "export default function Layout({ children }) { return <html><body>{children}</body></html>; }";
const FILES = {
  pages: {
    "pages/index.tsx": page("home", CLIENT),
    "pages/open.tsx": page("open", CLIENT),
    "pages/plain.tsx": page("plain"),
  },
  app: {
    "app/layout.tsx": LAYOUT,
    "app/page.tsx": page("home", CLIENT),
    "app/open/page.tsx": page("open", CLIENT),
    "app/plain/page.tsx": page("plain"),
    // Folders of the App Router may have the names of the routers.
    "app/pages/open/page.tsx": page("nested", CLIENT),
    "app/app/page.tsx": page("twice", CLIENT),
  },
};

/** How a click opens a page: what its data says, and whether the code of its file is sent. */
async function readClick(request: SiteRequest, address: string, file: string) {
  const { pagePath, isolatedClientPage = false, requiresFullDocumentNavigation = false } =
    await (await request(`/_veryfront/page-data${address}.json`)).json();
  const code = await request(`/_veryfront/rsc/module?rel=${encodeURIComponent(file)}`);
  await code.body?.cancel();
  return { pagePath, isolatedClientPage, requiresFullDocumentNavigation, code: code.status };
}

describe("a project folder with the name of the app folder", () => {
  let closeMessageChannels: () => void;
  beforeAll(() => {
    closeMessageChannels = trackMessageChannels();
  });
  afterAll(async () => {
    try {
      await stopEsbuild();
    } finally {
      closeMessageChannels();
    }
  });
  // Projects on a shared server are stored below `/app`.
  const setups = ["app", "site"].flatMap((project) =>
    (["production", "preview"] as const).flatMap((environment) =>
      [true, false].map((isRouterSet) => ({ project, environment, isRouterSet }))
    )
  );
  for (const { project, environment, isRouterSet } of setups) {
    const site = (router: "app" | "pages", rsc: boolean) => ({
      name: "folder-name",
      project,
      source: `${project}-${router}-${environment}-${isRouterSet}-${rsc}`,
      router: isRouterSet ? router : undefined,
      environment,
      rsc,
      files: FILES[router],
    });
    const label = `/${project}, ${environment}, router ${isRouterSet ? "set" : "detected"}`;

    // With RSC on, a page without "use client" still loads its document in `/app`.
    for (const [rsc, names] of [[true, ["open"]], [false, ["open", "plain"]]] as const) {
      it(`opens pages of the Pages Router without a document load, ${label}, RSC ${rsc}`, async () => {
        await withStoredSite(site("pages", rsc), async (request) => {
          for (const name of names) {
            const file = `pages/${name}.tsx`;
            assertEquals(await readClick(request, `/${name}`, file), {
              pagePath: file,
              isolatedClientPage: false,
              requiresFullDocumentNavigation: false,
              code: 404,
            });
          }
        });
      });
    }

    it(`recognizes the pages of the App Router, ${label}`, async () => {
      await withStoredSite(site("app", true), async (request) => {
        for (
          const [address, file] of [
            ["/open", "app/open/page.tsx"],
            ["/pages/open", "app/pages/open/page.tsx"],
            ["/app", "app/app/page.tsx"],
          ] as const
        ) {
          assertEquals(await readClick(request, address, file), {
            pagePath: file,
            isolatedClientPage: true,
            requiresFullDocumentNavigation: true,
            code: 200,
          });
        }
        const { isolatedClientPage, requiresFullDocumentNavigation } = await readClick(
          request,
          "/plain",
          "app/plain/page.tsx",
        );
        assertEquals([isolatedClientPage, requiresFullDocumentNavigation], [false, true]);
      });
    });
  }

  for (const environment of ["production", "preview"] as const) {
    it(`opens an App Router page with only client layouts without a document load, ${environment}`, async () => {
      await withStoredSite({
        name: "folder-name-client-layouts",
        project: "app",
        source: `client-layouts-${environment}`,
        router: "app",
        environment,
        rsc: true,
        files: {
          "app/layout.tsx": CLIENT + LAYOUT,
          "app/open/layout.tsx": CLIENT +
            "export default function Layout({ children }) { return <section>{children}</section>; }",
          "app/open/page.tsx": page("open", CLIENT),
        },
      }, async (request) => {
        assertEquals(await readClick(request, "/open", "app/open/page.tsx"), {
          pagePath: "app/open/page.tsx",
          isolatedClientPage: true,
          requiresFullDocumentNavigation: false,
          code: 200,
        });
      });
    });
  }

  // What is around the page runs in the browser with it, unless the browser cannot load it.
  const layout = (name: string) =>
    `export default function Layout({ children }) { return <div>${name}{children}</div>; }`;
  // A file with this import stays on the server, and a published site's release leaves it out.
  const serverLayout = (name: string) => 'import "server-only";\n' + layout(name);
  type Wrapper = { files: Record<string, string>; open?: string; app?: string | false };
  const wrappers: Record<string, Wrapper> = {
    "a layout": { files: { "pages/layout.tsx": layout("Outer") } },
    "a layout for the browser": { files: { "pages/layout.tsx": CLIENT + layout("Outer") } },
    "an MDX layout": { files: { "pages/layout.mdx": "<div>Outer {props.children}</div>" } },
    "a layout that the page names": {
      files: { "layouts/Named.tsx": layout("Outer") },
      open: `${CLIENT}export const layout = "layouts/Named.tsx";\n${page("open")}`,
    },
    "an App component": { files: { "components/app.tsx": layout("Outer") } },
    "a configured App component": {
      app: "ui/Shell.tsx",
      files: { "ui/Shell.tsx": layout("Outer"), "components/app.tsx": serverLayout("Unused") },
    },
  };
  const unloadable: Record<string, Wrapper> = {
    "a layout that the browser cannot load": {
      files: { "pages/layout.tsx": serverLayout("Outer") },
    },
    "a configured App component that the browser cannot load": {
      app: "ui/Shell.tsx",
      files: { "ui/Shell.tsx": serverLayout("Outer") },
    },
    "an App component that the browser cannot load": {
      files: { "components/app.tsx": serverLayout("Outer") },
    },
  };
  /** The release of a published site lists the files of its pages, but not those of the server. */
  const release = (source: string, files: Record<string, string>) => {
    const projectId = "folder-name-wrapped";
    const modules = Object.fromEntries(
      Object.entries(files)
        .filter(([path, code]) => /\.(?:tsx?|mdx)$/.test(path) && !code.includes("server-only"))
        .map(([path]) => [path, {
          contentHash: "a".repeat(64),
          size: 1,
          contentType: "text/javascript" as const,
        }]),
    );
    return {
      projectId,
      releaseId: source,
      manifest: {
        schemaVersion: 2 as const,
        projectId,
        releaseId: source,
        releaseVersion: 1,
        manifestVersion: 1,
        builderVersion: "0.1.1298",
        sourceContentHash: "b".repeat(64),
        createdAt: "2026-12-30T00:00:00.000Z",
        assetBasePath: "/_vf/assets" as const,
        dependencyMode: "source" as const,
        modules,
        css: [],
        routes: {},
        dependencies: {},
      },
    };
  };
  const storedSite = (
    kind: string,
    environment: "production" | "preview",
    { files, open, app }: Wrapper,
    rsc = false,
  ) => {
    const source = `${kind}-${environment}-${rsc}`;
    const all = {
      "pages/index.tsx": page("home", CLIENT),
      "pages/guide/open.tsx": open ?? page("open", CLIENT),
      ...files,
    };
    return {
      name: "folder-name-wrapped",
      project: "app",
      source,
      router: "pages" as const,
      app,
      environment,
      rsc,
      files: all,
      ...(environment === "production" ? { release: release(source, all) } : {}),
    };
  };
  it("preserves a configured App omitted from an older release", async () => {
    const site = storedSite("older", "production", {
      app: "ui/Shell.tsx",
      files: { "ui/Shell.tsx": layout("Outer") },
    });
    const manifest = site.release!.manifest;
    manifest.builderVersion = "0.1.1253";
    delete manifest.modules["ui/Shell.tsx"];
    await withStoredSite(site, async (request) => {
      const html = await (await request("/guide/open")).text();
      assertMatch(html, /Outer[^]*id="veryfront-page-island"[^]*Page open/);
      const data = await (await request("/_veryfront/page-data/guide/open.json")).json();
      assertEquals(data.appPath, undefined);
      assertEquals(data.requiresFullDocumentNavigation, true);
    });
  });

  for (const environment of ["production", "preview"] as const) {
    for (const rsc of [false, true]) {
      for (const [kind, wrapper] of Object.entries(wrappers)) {
        it(`runs ${kind} in the browser with a page of the Pages Router, ${environment}, RSC ${rsc}`, async () => {
          await withStoredSite(storedSite(kind, environment, wrapper, rsc), async (request) => {
            const html = await (await request("/guide/open")).text();
            assertMatch(html, /Outer[^]*Page/);
            assertEquals(html.includes('id="veryfront-page-island"'), false);

            const data = await (await request("/_veryfront/page-data/guide/open.json")).json();
            assertEquals([
              data.isolatedClientPage ?? false,
              data.requiresFullDocumentNavigation ?? false,
            ], [false, false]);
            if (wrapper.app || wrapper.files["components/app.tsx"]) {
              assertEquals(data.appPath, wrapper.app ?? "components/app.tsx");
            } else {
              assertEquals(data.layouts.length > 0, true);
            }
          });
        });
      }

      it(`ignores the default App component when disabled, ${environment}, RSC ${rsc}`, async () => {
        const site = storedSite("disabled", environment, {
          app: false,
          files: { "components/app.tsx": serverLayout("Unused") },
        }, rsc);
        await withStoredSite(site, async (request) => {
          const html = await (await request("/guide/open")).text();
          assertMatch(html, /Page open/);
          assertEquals(html.includes('id="veryfront-page-island"'), false);
          const data = await (await request("/_veryfront/page-data/guide/open.json")).json();
          assertEquals(data.appPath, undefined);
        });
      });

      for (const [kind, wrapper] of Object.entries(unloadable)) {
        it(`keeps ${kind} as the server sent it, ${environment}, RSC ${rsc}`, async () => {
          await withStoredSite(storedSite(kind, environment, wrapper, rsc), async (request) => {
            const html = await (await request("/guide/open")).text();
            assertMatch(html, /id="veryfront-page-island"/);
            assertMatch(html, /Outer[^]*Page/);

            const data = await (await request("/_veryfront/page-data/guide/open.json")).json();
            assertEquals(data.appPath, undefined);
            assertEquals([data.isolatedClientPage, data.requiresFullDocumentNavigation], [
              true,
              true,
            ]);
          });
        });
      }
    }
  }
});
