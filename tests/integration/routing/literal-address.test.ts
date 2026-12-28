import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const page = (name: string) => `export default function Page() { return <p>Page ${name}</p>; }`;
const FILES: Record<"app" | "pages", Record<string, string>> = {
  app: {
    "app/layout.tsx":
      "export default function Layout({ children }) { return <html><body>{children}</body></html>; }",
    "app/guide/page.tsx": page("guide"),
    "app/a*b/page.tsx": page("literal"),
    "app/notes.old.tsx": page("dotted"),
    "app/items/[id]/page.tsx": page("item"),
    "app/api/guide/route.ts": "export const GET = () => new Response('Page guide');",
  },
  pages: {
    "pages/guide.tsx": page("guide"),
    "pages/a*b.tsx": page("literal"),
    "pages/notes.old.tsx": page("dotted"),
    "pages/items/[id].tsx": page("item"),
    "pages/api/guide.ts": "export default () => new Response('Page guide');",
  },
};

describe("addresses are literal text", () => {
  for (const router of ["app", "pages"] as const) {
    for (const environment of ["production", "preview"] as const) {
      it(`opens only the named page (${router}, ${environment})`, async () => {
        const site = { name: "literal", router, environment, files: FILES[router] };
        await withStoredSite(site, async (request) => {
          const get = async (address: string) => {
            const response = await request(address);
            const body = await response.text();
            const shown = /Page (guide|literal|dotted|item)/.exec(body) ??
              /(?:app|pages)\/(?:guide|notes)/.exec(body);
            return `${response.status} ${shown?.[0] ?? "none"}`;
          };
          for (
            const name of [
              "*uide",
              "gui*e",
              "gui*",
              "%2Auide",
              "gui?e",
              "gui%3Fe",
              "gui[d]e",
              "notes",
              "notes.js",
            ]
          ) {
            for (
              const address of [
                `/${name}`,
                `/api/${name}`,
                `/_veryfront/data/${name}.json`,
                `/_veryfront/page-data/${name}.json`,
                `/_veryfront/pages/${name}.js`,
              ]
            ) {
              assertEquals(await get(address), "404 none", address);
            }
          }
          assertEquals(await get("/guide"), "200 Page guide");
          assertEquals(await get("/api/guide"), "200 Page guide");
          assertEquals(await get("/a*b"), "200 Page literal");
          assertEquals(await get("/notes.old"), "200 Page dotted");
          assertEquals(await get("/items/x*y"), "200 Page item");
        });
      });
    }
  }
});
