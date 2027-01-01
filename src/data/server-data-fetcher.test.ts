import { legacyFields } from "#veryfront/testing/legacy-fields.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { __resolveDataWorkerIdentityForTests, ServerDataFetcher } from "./server-data-fetcher.ts";
import { DataFetcher } from "./data-fetcher.ts";
import type { DataContext, DataResult, PageWithData } from "./types.ts";
import { notFound, redirect } from "./helpers.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { join } from "node:path";
import { getProjectEnvSnapshot, runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { markProjectEnvUnavailable } from "#veryfront/platform/compat/process/project-env-contract.ts";
import { DATA_FETCH_TIMEOUT_MS } from "#veryfront/config/defaults.ts";
import { TimeoutError } from "#veryfront/rendering/utils/stream-utils.ts";
import { FakeTime } from "#std/testing/time";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";
import { currentRagStoreProjectDir } from "#veryfront/embedding/host-rag-store.ts";

describe("ServerDataFetcher", () => {
  function createContext(overrides: Partial<DataContext> = {}): DataContext {
    return {
      params: {},
      query: new URLSearchParams(),
      request: new Request("http://localhost/test"),
      url: new URL("http://localhost/test"),
      ...overrides,
    };
  }

  function createIdentity(): ApplicationIdentity {
    return {
      issuer: "https://issuer.example.test",
      subject: "user-123",
      email: "user@example.test",
      groups: ["engineering"],
      roles: ["reader"],
      groupsComplete: true,
      claims: { sub: "user-123" },
    };
  }

  it("prepares no module while the project environment is unknown", async () => {
    let prepared = 0;
    const read = () =>
      new DataFetcher().fetchModuleDataIsolated(createContext(), {
        workerScope: "unknown-environment",
        modulePath: "pages/page.tsx",
        projectDir: "/project",
        select: "server-preferred",
        prepareModule: () => {
          prepared++;
          return Promise.reject(new Error("not needed"));
        },
      });
    await runWithProjectEnv({}, async () => {
      markProjectEnvUnavailable(getProjectEnvSnapshot()!);
      const results = await Promise.allSettled(Array.from({ length: 8 }, read));
      for (const result of results) {
        assertStringIncludes(String(result.status === "rejected" && result.reason), "unavailable");
      }
    });
    assertEquals(prepared, 0);
    // The next request still reaches its module.
    await runWithProjectEnv({}, () => assertRejects(read, Error, "not needed"));
  });

  it("counts the build of a module without a data function against the deadline", async () => {
    const read = (buildMs: number, timeoutMs: number) =>
      new DataFetcher().fetchModuleDataIsolated(createContext(), {
        modulePath: "pages/page.tsx",
        projectDir: "/project",
        select: "server-preferred",
        skipsWithoutDataFunction: true,
        timeoutMs,
        prepareModule: () => {
          // Blocks, so that the deadline passes before its timer can run.
          const end = performance.now() + buildMs;
          while (performance.now() < end);
          return Promise.resolve({ source: "export {};", sha256: "", noDataFunction: true });
        },
      });
    await runWithProjectEnv({}, async () => {
      assertEquals(await read(0, 60_000), { result: { props: {} }, fetcher: "none" });
      await assertRejects(() => read(20, 5), TimeoutError);
    });
  });

  describe("constructor", () => {
    it("should create instance without adapter", () => {
      assertExists(new ServerDataFetcher());
    });

    it("should create instance without arguments", () => {
      assertExists(new ServerDataFetcher());
    });
  });

  for (const cause of ["abort", "deadline"]) {
    it(`stops getServerData on ${cause} even if the handler ignores cancellation`, async () => {
      using time = new FakeTime();
      const owner = new AbortController();
      const reason = new Error("render cancelled");
      const started = Promise.withResolvers<AbortSignal | undefined>();
      const context = createContext({ signal: owner.signal });
      const result = new ServerDataFetcher().fetch({
        default: () => null,
        getServerData: ({ signal }) => {
          started.resolve(signal);
          return new Promise<never>(() => {});
        },
      }, context);
      const rejected = assertRejects(() => result);
      const signal = await started.promise;
      if (cause === "abort") owner.abort(reason);
      await time.tickAsync(cause === "abort" ? 0 : DATA_FETCH_TIMEOUT_MS);
      assertExists(signal);
      assertEquals(signal.aborted, true);
      const error = await rejected;
      assertEquals(error === signal.reason, true);
      if (cause === "abort") assertEquals(error === reason, true);
      else assertEquals(error instanceof TimeoutError, true);
    });
  }

  describe("fetch", () => {
    it("does not charge disconnects to the project circuit breaker", async () => {
      const fetcher = new ServerDataFetcher();
      const request = new Request("http://localhost/", {
        headers: { "x-project-id": "disconnects" },
      });
      const reason = new Error("disconnect");
      for (let i = 0; i < 6; i++) {
        const owner = new AbortController();
        const result = fetcher.fetch({
          default: () => null,
          getServerData: () => {
            owner.abort(reason);
            return Promise.reject(reason);
          },
        }, createContext({ request, signal: owner.signal }));
        assertEquals((await assertRejects(() => result)) === reason, true);
      }
      const result = await fetcher.fetch({
        default: () => null,
        getServerData: () => ({ props: { ok: true } }),
      }, createContext({ request }));
      assertEquals(result.props, { ok: true });
    });

    it("rejects remote raw server-data execution before project code runs", async () => {
      const fetcher = new ServerDataFetcher();
      let executed = false;
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          executed = true;
          return { props: {} };
        },
      };

      await assertRejects(
        () =>
          fetcher.fetch(pageModule, createContext(), {
            isLocalProject: false,
            modulePath: "/tenant/page.ts",
            projectDir: "/tenant",
          }),
        Error,
        "Remote server-data execution requires",
      );
      assertEquals(executed, false);
    });

    it("allows server-data execution in an explicitly capable dedicated runtime", async () => {
      const fetcher = new ServerDataFetcher();
      let executed = false;
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          executed = true;
          return { props: { source: "dedicated" } };
        },
      };

      const result = await fetcher.fetch(pageModule, createContext(), {
        isLocalProject: false,
        allowHostProjectCodeExecution: true,
      });

      assertEquals(result.props, { source: "dedicated" });
      assertEquals(executed, true);
    });

    it("binds reusable data workers to tenant, source, policy, and project env", async () => {
      const identity = (
        workerScope: string,
        sourceGeneration: string,
        policy: Parameters<typeof runWithExactSourceIntegrationPolicy>[0],
        projectEnv: Record<string, string>,
      ) =>
        runWithProjectEnv(
          projectEnv,
          () =>
            runWithExactSourceIntegrationPolicy(policy, () =>
              __resolveDataWorkerIdentityForTests({
                workerScope,
                sourceGeneration,
              })),
        );

      const unrestricted = { schemaVersion: 1, mode: "unrestricted" } as const;
      const denyAll = {
        schemaVersion: 1,
        mode: "allowlist",
        integrations: {},
      } as const;
      const baseline = await identity("tenant-a", "release-a", unrestricted, {
        TENANT_SECRET: "one",
      });
      const same = await identity("tenant-a", "release-a", unrestricted, {
        TENANT_SECRET: "one",
      });
      const changedTenant = await identity("tenant-b", "release-a", unrestricted, {
        TENANT_SECRET: "one",
      });
      const changedSource = await identity("tenant-a", "release-b", unrestricted, {
        TENANT_SECRET: "one",
      });
      const changedPolicy = await identity("tenant-a", "release-a", denyAll, {
        TENANT_SECRET: "one",
      });
      const changedEnv = await identity("tenant-a", "release-a", unrestricted, {
        TENANT_SECRET: "two",
      });
      const allowStripe = {
        schemaVersion: 1,
        mode: "allowlist",
        integrations: { stripe: { allowedToolIds: null } },
      } as const;
      const changedAllowlist = await identity("tenant-a", "release-a", allowStripe, {
        TENANT_SECRET: "one",
      });

      assertEquals(baseline.reusable, true);
      assertEquals(same.workerId, baseline.workerId);
      assertEquals(changedTenant.workerId === baseline.workerId, false);
      assertEquals(changedSource.workerId === baseline.workerId, false);
      assertEquals(changedPolicy.workerId === baseline.workerId, false);
      assertEquals(changedEnv.workerId === baseline.workerId, false);
      assertEquals(
        changedAllowlist.workerId === changedPolicy.workerId,
        false,
        "two allowlist policies with different integrations must not share a reusable worker",
      );
    });

    it("does not reuse a data worker without a host-owned scope and generation", async () => {
      const unscoped = await runWithExactSourceIntegrationPolicy(
        { schemaVersion: 1, mode: "unrestricted" },
        () => __resolveDataWorkerIdentityForTests({}),
      );

      assertEquals(
        unscoped.reusable,
        false,
        "an admission without a host-owned scope must stay single-use so its worker is evicted",
      );
    });

    it("should return empty props when getServerData is not defined", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = { default: () => null };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.props, {});
      assertEquals(result.redirect, undefined);
      assertEquals(result.notFound, undefined);
    });

    it("should call getServerData with context", async () => {
      const fetcher = new ServerDataFetcher();
      let receivedContext: DataContext | undefined;

      const pageModule: PageWithData = {
        default: () => null,
        getServerData: (ctx) => {
          receivedContext = ctx;
          return { props: {} };
        },
      };

      const context = createContext({ params: { id: "123" } });
      await fetcher.fetch(pageModule, context);

      assertExists(receivedContext);
      assertEquals(receivedContext.params.id, "123");
    });

    it("should return props from getServerData", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData<{ title: string; count: number }> = {
        default: () => null,
        getServerData: () => ({ props: { title: "Hello", count: 42 } }),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.props, { title: "Hello", count: 42 });
    });

    it("should handle redirect result", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({
          redirect: { destination: "/login", permanent: false },
        }),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.redirect?.destination, "/login");
      assertEquals(result.redirect?.permanent, false);
      assertEquals(result.props, undefined);
    });

    it("should handle permanent redirect", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({
          redirect: { destination: "/new-url", permanent: true },
        }),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.redirect?.permanent, true);
    });

    it("should handle notFound result", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({ notFound: true }),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.notFound, true);
      assertEquals(result.props, undefined);
      assertEquals(result.redirect, undefined);
    });

    it("should preserve revalidate option", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({
          props: { data: "test" },
          revalidate: 60,
        }),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.revalidate, 60);
    });

    it("preserves response metadata returned from getServerData", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: (): DataResult => ({
          props: { ok: true },
          headers: { "x-page-state": "fresh" },
          cookies: [{
            name: "session",
            value: "abc",
            path: "/",
            httpOnly: true,
            sameSite: "lax",
          }],
        }),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.headers, { "x-page-state": "fresh" });
      assertEquals(result.cookies, [{
        name: "session",
        value: "abc",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
      }]);
    });

    it("rejects framework-owned headers from getServerData", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({
          props: {},
          headers: { "set-cookie": "session=unsafe" },
        } as DataResult & { headers: Record<string, string> }),
      };

      await assertRejects(
        () => fetcher.fetch(pageModule, createContext()),
        TypeError,
        'getServerData cannot set framework-owned response header "set-cookie"',
      );
    });

    it("should handle revalidate: false", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({
          props: {},
          revalidate: false,
        }),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.revalidate, false);
    });

    it("should default props to empty object if undefined", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({}),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.props, {});
    });

    it("should throw when getServerData throws", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw new Error("Database connection failed");
        },
      };

      await assertRejects(
        () => fetcher.fetch(pageModule, createContext()),
        Error,
        "Database connection failed",
      );
    });

    it("fails a getServerData that never settles after the data fetch timeout", async () => {
      using time = new FakeTime();
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => new Promise<never>(() => {}),
      };
      // An isolated breaker namespace keeps this deliberate failure from
      // counting against the shared "default" project breaker.
      const request = new Request("http://localhost/test", {
        headers: { "x-project-id": "data-fetch-timeout-test" },
      });

      const rejected = assertRejects(
        () => fetcher.fetch(pageModule, createContext({ request })),
        TimeoutError,
        "getServerData for /test",
        "a hung loader must fail after the data fetch timeout instead of hanging the request",
      );

      await time.tickAsync(DATA_FETCH_TIMEOUT_MS + 1);
      await rejected;
    });

    it("should support synchronous getServerData", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData<{ sync: boolean }> = {
        default: () => null,
        getServerData: () => ({ props: { sync: true } }),
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.props, { sync: true });
    });

    it("should pass request object in context", async () => {
      const fetcher = new ServerDataFetcher();
      let receivedRequest: Request | undefined;

      const pageModule: PageWithData = {
        default: () => null,
        getServerData: (ctx) => {
          receivedRequest = ctx.request;
          return { props: {} };
        },
      };

      const request = new Request("http://localhost/api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });

      await fetcher.fetch(pageModule, createContext({ request }));

      assertExists(receivedRequest);
      assertEquals(receivedRequest.method, "POST");
    });

    it("should pass query params in context", async () => {
      const fetcher = new ServerDataFetcher();
      let receivedQuery: URLSearchParams | undefined;

      const pageModule: PageWithData = {
        default: () => null,
        getServerData: (ctx) => {
          receivedQuery = ctx.query;
          return { props: {} };
        },
      };

      const query = new URLSearchParams("?search=test&page=2");
      await fetcher.fetch(pageModule, createContext({ query }));

      assertExists(receivedQuery);
      assertEquals(receivedQuery.get("search"), "test");
      assertEquals(receivedQuery.get("page"), "2");
    });
  });

  describe("project directory scope", () => {
    it("runs a host getServerData with store paths relative to its project", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: async () => {
          await Promise.resolve();
          return { props: { storeDir: currentRagStoreProjectDir() ?? null } };
        },
      };

      const scoped = await fetcher.fetch(pageModule, createContext(), {
        projectDir: "/srv/projects/project-a",
        isLocalProject: true,
      });
      const unscoped = await fetcher.fetch(pageModule, createContext());

      assertEquals(scoped.props, { storeDir: "/srv/projects/project-a" });
      assertEquals(unscoped.props, { storeDir: null });
    });
  });

  describe("fetchIsolated body size guard", () => {
    afterEach(() => {
      try {
        Deno.env.delete("WORKER_ISOLATION_ENABLED");
      } catch { /* ok */ }
      try {
        Deno.env.delete("WORKER_ISOLATION_DATA");
      } catch { /* ok */ }
      __resetPoolForTests();
    });

    it("should reject oversized request bodies in isolated data fetch", async () => {
      // Enable data isolation
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_DATA", "1");
      __resetPoolForTests();

      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({ props: { data: "test" } }),
      };

      // Create a body larger than 10 MB
      const largeBody = new Uint8Array(11 * 1024 * 1024);
      const request = new Request("http://localhost/test", {
        method: "POST",
        body: largeBody,
      });

      await assertRejects(
        () =>
          fetcher.fetch(
            pageModule,
            createContext({ request }),
            { modulePath: "/tmp/test/page.ts", projectDir: "/tmp/test" },
          ),
        Error,
        "exceeds size limit",
      );
    });

    it("should reject via Content-Length header before buffering", async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_DATA", "1");
      __resetPoolForTests();

      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({ props: {} }),
      };

      // Small body but Content-Length claims 20 MB
      const request = new Request("http://localhost/test", {
        method: "POST",
        body: "small",
        headers: { "content-length": String(20 * 1024 * 1024) },
      });

      await assertRejects(
        () =>
          fetcher.fetch(
            pageModule,
            createContext({ request }),
            { modulePath: "/tmp/test/page.ts", projectDir: "/tmp/test" },
          ),
        Error,
        "exceeds size limit",
      );
    });

    it("should bound chunked bodies while streaming and cancel the source", async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_DATA", "1");
      __resetPoolForTests();

      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({ props: {} }),
      };
      const chunk = new Uint8Array(6 * 1024 * 1024);
      let cancelled = false;
      const request = new Request("http://localhost/test", {
        method: "POST",
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
      });

      await assertRejects(
        () =>
          fetcher.fetch(
            pageModule,
            createContext({ request }),
            { modulePath: "/tmp/test/page.ts", projectDir: "/tmp/test" },
          ),
        Error,
        "exceeds size limit",
      );
      assertEquals(cancelled, true);
    });

    it("requires an exact source integration policy even for a bodyless isolated fetch", async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_DATA", "1");
      __resetPoolForTests();

      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => ({ props: { ok: true } }),
      };

      // GET request with no body
      const request = new Request("http://localhost/test", { method: "GET" });

      // The worker boundary is strict: isolated project code cannot run without
      // the exact source policy established by request middleware.
      const error = (await assertRejects(
        () =>
          fetcher.fetch(
            pageModule,
            createContext({ request }),
            { modulePath: "/tmp/test/page.ts", projectDir: "/tmp/test" },
          ),
        Error,
        "requires an exact source integration policy",
      )) as Error;
      assertEquals(
        error.message.includes("exceeds size limit"),
        false,
        "a bodyless request must never engage the worker body size guard",
      );
    });
  });

  describe("thrown control results", () => {
    // SSR must recognize a thrown notFound() object before generic error
    // handling can stringify it as `[object Object]` and return 500.
    it("treats a thrown notFound() as a 404 result", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw notFound();
        },
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.notFound, true);
      assertEquals(result.redirect, undefined);
    });

    it("treats a thrown redirect() as a redirect result", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw redirect("/login", true);
        },
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.redirect?.destination, "/login");
      assertEquals(result.redirect?.permanent, true);
      assertEquals(result.notFound, undefined);
    });

    it("preserves response metadata from a thrown redirect()", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw redirect("/account", false, {
            headers: { "x-auth-result": "signed-in" },
            cookies: [{ name: "session", value: "abc", path: "/" }],
          });
        },
      };

      const result = await fetcher.fetch(pageModule, createContext());

      assertEquals(result.headers, { "x-auth-result": "signed-in" });
      assertEquals(result.cookies, [{ name: "session", value: "abc", path: "/" }]);
    });

    it("still propagates a genuine Error", async () => {
      const fetcher = new ServerDataFetcher();
      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw new Error("intentional test error from getServerData");
        },
      };

      // Own project id so this gets a fresh circuit breaker, unaffected by the
      // failures other tests in this file record against the default one.
      const context = createContext({
        request: new Request("http://localhost/test", {
          headers: { "x-project-id": "thrown-control-results" },
        }),
      });

      await assertRejects(
        () => fetcher.fetch(pageModule, context),
        Error,
        "intentional test error from getServerData",
      );
    });

    // Regression: normalising the thrown result in the outer `catch` let the
    // circuit breaker record it as a failure first. Five 404s on one project
    // opened the shared breaker and every data route after that failed fast
    // for 30 seconds, turning a working 404 page into a site-wide outage.
    it("does not open the circuit breaker on repeated 404s", async () => {
      const fetcher = new ServerDataFetcher();
      const context = createContext({
        request: new Request("http://localhost/test", {
          headers: { "x-project-id": "repeated-not-found" },
        }),
      });

      const notFoundPage: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw notFound();
        },
      };

      // The sixth call crosses the breaker's threshold of five failures.
      for (let i = 0; i < 6; i++) {
        const result = await fetcher.fetch(notFoundPage, context);
        assertEquals(result.notFound, true, `call ${i + 1} should still reach getServerData`);
      }

      // An unrelated route on the same project still works.
      const okPage: PageWithData = {
        default: () => null,
        getServerData: () => ({ props: { ok: true } }),
      };

      const result = await fetcher.fetch(okPage, context);
      assertEquals(result.props, { ok: true });
    });

    it("does not open the circuit breaker on repeated redirects", async () => {
      const fetcher = new ServerDataFetcher();
      const context = createContext({
        request: new Request("http://localhost/test", {
          headers: { "x-project-id": "repeated-redirect" },
        }),
      });

      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw redirect("/login");
        },
      };

      for (let i = 0; i < 6; i++) {
        const result = await fetcher.fetch(pageModule, context);
        assertEquals(result.redirect?.destination, "/login", `call ${i + 1} should still redirect`);
      }
    });

    it("keeps marked prefetch failures out of the foreground circuit breaker", async () => {
      const fetcher = new ServerDataFetcher();
      const projectId = `prefetch-breaker-isolation-${crypto.randomUUID()}`;
      const prefetchContext = createContext({
        request: new Request("http://localhost/test", {
          headers: {
            "x-project-id": projectId,
            "x-veryfront-prefetch": "1",
          },
        }),
      });
      const foregroundContext = createContext({
        request: new Request("http://localhost/test", {
          headers: { "x-project-id": projectId },
        }),
      });

      const failingPage: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw new Error("intentional prefetch failure");
        },
      };

      for (let i = 0; i < 5; i++) {
        await assertRejects(() => fetcher.fetch(failingPage, prefetchContext));
      }

      const okPage: PageWithData = {
        default: () => null,
        getServerData: () => ({ props: { ok: true } }),
      };

      const result = await fetcher.fetch(okPage, foregroundContext);
      assertEquals(result.props, { ok: true });
    });

    it("keeps one project's failures out of another project's circuit breaker", async () => {
      // The application request carries no routing headers, so only the
      // host-owned project scope can tell two projects apart.
      const fetcher = new ServerDataFetcher();
      const run = crypto.randomUUID();
      const failingPage: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw new Error("intentional failure in project a");
        },
      };
      const okPage: PageWithData = {
        default: () => null,
        getServerData: () => ({ props: { ok: true } }),
      };

      for (let i = 0; i < 5; i++) {
        await assertRejects(() =>
          fetcher.fetch(failingPage, createContext(), {
            workerScope: `project-a-${run}`,
            sourceGeneration: "g",
          })
        );
      }

      const result = await fetcher.fetch(okPage, createContext(), {
        workerScope: `project-b-${run}`,
        sourceGeneration: "g",
      });
      assertEquals(result.props, { ok: true });
    });

    // Worker isolation is the configuration operators are told to use for
    // untrusted project code, so the in-process path alone is not enough. A
    // control result thrown inside the worker is a plain object, and the worker
    // error path serialized it with String(), producing "[object Object]" and a
    // 500 on the host.
    describe("under worker isolation", () => {
      let projectDir: string | null = null;

      afterEach(async () => {
        try {
          Deno.env.delete("WORKER_ISOLATION_ENABLED");
        } catch { /* ok */ }
        try {
          Deno.env.delete("WORKER_ISOLATION_DATA");
        } catch { /* ok */ }
        __resetPoolForTests();

        if (projectDir) {
          await Deno.remove(projectDir, { recursive: true }).catch(() => {});
          projectDir = null;
        }
      });

      async function writeIsolatedPage(source: string): Promise<
        { modulePath: string; projectDir: string }
      > {
        const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "vf-isolated-data-" }));
        projectDir = dir;
        const modulePath = join(dir, "page.ts");
        await Deno.writeTextFile(modulePath, source);

        Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
        Deno.env.set("WORKER_ISOLATION_DATA", "1");
        __resetPoolForTests();

        return { modulePath, projectDir: dir };
      }

      // The worker cannot import the framework helpers: its read permission is
      // scoped to the project directory. `notFound()` brands its result with a
      // registered symbol precisely so a result built anywhere is recognised
      // everywhere, so the fixture rebuilds the same public brand.
      const BRAND_SOURCE =
        `Object.defineProperty(result, Symbol.for("veryfront.dataControlResult"), { value: true });`;

      function isolatedFetch(
        modulePath: string,
        dir: string,
        context: DataContext = createContext(),
      ): Promise<DataResult> {
        const fetcher = new ServerDataFetcher();
        const pageModule: PageWithData = {
          default: () => null,
          getServerData: () => ({ props: {} }),
        };

        return runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () =>
            fetcher.fetch(pageModule, context, {
              modulePath,
              projectDir: dir,
              isLocalProject: true,
            }),
        );
      }

      it("treats a thrown notFound() as a 404 result", async () => {
        const { modulePath, projectDir: dir } = await writeIsolatedPage(
          `export function getServerData() {
             const result = { notFound: true };
             ${BRAND_SOURCE}
             throw result;
           }
           export default function Page() { return null; }`,
        );

        const result = await isolatedFetch(modulePath, dir);

        assertEquals(result.notFound, true);
        assertEquals(result.redirect, undefined);
      });

      it("treats a thrown redirect() as a redirect result", async () => {
        const { modulePath, projectDir: dir } = await writeIsolatedPage(
          `export function getServerData() {
             const result = {
               redirect: { destination: "/login", permanent: true },
               headers: { "x-auth-result": "signed-in" },
               cookies: [{ name: "session", value: "abc", path: "/" }],
             };
             ${BRAND_SOURCE}
             throw result;
           }
           export default function Page() { return null; }`,
        );

        const result = await isolatedFetch(modulePath, dir);

        assertEquals(result.redirect?.destination, "/login");
        assertEquals(result.redirect?.permanent, true);
        assertEquals(result.notFound, undefined);
        assertEquals(result.headers, { "x-auth-result": "signed-in" });
        assertEquals(result.cookies, [{ name: "session", value: "abc", path: "/" }]);
      });

      it("still propagates a genuine Error thrown in the worker", async () => {
        const { modulePath, projectDir: dir } = await writeIsolatedPage(
          `export function getServerData() {
             throw new Error("intentional test error from isolated getServerData");
           }
           export default function Page() { return null; }`,
        );

        await assertRejects(
          () => isolatedFetch(modulePath, dir),
          Error,
          "intentional test error from isolated getServerData",
        );
      });

      it("keeps serving after refusals for lack of room, not after failures", async () => {
        const { modulePath, projectDir: dir } = await writeIsolatedPage(
          `export async function getServerData({ url }) {
             if (url.searchParams.has("fail")) throw new Error("page data failed");
             await new Promise((resolve) => setTimeout(resolve, 200));
             return { props: {} };
           }
           export default function Page() { return null; }`,
        );
        const visit = (query = "") => {
          const url = new URL(`http://localhost/test${query}`);
          const headers = { "x-project-id": `refusals-${dir}` };
          const request = new Request(url, { headers });
          return isolatedFetch(modulePath, dir, createContext({ url, request }));
        };
        const visits = await Promise.allSettled(Array.from({ length: 40 }, () => visit()));
        const refused = visits.filter((result) =>
          result.status === "rejected" && result.reason.slug === "service-overloaded"
        );
        assertEquals(refused.length >= 5, true);
        assertEquals(refused.length, visits.filter(({ status }) => status === "rejected").length);
        assertEquals((await visit()).props, {});

        for (let count = 0; count < 5; count++) {
          await assertRejects(() => visit("?fail"), Error, "page data failed");
        }
        await assertRejects(() => visit(), Error, "Circuit breaker");
      });

      it("does not expose infrastructure headers to isolated server-data hooks", async () => {
        const { modulePath, projectDir: dir } = await writeIsolatedPage(
          `export function getServerData(context) {
             return {
               props: {
                 authorization: context.request.headers.get("authorization"),
                 projectId: context.request.headers.get("x-project-id"),
                 token: context.request.headers.get("x-token"),
                 veryfront: context.request.headers.get("x-veryfront-release-id"),
               },
             };
           }
           export default function Page() { return null; }`,
        );
        const request = new Request("http://localhost/test", {
          headers: {
            authorization: "Bearer application-user",
            "x-project-id": "tenant-42",
            "x-token": "platform-secret",
            "x-veryfront-release-id": "release-secret",
          },
        });

        const result = await isolatedFetch(
          modulePath,
          dir,
          createContext({ request }),
        );

        assertEquals(result.props, {
          authorization: "Bearer application-user",
          projectId: null,
          token: null,
          veryfront: null,
        });
      });

      it("passes normalized application identity to isolated server-data hooks", async () => {
        const { modulePath, projectDir: dir } = await writeIsolatedPage(
          `export function getServerData(context) {
             return {
               props: {
                 identity: context.identity,
                 applicationIdentity: context.applicationIdentity,
                 sameIdentityAlias: context.identity === context.applicationIdentity,
                 rawSubjectHeader: context.request.headers.get("x-auth-subject"),
               },
             };
           }
           export default function Page() { return null; }`,
        );
        const identity = createIdentity();

        const result = await isolatedFetch(
          modulePath,
          dir,
          createContext({
            identity,
            ...legacyFields({ applicationIdentity: identity }),
          }),
        );

        assertEquals(result.props, {
          identity,
          applicationIdentity: identity,
          sameIdentityAlias: true,
          rawSubjectHeader: null,
        });
      });
    });

    it("still opens the circuit breaker on repeated genuine errors", async () => {
      const fetcher = new ServerDataFetcher();
      const context = createContext({
        request: new Request("http://localhost/test", {
          headers: { "x-project-id": "repeated-genuine-errors" },
        }),
      });

      const pageModule: PageWithData = {
        default: () => null,
        getServerData: () => {
          throw new Error("intentional test error from getServerData");
        },
      };

      for (let i = 0; i < 5; i++) {
        await assertRejects(() => fetcher.fetch(pageModule, context));
      }

      // The sixth call fails fast rather than running the handler again.
      await assertRejects(
        () => fetcher.fetch(pageModule, context),
        Error,
        "Circuit breaker",
      );
    });
  });
});
