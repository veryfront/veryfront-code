import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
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
              for (const name of ["open", "plain"]) {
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
});
