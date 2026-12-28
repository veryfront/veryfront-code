/**
 * Middleware gives the same answer for every way to write the address of a page or
 * API route, with and without a stored copy of the page.
 */
import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

const CONTENT = "Members only";
const PAGE = `export default function Page() { return <p>${CONTENT}</p>; }`;
const ROUTE = `export function GET() { return new Response("${CONTENT}"); }
export function POST() { return new Response("${CONTENT}"); }`;

/** The file that is refused, or another one. */
const FILE = `[params.path].flat().join("/") === "members/list" ? "${CONTENT}" : "Another file"`;
/** The item that is refused, or another one. */
const ITEM = `decodeURIComponent(params.id) === "7" ? "${CONTENT}" : "Another item"`;
const ITEM_PAGE = `export default function Item({ params }) { return <p>{${ITEM}}</p>; }`;

const SITES = {
  app: {
    "app/layout.tsx":
      "export default function Layout({ children }) { return <html><body>{children}</body></html>; }",
    "app/page.tsx": PAGE,
    "app/members/page.tsx": PAGE,
    "app/items/[id]/page.tsx": ITEM_PAGE,
    "app/api/members/route.ts": ROUTE,
    "app/api/files/[...path]/route.ts": `export function GET(_request, { params }) {
  return new Response(${FILE});
}
export const POST = GET;`,
    "app/api/items/[id]/route.ts": `export function GET(_request, { params }) {
  return new Response(${ITEM});
}
export const POST = GET;`,
  },
  pages: {
    "pages/index.tsx": PAGE,
    "pages/members.tsx": PAGE,
    "pages/items/[id].tsx": ITEM_PAGE,
    "pages/api/members.ts": ROUTE,
    "pages/api/files/[...path].ts": `export function GET({ params }) {
  return new Response(${FILE});
}
export const POST = GET;`,
    "pages/api/items/[id].ts": `export function GET({ params }) {
  return new Response(${ITEM});
}
export const POST = GET;`,
  },
};

const REFUSED = [
  "/",
  "/members",
  "/items/7",
  "/api/members",
  "/api/items/7",
  "/api/files/members/list",
];

/** Refuses the exact addresses, except to a visit that says it may pass. */
const refuse: MiddlewareHandler = (c, next) => {
  const { pathname } = new URL(c.request.url);
  const mayPass = c.request.headers.get("x-visit") === "allowed";
  return REFUSED.includes(pathname) && !mayPass ? c.text("refused", { status: 403 }) : next();
};

/** Other ways to write an address. `/items/7` stands for any page with a param. */
function spellings(address: string): string[] {
  const at = address.lastIndexOf("/") + 1;
  const [parent, name] = [address.slice(0, at), address.slice(at)];
  if (name === "") return ["/", "//", "/?a=1", "/index", "/index/", "/page", "/.", "/%2F", "/*"];
  const encoded = `%${name.charCodeAt(0).toString(16)}${name.slice(1)}`;
  return [
    address,
    `${address}/`,
    `${address}/?a=1`,
    `${address}//`,
    `${address}/.`,
    `${address}/x/..`,
    `/${address}`,
    `/${address}/`,
    `/.${address}/`,
    `${parent}/${name}`,
    address.replace("/members/", "//members/"),
    `${address}%2F`,
    `${address}%5C`,
    `${address}\\`,
    `${address}/index`,
    `${address}/index/`,
    `${address}/page`,
    `${address}/route`,
    `${address}.tsx`,
    `${address}.js`,
    `${address}*`,
    `${address}:theme-dark`,
    `${address};a`,
    `${address}%20`,
    `${address}%00`,
    `${parent}*`,
    `${parent}:${name}`,
    `${parent}page:${name}`,
    `${parent}page%3A${name}`,
    `${parent}${encoded}`,
    `${parent}${encoded}/`,
    `${parent}${name.toUpperCase()}/`,
  ];
}

const VISIT = { "x-visit": "allowed" };

async function shown(request: SiteRequest, method: string, headers = {}): Promise<string[]> {
  const addresses: string[] = [];
  for (const address of REFUSED.flatMap(spellings)) {
    const response = await request(address, method, headers);
    if ((await response.text()).includes(CONTENT)) addresses.push(address);
  }
  return addresses;
}

describe("a refused address", () => {
  for (const router of ["app", "pages"] as const) {
    for (const environment of ["production", "preview"] as const) {
      it(`stays refused in every spelling: ${router}, ${environment}`, async () => {
        const site = { name: "refused", router, environment, files: SITES[router] };
        await withStoredSite(
          { ...site, normalizeUrl: true, middleware: refuse },
          async (request) => {
            for (const method of ["GET", "POST"]) {
              assertEquals(await shown(request, method), []);
              // Now the pages are stored, under whatever address shows them.
              const allowed = await shown(request, method, VISIT);
              const own = method === "GET"
                ? REFUSED
                : REFUSED.filter((path) => path.startsWith("/api/"));
              for (const address of own) {
                assertStringIncludes(allowed.join(" "), address);
              }
              assertEquals(await shown(request, method), []);
            }
          },
        );
      });
    }
  }
});

/** Ways to write one character or a part of one. Pairs of them make up the params. */
const PIECES = [
  ...["7", "%37", "%", "%25", "%2", "%2f", "%FF", "%ff", "%25FF", "%C3", "%c3%a9", "%C3%A9", "é"],
  ...["^", "%5e", "|", "%7C", "[", "%5B", "{", "%7b", '"', "%22", "'", "%27", "+", "%2B", "%20"],
  ...["%00", "%0a", ".", "%2e", "\\", "%5C", ";", "%3b", "@", "%40", "~", "%7E", "%F0%9F%98%80"],
];

describe("an address with a param", () => {
  for (const router of ["app", "pages"] as const) {
    it(`is the same for middleware whenever the param is the same: ${router}`, async () => {
      const body = "return new Response(JSON.stringify(params));";
      const files = {
        "app/api/items/[...id]/route.ts": `export function GET(_request, { params }) { ${body} }`,
        "pages/api/items/[...id].ts": `export function GET({ params }) { ${body} }`,
      };
      let seen = "";
      const site = { name: "params", router, environment: "production" as const, files };
      const middleware: MiddlewareHandler = (c, next) => {
        seen = c.request.url;
        return next();
      };
      await withStoredSite({ ...site, normalizeUrl: true, middleware }, async (request) => {
        const addressOf = new Map<string, string>();
        for (const param of PIECES.flatMap((a) => PIECES.map((b) => a + b))) {
          const response = await request(`/api/items/${param}`);
          const params = await response.text();
          if (response.status !== 200) continue;
          assertEquals(seen, addressOf.get(params) ?? seen, param);
          addressOf.set(params, seen);
        }
        assertEquals(addressOf.size > 500, true);
      });
    });
  }
});
