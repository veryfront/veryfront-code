import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const PAGE =
  `export const getServerData = ({ params }) => ({ props: { data: JSON.stringify(params) } });
export default function Page({ params, data }) {
  return <p>{data}|{JSON.stringify(params ?? {})}|</p>;
}`;
const LAYOUT =
  "export default function Layout({ children }) { return <html><body>{children}</body></html>; }";

/** Files of both routers for the same routes. */
const ROUTES: [route: string, address: string, params: Record<string, string | string[]>][] = [
  ["[id]", "/123", { id: "123" }],
  ["blog/[slug]", "/blog/hello", { slug: "hello" }],
  ["user/[id]/edit", "/user/7/edit", { id: "7" }],
  ["docs/[...path]", "/docs/a/b", { path: ["a", "b"] }],
  // Route folders may have the names of the routers.
  ["app/[id]", "/app/5", { id: "5" }],
  ["pages/[id]", "/pages/6", { id: "6" }],
];
const FILES = {
  pages: Object.fromEntries(ROUTES.map(([route]) => [`pages/${route}.tsx`, PAGE])),
  app: {
    "app/layout.tsx": LAYOUT,
    ...Object.fromEntries(ROUTES.map(([route]) => [`app/${route}/page.tsx`, PAGE])),
  },
};

describe("route parameters of a stored project", () => {
  // Projects on a shared server are stored below `/app`.
  for (const project of ["app", "pages", "site"]) {
    for (const router of ["pages", "app"] as const) {
      for (const environment of ["production", "preview"] as const) {
        it(`come from the address, folder /${project}, ${router} router, ${environment}`, async () => {
          await withStoredSite({
            name: "route-params",
            project,
            source: `${project}-${router}-${environment}`,
            router,
            environment,
            rsc: true,
            files: FILES[router],
          }, async (request) => {
            for (const [, address, params] of ROUTES) {
              const html = (await (await request(address)).text())
                .replaceAll("<!-- -->", "").replaceAll("&quot;", '"');
              const text = JSON.stringify(params);
              assertEquals(/<p[^>]*>(.*?)\|<\/p>/.exec(html)?.[1], `${text}|${text}`, address);

              const data = await (await request(`/_veryfront/page-data${address}.json`)).json();
              assertEquals([data.params, data.props], [params, { data: text }], address);
            }
          });
        });
      }
    }
  }
});
