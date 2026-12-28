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

const reader = (hook: string, wrap = "null") =>
  `import { ${hook} } from "veryfront/${hook === "useRouter" ? "router" : "context"}";
export default function Reader({ children }) {
  const from = String(${hook}().query.utm_source ?? "nobody");
  return <div><a href={"/buy?code=" + from}>From {from}</a>{children ?? ${wrap}}</div>;
}`;
const visitorData = (outcome: string) =>
  `export async function getServerData({ request }) {
  const to = "/for-" + request.headers.get("x-visitor");
  await new Promise((resolve) => setTimeout(resolve, 200));
  ${outcome}
}`;
/** What a site may use to tell its visitors apart. */
const VISITORS: Array<[string, (visitor: string) => Record<string, string>]> = [
  ["custom header", (visitor) => ({ "x-visitor": visitor })],
  ["cookie", (visitor) => ({ cookie: `visitor=${visitor}` })],
];
const VISITOR_PAGE = `export async function getServerData({ request }) {
  const { headers } = request;
  const top = headers.get("x-visitor") ?? headers.get("cookie").split("=")[1];
  await new Promise((resolve) => setTimeout(resolve, 200));
  return { props: { top: top + "px" } };
}
export default ({ top }) => <p className={"pt-[" + top + "]"}>Hello</p>;`;
/** Outcomes of server data that end the render. */
const FAILURES: Array<[string, string]> = [
  [
    "redirect",
    `${visitorData("return { redirect: { destination: to } };")}
export default () => <p>Page</p>;`,
  ],
  ["error", `${visitorData("throw new Error(to);")}\nexport default () => <p>Page</p>;`],
  ["thrown text", `${visitorData("throw to;")}\nexport default () => <p>Page</p>;`],
  [
    "error of the page",
    `${visitorData("return { props: { to } };")}
export default function Page({ to }) { throw new Error(to); }`,
  ],
];
const PLAIN = "export default function Page() { return <p>Plain {Math.random()}</p>; }";
const CLIENT = '"use client";\n';
/** Every place where a page can read the query while it renders. */
const READERS: Array<[string, "app" | "pages", Record<string, string>]> = [
  ...["useRouter", "usePageContext"].flatMap((
    hook,
  ): Array<[string, "app" | "pages", Record<string, string>]> => [
    [`app page, ${hook}`, "app", { ...LAYOUT, "app/list/page.tsx": reader(hook) }],
    [`app client page, ${hook}`, "app", {
      ...LAYOUT,
      "app/list/page.tsx": CLIENT + reader(hook),
    }],
    [`app layout, ${hook}`, "app", {
      ...LAYOUT,
      "app/list/layout.tsx": reader(hook),
      "app/list/page.tsx": PLAIN,
    }],
    [`app client component, ${hook}`, "app", {
      ...LAYOUT,
      "components/reader.tsx": CLIENT + reader(hook),
      "app/list/page.tsx":
        'import Reader from "../../components/reader.tsx";\nexport default () => <Reader />;',
    }],
    [`pages page, ${hook}`, "pages", { "pages/list.tsx": reader(hook) }],
    [`pages layout, ${hook}`, "pages", {
      "pages/layout.tsx": reader(hook),
      "pages/list.tsx": PLAIN,
    }],
    [`pages app component, ${hook}`, "pages", {
      "components/app.tsx": reader(hook),
      "pages/list.tsx": PLAIN,
    }],
    [`pages mdx, ${hook}`, "pages", {
      "pages/list.mdx": `import { ${hook} } from "veryfront/${
        hook === "useRouter" ? "router" : "context"
      }";

export const Reader = () => <a>From {String(${hook}().query.utm_source ?? "nobody")}</a>;

<Reader />
`,
    }],
  ]),
  ["structured clone", "pages", {
    "pages/list.tsx": `import { useRouter } from "veryfront/router";
export default function Page() {
  return <p>From {structuredClone(useRouter().query).utm_source ?? "nobody"}</p>;
}`,
  }],
  ["inspected query", "app", {
    ...LAYOUT,
    "app/list/page.tsx": `import { inspect } from "node:util";
import { usePageContext } from "veryfront/context";
export default function Page() {
  return <p>From {inspect(usePageContext()).match(/utm_source: '(\\w+)'/)?.[1] ?? "nobody"}</p>;
}`,
  }],
  ["mdx metadata", "pages", {
    "pages/list.mdx":
      'export const generateMetadata = ({ query }) => ({ title: "From " + (query.utm_source ?? "nobody") });\n\n# Hello\n',
  }],
];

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

    for (const [name, router, files] of READERS) {
      it(`gives a left-out param to a page that reads it: ${name}, ${environment}`, async () => {
        const site = {
          name: name.replaceAll(/\W+/g, "-").toLowerCase(),
          router,
          environment,
          files,
        };
        await withStoredSite(site, async (request) => {
          for (const from of ["one", "nobody", "two"]) {
            const address = from === "nobody" ? "/list" : `/list?utm_source=${from}`;
            assertStringIncludes(await text(request, address), `From ${from}`, address);
          }
        });
      });
    }

    for (
      const [router, files] of [
        ["app", { ...LAYOUT, "app/list/page.tsx": PLAIN }],
        ["pages", { "pages/list.tsx": PLAIN }],
      ] as const
    ) {
      it(`shares a page that reads no param: ${router}, ${environment}`, async () => {
        await withStoredSite({ name: "plain", router, environment, files }, async (request) => {
          const seen = new Set<string | undefined>();
          for (const query of ["?utm_source=a", "", "?utm_source=b", "?gclid=c"]) {
            seen.add((await text(request, `/list${query}`)).match(/Plain [\d.e-]+/)?.[0]);
          }
          assertEquals(seen.size, 1);
          assertEquals(seen.has(undefined), false);
        });
      });
    }

    it(`gives page data the styles that a left-out param chose: ${environment}`, async () => {
      const files = {
        "pages/list.tsx": `import { useRouter } from "veryfront/router";
export default function Page() {
  return <p className={useRouter().query.utm_source ? "pt-[37px]" : "pt-[41px]"}>Hello</p>;
}`,
      };
      const site = { name: "styles", router: "pages", environment, files } as const;
      await withStoredSite(site, async (request) => {
        const data = "/_veryfront/page-data/list.json";
        assertStringIncludes(await text(request, `${data}?q=1`), "41px");
        for (const query of ["?q=2&utm_source=a", "?q=1&utm_source=b"]) {
          assertStringIncludes(await text(request, data + query), "37px");
        }
      });
    });

    for (const [name, header] of VISITORS) {
      it(`gives each visitor their own page: ${name}, ${environment}`, async () => {
        const files = { "pages/list.tsx": VISITOR_PAGE };
        const site = { name: "visitor-page", router: "pages", environment, files } as const;
        await withStoredSite(site, async (request) => {
          for (const address of ["/_veryfront/page-data/list.json", "/list"]) {
            const visit = async (visitor: string, query: string) => {
              const seen = await (await request(address + query, "GET", header(visitor))).text();
              for (const other of ["51", "52", "53"]) {
                assertEquals(
                  seen.includes(`${other}px`),
                  other === visitor,
                  `${address}: ${visitor}`,
                );
              }
            };
            await Promise.all([visit("51", "?utm_source=a"), visit("52", ""), visit("53", "")]);
            await visit("51", "");
            await visit("52", "?utm_source=a");
          }
        });
      });
    }

    for (const [name, page] of FAILURES) {
      it(`gives each visitor their own outcome: ${name}, ${environment}`, async () => {
        const files = {
          ...LAYOUT,
          "app/error.tsx": `"use client";
export default function Failed({ error }) { return <p>Failed {error.message}</p>; }`,
          "app/list/page.tsx": page,
        };
        const site = { name: "outcome", router: "app", environment, files } as const;
        await withStoredSite(site, async (request) => {
          for (const address of ["/list", "/_veryfront/page-data/list.json"]) {
            // The visits start together, first with a left-out param and then without.
            await Promise.all(["one", "two", "three"].map(async (visitor, index) => {
              const response = await request(
                address + (index === 0 ? "?utm_source=a" : ""),
                "GET",
                {
                  "x-visitor": visitor,
                },
              );
              const seen = (response.headers.get("location") ?? "") + await response.text();
              for (const other of ["one", "two", "three"]) {
                if (other === visitor) continue;
                assertEquals(seen.includes(`for-${other}`), false, `${address}: ${visitor}`);
              }
              if (address === "/list") assertStringIncludes(seen, `for-${visitor}`);
            }));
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
