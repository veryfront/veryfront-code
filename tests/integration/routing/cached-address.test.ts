import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import {
  type SiteRequest,
  type StoredSite,
  withStoredSite as withSite,
} from "./stored-site.test-helpers.ts";

/** Compiled pages stay on disk under their release, so other files need another release. */
async function withStoredSite(site: StoredSite, run: (request: SiteRequest) => Promise<void>) {
  const source = `v${(await computeHash(JSON.stringify(site.files))).slice(0, 12)}`;
  await withSite({ ...site, source }, run);
}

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
/** Request values that server data may read. */
const REQUEST_VALUES: Array<[string, (value: string) => Record<string, string>]> = [
  ["header", (value) => ({ "x-value": value })],
  ["cookie", (value) => ({ cookie: `value=${value}` })],
];
const REQUEST_PAGE = `export async function getServerData({ request }) {
  const { headers } = request;
  const top = headers.get("x-value") ?? headers.get("cookie").split("=")[1];
  await new Promise((resolve) => setTimeout(resolve, 200));
  return { props: { top: top + "px" } };
}
export default ({ top }) => <p className={"pt-[" + top + "]"}>Hello</p>;`;
/** A page that ends in `outcome` for the visit "one" only. */
const failsForOne = (outcome: string, pageOutcome = "") =>
  `export async function getServerData({ request }) {
  const value = request.headers.get("x-value");
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (value === "one") { ${outcome} }
  return { props: { to: "for-" + value } };
}
export default function Page({ to }) {
  if (to === "for-one") { ${pageOutcome} }
  return <p>Page {to}</p>;
}`;
const FAILURES: Array<[string, number, string]> = [
  ["redirect", 302, failsForOne('return { redirect: { destination: "/for-one" } };')],
  ["not found", 404, failsForOne("return { notFound: true };")],
  ["error", 500, failsForOne('throw new Error("for-one");')],
  ["thrown text", 500, failsForOne('throw "for-one";')],
  ["error of the page", 500, failsForOne("", 'throw new Error("for-one");')],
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

    it(`gives static page data the styles of its own query: ${environment}`, async () => {
      const files = {
        "pages/list.tsx": `export function getStaticData({ url }) {
  return { props: { top: url.searchParams.get("q") + "px" }, revalidate: 60 };
}
export default ({ top }) => <p className={"pt-[" + top + "]"}>Hello</p>;`,
      };
      const site = { name: "static-styles", router: "pages", environment, files } as const;
      await withStoredSite(site, async (request) => {
        for (const query of ["?q=51&utm_source=a", "?q=52", "?q=53"]) {
          const seen = await text(request, `/_veryfront/page-data/list.json${query}`);
          for (const top of ["51", "52", "53"]) {
            assertEquals(seen.includes(`${top}px`), query.includes(top), `${query}: ${top}`);
          }
        }
      });
    });

    for (const [name, header] of REQUEST_VALUES) {
      it(`gives simultaneous visits their own page: ${name}, ${environment}`, async () => {
        const files = { "pages/list.tsx": REQUEST_PAGE };
        const site = { name: "request-page", router: "pages", environment, files } as const;
        await withStoredSite(site, async (request) => {
          for (const address of ["/_veryfront/page-data/list.json", "/list"]) {
            const visit = async (value: string, query: string) => {
              const seen = await (await request(address + query, "GET", header(value))).text();
              for (const other of ["51", "52", "53"]) {
                assertEquals(
                  seen.includes(`${other}px`),
                  other === value,
                  `${address}: ${value}`,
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

    for (
      const [name, status, page, query] of FAILURES.flatMap((failure) => [
        [...failure, "?utm_source=a"] as const,
        [...failure, ""] as const,
      ])
    ) {
      it(`gives simultaneous visits their own outcome: ${name}${query}, ${environment}`, async () => {
        const files = { ...LAYOUT, "app/list/page.tsx": page };
        const site = {
          name: `outcome-${name.replaceAll(" ", "-")}`,
          router: "app",
          environment,
          files,
        } as const;
        await withStoredSite(site, async (request) => {
          for (const address of ["/list", "/_veryfront/page-data/list.json"]) {
            // The visits start together, and the first one fails.
            const [first, ...others] = await Promise.all(
              ["one", "two", "three"].map((value, index) =>
                request(address + (index === 0 ? query : ""), "GET", {
                  "x-value": value,
                })
              ),
            );
            await first?.body?.cancel();
            if (address === "/list") assertEquals(first?.status, status);
            for (const [index, response] of others.entries()) {
              const seen = await response.text();
              assertEquals(response.status, 200, address);
              assertStringIncludes(seen, `for-${["two", "three"][index]}`);
              assertEquals(seen.includes("for-one"), false, address);
            }
          }
        });
      });
    }

    for (
      const address of ["/list", "/_veryfront/page-data/list.json"].flatMap((path) => [
        path,
        `${path}?utm_source=a`,
      ])
    ) {
      it(`counts a failure of simultaneous visits once: ${address}, ${environment}`, async () => {
        const files = {
          ...LAYOUT,
          "app/list/page.tsx": failsForOne('throw new Error("for-one");'),
          "app/other/page.tsx": SERVER,
        };
        const site = { name: "failures", router: "app", environment, files } as const;
        await withStoredSite(site, async (request) => {
          await text(request, "/other");
          const visits = Array.from(
            { length: 8 },
            () => request(address, "GET", { "x-value": "one" }),
          );
          for (const response of await Promise.all(visits)) {
            assertEquals(response.status, 500);
            await response.body?.cancel();
          }
          assertStringIncludes(await text(request, "/other"), "From nobody");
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
