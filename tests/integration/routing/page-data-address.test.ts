/** Middleware answers for a page's data as it does for the page itself. */
import "../../_helpers/context.ts";
import { assertEquals, assertMatch, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

const page = (name: string, directive = "") =>
  `${directive}export default function Page() { return <p>Page ${name}</p>; }`;
const USE_CLIENT = '"use client";\n';
/** Pages with it open without loading a document. */
const CLIENT_LAYOUT =
  `${USE_CLIENT}export default ({ children }) => <section>{children}</section>;`;
const SITES = {
  app: {
    "app/layout.tsx": CLIENT_LAYOUT,
    "app/page.tsx": page("home"),
    "app/guide/page.tsx": page("guide"),
    "app/items/[id]/page.tsx": page("item"),
    "app/text/page.mdx": "# Page text",
  },
  pages: {
    "pages/index.tsx": page("home"),
    "pages/guide.tsx": page("guide"),
    "pages/items/[id].tsx": page("item"),
    "pages/text.mdx": "# Page text",
  },
};
const PAGES = ["/", "/guide", "/items/7", "/text"];

/** Other names of the home page. */
const HOME_NAMES = ["data", "page-data"].flatMap((endpoint) =>
  ["index", "index/"].map((name) => `/_veryfront/${endpoint}/${name}.json`)
);

/** Where the browser's router asks for the data of a page, and what it sends. */
const AT_PAGE = "__vf_page_data=1";
const ROUTER = { "x-vf-page-data": "page-address" };

/** Addresses of a page's data. */
function dataAddresses(router: "app" | "pages", path: string): string[] {
  const name = path.slice(1);
  const rsc = [
    `/_veryfront/rsc/render/${name}`,
    `/_veryfront/rsc/stream/${name}`,
    `/_veryfront/rsc/stream/x?page=${encodeURIComponent(path)}`,
    `/_veryfront/rsc/page/${name}`,
    ...(name === "" ? ["/_veryfront/rsc/render/index", "/_veryfront/rsc/stream/index/"] : []),
    ...(name === "" ? ["/_veryfront/rsc/render", "/_veryfront/rsc/payload"] : []),
  ];
  return [
    `${path}?${AT_PAGE}`,
    `${path}?a=1&${AT_PAGE}`,
    ...(name === "" ? [`/index?${AT_PAGE}`] : [`${path}/?${AT_PAGE}`]),
    `/_veryfront/data/${name || "index"}.json`,
    `/_veryfront/data/${name || "index"}`,
    `/_veryfront/data/${name}.json`,
    ...(name === "" ? HOME_NAMES : []),
    `/_veryfront/page-data/${name}.json`,
    `/_veryfront/page-data/${name}.json?a=1`,
    ...(name === ""
      ? []
      : [`/_veryfront/data/${name}/.json`, `/_veryfront/page-data/${name}/.json`]),
    ...(router === "app" ? rsc : []),
  ];
}

/** `/index` itself only redirects to the home page. */
const opensPage = (address: string) => address.includes(AT_PAGE) && !address.startsWith("/index");

const VISIT = { "x-visit": "allowed" };

/** Refuses every page, with and without a slash at the end, except to a visit that may pass. */
const refuse: MiddlewareHandler = (c, next) => {
  const { pathname } = new URL(c.request.url);
  const isPage = PAGES.includes(pathname) || PAGES.includes(pathname.replace(/\/$/, ""));
  const mayPass = c.request.headers.get("x-visit") === "allowed";
  return isPage && !mayPass ? c.text("refused", { status: 401 }) : next();
};

async function readData(request: SiteRequest, address: string, headers = {}): Promise<string> {
  const response = await request(address, "GET", { ...ROUTER, ...headers });
  return `${response.status} ${await response.text()}`;
}

describe("the data of a page", () => {
  for (const router of ["app", "pages"] as const) {
    for (const environment of ["production", "preview"] as const) {
      it(`are refused with the page: ${router}, ${environment}`, async () => {
        const site = { name: "data-refused", router, environment, files: SITES[router] };
        for (const normalizeUrl of [false, true]) {
          await withStoredSite({ ...site, normalizeUrl, middleware: refuse }, async (request) => {
            for (const path of PAGES) {
              const addresses = dataAddresses(router, path);
              for (const address of addresses) {
                assertMatch(await readData(request, address), /^40[34] /, address);
              }
              for (const address of addresses.filter((name) => opensPage(name))) {
                assertMatch(await readData(request, address, VISIT), /^200 /, address);
              }
              // The page's data is stored now.
              for (const address of addresses) {
                assertMatch(await readData(request, address), /^40[34] /, address);
              }
            }
          });
        }
      });
    }
  }

  it("follow a page named index, not the home page", async () => {
    const files = {
      "app/layout.tsx": CLIENT_LAYOUT,
      "app/page.tsx": page("home"),
      "app/index/page.tsx": page("index"),
    };
    const closed = (path: string): MiddlewareHandler => (c, next) =>
      new URL(c.request.url).pathname === path ? c.redirect("/login") : next();
    const addresses = [`/index?${AT_PAGE}`, "/_veryfront/rsc/render/index"];
    const site = { name: "index-name", router: "app", environment: "preview" } as const;
    for (const path of ["/", "/index"]) {
      await withStoredSite({ ...site, files, middleware: closed(path) }, async (request) => {
        for (const address of addresses) {
          const isPage = /^200 (?!\{"redirect")/.test(await readData(request, address));
          assertEquals(isPage, path === "/", `${path} ${address}`);
        }
      });
    }
  });

  it("keep a page named index apart from the home page without middleware", async () => {
    const files = {
      "app/layout.tsx": CLIENT_LAYOUT,
      "app/page.tsx": page("home"),
      "app/index/page.tsx": page("index"),
    };
    const site = { name: "index-open", router: "app", environment: "preview" } as const;
    await withStoredSite({ ...site, files }, async (request) => {
      for (const [address, name] of [["index", "home"], ["index/", "index"]]) {
        const data = await readData(request, `/_veryfront/data/${address}.json`);
        assertStringIncludes(data, `Page ${name}`, address);
      }
    });
  });

  it("don't ask about the home page for a page named index", async () => {
    const files = {
      "app/layout.tsx": CLIENT_LAYOUT,
      "app/page.tsx": page("home"),
      "app/index/page.tsx": page("index"),
    };
    const seen: string[] = [];
    const middleware: MiddlewareHandler = (c, next) => {
      seen.push(new URL(c.request.url).pathname);
      return next();
    };
    const site = { name: "index-asked", router: "app", environment: "preview" } as const;
    await withStoredSite({ ...site, files, middleware }, async (request) => {
      assertStringIncludes(await readData(request, `/index?${AT_PAGE}`), "200 ");
    });
    assertEquals(seen, ["/index"]);
  });

  it("give middleware the address of the page and the requested one", async () => {
    const seen: unknown[] = [];
    const middleware: MiddlewareHandler = (c, next) => {
      seen.push([c.request.url, c.get("originalUrl")]);
      return next();
    };
    const site = { name: "data-seen", router: "app", environment: "production" } as const;
    await withStoredSite({ ...site, files: SITES.app, middleware }, async (request) => {
      await request(`/items/a%2Fb?a=%20+&${AT_PAGE}&b`, "GET", ROUTER);
      await request("/_veryfront/rsc/render/guide");
      await request(`/guide?a=1&${AT_PAGE}`);
      await request("/guide");
      await request("/_veryfront/rsc/manifest");
    });
    const host = "http://localhost";
    assertEquals(seen, [
      [`${host}/items/a%2Fb?a=%20+&b`, `${host}/items/a%2Fb?a=%20+&b`],
      [`${host}/guide`, `${host}/_veryfront/rsc/render/guide`],
      [`${host}/guide?a=1`, undefined],
      [`${host}/guide`, undefined],
      [`${host}/_veryfront/rsc/manifest`, undefined],
    ]);
  });

  const DATA = `/guide?${AT_PAGE}`;
  const withMiddleware = (
    middleware: MiddlewareHandler,
    run: (request: SiteRequest) => Promise<void>,
  ) =>
    withStoredSite({
      name: "data-kinds",
      router: "app",
      environment: "production",
      files: SITES.app,
      middleware,
    }, run);

  it("stay open to a visitor who may see the page", async () => {
    const pathOf = (url: string) => new URL(url).pathname;
    const kinds: Record<string, MiddlewareHandler> = {
      "a list of paths": (c, next) =>
        pathOf(c.request.url) === "/guide" ? next() : c.text("no", { status: 403 }),
      "a list of paths and the framework's own": (c, next) =>
        /^\/(?:guide$|_veryfront\/)/.test(pathOf(c.request.url)) ? next() : c.redirect("/login"),
    };
    for (const [kind, middleware] of Object.entries(kinds)) {
      await withMiddleware(middleware, async (request) => {
        assertStringIncludes(await readData(request, DATA), `200 {`, kind);
      });
    }
    // The browser asks again where the redirect leads, with the cookies of that address.
    const addSlash: MiddlewareHandler = (c, next) => {
      const path = pathOf(c.request.url);
      return path.endsWith("/") ? next() : c.redirect(`${path}/`, 308);
    };
    await withMiddleware(addSlash, async (request) => {
      const redirect = `200 {"redirect":{"destination":"/guide/"`;
      assertStringIncludes(await readData(request, DATA), redirect);
      assertStringIncludes(await readData(request, `/guide/?${AT_PAGE}`), '200 {"slug');
    });
  });

  it("keep the headers that middleware adds, and out of shared caches", async () => {
    const addHeaders: MiddlewareHandler = async (_c, next) => {
      const response = (await next())!;
      const headers = new Headers(response.headers);
      headers.set("x-added", "1");
      headers.append("set-cookie", "seen=1");
      return new Response(response.body, { status: response.status, headers });
    };
    await withMiddleware(addHeaders, async (request) => {
      const { status, headers } = await request(DATA, "GET", ROUTER);
      assertEquals(status, 200);
      assertEquals(headers.get("x-added"), "1");
      assertEquals(headers.get("set-cookie"), "seen=1");
      assertEquals(/\bpublic\b/.test(headers.get("cache-control") ?? ""), false);
    });
  });

  it("answer 403 where middleware answers instead of the page", async () => {
    const answers: Record<string, MiddlewareHandler> = {
      "a page of its own": (c) => c.html("<p>Closed</p>"),
      "an error after the page": async (c, next) => {
        await next();
        return c.text("no", { status: 401 });
      },
    };
    for (const [kind, middleware] of Object.entries(answers)) {
      await withMiddleware(middleware, async (request) => {
        for (const method of ["GET", "HEAD"]) {
          const response = await request(DATA, method, ROUTER);
          assertEquals(response.status, 403, kind);
          assertEquals(response.headers.get("location"), null, kind);
          assertEquals(response.headers.get("cache-control"), "no-store", kind);
          assertEquals((await response.text()).length > 0, method === "GET", kind);
        }
      });
    }
  });

  it("are not sent when middleware throws", async () => {
    await withMiddleware(() => Promise.reject(new Error("broken")), async (request) => {
      let failed = false;
      try {
        await request(DATA, "GET", ROUTER);
      } catch {
        failed = true;
      }
      assertEquals(failed, true);
    });
  });

  it("send the browser where middleware leads the page, with its cookies", async () => {
    let visits = 0;
    const leadTo = (target: string, status: number): MiddlewareHandler => (c) => {
      visits++;
      const headers = new Headers({ location: target, "x-internal": "1" });
      headers.append("set-cookie", "a=1; Path=/");
      headers.append("set-cookie", "b=2; Path=/");
      return new Response("used", { status, headers: c ? headers : undefined });
    };
    const targets: [string, number, boolean][] = [
      ["/welcome", 302, false],
      ["https://login.example.com/?a=1", 308, true],
      ["//login.example.com/?a=1", 302, false],
    ];
    for (const [destination, status, permanent] of targets) {
      visits = 0;
      await withMiddleware(leadTo(destination, status), async (request) => {
        const response = await request(DATA, "GET", ROUTER);
        assertEquals(response.status, 200);
        assertEquals(await response.json(), { redirect: { destination, permanent } });
        assertEquals(response.headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
        assertEquals(response.headers.get("cache-control"), "no-store");
        assertEquals(response.headers.get("x-internal"), null);
        assertEquals(visits, 1);
      });
    }
    // The browser doesn't follow these, so it loads the page.
    for (
      const target of [
        "javascript:alert(1)",
        "https://a:b@example.com/",
        "//a:b@example.com/",
        "//[",
      ]
    ) {
      await withMiddleware(leadTo(target, 302), async (request) => {
        const response = await request(DATA, "GET", ROUTER);
        assertEquals([response.status, response.headers.getSetCookie()], [403, []], target);
      });
    }
  });

  it("are only served at the page's own address", async () => {
    const seen: string[] = [];
    const middleware: MiddlewareHandler = (c, next) => {
      seen.push(c.request.url);
      return next();
    };
    await withMiddleware(middleware, async (request) => {
      for (const name of ["page-data/guide", "data/guide", "page-data/nothing"]) {
        const response = await request(`/_veryfront/${name}.json`, "GET", {
          ...ROUTER,
          "x-veryfront-page-data": "page-address",
        });
        assertEquals(response.status, 403, name);
        assertEquals(response.headers.get("x-veryfront-page-data"), "page-address", name);
      }
      assertEquals(seen, []);
      // Without the router's header, the same address opens the page.
      const response = await request(DATA);
      assertStringIncludes(response.headers.get("content-type") ?? "", "text/html");
      assertStringIncludes(await response.text(), "Page guide");
    });
    await withStoredSite({
      name: "no-middleware",
      router: "app",
      environment: "production",
      files: SITES.app,
    }, async (request) => {
      assertStringIncludes(await readData(request, "/_veryfront/page-data/guide.json"), "200 {");
      assertStringIncludes(await readData(request, DATA), "200 {");
    });
  });

  it("are left to the document where only that can show the page, so middleware runs once", async () => {
    const layout = "export default ({ children }) => <section>{children}</section>;";
    const sites: Record<string, string>[] = [
      { "app/layout.tsx": layout, "app/link/page.tsx": page("link") },
      { "app/layout.tsx": layout, "app/link/page.tsx": page("link", USE_CLIENT) },
      { "app/link/page.tsx": page("link") },
      { "app/link/layout.tsx": layout, "app/link/page.mdx": "# Page link" },
      { "app/layout.tsx": CLIENT_LAYOUT, "app/link/page.tsx": page("link") },
      { "app/link/page.tsx": page("link", USE_CLIENT) },
    ];
    const outcomes: unknown[] = [];
    for (const [index, files] of sites.entries()) {
      const visits = { allowed: 0, refused: 0 };
      const useOnce: MiddlewareHandler = (c, next) => {
        const visitor = c.request.headers.has("x-visit") ? "allowed" : "refused";
        return visits[visitor]++ > 0 || visitor === "refused"
          ? c.text("used", { status: 410 })
          : next();
      };
      const site = { name: `once-${index}`, router: "app", environment: "production" } as const;
      await withStoredSite({ ...site, files, middleware: useOnce }, async (request) => {
        const refused = await readData(request, `/link?${AT_PAGE}`);
        const data = await readData(request, `/link?${AT_PAGE}`, VISIT);
        const isDocument = data.startsWith("403");
        assertEquals(refused.startsWith("403"), true, `${index}`);
        if (isDocument) {
          assertEquals([data, visits], [refused, { allowed: 0, refused: 0 }], `${index}`);
          const response = await request("/link", "GET", VISIT);
          assertStringIncludes(await response.text(), "Page link", `${index}`);
        }
        assertEquals(visits.allowed, 1, `${index}`);
        outcomes.push(isDocument);
      });
    }
    assertEquals(outcomes, [true, true, true, true, false, false]);
  });

  it("accepts page data across replicas of the same release before middleware", async () => {
    const site = {
      name: "replicas",
      router: "pages",
      environment: "production",
      files: SITES.pages,
      middleware: refuse,
    } as const;
    await withStoredSite(site, async (request) => {
      const first = await readData(request, `/guide?${AT_PAGE}`, VISIT);
      assertStringIncludes(first, "200 {");
      const { buildVersion: build } = JSON.parse(first.slice(4));
      assertEquals(build.serverStart, 0);
      assertEquals(build.projectRevision, "release:release-1");
      const ask = (revision: string) =>
        readData(request, `/items/7?${AT_PAGE}`, {
          ...VISIT,
          "x-vf-document-state": JSON.stringify({
            containers: ["root"],
            build: { ...build, projectRevision: revision, projectUpdated: "older" },
          }),
        });
      assertStringIncludes(await ask(build.projectRevision), "200 {");
      assertStringIncludes(await ask("release:previous"), "403");
    });
  });

  it("are left to the document when the one in the browser can't show the page", async () => {
    let visits = 0;
    const middleware: MiddlewareHandler = (c, next) => {
      visits++;
      return c.request.headers.has("x-visit") ? next() : c.text("refused", { status: 401 });
    };
    const files = { "app/page.tsx": page("home"), "app/link/page.tsx": page("link", USE_CLIENT) };
    const site = { name: "document-state", router: "app", environment: "production" } as const;
    await withStoredSite({ ...site, files, middleware }, async (request) => {
      const ask = async (state: unknown, visit: Record<string, string> = VISIT) => {
        const headers = { ...visit, "x-vf-document-state": JSON.stringify(state) };
        visits = 0;
        const answer = await readData(request, `/link?${AT_PAGE}`, headers);
        return [answer.slice(0, 3), visits, answer] as const;
      };
      const data = JSON.parse((await readData(request, `/link?${AT_PAGE}`, VISIT)).slice(4));
      const container = data.isolatedClientPage ? "veryfront-page-island" : "root";
      const build = data.buildVersion;
      const states: [unknown, string][] = [
        [{ containers: [container], build }, "200"],
        [{ containers: [container], build: null }, "200"],
        [{ containers: "root", build: 1 }, "200"],
        [null, "200"],
        [{ containers: [], build }, "403"],
        [{ containers: ["other"], build }, "403"],
        [{ containers: [container], build: { ...build, serverStart: 1 } }, "403"],
        [{ containers: [container], build: { ...build, framework: "0" } }, "403"],
      ];
      for (const [state, status] of states) {
        const name = JSON.stringify(state);
        const [allowed, asked, answer] = await ask(state);
        assertEquals([allowed, asked], [status, status === "200" ? 1 : 0], name);
        // The answer before middleware is the same for everyone.
        const [refused, , text] = await ask(state, {});
        assertEquals(refused, "403", name);
        if (status === "403") assertEquals(text, answer, name);
      }
      const otherPackages = { ...VISIT, "x-veryfront-dependency-pins": "on:other" };
      const [answer, asked] = await ask({ containers: [container], build }, otherPackages);
      assertEquals([answer, asked], ["403", 0]);
    });
  });

  it("follow every redirect of the page, once", async () => {
    let visits = 0;
    const middleware: MiddlewareHandler = (c, next) => {
      visits++;
      if (/session=1/.test(c.request.headers.get("cookie") ?? "")) return next();
      return c.redirect("/login");
    };
    await withMiddleware(middleware, async (request) => {
      assertStringIncludes(
        await readData(request, DATA),
        `200 {"redirect":{"destination":"/login"`,
      );
      assertEquals(visits, 1);
      assertStringIncludes(await readData(request, DATA, { cookie: "session=1" }), '200 {"slug');
    });
  });

  it("read a relative redirect from the address of the page", async () => {
    const middleware: MiddlewareHandler = () => {
      const headers = { location: "login?a=1#b", "set-cookie": "a=1", "clear-site-data": "*" };
      return new Response(null, { status: 302, headers });
    };
    await withMiddleware(middleware, async (request) => {
      const response = await request(`/items/7?${AT_PAGE}`, "GET", ROUTER);
      const { redirect } = await response.json();
      assertEquals(redirect.destination, "/items/login?a=1#b");
      // The browser gives the cookie the path of the page, whose address it requested.
      assertEquals(response.headers.getSetCookie(), ["a=1"]);
      assertEquals(response.headers.get("clear-site-data"), "*");
    });
    // The page itself leads to a path of this site, so the data can't name another host.
    for (
      const target of [
        ".//veryfront.local/a",
        ".//example.com/a",
        "..//example.com/a",
        "x/..//example.com",
        "./\\\\example.com",
      ]
    ) {
      const leave: MiddlewareHandler = () =>
        new Response(null, { status: 302, headers: { location: target } });
      await withMiddleware(leave, async (request) => {
        assertStringIncludes(await readData(request, DATA), "403 ", target);
      });
    }
  });

  it("are not prefetched, so that middleware only runs for a visit", async () => {
    const seen: string[] = [];
    const middleware: MiddlewareHandler = (c, next) => {
      seen.push(new URL(c.request.url).pathname);
      return next();
    };
    await withMiddleware(middleware, async (request) => {
      const prefetch = { "x-veryfront-prefetch": "1" };
      assertStringIncludes(await readData(request, DATA, prefetch), "403 ");
      assertEquals(seen, []);
      assertStringIncludes(await readData(request, DATA), "200 {");
      assertEquals(seen, ["/guide"]);
    });
  });

  it("don't use up an address that has no page", async () => {
    const seen: string[] = [];
    const middleware: MiddlewareHandler = (c, next) => {
      const { pathname } = new URL(c.request.url);
      seen.push(pathname);
      return pathname === "/logout" ? c.redirect("/") : next();
    };
    await withMiddleware(middleware, async (request) => {
      assertStringIncludes(await readData(request, `/logout?${AT_PAGE}`), "403 ");
      const rsc = ["render", "page", "stream"].map((name) => `/_veryfront/rsc/${name}/logout`);
      for (const other of rsc) assertMatch(await readData(request, other), /^(?!200)/, other);
      assertEquals(seen, rsc);
      assertEquals((await request("/logout")).status, 302);
    });
  });
});
