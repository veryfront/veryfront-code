import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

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
    "app/(team)/members/[id]/page.tsx": page("member"),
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
    "(team)/members/7",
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

const sourceAddresses = (file: string) =>
  [file, `/${file}`, `./${file}`, file.replace("p", "%70")].map((path) => `/@/${path}`);

/** Addresses that name no page, for every spelling of the site's pages and files. */
function refusedAddresses(router: "app" | "pages"): string[] {
  const names = [...OTHER_NAMES[router], ...OTHER_NAMES_IN_BOTH];
  const sources = [...Object.keys(FILES[router]), "lib/data.ts"];
  return [
    ...names.map((name) => `/${name}`),
    ...[...names, ...DOUBLED, ...UNDERSCORED].flatMap(dataAddresses),
    ...sources.flatMap(sourceAddresses),
  ];
}

const REDIRECTED = [
  ["//guide", "/guide"],
  ["///example.com//guide?a=1//2", "/example.com/guide?a=1//2"],
  ["/items//7", "/items/7"],
  ["/guide//", "/guide/"],
  ["/index", "/"],
  ["/index/", "/"],
  ["//index?a=1", "/index?a=1"],
  ["/files//note.txt", "/files/note.txt"],
] as const;

/** Addresses and the text they show, or false where they open nothing. */
type Opened = Array<[address: string, shown: string | false]>;

const OPENED: Opened = [
  ["/@/components/card.snippet.mdx", "Page snippet"],
  ["/@components/card", "Page snippet"],
  ["/files/note.txt", "Page note"],
  ["/", "Page home"],
  ["/_veryfront/data/index.json", "Page home"],
  ["/_veryfront/data/guide/.json", "Page guide"],
  ["/guide", "Page guide"],
  ["/guide/", "Page guide"],
  ...["7", "guide.tsx", "(team)", "@side", "_x", "index", "page"].flatMap((name): Opened => [
    [`/items/${name}`, "Page item"],
    [`/_veryfront/data/items/${name}.json`, "Page item"],
  ]),
];
const OPENED_IN: Record<"app" | "pages", Opened> = {
  app: [
    ["/plan", "Page plan"],
    ["/members/7", "Page member"],
    ["/_veryfront/rsc/render/guide", "Page guide"],
    ["/_veryfront/rsc/stream/x?page=/guide", "Page guide"],
    ["/_veryfront/rsc/stream/x?page=/guide%5C", false],
    ["/_veryfront/rsc/stream/x?page=%5Cguide", false],
    ["/error", "Page failure"],
    ["/_veryfront/rsc/render/error", "Page failure"],
    ["/start", "Page start"],
    ["/_veryfront/rsc/render/start", "Page start"],
  ],
  pages: [["/docs", "Page docs"]],
};
// Dot-named pages render only in local development, so a stored release and
// a stored Preview both refuse them.
const DOT_NAMED_PAGES: Opened = [
  ["/.veryfront/chat", false],
  ["/.veryfront/help", false],
  ["/.veryfront/help/index", false],
  ["/.veryfront/chat.js", false],
  ["/.veryfront/chat.mdx", false],
];

async function shownAt(request: SiteRequest, address: string): Promise<string | false> {
  const response = await request(address);
  const body = await response.text();
  const shown = /Page \w+/.exec(body) ?? /"pagePath"/.exec(body);
  return (response.ok && shown?.[0]) || false;
}

describe("a page opens only at its own address", () => {
  // A root parameter also owns /layout and /index, which must be unclaimed
  // in the address and redirect checks below.
  for (const environment of ["production", "preview"] as const) {
    it(`opens a grouped parameter at the root in ${environment}`, async () => {
      const files = { ...FILES.app, "app/(team)/[id]/page.tsx": page("member") };
      const site = { name: "grouped-member", router: "app", environment, files } as const;
      await withStoredSite(site, async (request) => {
        for (const address of ["/7", "/index", "/layout"]) {
          assertEquals(await shownAt(request, address), "Page member", address);
        }
        assertEquals(await shownAt(request, "/plan"), "Page plan");
        for (const address of sourceAddresses("app/(team)/[id]/page.tsx")) {
          assertEquals(await shownAt(request, address), false, address);
        }
        for (const address of ["/(team)/7", ...dataAddresses("(team)/7")]) {
          assertEquals((await request(address)).status, 404, address);
        }
      });
    });
  }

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

  it("shows the home page and a page named index apart, in any order", async () => {
    const data = "/_veryfront/page-data";
    const home = "app/page.tsx";
    for (const environment of ["production", "preview"] as const) {
      for (const [name, segment] of [["own", "index"], ["one", "[id]"], ["all", "[...id]"]]) {
        const own = `app/${segment}/page.tsx`;
        const shown: Array<[string, string]> = [
          ["/", "Page home"],
          ["/index", "Page item"],
          [`${data}/.json`, `"pagePath":"${home}"`],
          [`${data}/index.json`, `"pagePath":"${own}"`],
        ];
        const files = { ...LAYOUT, [home]: page("home"), [own]: page("item") };
        for (const [order, addresses] of [["up", shown], ["down", shown.toReversed()]] as const) {
          const site = {
            name: `order-${name}-${order}`,
            router: "app",
            environment,
            files,
          } as const;
          await withStoredSite(site, async (request) => {
            for (const [address, text] of [...addresses, ...addresses]) {
              await request(address, "HEAD");
              assertStringIncludes(
                await (await request(address)).text(),
                text,
                `${name} ${address}`,
              );
            }
          });
        }
      }
    }
  });

  it("never shows one page for another, in any order", async () => {
    const pairs = [
      ["/guide", "/page:guide"],
      ["/guide?a=1", "/guide:q:a-1"],
      ["/?a=1", "/index:q:a-1"],
      ["/", "/page:index"],
      ["/", "/page:/index"],
    ];
    const files = {
      ...LAYOUT,
      "app/page.tsx": page("home"),
      "app/guide/page.tsx": page("guide"),
    };
    const withDynamic = { ...files, "app/[...id]/page.tsx": page("item") };
    for (const environment of ["production", "preview"] as const) {
      for (const [index, [own = "", other = ""]] of pairs.entries()) {
        const text = own.startsWith("/guide") ? "Page guide" : "Page home";
        const alone = { name: `alone-${index}`, router: "app", environment, files } as const;
        await withStoredSite(alone, async (request) => {
          assertStringIncludes(await (await request(own)).text(), text, own);
          const { status } = await request(other);
          assertEquals(status, 404, `${other} after ${own}`);
        });
        const dynamic = { ...alone, name: `dynamic-${index}`, files: withDynamic };
        await withStoredSite(dynamic, async (request) => {
          assertStringIncludes(await (await request(other)).text(), "Page item", other);
          assertStringIncludes(await (await request(own)).text(), text, `${own} after ${other}`);
        });
      }
    }
  });

  it("keeps page data of releases and preview branches apart", async () => {
    const item = (segment: string) => `app/[...${segment}]/page.tsx`;
    for (const environment of ["production", "preview"] as const) {
      const site = { name: "apart", router: "app", environment } as const;
      const short = { ...site, source: "main", files: { ...LAYOUT, [item("one")]: page("one") } };
      const long = {
        ...site,
        source: "main|guide",
        files: { ...LAYOUT, [item("two")]: page("two") },
      };
      const shown = async (request: SiteRequest, name: string, segment: string) =>
        assertStringIncludes(
          await (await request(`/_veryfront/page-data/${name}.json`)).text(),
          `"pagePath":"${item(segment)}"`,
          `${environment} ${name}`,
        );
      await withStoredSite(short, (one) =>
        withStoredSite(long, async (two) => {
          await shown(one, "guide|x", "one");
          await shown(two, "x", "two");
          await shown(two, "y", "two");
          await shown(one, "guide|y", "one");
        }));
    }
  });

  for (const router of ["app", "pages"] as const) {
    for (const environment of ["production", "preview"] as const) {
      it(`${router} router, ${environment}`, async () => {
        const files = { ...FILES[router], ...OTHER_FILES };
        const site = { name: "own-address", router, environment, files };
        const opened = [
          ...OPENED,
          ...OPENED_IN[router],
          ...(router === "pages" ? DOT_NAMED_PAGES : []),
        ];
        await withStoredSite(site, async (request) => {
          for (const address of refusedAddresses(router)) {
            assertEquals(await shownAt(request, address), false, address);
          }
          for (const [address, shown] of opened) {
            assertEquals(await shownAt(request, address), shown, address);
          }
          for (const [address, location] of REDIRECTED) {
            const response = await request(address);
            assertEquals([response.status, response.headers.get("location")], [308, location]);
            assertEquals((await request(address, "POST")).ok, false, address);
          }
        });
      });
    }
  }
});
