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
  ["guide/[[...path]]", "/guide", { path: [] }],
  ["guide/[[...path]]", "/guide/a/b", { path: ["a", "b"] }],
  ["blog/page/[number]", "/blog/page/2", { number: "2" }],
  ["shop/[id]/index", "/shop/9", { id: "9" }],
  // Values stay as they are in the address.
  ["tag/[name]", "/tag/caf%C3%A9%20au%20lait", { name: "caf%C3%A9%20au%20lait" }],
  // Route folders may have the names of the routers.
  ["app/[id]", "/app/5", { id: "5" }],
  ["pages/[id]", "/pages/6", { id: "6" }],
];
const FILES = {
  pages: Object.fromEntries(ROUTES.map(([route]) => [`pages/${route}.tsx`, PAGE])),
  app: {
    "app/layout.tsx": LAYOUT,
    ...Object.fromEntries(
      ROUTES.map(([route]) => [`app/${route.replace(/\/index$/, "")}/page.tsx`, PAGE]),
    ),
  },
};

describe("route parameters of a stored project", () => {
  it("belong to the address in stored answers too", async () => {
    const source = `let calls = 0;
export const getStaticData = ({ params }) => ({ props: { data: JSON.stringify(params), calls: ++calls } });
export default function Page({ params, data }) {
  return <p>{data}|{JSON.stringify(params ?? {})}|</p>;
}`;
    await withStoredSite({
      name: "route-params-stored",
      project: "app",
      source: "stored-answers",
      router: "pages",
      environment: "production",
      rsc: true,
      files: { "pages/user/[id]/edit.tsx": source, "pages/[id].tsx": source },
    }, async (request) => {
      const addresses = ["/1", "/2", "/user/1/edit", "/user/2/edit"];
      const read = async (address: string) => {
        const id = /\d/.exec(address)?.[0];
        const html = (await (await request(address)).text())
          .replaceAll("<!-- -->", "").replaceAll("&quot;", '"');
        assertEquals(
          /<p[^>]*>(.*?)\|<\/p>/.exec(html)?.[1],
          `{"id":"${id}"}|{"id":"${id}"}`,
          address,
        );
        const data = await (await request(`/_veryfront/page-data${address}.json`)).json();
        assertEquals([data.params, data.props.data], [{ id }, `{"id":"${id}"}`], address);
      };
      // At once, then again from what is stored.
      await Promise.all(addresses.map(read));
      await Promise.all(addresses.map(read));
    });
  });

  it("follow the router setting for a pages folder inside the app folder", async () => {
    await withStoredSite({
      name: "route-params-nested",
      router: "pages",
      environment: "production",
      directories: { app: "src", pages: "src/pages" },
      files: { "src/pages/[id]/page.tsx": PAGE, "src/pages/page/[id].tsx": PAGE },
    }, async (request) => {
      for (const address of ["/7/page", "/page/7"]) {
        const html = (await (await request(address)).text())
          .replaceAll("<!-- -->", "").replaceAll("&quot;", '"');
        assertEquals(/<p[^>]*>(.*?)\|<\/p>/.exec(html)?.[1], '{"id":"7"}|{"id":"7"}', address);
      }
    });
  });

  for (const environment of ["production", "preview"] as const) {
    for (const router of ["app", "pages"] as const) {
      const root = `src/${router}`;
      const file = router === "app" ? "[id]/page.tsx" : "[id].tsx";
      const roots = [root, `./${root}`, `${root}/`];
      if (router === "pages") roots.push(".");
      for (const [index, directory] of roots.entries()) {
        it(`read id below ${directory} in ${router}, ${environment}`, async () => {
          await withStoredSite({
            name: `route-params-root-${index}`,
            router,
            environment,
            directories: { [router]: directory },
            files: { [directory === "." ? file : `${root}/${file}`]: PAGE },
          }, async (request) => {
            const html = (await (await request("/7")).text())
              .replaceAll("<!-- -->", "").replaceAll("&quot;", '"');
            assertEquals(/<p[^>]*>(.*?)\|<\/p>/.exec(html)?.[1], '{"id":"7"}|{"id":"7"}');
            const data = await (await request("/_veryfront/page-data/7.json")).json();
            assertEquals([data.params, data.props.data], [{ id: "7" }, '{"id":"7"}']);
          });
        });
      }
    }
  }

  for (const address of ["/7/page", "/pages/7"]) {
    it(`match the resolved route for overlapping folders at ${address}`, async () => {
      await withStoredSite({
        name: "route-params-auto",
        environment: "preview",
        directories: { app: "src", pages: "src/pages" },
        files: {
          "src/layout.tsx": LAYOUT.replace("<body>", '<body data-root="app">'),
          "src/pages/[id]/page.tsx": PAGE,
        },
      }, async (request) => {
        const response = await request(address);
        assertEquals(response.status, 200);
        const html = (await response.text()).replaceAll("<!-- -->", "").replaceAll("&quot;", '"');
        assertEquals(html.includes('data-root="app"'), address === "/pages/7");
        const data = await (await request(`/_veryfront/page-data${address}.json`)).json();
        assertEquals([data.params, data.props.data], [{ id: "7" }, '{"id":"7"}']);
        assertEquals(/<p[^>]*>(.*?)\|<\/p>/.exec(html)?.[1], '{"id":"7"}|{"id":"7"}');
      });
    });
  }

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
