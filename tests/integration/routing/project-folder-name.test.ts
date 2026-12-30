import "../../_helpers/context.ts";
import { assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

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
  // Projects on a shared server are stored below `/app`.
  for (const project of ["app", "site"]) {
    for (const environment of ["production", "preview"] as const) {
      for (const isRouterSet of [true, false]) {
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

        for (const rsc of [true, false]) {
          it(`opens pages of the Pages Router without a document load, ${label}, RSC ${rsc}`, async () => {
            await withStoredSite(site("pages", rsc), async (request) => {
              // With RSC on, a page without "use client" still loads its document in `/app`.
              for (const name of rsc ? ["open"] : ["open", "plain"]) {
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
    }
  }

  // The page starts alone, inside what the server sent around it.
  const layout = (name: string) =>
    `export default function Layout({ children }) { return <div>${name}{children}</div>; }`;
  const wrappers: Record<string, { files: Record<string, string>; open?: string }> = {
    "a layout": { files: { "pages/layout.tsx": layout("Outer") } },
    "a layout for the browser": { files: { "pages/layout.tsx": CLIENT + layout("Outer") } },
    "an MDX layout": { files: { "pages/layout.mdx": "<div>Outer {props.children}</div>" } },
    "a layout that the page names": {
      files: { "layouts/Named.tsx": layout("Outer") },
      open: `${CLIENT}export const layout = "layouts/Named.tsx";\n${page("open")}`,
    },
    "an App component": { files: { "components/app.tsx": layout("Outer") } },
  };
  for (const environment of ["production", "preview"] as const) {
    for (const [kind, { files, open }] of Object.entries(wrappers)) {
      it(`keeps ${kind} around a page of the Pages Router, ${environment}`, async () => {
        await withStoredSite({
          name: "folder-name-wrapped",
          project: "app",
          source: `${kind}-${environment}`,
          router: "pages",
          environment,
          rsc: false,
          files: {
            "pages/index.tsx": page("home", CLIENT),
            "pages/guide/open.tsx": open ?? page("open", CLIENT),
            ...files,
          },
        }, async (request) => {
          const html = await (await request("/guide/open")).text();
          assertMatch(html, /id="veryfront-page-island"/);
          assertMatch(html, /Outer[^]*Page/);

          const data = await (await request("/_veryfront/page-data/guide/open.json")).json();
          assertEquals([data.isolatedClientPage, data.requiresFullDocumentNavigation], [
            true,
            true,
          ]);
        });
      });
    }
  }
});
