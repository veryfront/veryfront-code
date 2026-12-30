import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { withStoredSite } from "../routing/stored-site.test-helpers.ts";

const TOP = `const top = String(process.env.GREETING);`;
const HELPERS = {
  "lib/deep.ts": `export const deep = String(process.env.GREETING);`,
  "lib/helper.ts": `import { deep } from "./deep.ts"; export const helper = deep;`,
};
const page = (helper: string) =>
  `import { helper } from "${helper}"; ${TOP}
export default function Page() { return <pre env-page={top} env-helper={helper}>page</pre>; }`;
const mdx = (helper: string) =>
  `import { helper } from "${helper}"\n\n<pre env-mdx={helper} env-now={process.env.GREETING}>x</pre>\n`;

const SITES = {
  pages: {
    ...HELPERS,
    "pages/tsx.tsx": page("../lib/helper.ts"),
    "pages/content.mdx": mdx("../lib/helper.ts"),
    "pages/data.tsx": `${TOP}
export function getServerData() { return { props: { value: top } }; }
export default function Page({ value }) { return <pre env-value={value}>data</pre>; }`,
  },
  app: {
    ...HELPERS,
    "app/layout.tsx": `${TOP}
export default function Root({ children }) {
  return <html lang="en"><body env-layout={top}><main>{children}</main></body></html>;
}`,
    "app/tsx/page.tsx": page("../../lib/helper.ts"),
    "app/client/page.tsx": `"use client";\n${page("../../lib/helper.ts")}`,
    "app/content/page.mdx": mdx("../../lib/helper.ts"),
  },
} as const;
const PATHS = {
  pages: ["/tsx", "/content", "/data"],
  app: ["/tsx", "/client", "/content"],
} as const;

/** The values that a page's elements show. */
function shown(html: string): string[] {
  const found = html.matchAll(
    /env-(?:page|helper|mdx|now|value|layout)="([^"]*)"/g,
  );
  return [...new Set([...found].map(([, value]) => value!))];
}

describe("page modules follow the project environment", () => {
  for (const router of ["pages", "app"] as const) {
    for (const environment of ["production", "preview"] as const) {
      it(`shows each environment its own values in the ${router} router, ${environment}`, async () => {
        await withStoredSite({
          name: "module-env",
          router,
          environment,
          files: SITES[router],
        }, async (request) => {
          let visit = 0;
          const open = async (path: string, greeting: string) => {
            const response = await runWithProjectEnv(
              { GREETING: greeting },
              () => request(`${path}?visit=${++visit}`),
            );
            const html = await response.text();
            assertEquals(response.status, 200, html.slice(0, 500));
            return shown(html);
          };
          for (const path of PATHS[router]) {
            for (const greeting of ["first", "second", "first", "changed"]) {
              assertEquals(await open(path, greeting), [greeting], `${path} ${greeting}`);
            }
            assertEquals(
              await Promise.all(["third", "second", "fourth"].map((value) => open(path, value))),
              [["third"], ["second"], ["fourth"]],
              path,
            );
          }
        });
      });
    }
  }
});
