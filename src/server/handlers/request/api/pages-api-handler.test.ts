import "#veryfront/schemas/_test-setup.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "#veryfront/types";
import { __injectDepsForTests as __injectApiRouteDepsForTests } from "#veryfront/routing/api/handler.ts";
import {
  __injectCacheForTests,
  getApiHandler,
  type HandlerCache,
  LRUHandlerCache,
  resetApiHandler,
  resetApiHandlerForProject,
  withApiHandler,
} from "./pages-api-handler.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { __resetPoolForTests, getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";

type MockHandler = { destroyed: boolean; destroy(): void };

function createMockCache(): HandlerCache<Promise<MockHandler>> & {
  store: Map<string, Promise<MockHandler>>;
} {
  const store = new Map<string, Promise<MockHandler>>();
  return {
    store,
    get(key: string) {
      return store.get(key);
    },
    set(key: string, value: Promise<MockHandler>) {
      store.set(key, value);
    },
    delete(key: string) {
      return store.delete(key);
    },
    clear() {
      store.clear();
    },
    entries() {
      return store.entries();
    },
    values() {
      return store.values();
    },
  };
}

function createMockHandler(): MockHandler {
  return {
    destroyed: false,
    destroy() {
      this.destroyed = true;
    },
  };
}

afterEach(async () => {
  await resetApiHandler();
  __injectCacheForTests(null);
  __injectApiRouteDepsForTests(null);
  await __resetPoolForTests();
});

async function preparedModule(source: string): Promise<{ source: string; sha256: string }> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source)),
  );
  return {
    source,
    sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
  };
}

function createHandlerContext(
  input: {
    adapter: ReturnType<typeof createMockAdapter>;
    projectDir?: string;
    projectSlug?: string;
    mode?: "preview" | "production";
    releaseId?: string;
    environmentId?: string;
    environmentName?: string;
  },
): HandlerContext {
  return {
    projectDir: input.projectDir ?? "/project-dir",
    adapter: input.adapter,
    securityConfig: null,
    projectSlug: input.projectSlug,
    projectId: input.projectSlug ? `${input.projectSlug}-id` : undefined,
    resolvedEnvironment: input.mode ?? "preview",
    releaseId: input.releaseId,
    environmentId: input.environmentId,
    environmentName: input.environmentName,
    requestContext: {
      token: "test-token",
      slug: input.projectSlug ?? "test-project",
      mode: input.mode ?? "preview",
      branch: "main",
    },
    // These cache-lifecycle tests deliberately exercise the dedicated-runtime
    // host loader; worker isolation has its own contract tests.
    allowHostProjectCodeExecution: true,
  };
}

describe("server/handlers/request/api/pages-api-handler", () => {
  describe("request config snapshot", () => {
    it("does not reload hosted config while creating the API route handler", async () => {
      const adapter = createMockAdapter();
      let configLoads = 0;
      __injectApiRouteDepsForTests({
        getConfig: () => {
          configLoads++;
          return Promise.reject(new Error("hosted config must use the authenticated snapshot"));
        },
      });
      const ctx = createHandlerContext({
        adapter,
        projectSlug: "hosted-project",
      });
      ctx.config = {
        security: {
          cors: { origin: ["https://app.example.test"] },
          remoteHosts: ["assets.example.test"],
        },
      } as HandlerContext["config"];

      const handler = await getApiHandler(ctx);
      const response = await handler.handle(
        new Request("https://project.example.test/api/test", {
          method: "OPTIONS",
          headers: { origin: "https://app.example.test" },
        }),
        ctx,
      );

      assertExists(response);
      assertEquals(response.headers.get("access-control-allow-origin"), "https://app.example.test");
      assertEquals(configLoads, 0);
    });

    it("isolates cached handlers by environment and config snapshot", async () => {
      const cache = createMockCache();
      const adapter = createMockAdapter();
      __injectCacheForTests(cache as any);

      const createEnvironmentContext = (
        environmentId: string,
        origin: string,
      ): HandlerContext => {
        const ctx = createHandlerContext({
          adapter,
          projectSlug: "hosted-project",
          mode: "production",
          releaseId: "shared-release",
          environmentId,
          environmentName: environmentId,
        });
        ctx.config = {
          security: { cors: { origin: [origin] } },
        } as HandlerContext["config"];
        return ctx;
      };

      const staging = createEnvironmentContext(
        "staging",
        "https://staging.example.test",
      );
      const production = createEnvironmentContext(
        "production",
        "https://production.example.test",
      );

      const stagingHandler = await getApiHandler(staging);
      const productionHandler = await getApiHandler(production);
      const productionResponse = await productionHandler.handle(
        new Request("https://project.example.test/api/test", {
          method: "OPTIONS",
          headers: { origin: "https://production.example.test" },
        }),
        production,
      );

      assertExists(productionResponse);
      assertEquals(
        productionResponse.headers.get("access-control-allow-origin"),
        "https://production.example.test",
      );
      assertEquals(cache.store.size, 2);
      assertEquals(stagingHandler === productionHandler, false);

      const reusedProductionHandler = await getApiHandler(production);
      assertEquals(reusedProductionHandler === productionHandler, true);
      assertEquals(cache.store.size, 2);

      const updatedProduction = createEnvironmentContext(
        "production",
        "https://updated.example.test",
      );
      const updatedProductionHandler = await getApiHandler(updatedProduction);
      const updatedProductionResponse = await updatedProductionHandler.handle(
        new Request("https://project.example.test/api/test", {
          method: "OPTIONS",
          headers: { origin: "https://updated.example.test" },
        }),
        updatedProduction,
      );

      assertExists(updatedProductionResponse);
      assertEquals(
        updatedProductionResponse.headers.get("access-control-allow-origin"),
        "https://updated.example.test",
      );
      assertEquals(cache.store.size, 3);
      assertEquals(productionHandler === updatedProductionHandler, false);
    });

    it("does not cache config-less handlers across environment snapshots", async () => {
      const cache = createMockCache();
      const adapter = createMockAdapter();
      __injectCacheForTests(cache as any);
      __injectApiRouteDepsForTests({
        getConfig: () => Promise.resolve({}),
      });
      const ctx = createHandlerContext({
        adapter,
        projectSlug: "hosted-project",
        mode: "production",
        releaseId: "shared-release",
        environmentId: "production",
        environmentName: "production",
      });

      const first = await runWithProjectEnv(
        { TENANT_VALUE: "first" },
        () => getApiHandler(ctx),
      );
      const second = await runWithProjectEnv(
        { TENANT_VALUE: "second" },
        () => getApiHandler(ctx),
      );

      assertEquals(first === second, false);
      assertEquals(cache.store.size, 0);
    });
  });

  describe("LRUHandlerCache", () => {
    it("should clean up automatically evicted handlers without cleaning up manual removals", async () => {
      const evicted: MockHandler[] = [];
      const cache = new LRUHandlerCache<Promise<MockHandler>>({
        maxEntries: 1,
        onEvict: (promise) => {
          void promise.then((handler) => evicted.push(handler));
        },
      });
      const first = createMockHandler();
      const second = createMockHandler();

      cache.set("first", Promise.resolve(first));
      cache.set("second", Promise.resolve(second));
      await Promise.resolve();

      assertEquals(evicted, [first]);

      cache.delete("second");
      await Promise.resolve();
      assertEquals(evicted, [first]);
    });
  });

  describe("resetApiHandler", () => {
    it("should clear a specific project entry by key", async () => {
      const cache = createMockCache();
      const handler = createMockHandler();
      cache.set("/project-dir", Promise.resolve(handler));
      __injectCacheForTests(cache as any);

      await resetApiHandler("/project-dir");
      assertEquals(cache.store.size, 0);
      assertEquals(handler.destroyed, true);
    });

    it("should clear all entries when no projectDir specified", async () => {
      const cache = createMockCache();
      const h1 = createMockHandler();
      const h2 = createMockHandler();
      cache.set("/dir1", Promise.resolve(h1));
      cache.set("/dir2", Promise.resolve(h2));
      __injectCacheForTests(cache as any);

      await resetApiHandler();
      assertEquals(cache.store.size, 0);
      assertEquals(h1.destroyed, true);
      assertEquals(h2.destroyed, true);
    });

    it("should handle missing entry gracefully", async () => {
      const cache = createMockCache();
      __injectCacheForTests(cache as any);

      // Should not throw
      await resetApiHandler("/nonexistent");
      assertEquals(cache.store.size, 0);
    });
  });

  describe("resetApiHandlerForProject", () => {
    it("should clear entries matching project slug suffix", async () => {
      const cache = createMockCache();
      const h1 = createMockHandler();
      const h2 = createMockHandler();
      const h3 = createMockHandler();
      const h4 = createMockHandler();
      cache.set("/dir:my-project", Promise.resolve(h1));
      cache.set("/other:my-project", Promise.resolve(h2));
      cache.set("/dir:other-project", Promise.resolve(h3));
      cache.set("/dir:my-project:production:release-1", Promise.resolve(h4));
      __injectCacheForTests(cache as any);

      await resetApiHandlerForProject("my-project");
      assertEquals(cache.store.size, 1);
      assertEquals(cache.store.has("/dir:other-project"), true);
      assertEquals(h1.destroyed, true);
      assertEquals(h2.destroyed, true);
      assertEquals(h3.destroyed, false);
      assertEquals(h4.destroyed, true);
    });

    it("should match exact slug key", async () => {
      const cache = createMockCache();
      const handler = createMockHandler();
      cache.set("my-project", Promise.resolve(handler));
      __injectCacheForTests(cache as any);

      await resetApiHandlerForProject("my-project");
      assertEquals(cache.store.size, 0);
      assertEquals(handler.destroyed, true);
    });

    it("should handle no matching entries gracefully", async () => {
      const cache = createMockCache();
      cache.set("/dir:other", Promise.resolve(createMockHandler()));
      __injectCacheForTests(cache as any);

      await resetApiHandlerForProject("nonexistent");
      assertEquals(cache.store.size, 1);
    });
  });

  describe("getApiHandler", () => {
    it("keeps a cached handler alive between lookup and request handling", async () => {
      const cache = createMockCache();
      const adapter = createMockAdapter();
      adapter.fs.files.set(
        "/project-dir/pages/api/status.ts",
        "export function GET() { return new Response('ok'); }",
      );
      __injectCacheForTests(cache as any);
      __injectApiRouteDepsForTests({
        loadHandlerModule: () =>
          Promise.resolve({
            GET: () => new Response("ok"),
          }),
      });
      const ctx = createHandlerContext({
        adapter,
        projectSlug: "my-project",
        mode: "production",
        releaseId: "release-1",
      });
      const acquired = Promise.withResolvers<void>();
      const continueToHandle = Promise.withResolvers<void>();
      let retainedHandler: Awaited<ReturnType<typeof getApiHandler>> | undefined;

      const responsePromise = withApiHandler(ctx, async (handler) => {
        retainedHandler = handler;
        acquired.resolve();
        await continueToHandle.promise;
        return handler.handle(new Request("http://localhost/api/status"), ctx);
      });

      await acquired.promise;
      await resetApiHandler();
      continueToHandle.resolve();

      const response = await responsePromise;
      assertEquals(response?.status, 200);
      assertEquals(await response?.text(), "ok");

      const responseAfterRelease = await retainedHandler!.handle(
        new Request("http://localhost/api/status"),
        ctx,
      );
      assertEquals(responseAfterRelease?.status, 404);
    });

    it("destroys an uncached preview handler once the callback returns", async () => {
      const cache = createMockCache();
      const adapter = createMockAdapter();
      adapter.fs.files.set(
        "/project-dir/pages/api/status.ts",
        "export function GET() { return new Response('ok'); }",
      );
      __injectCacheForTests(cache as any);
      __injectApiRouteDepsForTests({
        loadHandlerModule: () =>
          Promise.resolve({
            GET: () => new Response("ok"),
          }),
      });
      const ctx = createHandlerContext({
        adapter,
        projectSlug: "my-project",
        mode: "preview",
      });
      let used: Awaited<ReturnType<typeof getApiHandler>> | undefined;

      const response = await withApiHandler(ctx, (handler) => {
        used = handler;
        return handler.handle(new Request("http://localhost/api/status"), ctx);
      });
      assertEquals(response?.status, 200);
      assertEquals(await response?.text(), "ok");

      assertEquals(
        cache.store.size,
        0,
        "an uncached preview handler must never be written to the cache",
      );
      const responseAfterUse = await used!.handle(
        new Request("http://localhost/api/status"),
        ctx,
      );
      assertEquals(
        responseAfterUse?.status,
        404,
        "an uncached handler must be destroyed once the callback returns",
      );
    });

    it(
      "serves successive uncached preview requests from one warm project worker",
      { ignore: !isDeno },
      async () => {
        const adapter = createMockAdapter();
        adapter.fs.files.set(
          "/project-dir/pages/api/ping.ts",
          "export function GET() { return new Response('discovery-only'); }",
        );
        const module = await preparedModule(
          "export function GET() { return new Response('pong'); }",
        );
        __injectApiRouteDepsForTests({
          loadHandlerModule: () => {
            throw new Error("isolated route reached host import");
          },
          prepareHandlerModule: () => Promise.resolve(module),
        });
        const ctx: HandlerContext = {
          ...createHandlerContext({ adapter, projectSlug: "my-project", mode: "preview" }),
          allowHostProjectCodeExecution: false,
          isLocalProject: false,
        };

        for (let request = 0; request < 3; request++) {
          const response = await runWithExactSourceIntegrationPolicy(
            normalizeSourceIntegrationPolicy({ allow: {} }),
            () =>
              withApiHandler(
                ctx,
                (handler) => handler.handle(new Request("http://localhost/api/ping"), ctx),
              ),
          );
          assertEquals(response?.status, 200);
          assertEquals(await response?.text(), "pong");
        }

        // One worker served all three requests; none was retired in between.
        const workers = Object.values(getWorkerPool().getStats().workers);
        assertEquals(workers.length, 1);
        assertEquals(workers[0]?.requestCount, 3);
        assertEquals(workers[0]?.retiring, false);
      },
    );

    for (
      const [name, reset] of [
        ["resetApiHandler()", () => resetApiHandler()],
        ["resetApiHandler(projectDir)", () => resetApiHandler("/project-dir")],
        ["resetApiHandlerForProject(slug)", () => resetApiHandlerForProject("my-project")],
      ] as const
    ) {
      it(`retires the warm shared project worker on ${name}`, { ignore: !isDeno }, async () => {
        const adapter = createMockAdapter();
        adapter.fs.files.set(
          "/project-dir/pages/api/ping.ts",
          "export function GET() { return new Response('discovery-only'); }",
        );
        const module = await preparedModule(
          "export function GET() { return new Response('pong'); }",
        );
        __injectApiRouteDepsForTests({
          loadHandlerModule: () => {
            throw new Error("isolated route reached host import");
          },
          prepareHandlerModule: () => Promise.resolve(module),
        });
        const ctx: HandlerContext = {
          ...createHandlerContext({ adapter, projectSlug: "my-project", mode: "preview" }),
          allowHostProjectCodeExecution: false,
          isLocalProject: false,
        };
        const response = await runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy({ allow: {} }),
          () =>
            withApiHandler(
              ctx,
              (handler) => handler.handle(new Request("http://localhost/api/ping"), ctx),
            ),
        );
        assertEquals(await response?.text(), "pong");
        assertEquals(Object.keys(getWorkerPool().getStats().workers).length, 1);

        await reset();

        // A reset drops the project's API runtime, including the worker its
        // uncached handlers share; nothing else would ever stop that worker.
        assertEquals(Object.keys(getWorkerPool().getStats().workers).length, 0);
      });
    }

    it("leaves other projects' shared workers running on a project reset", {
      ignore: !isDeno,
    }, async () => {
      const module = await preparedModule(
        "export function GET() { return new Response('pong'); }",
      );
      __injectApiRouteDepsForTests({
        loadHandlerModule: () => {
          throw new Error("isolated route reached host import");
        },
        prepareHandlerModule: () => Promise.resolve(module),
      });
      for (const slug of ["project-a", "project-b"]) {
        const adapter = createMockAdapter();
        adapter.fs.files.set(
          "/shared-base/pages/api/ping.ts",
          "export function GET() { return new Response('discovery-only'); }",
        );
        const ctx: HandlerContext = {
          ...createHandlerContext({
            adapter,
            projectSlug: slug,
            projectDir: "/shared-base",
            mode: "preview",
          }),
          allowHostProjectCodeExecution: false,
          isLocalProject: false,
        };
        const response = await runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy({ allow: {} }),
          () =>
            withApiHandler(
              ctx,
              (handler) => handler.handle(new Request("http://localhost/api/ping"), ctx),
            ),
        );
        assertEquals(await response?.text(), "pong");
      }
      assertEquals(Object.keys(getWorkerPool().getStats().workers).length, 2);

      await resetApiHandlerForProject("project-a");

      assertEquals(Object.keys(getWorkerPool().getStats().workers).length, 1);
    });

    it("keeps projects that share a base directory on separate workers and budgets", {
      ignore: !isDeno,
    }, async () => {
      const module = await preparedModule(
        "export function GET() { return new Response('pong'); }",
      );
      __injectApiRouteDepsForTests({
        loadHandlerModule: () => {
          throw new Error("isolated route reached host import");
        },
        prepareHandlerModule: () => Promise.resolve(module),
      });
      const pool = getWorkerPool();
      const execute = pool.execute.bind(pool);
      const projectKeys: Array<string | undefined> = [];
      pool.execute = (workerKey, readPaths, request, options) => {
        projectKeys.push(options?.projectKey);
        return execute(workerKey, readPaths, request, options);
      };
      // A hosted runtime serves every project from the same base directory.
      for (const slug of ["project-a", "project-b"]) {
        const adapter = createMockAdapter();
        adapter.fs.files.set(
          "/shared-base/pages/api/ping.ts",
          "export function GET() { return new Response('discovery-only'); }",
        );
        const ctx: HandlerContext = {
          ...createHandlerContext({
            adapter,
            projectSlug: slug,
            projectDir: "/shared-base",
            mode: "preview",
          }),
          allowHostProjectCodeExecution: false,
          isLocalProject: false,
        };
        const response = await runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy({ allow: {} }),
          () =>
            withApiHandler(
              ctx,
              (handler) => handler.handle(new Request("http://localhost/api/ping"), ctx),
            ),
        );
        assertEquals(await response?.text(), "pong");
      }

      const workers = Object.values(pool.getStats().workers);
      assertEquals(workers.length, 2);
      assertEquals(workers.map((worker) => worker.requestCount), [1, 1]);
      assertEquals(projectKeys, ["project-a-id", "project-b-id"]);
    });

    it("retires a cached handler's shared worker on reset after many other scopes", {
      ignore: !isDeno,
    }, async () => {
      const module = await preparedModule(
        "export function GET() { return new Response('pong'); }",
      );
      __injectApiRouteDepsForTests({
        loadHandlerModule: () => {
          throw new Error("isolated route reached host import");
        },
        prepareHandlerModule: () => Promise.resolve(module),
      });
      const adapter = createMockAdapter();
      adapter.fs.files.set(
        "/project-dir/pages/api/ping.ts",
        "export function GET() { return new Response('discovery-only'); }",
      );
      const ctx: HandlerContext = {
        ...createHandlerContext({
          adapter,
          projectSlug: "my-project",
          mode: "production",
          releaseId: "release-1",
        }),
        allowHostProjectCodeExecution: false,
        isLocalProject: false,
      };
      const ping = () =>
        runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy({ allow: {} }),
          () =>
            withApiHandler(
              ctx,
              (handler) => handler.handle(new Request("http://localhost/api/ping"), ctx),
            ),
        );

      assertEquals(await (await ping())?.text(), "pong");
      // More shared scopes than the registry keeps idle, all used after the
      // cached handler's scope.
      for (let project = 0; project < 1025; project++) {
        const otherCtx = createHandlerContext({
          adapter: createMockAdapter(),
          projectSlug: `other-${project}`,
          mode: "preview",
        });
        await withApiHandler(otherCtx, () => undefined);
      }
      // The cached handler serves again: from its warm worker, or from a new
      // one if its scope was dropped.
      assertEquals(await (await ping())?.text(), "pong");
      assertEquals(Object.keys(getWorkerPool().getStats().workers).length, 1);

      await resetApiHandler();

      // The reset must reach the worker the cached handler uses now; left
      // running, a replacement handler would reuse its pre-reset state.
      assertEquals(Object.keys(getWorkerPool().getStats().workers).length, 0);
    });

    it("should not reuse stale preview route maps after source changes", async () => {
      const adapter = createMockAdapter();
      let refreshCalls = 0;
      (adapter.fs as unknown as { refreshSourceSnapshot?: (reason?: string) => Promise<void> })
        .refreshSourceSnapshot = (reason?: string) => {
          refreshCalls++;
          assertEquals(reason, "preview-api-route-discovery");
          return Promise.resolve();
        };
      const ctx = createHandlerContext({
        adapter,
        projectSlug: "my-project",
        mode: "preview",
      });

      __injectApiRouteDepsForTests({
        loadHandlerModule: () =>
          Promise.resolve({
            POST: () => Response.json({ ok: true }),
          }),
      });

      const missingHandler = await getApiHandler(ctx);
      const missingResponse = await missingHandler.handle(
        new Request("http://localhost/api/ag-ui", { method: "POST" }),
        ctx,
      );

      assertExists(missingResponse);
      assertEquals(missingResponse.status, 404);

      adapter.fs.files.set(
        "/project-dir/pages/api/ag-ui.ts",
        "export function POST() { return Response.json({ ok: true }); }",
      );

      const updatedHandler = await getApiHandler(ctx);
      const updatedResponse = await updatedHandler.handle(
        new Request("http://localhost/api/ag-ui", { method: "POST" }),
        ctx,
      );

      assertExists(updatedResponse);
      assertEquals(updatedResponse.status, 200);
      assertEquals(await updatedResponse.json(), { ok: true });
      assertEquals(refreshCalls, 2);
    });

    it("should cache production route handlers by release context", async () => {
      const cache = createMockCache();
      const adapter = createMockAdapter();
      let refreshCalls = 0;
      (adapter.fs as unknown as { refreshSourceSnapshot?: (reason?: string) => Promise<void> })
        .refreshSourceSnapshot = () => {
          refreshCalls++;
          return Promise.resolve();
        };
      __injectCacheForTests(cache as any);

      await getApiHandler(
        createHandlerContext({
          adapter,
          projectSlug: "my-project",
          mode: "production",
          releaseId: "release-1",
        }),
      );
      await getApiHandler(
        createHandlerContext({
          adapter,
          projectSlug: "my-project",
          mode: "production",
          releaseId: "release-1",
        }),
      );
      await getApiHandler(
        createHandlerContext({
          adapter,
          projectSlug: "my-project",
          mode: "production",
          releaseId: "release-2",
        }),
      );

      assertEquals(cache.store.size, 2);
      assertEquals(
        [...cache.store.keys()].sort(),
        [
          "/project-dir:my-project:production:release-1",
          "/project-dir:my-project:production:release-2",
        ],
      );
      assertEquals(refreshCalls, 0);
    });
  });
});

for (const layout of ["pages", "app"] as const) {
  for (const operation of ["stat", "readDir"] as const) {
    it(`retries ${layout} discovery after a failed ${operation} without caching omissions`, async () => {
      const adapter = createMockAdapter();
      const root = "/project-dir";
      const dir = `${root}/${layout === "pages" ? "pages/api" : "app"}`;
      const file = layout === "pages" ? `${dir}/example.ts` : `${dir}/api/example/route.ts`;
      await adapter.fs.writeFile(file, "export const GET = () => new Response('ok');");
      const originalStat = adapter.fs.stat;
      const originalReadDir = adapter.fs.readDir;
      let failed = false;
      if (operation === "stat") {
        adapter.fs.stat = (path) => {
          if (path === dir && !failed) {
            failed = true;
            return Promise.reject(new Error("source unavailable"));
          }
          return originalStat(path);
        };
        // A lossy existence API must not be used by route discovery.
        adapter.fs.exists = async (path) => {
          try {
            await adapter.fs.stat(path);
            return true;
          } catch {
            return false;
          }
        };
      } else {
        adapter.fs.readDir = async function* (path) {
          if (path === dir && !failed) {
            failed = true;
            throw new Error("source unavailable");
          }
          yield* originalReadDir(path);
        };
      }
      const ctx = createHandlerContext({
        adapter,
        projectSlug: "lookup-retry",
        mode: "production",
        releaseId: "rel-test",
      });
      ctx.config = {} as HandlerContext["config"];
      await assertRejects(() => getApiHandler(ctx));
      const handler = await getApiHandler(ctx);
      const preflight = await handler.prepareFrameworkOwnedPreflight(
        new Request("https://example.test/api/example", {
          method: "OPTIONS",
          headers: { origin: "https://client.test", "access-control-request-method": "GET" },
        }),
        ctx,
      );
      assertEquals(preflight.frameworkOwned, true);
      assertEquals(preflight.response?.headers.get("allow"), "GET, HEAD, OPTIONS");
      assertEquals(await getApiHandler(ctx), handler);
    });
  }
}
