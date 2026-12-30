import "#veryfront/schemas/_test-setup.ts";
/**
 * Custom 404 and error pages in the project worker (`WORKER_ISOLATION_SSR`).
 *
 * Real files render in a real worker. Each page reports which realm evaluated
 * it: a project worker may read only the project and framework sources, so
 * statting "/" throws there. A module-scope marker shows the module was never
 * imported on the host.
 *
 * @module tests/integration/rendering/isolated-error-pages
 */

import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { ResponseBuilder } from "#veryfront/security/http/response/builder.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { tryErrorPageFallback } from "#veryfront/server/handlers/request/ssr/error-page-fallback.ts";
import { tryNotFoundFallback } from "#veryfront/server/handlers/request/ssr/not-found-fallback.ts";
import {
  createIsolatedFallbackRender,
  isolatedFallbackWorkerIdentity,
} from "#veryfront/server/handlers/request/ssr/isolated-fallback-render.ts";
import { preparedSourceGeneration } from "#veryfront/rendering/isolated-worker-render.ts";
import {
  __setProjectBuildLimiterForTests,
  ProjectBuildLimiter,
  ProjectBuildLimitError,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import type { HandlerContext } from "#veryfront/server/handlers/types.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;
const HOST_MARKER = "__vfIsolatedErrorPageHostMarker";
const PROBE = `
(globalThis as Record<string, unknown>).${HOST_MARKER} = true;
function realm() {
  try {
    Deno.statSync("/");
    return "host";
  } catch {
    return "worker";
  }
}
`;

function inProject(
  name: string,
  files: Record<string, string>,
  run: (ctx: HandlerContext) => Promise<void>,
): Promise<void> {
  return withTestContext(name, async ({ projectDir }) => {
    for (const flag of ISOLATION_FLAGS) Deno.env.set(flag, "1");
    await __resetPoolForTests();
    for (const [path, source] of Object.entries(files)) {
      const file = join(projectDir, path);
      await mkdir(dirname(file), { recursive: true });
      await writeTextFile(file, source);
    }
    const ctx: HandlerContext = {
      projectDir,
      adapter: denoAdapter,
      securityConfig: null,
      projectId: name,
    };
    await runWithExactSourceIntegrationPolicy(
      { schemaVersion: 1, mode: "unrestricted" },
      () => run(ctx),
    );
    assertEquals((globalThis as Record<string, unknown>)[HOST_MARKER], undefined);
  });
}

const request = () => new Request("http://localhost/shop/missing");

describe("custom 404 and error pages in the project worker", () => {
  afterEach(async () => {
    for (const flag of ISOLATION_FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
    delete (globalThis as Record<string, unknown>)[HOST_MARKER];
  });

  it("uses the worker of the page it replaces", () => {
    // What a page render reads, and the same release before that is known.
    const page = {
      projectId: "project-a",
      environment: "production",
      contentSourceId: "release-r1",
      releaseId: "r1",
    } as unknown as NonNullable<HandlerContext["enriched"]>;
    const ctx: HandlerContext = {
      projectDir: "/project",
      adapter: denoAdapter,
      securityConfig: null,
      projectId: "project-a",
      releaseId: "r1",
      resolvedEnvironment: "production",
    };
    const expected = {
      workerScope: "project-a",
      sourceGeneration: preparedSourceGeneration({
        releaseId: "r1",
        contentSourceId: "release-r1",
        environment: "production",
      }),
    };
    assertEquals(isolatedFallbackWorkerIdentity({ ...ctx, enriched: page }), expected);
    assertEquals(isolatedFallbackWorkerIdentity(ctx), expected);
  });

  it("renders the nearest not-found page", async () => {
    await inProject("isolated-not-found", {
      "app/not-found.tsx": `export default function Root() { return <p>root</p>; }`,
      "app/shop/not-found.tsx": `${PROBE}
import { useRouter } from "veryfront/router";
export default function Missing() {
  return <p id="missing" data-realm={realm()}>{useRouter().pathname}</p>;
}`,
    }, async (ctx) => {
      const response = await tryNotFoundFallback(
        request(),
        "shop/missing",
        ctx,
        new ResponseBuilder(),
      );
      assertExists(response);
      assertEquals(response.status, 404);
      assertStringIncludes(await response.text(), '<p id="missing" data-realm="worker">/</p>');
    });
  });

  it("renders pages/500 with the status, path and an error to read", async () => {
    await inProject("isolated-500", {
      "pages/500.tsx": `${PROBE}
export default function Failed({ statusCode, pathname, err }) {
  const kind = err instanceof Error ? "error" : "other";
  return <p data-realm={realm()} data-kind={kind}>{\`\${statusCode} \${pathname} \${err}\`}</p>;
}`,
    }, async (ctx) => {
      const error = new TypeError("no stock");
      const response = await tryErrorPageFallback(request(), ctx, new ResponseBuilder(), {
        statusCode: 500,
        pathname: "/shop",
        error,
      });
      assertExists(response);
      assertEquals(response.status, 500);
      assertStringIncludes(
        await response.text(),
        '<p data-realm="worker" data-kind="error">500 /shop TypeError: no stock</p>',
      );
    });
  });

  it("gives an error page the project's environment", async () => {
    await inProject("isolated-error-environment", {
      "pages/500.tsx": `${PROBE}
export default function Failed() { return <p id="failed">{process.env.GREETING}</p>; }`,
    }, async (ctx) => {
      for (const GREETING of ["one", "two"]) {
        const response = await runWithTrustedProjectEnv(
          { GREETING },
          {},
          () =>
            tryErrorPageFallback(request(), ctx, new ResponseBuilder(), {
              statusCode: 500,
              error: new Error("broken"),
            }),
        );
        assertStringIncludes(await response!.text(), `<p id="failed">${GREETING}</p>`);
      }
    });
  });

  it("renders _error when the specific page throws", async () => {
    await inProject("isolated-error-generic", {
      "pages/404.tsx": `${PROBE}
export default function Missing() { throw new Error("broken 404 page"); }`,
      "pages/_error.tsx": `${PROBE}
export default function Failed({ statusCode }) { return <p id="generic">{statusCode}</p>; }`,
    }, async (ctx) => {
      const response = await tryErrorPageFallback(request(), ctx, new ResponseBuilder(), {
        statusCode: 404,
      });
      assertExists(response);
      assertEquals(response.status, 404);
      assertStringIncludes(await response.text(), '<p id="generic">404</p>');
    });
  });

  it("leaves the framework page when the custom page throws or imports what the worker lacks", async () => {
    await inProject("isolated-error-broken", {
      "app/not-found.tsx": `${PROBE}
export default function Missing() { throw new Error("broken"); }`,
      "pages/500.tsx": `${PROBE}
import { createRoot } from "react-dom/client";
export default function Failed() { return <p>{typeof createRoot}</p>; }`,
    }, async (ctx) => {
      assertEquals(await tryNotFoundFallback(request(), "", ctx, new ResponseBuilder()), null);
      assertEquals(
        await tryErrorPageFallback(request(), ctx, new ResponseBuilder(), { statusCode: 500 }),
        null,
      );
    });
  });

  it("leaves the framework page when the custom page does not finish in time", async () => {
    await inProject("isolated-error-timeout", {
      "pages/500.tsx": `${PROBE}
export default function Failed() { while (true) { /* never returns */ } }`,
    }, async (ctx) => {
      const req = request();
      const options = { dependencySnapshot: { cacheKey: "off" }, timeoutMs: 1_500 };
      const page = join(ctx.projectDir, "pages/500.tsx");
      const startedAt = performance.now();
      assertEquals(await createIsolatedFallbackRender(req, ctx, options)(page, {}), null);
      assertEquals(performance.now() - startedAt < 10_000, true);

      // The next page tried for the same request gets no deadline of its own.
      const retriedAt = performance.now();
      assertEquals(await createIsolatedFallbackRender(req, ctx, options)(page, {}), null);
      assertEquals(performance.now() - retriedAt < 1_000, true);
    });
  });

  it("tries no further page once the project has no room, or the request has ended", async () => {
    await inProject("isolated-error-overloaded", {
      "pages/404.tsx": `export default function Missing() { return <p>404</p>; }`,
      "pages/_error.tsx": `export default function Failed() { return <p>error</p>; }`,
    }, async (ctx) => {
      let builds = 0;
      const full = new ProjectBuildLimiter();
      full.run = () => {
        builds++;
        return Promise.reject(new ProjectBuildLimitError("no room"));
      };
      const previous = __setProjectBuildLimiterForTests(full);
      try {
        const options = { statusCode: 404 };
        const builder = new ResponseBuilder();
        assertEquals(await tryErrorPageFallback(request(), ctx, builder, options), null);
        assertEquals(builds, 1);

        const ended = new Request(request(), { signal: AbortSignal.abort() });
        assertEquals(await tryErrorPageFallback(ended, ctx, builder, options), null);
        assertEquals(builds, 1);
      } finally {
        __setProjectBuildLimiterForTests(previous);
      }
    });
  });
});
