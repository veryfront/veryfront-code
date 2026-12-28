import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { MiddlewarePipeline } from "#veryfront/middleware/core/pipeline/index.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import type { HandlerContext } from "#veryfront/types";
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
    } as unknown as HandlerContext,
    isSharedProxy: false,
    next: () => next(request),
  });

const inWorker: Run = (middleware, request, next = page) =>
  askForPageAddress(
    request.url,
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

/** Refuses the addresses that `matches`, and notes every address it is asked about. */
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
      ["/100%", "/100%"],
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
      const targets = ["/login/", "/admin/?next=1", "https://login.example.com/admin/", "http://["];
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
