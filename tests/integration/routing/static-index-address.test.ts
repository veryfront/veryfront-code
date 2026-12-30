/** The address that root middleware gets for a static `index.html`, which opens at two. */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { type SiteRequest, type StoredSite, withStoredSite } from "./stored-site.test-helpers.ts";

const PAGES = {
  app: {
    "app/layout.tsx": "export default ({ children }) => <html><body>{children}</body></html>;",
    "app/page.tsx": "export default () => <p>home page</p>;",
    "app/team/page.tsx": "export default () => <p>team page</p>;",
    "app/any/[...name]/page.tsx": "export default () => <p>any page</p>;",
  },
  pages: {
    "pages/index.tsx": "export default () => <p>home page</p>;",
    "pages/team.tsx": "export default () => <p>team page</p>;",
    "pages/any/[...name].tsx": "export default () => <p>any page</p>;",
  },
};
const FILES = {
  "public/docs/index.html": "<p>docs file</p>",
  "public/docs/de/index.html": "<p>nested file</p>",
  "public/docs/index.en.html": "<p>other file</p>",
  "public/docs/index.copy.html": "<p>docs file</p>",
  "public/team/index.html": "<p>team file</p>",
  "public/v1.css/index.html": "<p>file with one address</p>",
};

type Answer = [status: number, content: string | null, asked: string];

/** Status, content, and the address that middleware got. */
async function open(request: SiteRequest, asked: string[], address: string): Promise<Answer> {
  asked.length = 0;
  const response = await request(address);
  const text = await response.text();
  return [response.status, /<p>([^<]*)<\/p>/.exec(text)?.[1] ?? null, asked.join(" ")];
}

async function withSite(
  site: Pick<StoredSite, "router" | "environment" | "normalizeUrl"> & {
    files?: Record<string, string>;
    middleware?: MiddlewareHandler;
  },
  run: (visit: (address: string) => Promise<Answer>, request: SiteRequest) => Promise<void>,
): Promise<void> {
  const asked: string[] = [];
  await withStoredSite({
    name: `static-index-${site.normalizeUrl}-${Object.keys(site.files ?? {}).length}`,
    allHandlers: true,
    ...site,
    files: { ...PAGES[site.router ?? "app"], ...FILES, ...site.files },
    middleware: (c, next) => {
      asked.push(new URL(c.request.url).pathname);
      return site.middleware ? site.middleware(c, next) : next();
    },
  }, (request) => run((address) => open(request, asked, address), request));
}

for (const router of ["app", "pages"] as const) {
  for (const environment of ["production", "preview"] as const) {
    describe(`static index.html with middleware (${router}, ${environment})`, () => {
      it("has one address with normalizeUrl", async () => {
        await withSite({ router, environment, normalizeUrl: true }, async (visit) => {
          for (const address of ["/docs", "/docs/", "/docs/index.html", "/docs/index.html?a=1"]) {
            assertEquals(await visit(address), [200, "docs file", "/docs"], address);
          }
          assertEquals(await visit("/docs/de/index.html"), [200, "nested file", "/docs/de"]);
          // The file also opens where a page has the same address.
          assertEquals(await visit("/team"), [200, "team file", "/team"]);
          assertEquals(await visit("/team/index.html"), [200, "team file", "/team"]);
        });
      });

      it("has the root address in the root folder with normalizeUrl", async () => {
        const files = { "public/index.html": "<p>root file</p>" };
        await withSite({ router, environment, normalizeUrl: true, files }, async (visit) => {
          assertEquals(await visit("/"), [200, "root file", "/"]);
          assertEquals(await visit("/index.html"), [200, "root file", "/"]);
        });
      });

      it("keeps the address of everything else with normalizeUrl", async () => {
        await withSite({ router, environment, normalizeUrl: true }, async (visit) => {
          assertEquals(await visit("/docs/index.en.html"), [
            200,
            "other file",
            "/docs/index.en.html",
          ]);
          const copy = "/docs/index.copy.html";
          assertEquals(await visit(copy), [200, "docs file", copy]);
          const oneAddress = "/v1.css/index.html";
          assertEquals(await visit(oneAddress), [200, "file with one address", oneAddress]);
          assertEquals((await visit("/any/index.html"))[2], "/any/index.html");
          assertEquals((await visit("/none/index.html"))[2], "/none/index.html");
        });
      });

      it("never opens for a visitor who is refused at its folder with normalizeUrl", async () => {
        const middleware: MiddlewareHandler = (c, next) =>
          new URL(c.request.url).pathname === "/docs" ? c.text("refused", { status: 403 }) : next();
        await withSite(
          { router, environment, normalizeUrl: true, middleware },
          async (_visit, request) => {
            const spellings = [
              "/docs//index.html",
              "//docs/index.html",
              "/docs/%69ndex.html",
              "/%64ocs/index.html",
              "/docs/INDEX.HTML",
              "/docs/index%2ehtml",
              "/docs/index.html/",
              "/docs/./index.html",
              "/docs/index.html",
            ];
            for (const address of spellings) {
              for (const method of ["GET", "HEAD"]) {
                const response = await request(address, method);
                assertEquals(response.status === 200, false, `${method} ${address}`);
                assertEquals((await response.text()).includes("docs file"), false, address);
              }
            }
          },
        );
      });

      it("keeps the requested address without normalizeUrl", async () => {
        await withSite({ router, environment }, async (visit) => {
          for (const address of ["/docs", "/docs/", "/docs/index.html"]) {
            assertEquals(await visit(address), [200, "docs file", address]);
          }
          assertEquals(await visit("/team/index.html"), [200, "team file", "/team/index.html"]);
        });
      });
    });
  }
}
