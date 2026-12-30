import "../../_helpers/context.ts";
import { assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const polite = '<p aria-live="polite">hi</p>';
const assertive = '<p aria-live="assertive">hi</p>';
const page = (jsx: string) => `export default function Page() { return ${jsx}; }`;

// Preview adds source annotations to the opening tag.
const liveMessage = /<p [^>]*aria-live="assertive"[^>]*>hi<\/p>/;
const cases = [
  ["polite", page(polite), /<p [^>]*aria-live="polite"[^>]*>hi<\/p>/],
  ["assertive", page(assertive), liveMessage],
  ["console", `console.assert(true); ${page("<p>hi</p>")}`, /<p[^>]*>hi<\/p>/],
  [
    "self-closing",
    `function Loading() { return null; }
     export default function Page({ ready = true }) { return ready ? ${assertive} : <Loading />; }`,
    liveMessage,
  ],
  [
    "component",
    `import Notice from "../components/Notice.tsx"; ${page("<Notice />")}`,
    liveMessage,
  ],
  [
    "json",
    `import data from "../data.json" assert { type: "json" }; ${page("<p>{data.message}</p>")}`,
    /<p[^>]*>from JSON<\/p>/,
  ],
] as const;

describe("TSX pages containing assert", () => {
  for (const router of ["pages", "app"] as const) {
    for (const [name, source, expected] of cases) {
      it(`renders the ${name} case in the ${router} router`, async () => {
        const files: Record<string, string> = {
          [router === "app" ? "app/page.tsx" : "pages/index.tsx"]: source,
          "components/Notice.tsx": page(assertive),
          "data.json": '{"message":"from JSON"}',
        };
        if (router === "app") {
          files["app/layout.tsx"] =
            "export default function Layout({ children }) { return <html><body>{children}</body></html>; }";
        }
        await withStoredSite(
          { name: `tsx-${name}`, router, environment: "preview", files },
          async (request) => {
            const response = await request("/");
            const html = await response.text();
            assertEquals(response.status, 200);
            assertMatch(html, expected);
          },
        );
      });
    }
  }
});
