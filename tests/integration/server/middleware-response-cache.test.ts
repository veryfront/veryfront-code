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
        const middleware = new MiddlewarePipeline()
          .useFor(matched ? /^\/file/ : /^\/members/, (_c, next) => next()).compose();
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
          return enabled
            ? await withEnv(
              worker ? WORKER_ENV : {},
              () => runtime.execute({ request, handlerContext: ctx, isSharedProxy: false, next }),
            )
            : await next();
        };
        const url = `${SITE}/file.txt`;
        const plain = await open(new Request(url), false);
        const etag = plain!.headers.get("etag")!;
        const first = await open(new Request(url));
        assertEquals(
          first?.headers.get("cache-control"),
          matched ? "private, no-cache" : plain?.headers.get("cache-control"),
        );
        if (!matched) assertEquals([...first!.headers], handlerHeaders);
        await plain?.body?.cancel();
        await first?.body?.cancel();
        const conditional = await open(new Request(url, { headers: { "if-none-match": etag } }));
        assertEquals(conditional?.status, 304);
        assertEquals(
          conditional?.headers.get("cache-control"),
          matched ? "private, no-cache" : "public, max-age=3600",
        );
      });
    }
  }
});
