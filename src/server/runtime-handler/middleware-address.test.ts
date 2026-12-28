import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { MiddlewarePipeline } from "#veryfront/middleware/core/pipeline/index.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import type { HandlerContext } from "#veryfront/types";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { askForPageAddress, getPageAddress } from "./middleware-address.ts";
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
      adapter: { fs: {}, env: { toObject: () => ({}) } },
      isLocalProject: true,
      config: { middleware: { normalizeUrl: true } },
    } as unknown as HandlerContext,
    isSharedProxy: false,
    next: () => next(request),
  });

const inWorker: Run = (middleware, request, next = page) =>
  askForPageAddress(
    request,
    (url, next) =>
      runMiddlewareInWorker({
        run: connectWorkerMiddleware(middleware),
        sourceFile: "middleware.ts",
        request,
        url,
        identity: null,
        next,
      }),
    () => next(request),
  );

/** Refuses the addresses for which `matches` is true, and notes every address it is asked about. */
function refuse(matches: (path: string) => boolean, asked: string[] = []): MiddlewareHandler {
  return (c, next) => {
    const path = pathOf(c.request.url);
    asked.push(path);
    return matches(path) ? c.text("refused", { status: 403 }) : next();
  };
}

const addSlash: MiddlewareHandler = (c, next) => {
  const url = new URL(c.request.url);
  if (url.pathname.endsWith("/")) return next();
  url.pathname += "/";
  return c.redirect(url.href, 308);
};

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

    it("is the requested one when middleware asks for the slash", async () => {
      assertEquals(await open(addSlash, "/guide?a=1"), [308, `${SITE}/guide/?a=1`]);
      assertEquals(await open(addSlash, "/guide/?a=1"), [200, "page /guide/"]);

      const asked: string[] = [];
      const withSlash = refuse((path) => path === "/admin/", asked);
      const both: MiddlewareHandler = (c, next) =>
        addSlash(c, () => withSlash(c, next) as Promise<Response | undefined>);
      assertEquals(await open(both, "/admin/"), [403, "refused"]);
      assertEquals(asked, ["/admin/"]);
    });

    it("stays the page's own when middleware redirects elsewhere", async () => {
      const targets = [
        "/login/",
        "/admin/?next=1",
        "https://user:pass@example.com/admin/",
        "https://example.com:8443/admin/",
        "https://login.example.com/admin/",
        "http://[",
      ];
      for (const target of targets) {
        let asked = 0;
        const redirect: MiddlewareHandler = (c) => {
          asked++;
          return c.redirect(target);
        };
        assertEquals(await open(redirect, "/admin/"), [302, target]);
        assertEquals(asked, 1);
      }
    });

    it("is the same for the page a visitor came from", async () => {
      const sendBack: MiddlewareHandler = (c, next) => {
        if (pathOf(c.request.url) !== "/admin") return next();
        return c.redirect(c.request.headers.get("referer") ?? "/login");
      };
      const openFrom = async (referer: string) => {
        const request = new Request(`${SITE}/admin/`, { headers: { referer } });
        return (await run(sendBack, request))?.headers.get("location");
      };
      assertEquals(await openFrom(`${SITE}/admin/`), `${SITE}/admin`);
      assertEquals(await openFrom("/admin/"), "/login");
      assertEquals(await openFrom("https:admin/"), "https://admin/");
      assertEquals(await openFrom("https:/admin/"), "https://admin/");
      assertEquals(await openFrom("https://other.example/a/"), "https://other.example/a");
    });

    it("stays the page's own when the request names the redirect", async () => {
      type Target = (url: URL, request: Request) => string | null | undefined;
      const next: Target = (url) => url.searchParams.get("next");
      const folder: Target = (url) => `/${url.searchParams.get("lang")}/`;
      const rawQuery: Target = (url) => decodeURIComponent(url.search.slice(1));
      const firstName: Target = (url) => [...url.searchParams.keys()][0];
      const referer: Target = (_url, request) => request.headers.get("referer");
      const cases: [own: string, requested: string, target: Target, referer?: string][] = [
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
        ["/api/items/7", "/api/items/%37?next=%01%2537", next],
        ["/api/items/7", "/api/items/%37?next=%01https:%2537", next],
        ["/api/items/%C2%A07", "/api/items/%C2%A0%37?next=%C2%A0%2537", next],
        [
          "/api/items/https:7",
          "/api/items/https:%37?next=https:%2537",
          (url) => `./${next(url, new Request(url))}`,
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
          return url.pathname === own ? c.redirect(target(url, c.request) ?? "/login") : next();
        };
        const headers: HeadersInit = from ? { referer: from } : {};
        const response = await run(redirect, new Request(`${SITE}${requested}`, { headers }));
        if (response?.status !== 302 || asked.length !== 1) {
          opened.push(`${requested} ${from ?? ""}`);
        }
      }
      assertEquals(opened, []);
    });

    it("is the requested one only for the exact slash form with the same query", async () => {
      const redirectTo = async (requested: string, target: string) => {
        const redirect: MiddlewareHandler = (c, next) =>
          pathOf(c.request.url).endsWith("/") ? next() : c.redirect(target);
        return (await open(redirect, requested))[0];
      };
      assertEquals(await redirectTo("/search/?a=1&b=2", "/search/?a=1&b=2"), 200);
      const queries = ["", "?b=2&a=1", "?a=1", "?a=1&b=2&c=3", "?a=1&b=2&b=2", "?a=%31&b=2"];
      for (const query of queries) {
        assertEquals(await redirectTo("/search/?a=1&b=2", `/search/${query}`), 302, query);
      }
      assertEquals(await redirectTo("/search/", "/search/?a=1"), 302);
      assertEquals(await redirectTo("/search//", "/search//"), 302);
    });

    it("leads to one redirect when middleware adds the slash without the query", async () => {
      const dropQuery: MiddlewareHandler = (c, next) => {
        const path = pathOf(c.request.url);
        return path.endsWith("/") ? next() : c.redirect(`${path}/`, 308);
      };
      assertEquals(await open(dropQuery, "/search/?q=x"), [308, "/search/"]);
      assertEquals(await open(dropQuery, "/search/"), [200, "page /search/"]);
      assertEquals(await open(addSlash, "/search/?q=x"), [200, "page /search/"]);
    });

    it("gets a final answer the second time", async () => {
      for (const target of ["/login", "/guide/", "/guide"]) {
        const asked: string[] = [];
        const redirect: MiddlewareHandler = (c) => {
          const path = pathOf(c.request.url);
          asked.push(path);
          return c.redirect(path === "/guide" ? "/guide/" : target);
        };
        assertEquals(await open(redirect, "/guide/"), [302, target]);
        assertEquals(asked, ["/guide", "/guide/"]);
      }
      const refuseSlash = refuse((path) => path === "/guide/");
      const both: MiddlewareHandler = (c, next) =>
        addSlash(c, () => refuseSlash(c, next) as Promise<Response | undefined>);
      assertEquals(await open(both, "/guide/"), [403, "refused"]);
    });

    it("is the requested one when middleware adds the slash to the last segment", async () => {
      const addToSegment: MiddlewareHandler = (c, next) => {
        const path = pathOf(c.request.url);
        return path.endsWith("/") ? next() : c.redirect(`${path.split("/").pop()}/`, 308);
      };
      assertEquals(await open(addToSegment, "/docs/guide/"), [200, "page /docs/guide/"]);
      for (const path of ["/docs//guide/", "/docs/%67uide/"]) {
        assertEquals(await open(addToSegment, path), [308, "/docs/guide/"]);
      }
    });

    it("is where a relative redirect starts", async () => {
      const targets = [
        ["login", "/docs/login"],
        ["./", "/docs/"],
        ["#top", "/docs/guide#top"],
        ["?a=1", "/docs/guide?a=1"],
        ["..//other.example/x", "/other.example/x"],
        ["..\\\\other.example/x", "/other.example/x"],
      ];
      for (const [target = "", expected] of targets) {
        const redirect: MiddlewareHandler = (c) => {
          const response = c.redirect(target);
          response.headers.append("set-cookie", "a=1");
          response.headers.append("set-cookie", "b=2");
          return response;
        };
        const response = await run(redirect, new Request(`${SITE}/docs/guide/`));
        assertEquals(response?.headers.get("location"), expected);
        assertEquals(response?.headers.getSetCookie(), ["a=1", "b=2"]);
        assertEquals(await open(redirect, "/docs/guide"), [302, target]);
      }
      // A page answers for the address that was requested.
      const pass: MiddlewareHandler = (_c, next) => next();
      const fromPage: Next = () =>
        Promise.resolve(new Response(null, { status: 302, headers: { location: "next" } }));
      assertEquals(await open(pass, "/docs/guide/", fromPage), [302, "/docs/guide/next"]);
      assertEquals(await open(pass, "/docs/guide", fromPage), [302, "next"]);
    });

    it("keeps an answer that continues with another request", async () => {
      const codes = new Set(["code-1"]);
      const verify: MiddlewareHandler = async (c, next) => {
        if (c.request.method !== "POST") return next();
        const isValid = codes.delete(await c.request.text());
        if (!isValid) return c.text("used", { status: 403 });
        return new Response(null, {
          status: 303,
          headers: { location: String(c.get("originalUrl")), "set-cookie": "session=1" },
        });
      };
      const response = await run(
        verify,
        new Request(`${SITE}/verify/`, { method: "POST", body: "code-1" }),
      );
      assertEquals([response?.status, response?.headers.get("set-cookie")], [303, "session=1"]);
    });

    it("does not wait for the body of the redirect", async () => {
      const kept: Response[] = [];
      const copied: MiddlewareHandler = (c, next) => {
        if (new URL(c.request.url).pathname.endsWith("/")) return next();
        const chunks = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let index = 0; index < 10; index++) controller.enqueue(new Uint8Array(1024));
            controller.close();
          },
        });
        const redirect = new Response(chunks, {
          status: 308,
          headers: { location: `${c.request.url}/` },
        });
        kept.push(redirect);
        return redirect.clone();
      };
      assertEquals(await open(copied, "/guide/"), [200, "page /guide/"]);
      assertEquals(kept.length, 1);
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

    it("starts a redirect after the page from the address that its author saw", async () => {
      const late: MiddlewareHandler = async (c, next) => {
        await next();
        return c.redirect("login");
      };
      assertEquals(await open(late, "/docs/guide/"), [302, "/docs/login"]);

      const redirect: Next = () =>
        Promise.resolve(new Response(null, { status: 302, headers: { location: "login" } }));
      const mark: MiddlewareHandler = async (_c, next) => {
        const response = new Response(null, await next());
        response.headers.set("x-seen", "1");
        return response;
      };
      const pass: MiddlewareHandler = (_c, next) => next();
      const addQuery: MiddlewareHandler = async (_c, next) => {
        const response = new Response(null, await next());
        response.headers.set("location", `${response.headers.get("location")}?from=1`);
        return response;
      };
      for (
        const [middleware, expected] of [
          [pass, "/docs/guide/login"],
          [mark, "/docs/guide/login"],
          [addQuery, "/docs/guide/login?from=1"],
          // Both write the same words, each for the address it saw.
          [late, "/docs/login"],
        ] as const
      ) {
        const response = await run(middleware, new Request(`${SITE}/docs/guide/`), redirect);
        assertEquals([response?.status, response?.headers.get("location")], [302, expected]);
      }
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

    it("keeps the body for the second question", async () => {
      const readFirst: MiddlewareHandler = async (c, next) => {
        const body = await c.request.text();
        return body === "order" ? addSlash(c, next) : c.text("no body", { status: 400 });
      };
      const response = await run(
        readFirst,
        new Request(`${SITE}/api/order/`, { method: "POST", body: "order" }),
        async (request) => new Response(await request.text()),
      );
      assertEquals([response?.status, await response?.text()], [200, "order"]);
    });
  });
}

describe("redirect that adds the slash and changes the address", () => {
  it("is logged once for each project and path, without the query", async () => {
    const entries: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => entries.push(entry));
    try {
      const runtime = new ProjectMiddlewareRuntime({
        loadMiddleware: () =>
          Promise.resolve([
            (c, next) => {
              const path = pathOf(c.request.url);
              if (path.endsWith("/")) return next();
              if (path === "/www") return c.redirect("https://www.example.com/www/");
              if (path === "/@me") return c.redirect("/%40me/");
              return c.redirect(path === "/away" ? "/login/" : `${path}/`);
            },
          ]),
      });
      const open = (projectId: string, address: string) =>
        runtime.execute({
          request: new Request(`${SITE}${address}`),
          handlerContext: {
            projectDir: "/app",
            projectId,
            adapter: { fs: {}, env: { toObject: () => ({}) } },
            isLocalProject: true,
            config: { middleware: { normalizeUrl: true } },
          } as unknown as HandlerContext,
          isSharedProxy: false,
          next: () => Promise.resolve(new Response("page")),
        });
      await open("one", "/search/?q=private");
      await open("one", "/search/?q=private");
      await open("one", "/search/");
      await open("one", "/list/?q=private");
      await open("two", "/search/?q=private");
      await open("long", `/${"a".repeat(1_000)}/?q=private`);
      await open("three", "/www/");
      await open("three", "/@me/?q=private");
      await open("three", "/%61way/");
      await open("three", "/%6cist/?q=private");
      await open("four", "/%61bout/");
      await open("three", "/list/");
      for (let index = 0; index < 60; index++) await open("many", `/${index}/?q=private`);
    } finally {
      unsubscribe();
    }
    const warnings = entries.filter((entry) => entry.message.includes("changes the rest of it"));
    const logged = warnings.map(({ context }) =>
      `${context?.projectId} ${context?.path} ${context?.changes}`
    );
    assertEquals(logged.slice(0, 7), [
      "one /search query",
      "one /list query",
      "two /search query",
      `long /${"a".repeat(199)} query`,
      "three /www origin",
      "three /@me encoding,query",
      "three /list query",
    ]);
    assertEquals(logged.length, 57);
    assertEquals(JSON.stringify(warnings).includes("private"), false);
  });
});
