import "#veryfront/schemas/_test-setup.ts";
/**
 * Page rendering in the project worker (`WORKER_ISOLATION_SSR`).
 *
 * A real renderer renders real projects. The page and layout modules report
 * which realm evaluated them: a project worker may read only the project and
 * framework sources, so statting "/" throws there. A module-scope marker shows
 * the page module was never imported on the host.
 *
 * @module tests/integration/rendering/isolated-page-render
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, remove, writeTextFile } from "#veryfront/compat/fs.ts";
import { join } from "#veryfront/compat/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { withTestContext } from "../../_helpers/context.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { TimeoutError } from "#veryfront/rendering/utils/stream-utils.ts";
import {
  type IsolatedPageRenderInput,
  renderPageInProjectWorker,
} from "#veryfront/rendering/orchestrator/isolated-page-render.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;
const HOST_MARKER = "__vfIsolatedRenderHostMarker";
const BUSY_MS = 2_500;

const REALM_PROBE = `
function realm() {
  try {
    Deno.statSync("/");
    return "host";
  } catch {
    return "worker";
  }
}
`;

async function enableSsrIsolation(): Promise<void> {
  Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
  Deno.env.set("WORKER_ISOLATION_DATA", "1");
  Deno.env.set("WORKER_ISOLATION_SSR", "1");
  await __resetPoolForTests();
}

async function writePagesProject(
  projectDir: string,
  files: Record<string, string>,
): Promise<void> {
  await remove(join(projectDir, "app"), { recursive: true }).catch((error: unknown) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
  await mkdir(join(projectDir, "pages"), { recursive: true });
  for (const [relative, source] of Object.entries(files)) {
    await mkdir(join(projectDir, relative, ".."), { recursive: true });
    await writeTextFile(join(projectDir, relative), source);
  }
}

/** Sample host event-loop delay until stopped; returns the worst gap seen. */
function watchEventLoop(): { stop(): number } {
  const intervalMs = 10;
  let last = performance.now();
  let worst = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - intervalMs);
    last = now;
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      return worst;
    },
  };
}

type Renderer = Awaited<ReturnType<typeof createRenderer>>;

/** Render as a request does: under the project's exact source policy. */
function render(renderer: Renderer, slug: string): ReturnType<Renderer["renderPage"]> {
  return runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () => {
      const url = new URL(`http://localhost/${slug}`);
      // A fresh render each time: the measurement is the render, not the cache.
      return renderer.renderPage(slug, {
        url,
        request: new Request(url),
        skipCacheCheck: true,
        skipCachePersist: true,
      });
    },
  );
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

describe("isolated page rendering", () => {
  afterEach(async () => {
    for (const name of ISOLATION_FLAGS) Deno.env.delete(name);
    await __resetPoolForTests();
    delete (globalThis as Record<string, unknown>)[HOST_MARKER];
  });

  it("renders a page with its layout, head, router and data in the project worker", async () => {
    await withTestContext("isolated-render", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        // A context in a shared module: the layout provides it, the page
        // reads it, so both must see one module instance.
        "lib/theme.ts": `import { createContext } from "react";
export const ThemeContext = createContext<string | null>(null);
`,
        "pages/layout.tsx": `${REALM_PROBE}
import { ThemeContext } from "../lib/theme.ts";
export function getServerData() {
  return { props: { siteName: "example-site" } };
}
export default function Layout({ children, siteName }: { children: unknown; siteName: string }) {
  return (
    <ThemeContext.Provider value="dark">
      <div id="site-layout" data-realm={realm()} data-site={siteName}>{children}</div>
    </ThemeContext.Provider>
  );
}
`,
        "pages/index.tsx": `${REALM_PROBE}
import { useState } from "react";
import { Head } from "veryfront/head";
import { useRouter } from "veryfront/router";
import { useContext } from "react";
import { ThemeContext } from "../lib/theme.ts";
(globalThis as Record<string, unknown>).${HOST_MARKER} = "page";
export function getServerData() {
  return { props: { greeting: "hello" } };
}
export default function Page({ greeting }: { greeting: string }) {
  const [count] = useState(3);
  const router = useRouter();
  const theme = useContext(ThemeContext);
  if (theme === null) throw new Error("the layout's context did not reach the page");
  return (
    <main data-theme={theme}>
      <Head><title>Isolated {greeting}</title></Head>
      <p id="page" data-realm={realm()}>{greeting} {count} at {router.pathname}</p>
    </main>
  );
}
`,
      });

      const renderer = await createRenderer({ projectDir: context.projectDir, mode: "production" });
      const result = await render(renderer, "");

      assertStringIncludes(
        result.html,
        'id="site-layout" data-realm="worker" data-site="example-site"',
      );
      assertStringIncludes(result.html, '<main data-theme="dark">');
      assertStringIncludes(result.html, 'id="page" data-realm="worker"');
      assertStringIncludes(result.html, "hello<!-- --> <!-- -->3<!-- --> at <!-- -->/");
      // The head the page registered in the worker, committed by the host.
      assertStringIncludes(result.html, '<title data-vf-head="true">Isolated hello</title>');
      // The hydration payload and runtime, built on the host from source.
      assertStringIncludes(result.html, '"props":{"greeting":"hello"}');
      assertStringIncludes(result.html, '"pagePath":"pages/index.tsx"');
      // The layout's data reaches the hydration payload too.
      assertStringIncludes(result.html, '"layoutProps":');
      assertStringIncludes(result.html, '"siteName":"example-site"');
      assertStringIncludes(result.html, "/_veryfront/hydration-runtime.");
      assertEquals((globalThis as Record<string, unknown>)[HOST_MARKER], undefined);
    });
  });

  it("fails closed naming the feature for a page the worker cannot render yet", async () => {
    await withTestContext("isolated-render-mdx", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, { "pages/index.mdx": "# Hello\n" });

      const renderer = await createRenderer({ projectDir: context.projectDir, mode: "production" });
      const error = await assertRejects(() => render(renderer, ""));

      assertStringIncludes(String((error as Error).message), "WORKER_ISOLATION_SSR");
      assertStringIncludes(String((error as Error).message), "MDX");
    });
  });

  it("keeps another project's pages fast while one project's page render spins", async () => {
    await withTestContext("isolated-render-busy", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        "pages/index.tsx": `
export default function Page() {
  const end = Date.now() + ${BUSY_MS};
  while (Date.now() < end) { /* CPU-bound project render */ }
  return <p id="busy">done</p>;
}
`,
      });
      const quietDir = await Deno.realPath(await makeTempDir({ prefix: "isolated-render-quiet-" }));
      await Deno.copyFile(join(context.projectDir, "package.json"), join(quietDir, "package.json"))
        .catch((error: unknown) => {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        });
      await writePagesProject(quietDir, {
        "pages/index.tsx": `export default function Page() {
  return <p id="quiet">quiet</p>;
}
`,
      });

      const busy = await createRenderer({ projectDir: context.projectDir, mode: "production" });
      const quiet = await createRenderer({ projectDir: quietDir, mode: "production" });
      // Warm project B so the measurement is the render, not the first build.
      assertStringIncludes((await render(quiet, "")).html, 'id="quiet"');

      const loop = watchEventLoop();
      const busyStart = performance.now();
      const busyRender = render(busy, "");
      await new Promise((resolve) => setTimeout(resolve, 500));

      const quietMs: number[] = [];
      while (performance.now() - busyStart < BUSY_MS - 300) {
        const start = performance.now();
        const result = await render(quiet, "");
        quietMs.push(performance.now() - start);
        assertStringIncludes(result.html, 'id="quiet"');
      }
      const busyResult = await busyRender;
      const busyMs = performance.now() - busyStart;
      const worstLagMs = loop.stop();

      console.log(
        `isolated render: B renders=${quietMs.length} p50=${
          Math.round(percentile(quietMs, 0.5))
        }ms max=${Math.round(Math.max(...quietMs))}ms; A=${Math.round(busyMs)}ms; ` +
          `host lag max=${Math.round(worstLagMs)}ms`,
      );
      assertStringIncludes(busyResult.html, 'id="busy"');
      assert(busyMs >= BUSY_MS, `project A's render should have spun (${busyMs}ms)`);
      assert(quietMs.length > 0, "project B rendered while project A spun");
      assert(
        Math.max(...quietMs) < 1_000,
        `project B waited ${Math.round(Math.max(...quietMs))}ms behind project A's render`,
      );
      assert(worstLagMs < 250, `host event loop stalled ${Math.round(worstLagMs)}ms`);
    });
  });

  it("counts the module build against the render deadline", async () => {
    await enableSsrIsolation();
    let laterWork = 0;
    const input = {
      slug: "",
      pageInfo: { entity: { path: "/project-a/pages/index.tsx", slug: "" } },
      nestedLayouts: [],
      options: {},
      layoutDataMap: new Map(),
      resolvedParams: {},
      dataFetchingProps: undefined,
      projectDir: "/project-a",
      adapter: denoAdapter,
      config: undefined,
      pageRenderer: {
        prepareIsolatedComponentBundle: () => {
          laterWork++;
          throw new Error("the hydration bundle must not start past the deadline");
        },
      },
      ssrOrchestrator: {
        assembleIsolatedDocument: () => {
          laterWork++;
          throw new Error("no document past the deadline");
        },
      },
      workerScope: "project-a",
      sourceGeneration: "g1",
      // A build that outlasts the whole budget.
      prepareModule: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ source: "", sha256: "0".repeat(64) }), 600)
        ),
      timeoutMs: 200,
    } as unknown as IsolatedPageRenderInput;

    const start = performance.now();
    const error = await assertRejects(() =>
      runWithExactSourceIntegrationPolicy(
        { schemaVersion: 1, mode: "unrestricted" },
        () => renderPageInProjectWorker(input),
      )
    );
    const elapsedMs = performance.now() - start;

    assert(error instanceof TimeoutError, `expected a render timeout, got ${error}`);
    assert(
      elapsedMs < 500,
      `the build was not bounded by the deadline (${Math.round(elapsedMs)}ms)`,
    );
    assertEquals(laterWork, 0);
    // Let the abandoned build settle inside the test.
    await new Promise((resolve) => setTimeout(resolve, 450));
  });

  it("cancels only the render that timed out in the queue, not the one running", async () => {
    await withTestContext("isolated-render-queue-timeout", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        "pages/index.tsx": `
export default function Page() {
  const end = Date.now() + 1_500;
  while (Date.now() < end) { /* CPU-bound project render */ }
  return <p id="slow">finished</p>;
}
`,
      });
      const pagePath = join(context.projectDir, "pages", "index.tsx");
      const request = (timeoutMs: number) =>
        runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () =>
            renderPageInProjectWorker({
              slug: "",
              pageInfo: { entity: { path: pagePath, slug: "" } },
              nestedLayouts: [],
              options: {},
              layoutDataMap: new Map(),
              resolvedParams: {},
              dataFetchingProps: undefined,
              projectDir: context.projectDir,
              adapter: denoAdapter,
              config: undefined,
              pageRenderer: { prepareIsolatedComponentBundle: () => Promise.resolve({}) },
              ssrOrchestrator: {
                assembleIsolatedDocument: (html: string) => Promise.resolve({ html }),
              },
              // Both requests share the project's one worker.
              workerScope: "queue-timeout-project",
              sourceGeneration: "g1",
              timeoutMs,
            } as unknown as IsolatedPageRenderInput),
        );

      // Build the page once so both requests reach the worker promptly.
      await request(10_000);
      const running = request(10_000);
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Queued behind the running render, this one runs out of time first.
      const queuedError = await assertRejects(() => request(400));
      const runningResult = await running;

      assert(queuedError instanceof TimeoutError, `expected a render timeout, got ${queuedError}`);
      assertStringIncludes(
        (runningResult.ssrResult as unknown as { html: string }).html,
        'id="slow"',
      );
    });
  });
});
