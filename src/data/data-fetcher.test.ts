import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { FakeTime } from "#std/testing/time";
import { DATA_FETCH_TIMEOUT_MS } from "#veryfront/config/defaults.ts";
import { TimeoutError, withDeadlineSignal } from "#veryfront/rendering/utils/stream-utils.ts";
import { CircuitBreakerOpen, getCircuitBreaker } from "#veryfront/utils/circuit-breaker.ts";
import { DataFetcher } from "./data-fetcher.ts";
import type { DataContext, DataResult, PageWithData } from "./types.ts";

function createContext(overrides: Partial<DataContext> = {}): DataContext {
  return {
    params: {},
    query: new URLSearchParams(),
    request: new Request("http://localhost/test"),
    url: new URL("http://localhost/test"),
    ...overrides,
  };
}

function getProps<T>(result: DataResult): T {
  assertExists(result.props);
  return result.props as T;
}

/** Identity a production render caches under. */
const CACHE_KEY_CONTEXT = {
  projectId: "p",
  mode: "production",
  versionId: "r",
} as const;

function createPostContext(id: number): DataContext {
  return createContext({
    request: new Request(`http://localhost/posts/${id}`),
    url: new URL(`http://localhost/posts/${id}`),
  });
}

/** A static page that reports how many times its loader actually ran. */
function createCountingStaticPage(): {
  calls: () => number;
  pageModule: PageWithData<{ n: number }>;
} {
  let calls = 0;
  return {
    calls: () => calls,
    pageModule: {
      default: () => null,
      getStaticData: () => {
        calls += 1;
        return { props: { n: calls }, revalidate: 3600 };
      },
    },
  };
}

describe("DataFetcher", () => {
  for (const kind of ["server", "static"] as const) {
    it(`counts pipeline deadlines as ${kind} data failures and opens the breaker`, async () => {
      using time = new FakeTime();
      const projectId = `pipeline-deadline-${kind}-${crypto.randomUUID()}`;
      const fetcher = new DataFetcher();
      const context = createContext({
        request: new Request("http://localhost/test", { headers: { "x-project-id": projectId } }),
      });
      let dataWork: Promise<DataResult> | undefined;
      const run = (page: PageWithData) =>
        runWithCacheKeyContext(
          { projectId, mode: "production", versionId: "r" },
          () =>
            withDeadlineSignal(
              (signal) => {
                dataWork = fetcher.fetchData(page, { ...context, signal });
                return dataWork;
              },
              DATA_FETCH_TIMEOUT_MS,
              "pipeline data",
            ),
        );
      for (let attempt = 0; attempt < 5; attempt++) {
        const started = Promise.withResolvers<void>();
        const handler = () => {
          started.resolve();
          return new Promise<never>(() => {});
        };
        const rejected = assertRejects(() =>
          run({
            default: () => null,
            ...(kind === "server" ? { getServerData: handler } : { getStaticData: handler }),
          }), TimeoutError);
        await started.promise;
        await time.tickAsync(DATA_FETCH_TIMEOUT_MS);
        await rejected;
        // The outer deadline settles before the fetcher's breaker bookkeeping.
        assertExists(dataWork);
        await assertRejects(() => dataWork!, TimeoutError);
      }
      const namespace = kind === "server" ? "data-fetch" : "static-data-fetch";
      assertEquals(getCircuitBreaker(`${namespace}:${projectId}`).getState(), "OPEN");
      await assertRejects(() =>
        run({
          default: () => null,
          ...(kind === "server"
            ? { getServerData: () => ({ props: {} }) }
            : { getStaticData: () => ({ props: {} }) }),
        }), CircuitBreakerOpen);
    });

    it(`keeps client disconnects neutral for ${kind} data`, async () => {
      const projectId = `pipeline-disconnect-${kind}-${crypto.randomUUID()}`;
      const fetcher = new DataFetcher();
      const context = createContext({
        request: new Request("http://localhost/test", { headers: { "x-project-id": projectId } }),
      });
      const run = (page: PageWithData, signal?: AbortSignal) =>
        runWithCacheKeyContext(
          { projectId, mode: "production", versionId: "r" },
          () => fetcher.fetchData(page, { ...context, signal }),
        );
      const reason = new Error("client disconnected");
      for (let attempt = 0; attempt < 6; attempt++) {
        const owner = new AbortController();
        const handler = () => {
          owner.abort(reason);
          return Promise.reject(reason);
        };
        const error = await assertRejects(() =>
          run({
            default: () => null,
            ...(kind === "server" ? { getServerData: handler } : { getStaticData: handler }),
          }, owner.signal)
        );
        assertEquals(error === reason, true);
      }
      const handler = () => ({ props: { healthy: true } });
      const result = await run({
        default: () => null,
        ...(kind === "server" ? { getServerData: handler } : { getStaticData: handler }),
      });
      assertEquals(result.props, { healthy: true });
    });
  }

  describe("constructor", () => {
    it("should create instance without adapter", () => {
      assertExists(new DataFetcher());
    });

    it("should create instance with adapter", () => {
      const mockAdapter = { env: { get: () => undefined } };
      assertExists(new DataFetcher(mockAdapter));
    });
  });

  describe("fetchData", () => {
    it("should return empty props when no data functions defined", async () => {
      const fetcher = new DataFetcher();
      const pageModule: PageWithData = { default: () => null };

      const result = await fetcher.fetchData(pageModule, createContext());

      assertEquals(result.props, {});
    });

    describe("development mode", () => {
      it("should prefer getServerData in development mode", async () => {
        const fetcher = new DataFetcher();
        const pageModule: PageWithData<{ source: string }> = {
          default: () => null,
          getServerData: () => ({ props: { source: "server" } }),
          getStaticData: () => ({ props: { source: "static" } }),
        };

        const result = await fetcher.fetchData(
          pageModule,
          createContext(),
          "development",
        );

        assertEquals(getProps<{ source: string }>(result).source, "server");
      });

      it("should fallback to getStaticData if getServerData not defined", async () => {
        const fetcher = new DataFetcher();
        const pageModule: PageWithData<{ source: string }> = {
          default: () => null,
          getStaticData: () => ({ props: { source: "static" } }),
        };

        const result = await fetcher.fetchData(
          pageModule,
          createContext(),
          "development",
        );

        assertEquals(getProps<{ source: string }>(result).source, "static");
      });
    });

    describe("production mode", () => {
      it("should prefer getStaticData in production mode", async () => {
        const fetcher = new DataFetcher();
        const pageModule: PageWithData<{ source: string }> = {
          default: () => null,
          getServerData: () => ({ props: { source: "server" } }),
          getStaticData: () => ({ props: { source: "static" } }),
        };

        const result = await fetcher.fetchData(
          pageModule,
          createContext(),
          "production",
        );

        assertEquals(getProps<{ source: string }>(result).source, "static");
      });

      it("should isolate cached getStaticData results by module path", async () => {
        const fetcher = new DataFetcher();
        const context = createContext({ url: new URL("http://localhost/dashboard") });
        const layoutModule: PageWithData<{ source: string }> = {
          default: () => null,
          getStaticData: () => ({ props: { source: "layout" } }),
        };
        const pageModule: PageWithData<{ source: string }> = {
          default: () => null,
          getStaticData: () => ({ props: { source: "page" } }),
        };

        const layoutResult = await fetcher.fetchData(
          layoutModule,
          context,
          "production",
          { modulePath: "/project/components/layout.tsx" },
        );
        const pageResult = await fetcher.fetchData(
          pageModule,
          context,
          "production",
          { modulePath: "/project/pages/index.tsx" },
        );

        assertEquals(getProps<{ source: string }>(layoutResult).source, "layout");
        assertEquals(getProps<{ source: string }>(pageResult).source, "page");
      });

      it("should use getServerData if getStaticData not defined in production", async () => {
        const fetcher = new DataFetcher();
        const pageModule: PageWithData<{ source: string }> = {
          default: () => null,
          getServerData: () => ({ props: { source: "server" } }),
        };

        const result = await fetcher.fetchData(
          pageModule,
          createContext(),
          "production",
        );

        assertEquals(getProps<{ source: string }>(result).source, "server");
      });
    });

    it("defaults an omitted mode to production", async () => {
      const fetcher = new DataFetcher();
      const pageModule: PageWithData<{ source: string }> = {
        default: () => null,
        getServerData: () => ({ props: { source: "server" } }),
        getStaticData: () => ({ props: { source: "static" } }),
      };

      const result = await fetcher.fetchData(pageModule, createContext());

      assertEquals(getProps<{ source: string }>(result).source, "static");
    });

    it("should handle redirect from data function", async () => {
      const fetcher = new DataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({
          redirect: { destination: "/login", permanent: false },
        }),
      };

      const result = await fetcher.fetchData(pageModule, createContext());

      assertEquals(result.redirect?.destination, "/login");
    });

    it("should handle notFound from data function", async () => {
      const fetcher = new DataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({ notFound: true }),
      };

      const result = await fetcher.fetchData(pageModule, createContext());

      assertEquals(result.notFound, true);
    });
  });

  describe("getStaticPaths", () => {
    it("should return null when getStaticPaths not defined", async () => {
      const fetcher = new DataFetcher();
      const pageModule: PageWithData = { default: () => null };

      const result = await fetcher.getStaticPaths(pageModule);

      assertEquals(result, null);
    });

    it("should return paths from getStaticPaths", async () => {
      const fetcher = new DataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getStaticPaths: () => ({
          paths: [{ params: { id: "1" } }, { params: { id: "2" } }],
          fallback: false,
        }),
      };

      const result = await fetcher.getStaticPaths(pageModule);

      assertExists(result);
      assertEquals(result.paths.length, 2);
      assertEquals(result.fallback, false);
    });

    it("should support fallback: blocking", async () => {
      const fetcher = new DataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getStaticPaths: () => ({
          paths: [],
          fallback: "blocking",
        }),
      };

      const result = await fetcher.getStaticPaths(pageModule);

      assertEquals(result?.fallback, "blocking");
    });
  });

  describe("clearCache", () => {
    it("should clear all cache without pattern", async () => {
      await runWithCacheKeyContext(CACHE_KEY_CONTEXT, async () => {
        const fetcher = new DataFetcher();
        const counter = createCountingStaticPage();
        const context = createPostContext(1);

        await fetcher.fetchData(counter.pageModule, context, "production");
        await fetcher.fetchData(counter.pageModule, context, "production");
        assertEquals(counter.calls(), 1, "a second production fetch must be served from cache");

        fetcher.clearCache();

        await fetcher.fetchData(counter.pageModule, context, "production");
        assertEquals(counter.calls(), 2, "clearCache() must evict the cached static-data entry");
      });
    });

    it("should clear cache matching pattern", async () => {
      await runWithCacheKeyContext(CACHE_KEY_CONTEXT, async () => {
        const fetcher = new DataFetcher();
        const counter = createCountingStaticPage();

        await fetcher.fetchData(counter.pageModule, createPostContext(1), "production");
        await fetcher.fetchData(counter.pageModule, createPostContext(2), "production");
        assertEquals(counter.calls(), 2, "each page must be fetched once before the eviction");

        fetcher.clearCache("/posts/1");

        await fetcher.fetchData(counter.pageModule, createPostContext(1), "production");
        await fetcher.fetchData(counter.pageModule, createPostContext(2), "production");
        assertEquals(
          counter.calls(),
          3,
          "clearCache(pattern) must evict only the matching page",
        );
      });
    });

    it("should clear every entry for an empty pattern", async () => {
      await runWithCacheKeyContext(CACHE_KEY_CONTEXT, async () => {
        const fetcher = new DataFetcher();
        const counter = createCountingStaticPage();

        await fetcher.fetchData(counter.pageModule, createPostContext(1), "production");
        await fetcher.fetchData(counter.pageModule, createPostContext(2), "production");
        assertEquals(counter.calls(), 2, "each page must be fetched once before the eviction");

        // Every cache key contains the empty string, so an empty pattern is a
        // full clear rather than a no-op.
        fetcher.clearCache("");

        await fetcher.fetchData(counter.pageModule, createPostContext(1), "production");
        await fetcher.fetchData(counter.pageModule, createPostContext(2), "production");
        assertEquals(counter.calls(), 4, "an empty pattern must evict every cached entry");
      });
    });
  });

  describe("integration scenarios", () => {
    it("should handle page with all data functions", async () => {
      const fetcher = new DataFetcher();
      const pageModule: PageWithData<{ title: string }> = {
        default: () => null,
        getServerData: (ctx) => ({ props: { title: `Server: ${ctx.params.id}` } }),
        getStaticData: (ctx) => ({
          props: { title: `Static: ${ctx.params.id}` },
          revalidate: 60,
        }),
        getStaticPaths: () => ({
          paths: [{ params: { id: "1" } }, { params: { id: "2" } }],
          fallback: false,
        }),
      };

      const context = createContext({
        params: { id: "1" },
        url: new URL("http://localhost/posts/1"),
      });

      const devResult = await fetcher.fetchData(pageModule, context, "development");
      assertEquals(getProps<{ title: string }>(devResult).title, "Server: 1");

      const prodResult = await fetcher.fetchData(pageModule, context, "production");
      assertEquals(getProps<{ title: string }>(prodResult).title, "Static: 1");

      const paths = await fetcher.getStaticPaths(pageModule);
      assertEquals(paths?.paths.length, 2);
    });

    it("should pass full context to getServerData", async () => {
      const fetcher = new DataFetcher();
      let receivedContext: DataContext | undefined;

      const pageModule: PageWithData = {
        default: () => null,
        getServerData: (ctx) => {
          receivedContext = ctx;
          return { props: {} };
        },
      };

      const context = createContext({
        params: { slug: "test" },
        query: new URLSearchParams("?sort=date"),
        request: new Request("http://localhost/posts/test?sort=date", {
          headers: { "X-Custom": "header" },
        }),
        url: new URL("http://localhost/posts/test?sort=date"),
      });

      await fetcher.fetchData(pageModule, context);

      assertExists(receivedContext);
      assertEquals(receivedContext.params.slug, "test");
      assertEquals(receivedContext.query.get("sort"), "date");
      assertExists(receivedContext.request);
      assertEquals(receivedContext.url.pathname, "/posts/test");
    });
  });
});
