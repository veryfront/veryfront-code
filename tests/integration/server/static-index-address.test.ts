/**
 * With `middleware.normalizeUrl`, a static `index.html` has one address for root
 * middleware, in the server and in the project's own process. A disk that ignores letter
 * case, as on macOS and Windows, opens no page at other spellings.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { StaticHandler } from "#veryfront/server/handlers/request/static.handler.ts";
import { ProjectMiddlewareRuntime } from "#veryfront/server/runtime-handler/project-middleware.ts";
import { connectWorkerMiddleware } from "#veryfront/server/runtime-handler/worker-middleware.test-helpers.ts";
import type { HandlerContext } from "#veryfront/types";
import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";

const SITE = "https://example.com";
const PROJECT = "/static-index";
const FILES = [
  "public/docs/index.html",
  "public/Team/index.html",
  "public/about.html",
  "public/shop/Index.html",
  "public/LICENSE",
  "public/Widget.html.js",
];
const WORKER_ENV = {
  WORKER_ISOLATION_ENABLED: "1",
  WORKER_ISOLATION_MIDDLEWARE: "1",
  WORKER_ISOLATION_PROCESS: "1",
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/false",
};

/** A disk that finds a file by its name in any letter case, and lists the real names. */
function createLooseAdapter(paths = FILES): RuntimeAdapter {
  const adapter = createMockAdapter();
  const real = new Map<string, string>();
  for (const file of paths) {
    adapter.fs.files.set(`${PROJECT}/${file}`, `<p>${file}</p>`);
    const names = `${PROJECT}/${file}`.split("/");
    names.forEach((_, index) => {
      const path = names.slice(0, index + 1).join("/");
      real.set(path.toLowerCase(), path);
    });
  }
  const { fs } = adapter;
  const toReal = (path: string) => real.get(path.toLowerCase()) ?? path;
  const { stat, readDir, readFile, readFileBytes } = fs;
  Object.assign(fs, {
    stat: (path: string) => stat(toReal(path)),
    readDir: (path: string) => readDir(toReal(path)),
    readFile: (path: string) => readFile(toReal(path)),
    readFileBytes: (path: string) => readFileBytes!(toReal(path)),
  });
  return adapter;
}

async function open(
  place: "server" | "worker",
  address: string,
  middleware: MiddlewareHandler,
  adapter: RuntimeAdapter = createLooseAdapter(),
  method = "GET",
): Promise<Response | undefined> {
  const isWorker = place === "worker";
  await adapter.fs.writeFile(`${PROJECT}/middleware.ts`, "export default () => {};");
  const runtime = new ProjectMiddlewareRuntime({
    loadMiddleware: () => Promise.resolve([middleware]),
    prepareWorkerMiddleware: () => Promise.resolve(connectWorkerMiddleware(middleware)),
  });
  const handlerContext = {
    projectDir: PROJECT,
    adapter,
    config: { middleware: { normalizeUrl: true } },
    isLocalProject: !isWorker,
    ...(isWorker ? { prepareHostedConfigContext: () => {} } : {}),
  } as unknown as HandlerContext;
  const request = new Request(`${SITE}${address}`);
  Object.defineProperty(request, "method", { value: method });
  return await withEnv(isWorker ? WORKER_ENV : {}, () =>
    runtime.execute({
      request,
      handlerContext,
      isSharedProxy: false,
      next: async () => (await new StaticHandler().handle(request, handlerContext)).response,
    }));
}

/** Lets the disk fail at one read of a document. Returns the paths that were read. */
function failAtRead(adapter: RuntimeAdapter, failing: number): string[] {
  const reads: string[] = [];
  const read = adapter.fs.readFileBytes!;
  adapter.fs.readFileBytes = (path) =>
    reads.push(path) === failing ? Promise.reject(new Error("The disk failed")) : read(path);
  return reads;
}

const allow: MiddlewareHandler = (_c, next) => next();

for (const place of ["server", "worker"] as const) {
  describe(`static index.html on a disk (${place})`, () => {
    it("opens at both addresses, after one question about its folder", async () => {
      for (const address of ["/docs", "/docs/index.html?a=1"]) {
        const asked: unknown[] = [];
        const response = await open(place, address, (c, next) => {
          asked.push(new URL(c.request.url).pathname, c.get("originalUrl"));
          return next();
        });
        assertEquals(await response?.text(), "<p>public/docs/index.html</p>", address);
        assertEquals(response?.headers.get("cache-control"), "private, max-age=3600");
        assertEquals(asked, ["/docs", `${SITE}${address}`]);
      }
      const team = await open(place, "/Team/index.html", allow);
      assertEquals(await team?.text(), "<p>public/Team/index.html</p>");
      assertEquals((await open(place, "/about.html", allow))?.status, 200);
    });

    it("opens a folder whose index.html has a name in another letter case", async () => {
      for (const address of ["/shop", "/shop/Index.html"]) {
        const asked: string[] = [];
        const response = await open(place, address, (c, next) => {
          asked.push(new URL(c.request.url).pathname);
          return next();
        });
        assertEquals(await response?.text(), "<p>public/shop/Index.html</p>", address);
        assertEquals(asked, ["/shop"], address);
      }
    });

    it("opens nothing for a name with an ending that Windows ignores", async () => {
      for (const ending of [".", "..", "::$DATA"]) {
        const adapter = createLooseAdapter();
        const { stat, readFileBytes } = adapter.fs;
        const strip = (path: string) =>
          path.endsWith(ending) ? path.slice(0, -ending.length) : path;
        adapter.fs.stat = (path) => stat(strip(path));
        adapter.fs.readFileBytes = (path) => readFileBytes!(strip(path));
        const response = await open(place, `/docs/index.html${ending}`, allow, adapter);
        assertEquals(response?.status, 404, ending);
      }
    });

    it("tells two files apart whose names differ in letter case only", async () => {
      const adapter = createMockAdapter();
      for (const name of ["index.html", "Index.html"]) {
        adapter.fs.files.set(`${PROJECT}/public/docs/${name}`, `<p>${name}</p>`);
      }
      const show: MiddlewareHandler = (c) => c.text(new URL(c.request.url).pathname);
      for (
        const [address, asked] of [
          ["/docs/index.html", "/docs"],
          ["/docs/Index.html", "/docs/Index.html"],
        ] as const
      ) {
        assertEquals(await (await open(place, address, show, adapter))?.text(), asked);
      }
    });

    it("keeps the address of a file that isn't opened as a static file", async () => {
      const adapter = createLooseAdapter(["public/_own/index.html"]);
      const show: MiddlewareHandler = (c) => c.text(new URL(c.request.url).pathname);
      const response = await open(place, "/_own/index.html", show, adapter);
      assertEquals(await response?.text(), "/_own/index.html");
    });

    it("logs a redirect to the file that repeats without end", async () => {
      const warnings: unknown[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => {
        if (entry.message.includes("redirect repeats")) warnings.push(entry.context?.path);
      });
      const redirectFrom = (requested: string): MiddlewareHandler => (c, next) =>
        String(c.get("originalUrl")).endsWith(requested) ? c.redirect("/docs/index.html") : next();
      try {
        await open(place, "/docs/index.html", redirectFrom("/docs"));
        await open(place, "/docs", redirectFrom("/docs"));
        assertEquals(warnings, []);
        await open(place, "/docs/index.html", redirectFrom("/docs/index.html"));
        assertEquals(warnings, ["/docs/index.html"]);
      } finally {
        unsubscribe();
      }
    });

    it("leaves files that are no HTML as they are", async () => {
      for (const address of ["/license", "/widget.html.js"]) {
        assertEquals((await open(place, address, allow))?.status, 200, address);
      }
    });

    it("has the folder's address for a method in lower case", async () => {
      const refuse: MiddlewareHandler = (c, next) =>
        new URL(c.request.url).pathname === "/docs" ? c.text("refused", { status: 403 }) : next();
      for (const method of ["GET", "HEAD", "get", "head"]) {
        const response = await open(place, "/docs/index.html", refuse, undefined, method);
        assertEquals(response?.status, 403, method);
      }
    });

    it("opens no page at another spelling of its names", async () => {
      const spellings = ["/DOCS", "/Docs/", "/DOCS/index.html", "/docs/INDEX.html"];
      for (const address of [...spellings, "/docs/index.HTML", "/team", "/ABOUT.html"]) {
        const response = await open(place, address, allow);
        assertEquals([response?.status, await response?.text()], [404, "Not Found"], address);
      }
    });

    it("lets middleware answer when the disk fails, and opens nothing", async () => {
      const own: MiddlewareHandler = (c) => c.text("own answer");
      for (const middleware of [own, allow]) {
        const adapter = createLooseAdapter();
        const reads = failAtRead(adapter, 1);
        const response = await open(place, "/docs/index.html", middleware, adapter)
          .catch(() => undefined);
        assertEquals(response?.ok ?? false, middleware === own);
        assertEquals(reads.length, 1);
      }
    });
  });
}

describe("static index.html in the build output and in public", () => {
  it("doesn't open when the disk fails while the two are compared", async () => {
    const adapter = createLooseAdapter(["dist/docs/Index.html", "public/docs/index.html"]);
    const reads = failAtRead(adapter, 2);
    const response = await open("worker", "/docs/Index.html", allow, adapter)
      .catch(() => undefined);
    assertEquals(response?.ok ?? false, false);
    assertEquals(reads.length, 3);
  });
});
