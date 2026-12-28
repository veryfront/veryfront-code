import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const page = (name: string) => `export default function Page() { return <p>Page ${name}</p>; }`;
const LAYOUT = {
  "app/layout.tsx":
    "export default function Layout({ children }) { return <html><body>{children}</body></html>; }",
};
const FILES: Record<"app" | "pages", Record<string, string>> = {
  app: {
    ...LAYOUT,
    "app/page.tsx": page("home"),
    "app/guide/page.tsx": page("guide"),
    "app/guide/layout.tsx": "export default ({ children }) => <section>{children}</section>;",
    "app/(team)/plan/page.tsx": page("plan"),
    "app/(team)/[id]/page.tsx": page("member"),
    "app/@side/page.tsx": page("side"),
    "app/_parts/page.tsx": page("parts"),
    "app/items/[id]/page.tsx": page("item"),
    "app/text/page.mdx": "# Page text",
    "app/error/index.tsx": page("failure"),
    "app/start/index.tsx": page("start"),
  },
  pages: {
    "pages/index.tsx": page("home"),
    "pages/guide.tsx": page("guide"),
    "pages/docs/index.tsx": page("docs"),
    "pages/_parts.tsx": page("parts"),
    "pages/items/[id].tsx": page("item"),
    "pages/text.mdx": "# Page text",
  },
};
const OTHER_FILES = {
  "components/card.snippet.mdx": "# Page snippet",
  ".veryfront/chat.mdx": "# Page chat",
  ".veryfront/help/index.mdx": "# Page help",
  "lib/data.ts": 'export const name = "Page data";',
  "public/files/note.txt": "Page note",
};

const OTHER_NAMES = {
  app: [
    "guide/page",
    "guide/page.tsx",
    "guide/layout",
    "layout",
    "page",
    "(team)/plan",
    "(team)/7",
    "@side",
  ],
  pages: ["docs/index", "docs/index.tsx", "docs.tsx"],
};
const OTHER_NAMES_IN_BOTH = [
  "guide.tsx",
  "guide.js",
  "guide.mdx",
  "guide/index",
  "Guide",
  "gu%69de",
  "guide%2F",
  "%2Fguide",
  "guide%5C",
];
const DOUBLED = ["/guide", "guide//", "items//7"];
const UNDERSCORED = ["_parts"];

const dataAddresses = (name: string) => [
  `/_veryfront/data/${name}.json`,
  `/_veryfront/page-data/${name}.json`,
  `/_veryfront/pages/${name}.js`,
  `/_veryfront/rsc/render/${name}`,
  `/_veryfront/rsc/stream/${name}`,
];

describe("a page opens only at its own address", () => {
  it("opens a page of its own for the name index", async () => {
    const home = { "app/page.tsx": page("home") };
    for (
      const [name, segment, others] of [
        ["one", "[id]", {}],
        ["all", "[[...id]]", {}],
        ["one-home", "[id]", home],
        ["own-home", "index", home],
      ] as const
    ) {
      const files = { ...LAYOUT, ...others, [`app/${segment}/page.tsx`]: page("item") };
      const site = { name, router: "app", environment: "production", files } as const;
      await withStoredSite(site, async (request) => {
        const response = await request("/index");
        assertEquals(response.status, 200, segment);
        assertStringIncludes(await response.text(), "Page item");
      });
    }
  });

  for (const router of ["app", "pages"] as const) {
    for (const environment of ["production", "preview"] as const) {
      it(`${router} router, ${environment}`, async () => {
        const site = {
          name: "own-address",
          router,
          environment,
          files: { ...FILES[router], ...OTHER_FILES },
        };
        await withStoredSite(site, async (request) => {
          const opens = async (address: string) => {
            const response = await request(address);
            const body = await response.text();
            const shown = /Page \w+/.exec(body) ?? /"pagePath"/.exec(body);
            return (response.ok && shown?.[0]) || false;
          };

          for (const name of [...OTHER_NAMES[router], ...OTHER_NAMES_IN_BOTH]) {
            for (const address of [`/${name}`, ...dataAddresses(name)]) {
              assertEquals(await opens(address), false, address);
            }
          }
          for (const name of [...DOUBLED, ...UNDERSCORED]) {
            for (const address of dataAddresses(name)) {
              assertEquals(await opens(address), false, address);
            }
          }

          for (
            const [address, location] of [
              ["//guide", "/guide"],
              ["///example.com//guide?a=1//2", "/example.com/guide?a=1//2"],
              ["/items//7", "/items/7"],
              ["/guide//", "/guide/"],
              ["/index", "/"],
              ["/index/", "/"],
              ["//index?a=1", "/index?a=1"],
              ["/files//note.txt", "/files/note.txt"],
            ] as const
          ) {
            const response = await request(address);
            assertEquals([response.status, response.headers.get("location")], [308, location]);
            assertEquals((await request(address, "POST")).ok, false, address);
          }

          for (const file of [...Object.keys(FILES[router]), "lib/data.ts"]) {
            for (const path of [file, `/${file}`, `./${file}`, file.replace("p", "%70")]) {
              assertEquals(await opens(`/@/${path}`), false, path);
            }
          }
          assertEquals(await opens("/@/components/card.snippet.mdx"), "Page snippet");
          assertEquals(await opens("/@components/card"), "Page snippet");
          assertEquals(await opens("/files/note.txt"), "Page note");

          assertEquals(await opens("/"), "Page home");
          assertEquals(await opens("/_veryfront/data/index.json"), "Page home");
          assertEquals(await opens("/_veryfront/data/guide/.json"), "Page guide");
          for (const name of ["guide", "guide/"]) {
            assertEquals(await opens(`/${name}`), "Page guide", name);
          }
          for (const name of ["7", "guide.tsx", "(team)", "@side", "_x", "index", "page"]) {
            assertEquals(await opens(`/items/${name}`), "Page item", name);
            assertEquals(await opens(`/_veryfront/data/items/${name}.json`), "Page item", name);
          }
          if (router === "pages" && environment === "preview") {
            assertEquals(await opens("/.veryfront/chat"), "Page chat");
            assertEquals(await opens("/.veryfront/help"), "Page help");
            assertEquals(await opens("/.veryfront/help/index"), false);
            assertEquals(await opens("/.veryfront/chat.js"), false);
            assertEquals(await opens("/.veryfront/chat.mdx"), false);
          }
          if (router === "pages") assertEquals(await opens("/docs"), "Page docs");
          if (router === "app") {
            assertEquals(await opens("/_veryfront/rsc/render/guide"), "Page guide");
            assertEquals(await opens("/_veryfront/rsc/stream/x?page=/guide"), "Page guide");
            assertEquals(await opens("/_veryfront/rsc/stream/x?page=/guide%5C"), false);
            assertEquals(await opens("/_veryfront/rsc/stream/x?page=%5Cguide"), false);
            for (const [name, shown] of [["error", "failure"], ["start", "start"]]) {
              assertEquals(await opens(`/${name}`), `Page ${shown}`, name);
              assertEquals(await opens(`/_veryfront/rsc/render/${name}`), `Page ${shown}`, name);
            }
          }
        });
      });
    }
  }
});
