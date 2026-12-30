import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { MiddlewarePipeline } from "#veryfront/middleware/core/pipeline/index.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { HandlerContext } from "#veryfront/types";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { getPageAddress, toPageDataAnswer } from "./middleware-address.ts";
import { ProjectMiddlewareRuntime } from "./project-middleware.ts";
import { runMiddlewareInWorker } from "./worker-middleware.ts";
import { connectWorkerMiddleware } from "./worker-middleware.test-helpers.ts";

const SITE = "https://example.com";
const pathOf = (url: string) => new URL(url).pathname;

type Next = (request: Request) => Promise<Response>;
type Run = (
  middleware: MiddlewareHandler,
  request: Request,
  next?: Next,
) => Promise<Response | undefined>;

const page: Next = (request) => Promise.resolve(new Response(`page ${pathOf(request.url)}`));

const inServer: Run = (middleware, request, next = page) =>
  new ProjectMiddlewareRuntime({ loadMiddleware: () => Promise.resolve([middleware]) }).execute({
    request,
    handlerContext: {
      projectDir: "/app",
      adapter: createMockAdapter(),
      isLocalProject: true,
      config: { middleware: { normalizeUrl: true } },
    } as unknown as HandlerContext,
    isSharedProxy: false,
    next: () => next(request),
  });

const inWorker: Run = (middleware, request, next = page) =>
  runMiddlewareInWorker({
    run: connectWorkerMiddleware(middleware),
    sourceFile: "middleware.ts",
    request,
    url: getPageAddress(request.url),
    identity: null,
    next: () => next(request),
  });

/** Refuses the addresses for which `matches` is true, and notes every address it is asked about. */
function refuse(matches: (path: string) => boolean, asked: string[] = []): MiddlewareHandler {
  return (c, next) => {
    const path = pathOf(c.request.url);
    asked.push(path);
    return matches(path) ? c.text("refused", { status: 403 }) : next();
  };
}

describe("page address", () => {
  it("encodes only what needs it", () => {
    const addresses = [
      ["/items/%37", "/items/7"],
      ["/%61pi/%7Euser/a%2Eb/", "/api/~user/a.b"],
      ["/page%3A7", "/page:7"],
      ["/caf%c3%a9", "/caf%C3%A9"],
      ["/a%2fb%5c%20%25%3f%23%00%7b", "/a%2Fb%5C%20%25%3F%23%00%7B"],
      ["/%2537", "/%2537"],
      ["/100%", "/100%25"],
      ["/%FF/%ff/%25FF", "/%25FF/%25ff/%25FF"],
      ["/%37%/%37", "/%2537%25/7"],
      ["/a^b", "/a%5Eb"],
      ["/?q=%37", "/?q=%37"],
    ];
    for (const [requested, own] of addresses) {
      const address = getPageAddress(`${SITE}${requested}`);
      assertEquals(address, `${SITE}${own}`);
      assertEquals(getPageAddress(address), address);
    }
  });

  it("leaves out slashes that routes ignore", () => {
    const addresses = [
      ["/", "/"],
      ["/guide", "/guide"],
      ["/guide/", "/guide"],
      ["/guide/?q=a%20b", "/guide?q=a%20b"],
      ["/a%2Fb/", "/a%2Fb"],
      ["/guide//", "/guide"],
      ["//files//a", "/files/a"],
      ["//", "/"],
    ];
    for (const [requested, own] of addresses) {
      assertEquals(getPageAddress(`${SITE}${requested}`), `${SITE}${own}`);
    }
  });
});

for (const [place, run] of [["the server", inServer], ["the project worker", inWorker]] as const) {
  const open = async (middleware: MiddlewareHandler, path: string, next?: Next) => {
    const response = await run(middleware, new Request(`${SITE}${path}`), next);
    return [response?.status, response?.headers.get("location") ?? await response?.text()];
  };

  describe(`address that middleware checks in ${place}`, () => {
    it("is the same with and without a trailing slash", async () => {
      const asked: string[] = [];
      const exact = refuse((path) => path === "/admin", asked);
      assertEquals(await open(exact, "/admin"), [403, "refused"]);
      assertEquals(await open(exact, "/admin/"), [403, "refused"]);
      assertEquals(await open(exact, "/api/admin/"), [200, "page /api/admin/"]);
      assertEquals(asked, ["/admin", "/admin", "/api/admin"]);

      const below = refuse((path) => path.startsWith("/admin/"));
      assertEquals(await open(below, "/admin/users/"), [403, "refused"]);
      // The same page, so the same answer.
      assertEquals(await open(below, "/admin"), [200, "page /admin"]);
      assertEquals(await open(below, "/admin/"), [200, "page /admin/"]);
    });

    it("decides whether path-specific middleware runs", async () => {
      const pipeline = new MiddlewarePipeline().useFor(/^\/admin$/, refuse(() => true));
      assertEquals(await open(pipeline.compose(), "/admin/"), [403, "refused"]);
    });

    it("comes with the requested address", async () => {
      const removeSlash: MiddlewareHandler = (c, next) => {
        const requested = new URL(String(c.get("originalUrl")));
        if (!requested.pathname.endsWith("/")) return next();
        return c.redirect(c.request.url, 308);
      };
      assertEquals(await open(removeSlash, "/guide/?a=1"), [308, `${SITE}/guide?a=1`]);
      assertEquals(await open(removeSlash, "/guide?a=1"), [200, "page /guide"]);
    });

    it("leaves a redirect as it is written and never asks again", async () => {
      const targets = [
        ["/login/", "login", "./", "?a=1", "#top", "//other.example/x", "http://["],
        ["/docs/guide/", "/docs/guide/#section", "/docs/guide/?a=1", `${SITE}/docs/guide/`],
        ["https://login.example.com/docs/guide/", "https://user:pass@example.com/docs/guide/"],
      ].flat();
      for (const method of ["GET", "POST"]) {
        for (const status of [301, 302, 303, 307, 308]) {
          for (const target of targets) {
            const asked: string[] = [];
            const redirect: MiddlewareHandler = (c) => {
              asked.push(pathOf(c.request.url));
              return new Response("moved", {
                status,
                headers: [["location", target], ["set-cookie", "a=1"], ["set-cookie", "b=2"]],
              });
            };
            const response = await run(redirect, new Request(`${SITE}/docs/guide/`, { method }));
            assertEquals([response?.status, response?.headers.get("location")], [status, target]);
            assertEquals(response?.headers.getSetCookie(), ["a=1", "b=2"]);
            assertEquals(await response?.text(), "moved");
            assertEquals(asked, ["/docs/guide"]);
          }
        }
      }
    });

    it("stays the page's own when the request names the redirect", async () => {
      type Target = (url: URL, request: Request, original: string) => string | null | undefined;
      const next: Target = (url) => url.searchParams.get("next");
      const folder: Target = (url) => `/${url.searchParams.get("lang")}/`;
      const rawQuery: Target = (url) => decodeURIComponent(url.search.slice(1));
      const firstName: Target = (url) => [...url.searchParams.keys()][0];
      const referer: Target = (_url, request) => request.headers.get("referer");
      const cookie: Target = (_url, request) => request.headers.get("cookie")?.split("=")[1];
      const originalUrl: Target = (_url, _request, original) => original;
      const originalPath: Target = (_url, _request, original) => pathOf(original);
      const cases: [own: string, requested: string, target: Target, from?: string][] = [
        ["/admin", "/admin/", cookie, "/admin/"],
        ["/admin", "/admin/", cookie, `${SITE}/admin/`],
        ["/admin", "/admin/", originalUrl],
        ["/admin", "/admin/", originalPath],
        ["/admin", "/%61dmin/?a=1", originalUrl],
        ["/admin", "/admin/", referer, `${SITE}/admin/`],
        ["/admin", "/admin/", referer, "/admin/"],
        ["/admin", "/admin/", referer, "https:admin/"],
        ["/admin", "/admin/", referer, "https:/admin/"],
        ["/api/items/7", "/api/items/7/", referer, "https:7/"],
        ["/admin", "/admin/?next=/admin/", next],
        ["/admin", "/admin/?next=%2Fadmin%2F", next],
        ["/admin", "/admin/?next=%5Cadmin%5C", next],
        ["/admin", "/admin/?next=%23", next],
        ["/admin", "/admin/?next=./", next],
        ["/admin", "/admin/?signin=1", () => "?signin=1"],
        ["/admin", "/admin/", () => "./"],
        ["/admin", "/admin/", () => "http://example.com/admin/"],
        ["/admin", "/admin/", () => "https://user:pass@example.com/admin/"],
        ["/admin", "/admin/?lang=admin", folder],
        ["/admin", "/admin/?lang=ad%09min", folder],
        ["/7", "/%37/?lang=%2537", folder],
        ["/admin", "/admin/?/admin/", rawQuery],
        ["/admin", "/admin/?%2Fadmin%2F", rawQuery],
        ["/admin", "/admin/?/admin/", firstName],
        ["/api/items/7", "/api/items/%37?next=%2537", next],
        ["/api/items/7", "/api/items/%37?next=%09%2537", next],
        ["/api/items/7", "/api/items/%37?next=%09https:%2537", next],
        [
          "/api/items/https:7",
          "/api/items/https:%37?next=https:%2537",
          (url) => `./${url.searchParams.get("next")}`,
        ],
        ["/api/items/x=7", "/api/items/x=%37?x=%2537", rawQuery],
        ["/api/items/a+7", "/api/items/a+%37?a+%2537", rawQuery],
      ];
      const opened: string[] = [];
      for (const [own, requested, target, from] of cases) {
        const asked: string[] = [];
        const redirect: MiddlewareHandler = (c, next) => {
          const url = new URL(c.request.url);
          asked.push(url.pathname);
          if (url.pathname !== own) return next();
          return c.redirect(target(url, c.request, String(c.get("originalUrl"))) ?? "/login");
        };
        const headers: HeadersInit = from ? { referer: from, cookie: `return_to=${from}` } : {};
        const response = await run(redirect, new Request(`${SITE}${requested}`, { headers }));
        if (response?.status !== 302 || asked.length !== 1) {
          opened.push(`${requested} ${from ?? ""}`);
        }
      }
      assertEquals(opened, []);
    });

    it("runs the page at most once", async () => {
      let opened = 0;
      const late: MiddlewareHandler = async (c, next) => {
        await next();
        return c.redirect(`${SITE}/guide/`);
      };
      const answer = await open(late, "/guide/", () => {
        opened++;
        return Promise.resolve(new Response("page"));
      });
      assertEquals([answer, opened], [[302, `${SITE}/guide/`], 1]);
    });

    it("leaves the page's own redirect as it is", async () => {
      const redirect: Next = () =>
        Promise.resolve(new Response(null, { status: 302, headers: { location: "next" } }));
      const pass: MiddlewareHandler = (_c, next) => next();
      assertEquals(await open(pass, "/docs/guide/", redirect), [302, "next"]);
    });

    it("keeps method, headers and body, and uses a one-time token once", async () => {
      const tokens = new Set(["token-1"]);
      const seen: string[] = [];
      const spend: MiddlewareHandler = async (c, next) => {
        seen.push(`${c.request.method} ${await c.request.text()}`);
        const isValid = tokens.delete(c.request.headers.get("x-csrf") ?? "");
        return isValid ? next() : c.text("used", { status: 403 });
      };
      const response = await run(
        spend,
        new Request(`${SITE}/api/order/`, {
          method: "POST",
          headers: { "x-csrf": "token-1" },
          body: "order",
        }),
        async (request) => new Response(`${request.url} ${await request.text()}`),
      );
      assertEquals(await response?.text(), `${SITE}/api/order/ order`);
      assertEquals(seen, ["POST order"]);
    });
  });
}

describe("redirect that adds the slash", () => {
  it("is logged once for each project and path, without the query", async () => {
    const entries: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => entries.push(entry));
    try {
      const runtime = new ProjectMiddlewareRuntime({
        loadMiddleware: () =>
          Promise.resolve([
            async (c, next) => {
              const path = pathOf(c.request.url);
              if (path === "/") return c.redirect("/?lang=en");
              if (path === "/away") return c.redirect("/login/");
              if (path === "/www") return c.redirect("https://www.example.com/www/");
              if (path === "/folder") return c.redirect("./");
              if (path === "/late") {
                await next();
                return c.redirect("/late/");
              }
              if (path === "/bare") return c.redirect("/bare");
              if (path === "/page") return next();
              return c.redirect(`${path}/?q=private`);
            },
          ]),
      });
      const open = (projectId: string, address: string) =>
        runtime.execute({
          request: new Request(`${SITE}${address}`),
          handlerContext: {
            projectDir: "/app",
            projectId,
            adapter: createMockAdapter(),
            isLocalProject: true,
            config: { middleware: { normalizeUrl: true } },
          } as unknown as HandlerContext,
          isSharedProxy: false,
          next: () =>
            Promise.resolve(
              new Response(null, { status: 302, headers: { location: "/page/" } }),
            ),
        });
      await open("one", "/search/?q=private");
      await open("one", "/search/?q=private");
      await open("one", "/search/");
      await open("one", "/list/?q=private");
      await open("two", "/search/?q=private");
      await open("long", `/${"a".repeat(1_000)}/?q=private`);
      await open("three", "/list");
      for (
        const path of ["/", "/away/", "/bare/", "/page", "/www/", "/folder", "/folder/", "/late"]
      ) await open("three", path);
      for (let index = 0; index < 60; index++) await open("many", `/${index}/?q=private`);
    } finally {
      unsubscribe();
    }
    const warnings = entries.filter((entry) => entry.message.includes("Middleware adds a slash"));
    const logged = warnings.map(({ context }) => `${context?.projectId} ${context?.path}`);
    assertEquals(logged.slice(0, 7), [
      "one /search",
      "one /list",
      "two /search",
      `long /${"a".repeat(199)}`,
      "three /list",
      "three /folder",
      "three /late",
    ]);
    assertEquals(logged.length, 57);
    assertEquals(JSON.stringify(warnings).includes("private"), false);
  });

  it("names the document's packages in a redirect, which the browser compares", async () => {
    const headers = { "x-veryfront-dependency-pins": "on:abc" };
    const request = new Request(`${SITE}/_veryfront/page-data/old.json`, { headers });
    const redirect = Response.redirect(`${SITE}/new`);
    const answer = toPageDataAnswer(redirect, false, request, `${SITE}/old`);
    assertEquals((await answer?.json())?.dependencyPinningCacheKey, "on:abc");
  });
});

for (const [place, run] of [["server", inServer], ["worker", inWorker]] as const) {
  describe(`middleware cache defaults in ${place}`, () => {
    const headers = {
      "content-type": "text/plain",
      "cache-control": "public, max-age=3600",
      "cdn-cache-control": "max-age=7200",
      etag: '"file-v1"',
    };
    const allow: MiddlewareHandler = (_c, next) => next();
    for (const path of ["/file.txt", "/index.html", "/guide", "/asset.js"]) {
      for (const method of ["GET", "HEAD"]) {
        for (const status of [200, 304]) {
          it(`revalidates ${method} ${path} with status ${status}`, async () => {
            const response = await run(
              allow,
              new Request(`${SITE}${path}`, { method }),
              () => Promise.resolve(new Response(null, { status, headers })),
            );
            assertEquals(response?.status, status);
            assertEquals(response?.headers.get("cache-control"), "private, no-cache");
            assertEquals(response?.headers.has("cdn-cache-control"), false);
            assertEquals(response?.headers.get("etag"), headers.etag);
          });
        }
      }
    }
    it("keeps unmatched pipeline headers byte-identical", async () => {
      const scoped = new MiddlewarePipeline().useFor(/^\/members\//, allow).compose();
      const response = await run(
        scoped,
        new Request(`${SITE}/file.txt`),
        () => Promise.resolve(new Response("file", { headers })),
      );
      assertEquals([...response!.headers], [...new Headers(headers)]);
      assertEquals(await response!.text(), "file");
    });
    it("keeps an explicit middleware cache policy", async () => {
      const middleware: MiddlewareHandler = async (_c, next) => {
        const response = await next();
        response?.headers.set("cache-control", "public, max-age=10");
        return response;
      };
      const response = await run(
        middleware,
        new Request(`${SITE}/file.txt`),
        () => Promise.resolve(new Response("file", { headers })),
      );
      assertEquals(response?.headers.get("cache-control"), "public, max-age=10");
    });
    it("checks middleware again before answering a conditional request", async () => {
      let allowed = true;
      let calls = 0;
      const middleware: MiddlewareHandler = (_c, next) => {
        calls++;
        return allowed ? next() : new Response("refused", { status: 403 });
      };
      const first = await run(
        middleware,
        new Request(`${SITE}/file.txt`),
        () => Promise.resolve(new Response("file", { headers })),
      );
      assertEquals(first?.headers.get("cache-control"), "private, no-cache");
      await first?.body?.cancel();
      allowed = false;
      const second = await run(
        middleware,
        new Request(`${SITE}/file.txt`, {
          headers: { "if-none-match": headers.etag },
        }),
      );
      assertEquals(second?.status, 403);
      assertEquals(calls, 2);
    });
    it("retains stream transformation directives while requiring revalidation", async () => {
      const response = await run(
        allow,
        new Request(`${SITE}/api/events`),
        () =>
          Promise.resolve(
            new Response("data: hello\n\n", {
              headers: {
                "content-type": "text/event-stream",
                "cache-control": "no-cache, no-transform",
              },
            }),
          ),
      );
      assertEquals(response?.headers.get("cache-control"), "private, no-cache, no-transform");
      assertEquals(await response?.text(), "data: hello\n\n");
    });
    it("revalidates API responses with downstream shared-cache policies", async () => {
      const response = await run(
        allow,
        new Request(`${SITE}/api/items`),
        () =>
          Promise.resolve(
            new Response("[]", {
              headers: { "cache-control": "public, s-maxage=600, no-transform" },
            }),
          ),
      );
      assertEquals(response?.headers.get("cache-control"), "private, no-cache, no-transform");
      assertEquals(await response?.text(), "[]");
    });
    it("keeps an explicit middleware policy on page data", async () => {
      const response = await run(
        async (_c, next) => {
          const response = await next();
          response?.headers.set("cache-control", "public, max-age=10");
          return response;
        },
        new Request(`${SITE}/guide`),
        () =>
          Promise.resolve(
            new Response("{}", {
              headers: { "cache-control": "public, max-age=3600" },
            }),
          ),
      );
      const data = toPageDataAnswer(
        response,
        true,
        new Request(`${SITE}/_veryfront/page-data/guide.json`),
        `${SITE}/guide`,
      );
      assertEquals(data?.headers.get("cache-control"), "public, max-age=10");
      assertEquals(await data?.text(), "{}");
    });
    it("revalidates hashed assets even when a CDN has its own freshness policy", async () => {
      const response = await run(
        allow,
        new Request(`${SITE}/app.ea52b8.js`),
        () =>
          Promise.resolve(
            new Response(null, {
              headers: {
                "cache-control": "private, max-age=31536000, immutable",
                "example-cdn-cache-control": "max-age=600",
                "surrogate-control": "max-age=600",
              },
            }),
          ),
      );
      assertEquals(response?.headers.get("cache-control"), "private, no-cache");
      assertEquals(response?.headers.has("example-cdn-cache-control"), false);
      assertEquals(response?.headers.has("surrogate-control"), false);
    });
    it("keeps the location and status of responses with immutable headers", async () => {
      const response = await run(
        allow,
        new Request(`${SITE}/old`),
        () => Promise.resolve(Response.redirect(`${SITE}/new`, 307)),
      );
      assertEquals(response?.status, 307);
      assertEquals(response?.headers.get("location"), `${SITE}/new`);
      assertEquals(response?.headers.get("cache-control"), "private, no-cache");
    });
    it("retains no-store downstream policies", async () => {
      const response = await run(
        allow,
        new Request(`${SITE}/file.txt`),
        () =>
          Promise.resolve(
            new Response("file", { headers: { ...headers, "cache-control": "no-store" } }),
          ),
      );
      assertEquals(response?.headers.get("cache-control"), "no-store");
      assertEquals(response?.headers.has("cdn-cache-control"), false);
    });
  });
}
