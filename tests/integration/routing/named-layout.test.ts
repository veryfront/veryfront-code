import "../../_helpers/context.ts";
import { assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const layout = "export default ({ children }) => <section>Named layout{children}</section>;";
const files = {
  "layouts/Named.tsx": layout,
  "app/page.tsx": `export const layout = "Named";
    export default function Page() { return <p>Page content</p>; }`,
};

describe("Named layouts on stored sites", () => {
  for (const environment of ["production", "preview"] as const) {
    it(`renders one layout by name in ${environment}`, async () => {
      await withStoredSite(
        { name: "named-layout", router: "app", environment, files },
        async (request) => {
          const response = await request("/");
          assertEquals(response.status, 200);
          assertMatch(
            await response.text(),
            /<section\b[^>]*>Named layout<p\b[^>]*>Page content<\/p><\/section>/,
          );
        },
      );
    });

    it(`refuses two files with the same layout name in ${environment}`, async () => {
      await withStoredSite(
        {
          name: "ambiguous-layout",
          router: "app",
          environment,
          files: {
            ...files,
            "layouts/Named.jsx": layout,
            "app/explicit/page.tsx": `export const layout = "layouts/Named.tsx";
              export default function Page() { return <p>Page content</p>; }`,
          },
        },
        async (request) => {
          const response = await request("/");
          assertEquals(response.status, 500);
          assertEquals((await request("/explicit")).status, 200);
        },
      );
    });
  }
});
