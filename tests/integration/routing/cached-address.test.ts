import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

const LAYOUT = {
  "app/layout.tsx":
    "export default function Layout({ children }) { return <html><body>{children}</body></html>; }",
};
const load = (name: string, revalidate = "") =>
  `export async function ${name}({ url }) {
  return { props: { from: url.searchParams.get("utm_source") ?? "nobody" }${revalidate} };
}`;
const PAGE = "export default function Page({ from }) { return <p>From {from}</p>; }";
const STATIC = `${load("getStaticData", ", revalidate: 60")}\n${PAGE}`;
const SERVER = `${load("getServerData")}\n${PAGE}`;
const ROUTER_QUERY = `import { useRouter } from "veryfront/router";
export default function Page() { return <p>From {String(useRouter().query.utm_source ?? "nobody")}</p>; }`;

const text = async (request: SiteRequest, address: string) => {
  const response = await request(address);
  assertEquals(response.status, 200, address);
  return (await response.text()).replaceAll("<!-- -->", "");
};

describe("a cached page is a page of its own address", () => {
  for (const environment of ["production", "preview"] as const) {
    for (
      const [name, router, files] of [
        ["app-static", "app", { ...LAYOUT, "app/list/page.tsx": STATIC }],
        ["pages-static", "pages", { "pages/list.tsx": STATIC }],
        ["pages-query", "pages", { "pages/list.tsx": ROUTER_QUERY }],
      ] as const
    ) {
      it(`leaves out params the key leaves out: ${name}, ${environment}`, async () => {
        await withStoredSite({ name, router, environment, files }, async (request) => {
          for (const address of ["/list", "/_veryfront/page-data/list.json"]) {
            await text(request, `${address}?utm_source=marked`);
            for (let visit = 0; visit < 2; visit++) {
              assertEquals((await text(request, address)).includes("marked"), false, address);
            }
          }
        });
      });
    }

    it(`gives every param to a page with server data: ${environment}`, async () => {
      const files = { ...LAYOUT, "app/list/page.tsx": SERVER };
      const site = { name: "server", router: "app", environment, files } as const;
      await withStoredSite(site, async (request) => {
        for (const from of ["one", "two"]) {
          assertStringIncludes(await text(request, `/list?utm_source=${from}`), `From ${from}`);
          assertStringIncludes(
            await text(request, `/_veryfront/page-data/list.json?utm_source=${from}`),
            `"from":"${from}"`,
          );
        }
        assertStringIncludes(await text(request, "/list"), "From nobody");
      });
    });
  }
});
