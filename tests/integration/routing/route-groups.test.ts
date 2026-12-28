import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const files = {
  "app/layout.tsx": "export default ({ children }) => <html><body>{children}</body></html>;",
  "app/(team)/layout.tsx":
    "export default ({ children }) => <section>Team layout{children}</section>;",
  "app/(home)/page.tsx": "export default () => <p>Home page</p>;",
  "app/(team)/index/page.tsx": "export default () => <p>Index page</p>;",
  "app/(team)/plan/page.tsx": "export default () => <p>Team plan</p>;",
  "app/(team)/[id]/page.tsx": "export default ({ params }) => <p>{'Member ' + params.id}</p>;",
  "app/(team)/plan/(details)/notes/page.tsx": "export default () => <p>Plan notes</p>;",
};

describe("App Router route groups", () => {
  it("resolves the RSC home and index pages before falling back to an alias", async () => {
    for (
      const [home, index] of [
        ["app/page.tsx", "app/(team)/index/page.tsx"],
        ["app/(home)/page.tsx", "app/index/page.tsx"],
      ] as const
    ) {
      const mixed = {
        "app/layout.tsx": files["app/layout.tsx"],
        [home]: files["app/(home)/page.tsx"],
        [index]: files["app/(team)/index/page.tsx"],
      };
      await withStoredSite(
        { name: "mixed", router: "app", environment: "production", files: mixed },
        async (request) => {
          assertStringIncludes(
            await (await request("/_veryfront/rsc/render/")).text(),
            "Home page",
          );
          assertStringIncludes(
            await (await request("/_veryfront/rsc/render/index")).text(),
            "Index page",
          );
        },
      );
    }
  });

  for (const environment of ["production", "preview"] as const) {
    const site = { name: "route-groups", router: "app", environment, files } as const;
    it(`serves data by public address in ${environment}`, async () => {
      await withStoredSite(site, async (request) => {
        const response = await request("/_veryfront/page-data/7.json");
        assertEquals(response.status, 200);
        const data = await response.json();
        assertEquals(data.slug, "7");
        assertEquals(data.params.id, "7");
        assertEquals(data.pagePath, "app/(team)/[id]/page.tsx");
        const rendered = await request("/_veryfront/data/plan.json");
        assertEquals(rendered.status, 200);
        assertStringIncludes(await rendered.text(), "Team plan");
        assertEquals((await request("/_veryfront/page-data/(team)/plan.json")).status, 404);
      });
    });

    it(`renders and streams grouped RSC pages in ${environment}`, async () => {
      await withStoredSite(site, async (request) => {
        for (
          const [address, content] of [
            ["render/", "Home page"],
            ["render/index", "Index page"],
            ["stream/index", "Index page"],
            ["render/plan", "Team plan"],
            ["render/7", "Member 7"],
            ["stream/plan/notes", "Plan notes"],
          ] as const
        ) {
          const response = await request(`/_veryfront/rsc/${address}`);
          assertEquals(response.status, 200, address);
          assertStringIncludes(await response.text(), content, address);
        }
        assertEquals((await request("/_veryfront/rsc/render/(team)/plan")).status, 404);
        assertEquals((await request("/_veryfront/rsc/stream/(team)/plan")).status, 404);
      });
    });

    it(`opens grouped pages with their layouts in ${environment}`, async () => {
      await withStoredSite(site, async (request) => {
        for (
          const [address, content] of [
            ["/plan", "Team plan"],
            ["/7", "Member 7"],
            ["/plan/notes", "Plan notes"],
          ] as const
        ) {
          const response = await request(address);
          const body = await response.text();
          assertEquals(response.status, 200, address);
          assertStringIncludes(body, content, address);
          assertStringIncludes(body, "Team layout", address);
        }
        assertEquals((await request("/(team)/plan")).status, 404);
      });
    });
  }
});
