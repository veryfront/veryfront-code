/**
 * Without `middleware.normalizeUrl`, root middleware gets each request as the
 * visitor wrote it, and its answer reaches the visitor as it is. This holds in the
 * server and in the project's own process.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { ProjectMiddlewareRuntime } from "#veryfront/server/runtime-handler/project-middleware.ts";
import { connectWorkerMiddleware } from "#veryfront/server/runtime-handler/worker-middleware.test-helpers.ts";
import type { HandlerContext } from "#veryfront/types";

const SITE = "https://example.com";
const PLACES = ["server", "worker"] as const;
type Place = typeof PLACES[number];

/** Settings that send a hosted project's middleware to its own process. */
const WORKER_ENV = {
  WORKER_ISOLATION_ENABLED: "1",
  WORKER_ISOLATION_MIDDLEWARE: "1",
  WORKER_ISOLATION_PROCESS: "1",
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/false",
};

async function send(
  place: Place,
  middleware: MiddlewareHandler,
  request: Request,
  config: HandlerContext["config"] = {},
): Promise<Response | undefined> {
  const projectDir = "/address-setting";
  const adapter = createMockAdapter();
  adapter.fs.files.set(`${projectDir}/middleware.ts`, "export default () => {};");
  let usedWorker = false;
  const runtime = new ProjectMiddlewareRuntime({
    loadMiddleware: () => Promise.resolve([middleware]),
    prepareWorkerMiddleware: () => {
      usedWorker = true;
      return Promise.resolve(connectWorkerMiddleware(middleware));
    },
  });
  const isWorker = place === "worker";
  const handlerContext = {
    projectDir,
    adapter,
    config,
    isLocalProject: !isWorker,
    ...(isWorker ? { prepareHostedConfigContext: () => {} } : {}),
  } as unknown as HandlerContext;
  const response = await withEnv(isWorker ? WORKER_ENV : {}, () =>
    runtime.execute({
      request,
      handlerContext,
      isSharedProxy: false,
      next: async () => new Response(`page ${request.url} ${await request.text()}`),
    }));
  assertEquals(usedWorker, isWorker);
  return response;
}

/** Ways to write one character or a part of one. Pairs of them make up the addresses. */
const PIECES = [
  "7",
  "%37",
  "%",
  "%25",
  "%2f",
  "%FF",
  "%25FF",
  "%c3%a9",
  "é",
  "^",
  "%5e",
  "[",
  "%40",
];
const ADDRESSES = [
  ...["/", "//", "/admin", "/admin/", "/admin//", "//admin/", "/%61dmin/", "/en/", "/a/./b/../"],
  ...["/admin/?a=%37", "/search/?q=x", "/search/?", "/docs//guide/", "/api/items/%37"],
  ...PIECES.flatMap((first) => PIECES.map((second) => `/items/${first}${second}/`)),
];

for (const place of PLACES) {
  describe(`address that middleware gets by default in the ${place}`, () => {
    it("is the requested one, with the headers as they were sent", async () => {
      for (const address of ADDRESSES) {
        const request = new Request(`${SITE}${address}`, {
          headers: { referer: `${SITE}/%61dmin//` },
        });
        const show: MiddlewareHandler = (c) =>
          c.json([c.request.url, c.request.headers.get("referer"), c.get("originalUrl") ?? null]);
        const response = await send(place, show, request);
        assertEquals(await response?.json(), [request.url, `${SITE}/%61dmin//`, null], address);
      }
    });

    it("leaves redirects as middleware wrote them, after one question", async () => {
      const targets = ["guide/", "./", "?a=1", "/admin/", `${SITE}/admin/`, "..//other.example/x"];
      for (const address of ["/admin/", "//admin//", "/%61dmin/?a=1"]) {
        for (const target of targets) {
          let asked = 0;
          const redirect: MiddlewareHandler = (c) => {
            asked++;
            return c.redirect(target);
          };
          const response = await send(place, redirect, new Request(`${SITE}${address}`));
          const answer = [response?.status, response?.headers.get("location"), asked];
          assertEquals(answer, [302, target, 1], address);
        }
      }
    });

    it("keeps checks that are written with a slash", async () => {
      const refuseSlash: MiddlewareHandler = (c, next) =>
        new URL(c.request.url).pathname === "/admin/" ? c.text("refused", { status: 403 }) : next();
      assertEquals((await send(place, refuseSlash, new Request(`${SITE}/admin/`)))?.status, 403);
      assertEquals((await send(place, refuseSlash, new Request(`${SITE}/admin`)))?.status, 200);

      const addLanguage: MiddlewareHandler = (c, next) => {
        const { pathname } = new URL(c.request.url);
        return pathname.startsWith("/en/") ? next() : c.redirect(`/en${pathname}`);
      };
      assertEquals((await send(place, addLanguage, new Request(`${SITE}/en/`)))?.status, 200);

      const verify: MiddlewareHandler = (c, next) =>
        c.request.headers.get("x-signature") === `signed ${c.request.url}`
          ? next()
          : c.text("invalid", { status: 401 });
      const url = `${SITE}/api/hook/`;
      const init = { method: "POST", body: "event", headers: { "x-signature": `signed ${url}` } };
      const response = await send(place, verify, new Request(url, init));
      assertEquals([response?.status, await response?.text()], [200, `page ${url} event`]);
    });

    it("fails for an invalid setting that was passed in code", async () => {
      const allow: MiddlewareHandler = (_c, next) => next();
      for (const normalizeUrl of ["true", 1, null]) {
        const config = { middleware: { normalizeUrl } } as unknown as HandlerContext["config"];
        await assertRejects(
          () => send(place, allow, new Request(`${SITE}/admin/`), config),
          Error,
          "Invalid veryfront.config at middleware.normalizeUrl",
        );
      }
    });

    it("is the page's own with the setting", async () => {
      const show: MiddlewareHandler = (c) => c.json([c.request.url, c.get("originalUrl")]);
      const request = new Request(`${SITE}//%61dmin/`);
      const answer = async (normalizeUrl: boolean) =>
        (await send(place, show, request, { middleware: { normalizeUrl } }))?.json();
      assertEquals(await answer(true), [`${SITE}/admin`, request.url]);
      assertEquals(await answer(false), [request.url, null]);
    });
  });
}
