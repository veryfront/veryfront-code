import "#veryfront/schemas/_test-setup.ts";
/**
 * Tenant isolation for page and layout data functions.
 *
 * The worker never renders a component, so a data module's React imports
 * (JSX runtime included) build against an inert stub and need no network.
 *
 * With WORKER_ISOLATION_DATA on, a project's data module is built on the host
 * but imported and run only in that project's worker, so a CPU-bound data
 * function cannot stall the host event loop that serves every other project.
 *
 * @module tests/integration/rendering/pipeline-worker-isolation
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { dirname, join } from "#veryfront/compat/path";
import { makeTempDir, waitFor } from "#veryfront/testing/deno-compat.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests, getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import { DataFetcher } from "#veryfront/data/data-fetcher.ts";
import {
  prepareDataModule,
  prepareHandlerModule,
} from "#veryfront/routing/api/module-loader/loader.ts";
import { TimeoutError } from "#veryfront/rendering/utils/stream-utils.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import {
  RenderPipeline,
  type RenderPipelineConfig,
} from "#veryfront/rendering/orchestrator/pipeline.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;
const BUSY_MS = 2_000;

function createPipeline(
  projectDir: string,
  projectId: string,
  pageResolver: RenderPipelineConfig["pageResolver"] = {} as RenderPipelineConfig["pageResolver"],
): RenderPipeline {
  const config: RenderPipelineConfig = {
    pageResolver,
    cacheCoordinator: {} as RenderPipelineConfig["cacheCoordinator"],
    pageRenderer: {} as RenderPipelineConfig["pageRenderer"],
    layoutOrchestrator: {} as RenderPipelineConfig["layoutOrchestrator"],
    ssrOrchestrator: {} as RenderPipelineConfig["ssrOrchestrator"],
    adapter: denoAdapter,
    mode: "production",
    projectDir,
    projectId,
    isLocalProject: true,
  };
  return new RenderPipeline(config);
}

interface DataResolution {
  pageProps: Record<string, unknown>;
  layoutProps: Map<string, Record<string, unknown>>;
  serverData?: boolean;
}

function resolveData(
  pipeline: RenderPipeline,
  pagePath: string,
  slug: string,
  nestedLayouts: Array<{ kind: string; componentPath: string }> = [],
  abortSignal?: AbortSignal,
): Promise<DataResolution> {
  const url = new URL(`http://localhost/${slug}`);
  return runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () =>
      // deno-lint-ignore no-explicit-any
      (pipeline as any).resolveDataFetching(slug, pagePath, nestedLayouts, {
        url,
        request: new Request(url),
        abortSignal,
        dependencyPinningCacheKey: "off",
      }) as Promise<DataResolution>,
  );
}

/** Resolves a page's data inside one production release cache context. */
function releaseResolver(
  pipeline: RenderPipeline,
  pagePath: string,
): () => Promise<DataResolution> {
  return () =>
    runWithCacheKeyContext(
      { projectId: "project-a", mode: "production", versionId: "rel_1" },
      () => resolveData(pipeline, pagePath, ""),
    );
}

async function writeProject(
  name: string,
  pageSource: string,
  extra: Record<string, string> = {},
  page = "pages/index.tsx",
): Promise<{ projectDir: string; pagePath: string }> {
  const projectDir = await Deno.realPath(await makeTempDir({ prefix: `${name}-` }));
  const pagePath = join(projectDir, page);
  await Deno.mkdir(dirname(pagePath), { recursive: true });
  await Deno.writeTextFile(pagePath, pageSource);
  for (const [relative, source] of Object.entries(extra)) {
    await Deno.mkdir(dirname(join(projectDir, relative)), { recursive: true });
    await Deno.writeTextFile(join(projectDir, relative), source);
  }
  return { projectDir, pagePath };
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

const HOST_MARKER = "__vfIsolatedDataHostMarker";

// The module reports which realm ran it: a project worker may read only the
// project and framework sources, so statting "/" throws there.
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

describe("RenderPipeline worker isolation", () => {
  afterEach(async () => {
    for (const name of ISOLATION_FLAGS) Deno.env.delete(name);
    await __resetPoolForTests();
    delete (globalThis as Record<string, unknown>)[HOST_MARKER];
  });

  function enableDataIsolation(): void {
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_DATA", "1");
  }

  const picker = `"use client";
export default function Pick() {
  const load = (path: string) => import(path);
  return <button onClick={() => load("/some/module.js")}>Load</button>;
}`;
  const refusal = "unconstrained dynamic import cannot be allow-listed statically";

  for (const page of ["pages/index.tsx", "app/page.tsx"]) {
    it(`prepares ${page} with only a browser import and no data function`, async () => {
      enableDataIsolation();
      const { projectDir, pagePath } = await writeProject("isolated-picker", picker, {}, page);
      const data = await resolveData(createPipeline(projectDir, "project-a"), pagePath, "");
      assertEquals(data.pageProps, {});
    });

    it(`runs data for ${page} without resolving a component's computed imports`, async () => {
      enableDataIsolation();
      const { projectDir, pagePath } = await writeProject(
        "isolated-picker-component",
        `import Pick from "../pick.tsx";
${REALM_PROBE}
export const getServerData = () => ({ props: { realm: realm() } });
export default function Page() { return <Pick />; }`,
        {
          "pick.tsx": picker.replace(
            "import(path)",
            "path ? import(path) : import(`./picks/${path}.ts`)",
          ),
        },
        page,
      );
      const data = await resolveData(createPipeline(projectDir, "project-a"), pagePath, "");
      assertEquals(data.pageProps, { realm: "worker" });
    });
  }

  it("reports the server import when the same page also has a browser import", async () => {
    enableDataIsolation();
    const { projectDir, pagePath } = await writeProject(
      "isolated-mixed-import",
      picker + "\nexport const getServerData = (p: string) => import(p);",
    );
    const error = await assertRejects(
      () => resolveData(createPipeline(projectDir, "project-a"), pagePath, ""),
      Error,
      refusal,
    );
    assert(error instanceof Error);
    assertStringIncludes(error.message, "pages/index.tsx:6:");
    assertStringIncludes(error.message, "string literal");
  });

  it("refuses a computed import in a helper called by a data function", async () => {
    enableDataIsolation();
    const { projectDir, pagePath } = await writeProject(
      "isolated-helper-import",
      'import { load } from "../load.ts"; export const getServerData = () => load("/x.js");',
      { "load.ts": "export const load = (path: string) => import(path);" },
    );
    const error = await assertRejects(
      () => resolveData(createPipeline(projectDir, "project-a"), pagePath, ""),
      Error,
      refusal,
    );
    assert(error instanceof Error);
    assertStringIncludes(error.message, "load.ts:1:");
  });

  it("refuses a template in static data even when the folder exists", async () => {
    enableDataIsolation();
    const { projectDir, pagePath } = await writeProject(
      "isolated-template-import",
      "export const getStaticData = (name: string) => import(`./picks/${name}.ts`);",
      { "pages/picks/a.ts": "export default 1;" },
    );
    await assertRejects(
      () => prepareDataModule({ projectDir, modulePath: pagePath, adapter: denoAdapter }),
      Error,
      refusal,
    );
  });

  it("still refuses dynamic require alongside a browser import", async () => {
    enableDataIsolation();
    const { projectDir, pagePath } = await writeProject(
      "isolated-require",
      picker + "\nexport const getServerData = (path: string) => require(path);",
    );
    await assertRejects(
      () => prepareDataModule({ projectDir, modulePath: pagePath, adapter: denoAdapter }),
      Error,
      refusal,
    );
  });

  it("still refuses a computed import in an isolated API handler", async () => {
    const { projectDir, pagePath } = await writeProject(
      "isolated-api-import",
      "export const GET = (path: string) => import(path);",
      {},
      "api/pick.ts",
    );
    await assertRejects(
      () => prepareHandlerModule({ projectDir, modulePath: pagePath, adapter: denoAdapter }),
      Error,
      refusal,
    );
  });

  it("leaves data fetching in the host realm when isolation is off", async () => {
    // Control: proves the realm probe and the host marker tell the realms apart.
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-data-off",
      `${REALM_PROBE}
(globalThis as Record<string, unknown>).${HOST_MARKER} = "page";
export function getServerData() {
  return { props: { pageRealm: realm() } };
}
export default function Page() {
  return null;
}
`,
    );

    const resolution = await resolveData(createPipeline(projectDir, "project-a"), pagePath, "");

    assertEquals(resolution.pageProps, { pageRealm: "host" });
    assertEquals((globalThis as Record<string, unknown>)[HOST_MARKER], "page");
  });

  it("imports and runs the page and layout data modules only in the project worker", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-data-realm",
      `import { createContext } from "react";
${REALM_PROBE}
(globalThis as Record<string, unknown>).${HOST_MARKER} = "page";
const PageContext = createContext(null);
export async function getServerData() {
  return { props: { pageRealm: realm() } };
}
export default function Page() {
  return <PageContext.Provider value={null}><div>page</div></PageContext.Provider>;
}
`,
      {
        "pages/layout.tsx": `${REALM_PROBE}
(globalThis as Record<string, unknown>).${HOST_MARKER} = "layout";
export function getServerData() {
  return { props: { layoutRealm: realm() } };
}
export default function Layout({ children }: { children: unknown }) {
  return children;
}
`,
      },
    );
    const layoutPath = join(projectDir, "pages", "layout.tsx");

    const resolution = await resolveData(
      createPipeline(projectDir, "project-a"),
      pagePath,
      "",
      [{ kind: "tsx", componentPath: layoutPath }],
    );

    assertEquals(resolution.pageProps, { pageRealm: "worker" });
    assertEquals(resolution.layoutProps.get(layoutPath), { layoutRealm: "worker" });
    assertEquals(
      (globalThis as Record<string, unknown>)[HOST_MARKER],
      undefined,
      "a data module must never be evaluated in the host realm",
    );
  });

  it("keeps the host responsive to another project while one project's data function spins", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const busy = await writeProject(
      "isolated-data-busy",
      `export function getServerData() {
  const end = Date.now() + ${BUSY_MS};
  while (Date.now() < end) { /* CPU-bound project code */ }
  return { props: { busy: true } };
}
export default function Page() {
  return null;
}
`,
    );
    const quiet = await writeProject(
      "isolated-data-quiet",
      `export function getServerData() {
  return { props: { quiet: true } };
}
export default function Page() {
  return null;
}
`,
    );
    const busyPipeline = createPipeline(busy.projectDir, "project-a");
    const quietPipeline = createPipeline(quiet.projectDir, "project-b");

    // Warm both projects so the measurement is the data call, not a build.
    await resolveData(quietPipeline, quiet.pagePath, "");

    const loop = watchEventLoop();
    const busyStart = performance.now();
    const busyRequest = resolveData(busyPipeline, busy.pagePath, "");
    // Give project A's worker time to enter its loop.
    await new Promise((resolve) => setTimeout(resolve, 300));

    const quietStart = performance.now();
    const quietResult = await resolveData(quietPipeline, quiet.pagePath, "");
    const quietMs = performance.now() - quietStart;

    const busyResult = await busyRequest;
    const busyMs = performance.now() - busyStart;
    const worstLagMs = loop.stop();

    assertEquals(quietResult.pageProps, { quiet: true });
    assertEquals(busyResult.pageProps, { busy: true });
    assert(busyMs >= BUSY_MS, `project A's data function should have spun (${busyMs}ms)`);
    assert(
      quietMs < 1_000,
      `project B's data waited ${Math.round(quietMs)}ms behind project A's busy loop`,
    );
    assert(
      worstLagMs < 250,
      `host event loop stalled ${Math.round(worstLagMs)}ms while project A's data function ran`,
    );
  });

  it("fails closed with no host fallback when the worker cannot run the data module", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-data-broken",
      `(globalThis as Record<string, unknown>).${HOST_MARKER} = "broken";
throw new Error("module evaluation failed in the worker");
export function getServerData() {
  return { props: {} };
}
export default function Page() {
  return null;
}
`,
    );

    await assertRejects(() => resolveData(createPipeline(projectDir, "project-a"), pagePath, ""));
    assertEquals((globalThis as Record<string, unknown>)[HOST_MARKER], undefined);
  });

  it("terminates the active data worker on render abort", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-data-abort",
      `export function getServerData() { return new Promise(() => {}); }
export default function Page() { return null; }`,
    );
    const owner = new AbortController();
    const reason = new Error("cancelled data render");
    const result = resolveData(
      createPipeline(projectDir, "project-a"),
      pagePath,
      "",
      [],
      owner.signal,
    );
    const rejected = assertRejects(() => result);
    const workers = () => Object.values(getWorkerPool().getStats().workers);
    await waitFor(() => workers().some((worker) => worker.activeRequests === 1));
    owner.abort(reason);
    assertEquals((await rejected) === reason, true);
    assert(
      workers().every((worker) => worker.status === "terminated" || worker.status === "crashed"),
    );
  });

  it("stops the worker at the data deadline instead of letting it spin on", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-data-deadline",
      `export function getServerData() {
  while (true) { /* never yields */ }
}
export default function Page() {
  return null;
}
`,
    );
    const url = new URL("http://localhost/");
    const timeoutMs = 500;
    const start = performance.now();

    await assertRejects(
      () =>
        runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () =>
            new DataFetcher().fetchModuleDataIsolated(
              { params: {}, query: new URLSearchParams(), request: new Request(url), url },
              {
                modulePath: pagePath,
                projectDir,
                select: "server-preferred",
                prepareModule: () =>
                  prepareDataModule({ projectDir, modulePath: pagePath, adapter: denoAdapter }),
                timeoutMs,
                isLocalProject: true,
                workerScope: "project-a",
                sourceGeneration: "deadline",
              },
            ),
        ),
      TimeoutError,
    );
    const elapsedMs = performance.now() - start;

    assert(elapsedMs < timeoutMs + 1_500, `deadline overran: ${Math.round(elapsedMs)}ms`);
    const workers = Object.values(getWorkerPool().getStats().workers);
    assert(
      workers.every((worker) => worker.status === "terminated" || worker.status === "crashed"),
      `a timed-out data worker must not keep running: ${JSON.stringify(workers)}`,
    );
  });

  it("builds page and layout data modules that import stylesheets and assets", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-data-assets",
      `import "../globals.css";
import styles from "./page.module.css";
import logo from "./logo.svg";
export function getServerData() {
  return { props: { styled: typeof styles, logo: typeof logo } };
}
export default function Page() {
  return <img className={styles.hero} src={logo} />;
}
`,
      {
        "globals.css": '@import "tailwindcss";\n',
        "pages/page.module.css": ".hero { color: red; }\n",
        "pages/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
        "pages/layout.tsx": `import "../globals.css";
export default function Layout({ children }: { children: unknown }) {
  return children;
}
`,
      },
    );
    const layoutPath = join(projectDir, "pages", "layout.tsx");

    const resolution = await resolveData(
      createPipeline(projectDir, "project-a"),
      pagePath,
      "",
      [{ kind: "tsx", componentPath: layoutPath }],
    );

    assertEquals(resolution.pageProps, { styled: "function", logo: "function" });
  });

  it("caches getStaticData results from the worker like host-imported ones", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-static-cache",
      `let runs = 0;
export function getStaticData(ctx: Record<string, unknown>) {
  if (!(ctx.signal instanceof AbortSignal)) throw new Error("missing static signal");
  runs++;
  return {
    props: { runs, sawRequest: "request" in ctx, sawQuery: "query" in ctx },
    revalidate: false,
  };
}
export default function Page() {
  return null;
}
`,
    );
    const resolveCached = releaseResolver(createPipeline(projectDir, "project-a"), pagePath);

    const first = await resolveCached();
    const second = await resolveCached();

    // Like a host-imported module, the function sees no request and runs once
    // while its result is fresh.
    assertEquals(first.pageProps, { runs: 1, sawRequest: false, sawQuery: false });
    assertEquals(second.pageProps, first.pageProps);
  });

  it("runs getServerData in the worker on every request and marks the render uncacheable", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-server-data-per-request",
      `let runs = 0;
export function getServerData(ctx: {signal: AbortSignal}) {
  if (!(ctx.signal instanceof AbortSignal)) throw new Error("missing server signal");
  runs++;
  return { props: { runs } };
}
export default function Page() {
  return null;
}
`,
    );
    const resolveCached = releaseResolver(createPipeline(projectDir, "project-a"), pagePath);

    const first = await resolveCached();
    const second = await resolveCached();

    assertEquals(first.pageProps, { runs: 1 });
    assertEquals(second.pageProps, { runs: 2 });
    assertEquals(first.serverData, true);
    assertEquals(second.serverData, true);
  });

  it("counts the module build against the data deadline", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-data-slow-build",
      `export function getServerData() {
  return { props: { ran: true } };
}
export default function Page() {
  return null;
}
`,
    );
    const url = new URL("http://localhost/");
    const timeoutMs = 300;
    let buildFinished = false;
    const start = performance.now();

    await assertRejects(
      () =>
        runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () =>
            new DataFetcher().fetchModuleDataIsolated(
              { params: {}, query: new URLSearchParams(), request: new Request(url), url },
              {
                modulePath: pagePath,
                projectDir,
                select: "server-preferred",
                // A build slower than the whole budget.
                prepareModule: async () => {
                  const prepared = await prepareDataModule({
                    projectDir,
                    modulePath: pagePath,
                    adapter: denoAdapter,
                  });
                  await new Promise((resolve) => setTimeout(resolve, timeoutMs + 400));
                  buildFinished = true;
                  return prepared;
                },
                timeoutMs,
                isLocalProject: true,
                workerScope: "project-a",
                sourceGeneration: "slow-build",
              },
            ),
        ),
      TimeoutError,
    );
    const elapsedMs = performance.now() - start;

    assert(
      elapsedMs < timeoutMs + 250,
      `the build overran the deadline: ${Math.round(elapsedMs)}ms`,
    );
    assertEquals(Object.keys(getWorkerPool().getStats().workers).length, 0);
    // Let the abandoned build settle so the test leaks no timer.
    await new Promise((resolve) => setTimeout(resolve, timeoutMs + 500));
    assert(buildFinished);
  });

  it("cancels a timed-out request waiting for its worker without stopping the running one", async () => {
    enableDataIsolation();
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-data-queued-deadline",
      `export function getServerData() {
  const end = Date.now() + 1_200;
  while (Date.now() < end) { /* busy */ }
  return { props: { finished: true } };
}
export default function Page() {
  return null;
}
`,
    );
    const prepared = await prepareDataModule({
      projectDir,
      modulePath: pagePath,
      adapter: denoAdapter,
    });
    const fetcher = new DataFetcher();
    const fetchWithin = (timeoutMs: number) => {
      const url = new URL("http://localhost/");
      return runWithExactSourceIntegrationPolicy(
        { schemaVersion: 1, mode: "unrestricted" },
        () =>
          fetcher.fetchModuleDataIsolated(
            { params: {}, query: new URLSearchParams(), request: new Request(url), url },
            {
              modulePath: pagePath,
              projectDir,
              select: "server-preferred",
              prepareModule: () => Promise.resolve(prepared),
              timeoutMs,
              isLocalProject: true,
              // One worker for both requests: the second waits for the first.
              workerScope: "project-a",
              sourceGeneration: "queued-deadline",
            },
          ),
      );
    };

    const running = fetchWithin(5_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await assertRejects(() => fetchWithin(300), TimeoutError);

    // The expired request left the queue; the request already running in the
    // worker was not terminated on its behalf.
    assertEquals((await running).result, { props: { finished: true } });
    assertEquals(getWorkerPool().getMetrics().queuedRequests, 0);
  });

  it("runs page data in the project worker when only SSR isolation is requested", async () => {
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_SSR", "1");
    await __resetPoolForTests();
    const { projectDir, pagePath } = await writeProject(
      "isolated-ssr-data",
      `${REALM_PROBE}
(globalThis as Record<string, unknown>).${HOST_MARKER} = "page";
export function getServerData() {
  return { props: { pageRealm: realm() } };
}
export default function Page() {
  return null;
}
`,
    );

    const resolution = await resolveData(createPipeline(projectDir, "project-a"), pagePath, "");

    assertEquals(resolution.pageProps, { pageRealm: "worker" });
    assertEquals((globalThis as Record<string, unknown>)[HOST_MARKER], undefined);
  });
});
