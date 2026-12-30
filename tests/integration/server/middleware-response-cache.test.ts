import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { MiddlewarePipeline } from "#veryfront/middleware/core/pipeline/index.ts";
import { ProjectMiddlewareRuntime } from "#veryfront/server/runtime-handler/project-middleware.ts";
import { StaticHandler } from "#veryfront/server/handlers/request/static.handler.ts";
import { connectWorkerMiddleware } from "#veryfront/server/runtime-handler/worker-middleware.test-helpers.ts";
import type { HandlerContext } from "#veryfront/types";

const SITE = "https://example.com";
const WORKER_ENV = {
  WORKER_ISOLATION_ENABLED: "1",
  WORKER_ISOLATION_MIDDLEWARE: "1",
  WORKER_ISOLATION_PROCESS: "1",
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/false",
};

describe("static handler middleware cache scope", () => {
  for (const worker of [false, true]) {
    for (const matched of [false, true]) {
      it(`keeps real static headers correct: worker=${worker}, matched=${matched}`, async () => {
        const adapter = createMockAdapter();
        adapter.fs.files.set("/project/public/file.txt", "file");
        adapter.fs.files.set("/project/middleware.ts", "export default () => {};");
        let allowed = true;
        const middleware = new MiddlewarePipeline()
          .useFor(
            matched ? /^\/file/ : /^\/members/,
            (_c, next) => allowed ? next() : new Response(null, { status: 403 }),
          ).compose();
        const runtime = new ProjectMiddlewareRuntime({
          loadMiddleware: () => Promise.resolve([middleware]),
          prepareWorkerMiddleware: () => Promise.resolve(connectWorkerMiddleware(middleware)),
        });
        const handler = new StaticHandler();
        let handlerHeaders: [string, string][] = [];
        const open = async (request: Request, enabled = true) => {
          const ctx = {
            projectDir: "/project",
            adapter,
            isLocalProject: !worker,
            allowHostProjectCodeExecution: !worker,
            config: { middleware: { normalizeUrl: false } },
            ...(worker ? { prepareHostedConfigContext: () => {} } : {}),
            requestContext: { mode: "production" },
          } as unknown as HandlerContext;
          const next = async () => {
            const response = (await handler.handle(request, ctx)).response;
            handlerHeaders = [...response!.headers];
            return response;
          };
          if (!enabled) return await next();
          return await withEnv(
            worker ? WORKER_ENV : {},
            () => runtime.execute({ request, handlerContext: ctx, isSharedProxy: false, next }),
          );
        };
        const url = `${SITE}/file.txt`;
        const plain = await open(new Request(url), false);
        const etag = plain!.headers.get("etag")!;
        assertEquals(plain?.headers.get("cache-control"), "public, max-age=3600");
        const first = await open(new Request(url));
        assertEquals(
          first?.headers.get("cache-control"),
          matched ? "private, no-cache" : plain?.headers.get("cache-control"),
        );
        assertEquals(first?.headers.get("etag"), etag);
        if (!matched) assertEquals([...first!.headers], handlerHeaders);
        await plain?.body?.cancel();
        await first?.body?.cancel();
        const conditionalRequest = () => new Request(url, { headers: { "if-none-match": etag } });
        const conditional = await open(conditionalRequest());
        assertEquals(conditional?.status, 304);
        assertEquals(
          conditional?.headers.get("cache-control"),
          matched ? "private, no-cache" : "public, max-age=3600",
        );
        allowed = false;
        assertEquals((await open(conditionalRequest()))?.status, matched ? 403 : 304);
      });
    }
  }

  it("recognizes an unmatched nested pipeline from a separately loaded project module", async () => {
    const source = new URL(
      "../../../src/middleware/core/pipeline/composer.ts?project",
      import.meta.url,
    );
    const { composeMiddleware }: typeof import("#veryfront/middleware/core/pipeline/composer.ts") =
      await import(source.href);
    const scoped = composeMiddleware([], [{ pattern: /^\/members/, use: [(_c, next) => next()] }]);
    const runtime = new ProjectMiddlewareRuntime({
      loadMiddleware: () => Promise.resolve([new MiddlewarePipeline().use(scoped).compose()]),
    });
    const response = await runtime.execute({
      request: new Request(SITE + "/file.txt"),
      handlerContext: {
        projectDir: "/project",
        adapter: createMockAdapter(),
        isLocalProject: true,
      } as unknown as HandlerContext,
      isSharedProxy: false,
      next: () => Promise.resolve(new Response(null, { headers: { "cache-control": "public" } })),
    });
    assertEquals(response?.headers.get("cache-control"), "public");
  });
});
