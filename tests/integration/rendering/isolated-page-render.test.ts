import { findSSRControlOutcome } from "#veryfront/rendering/ssr-outcome.ts";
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
import { join, relative as relativePath } from "#veryfront/compat/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { __resetPoolForTests, getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { withTestContext } from "../../_helpers/context.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { TimeoutError } from "#veryfront/rendering/utils/stream-utils.ts";
import type { CSSImportReference } from "#veryfront/modules/react-loader/css-import-collector.ts";
import type { OnLoadArgs, PluginBuild } from "veryfront/extensions/bundler";
import { createWorkerRenderPlugin } from "#veryfront/routing/api/module-loader/worker-render-plugin.ts";
import { prepareRenderModule } from "#veryfront/routing/api/module-loader/loader.ts";
import {
  getCurrentRequestContext,
  runWithoutRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  resolveCssModuleKey,
  toScopedCssModuleClass,
} from "#veryfront/transforms/css-modules/naming.ts";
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
    __setProjectBuildLimiterForTests(undefined)?.close();
    delete (globalThis as Record<string, unknown>)[HOST_MARKER];
  });

  for (const kind of ["redirect", "notFound"]) {
    it(`preserves ${kind} thrown under Suspense across the worker boundary`, async () => {
      await withTestContext(`isolated-render-control-${kind}`, async (context) => {
        await enableSsrIsolation();
        await writePagesProject(context.projectDir, {
          "pages/index.tsx": `import { Suspense } from "react";
function Failed() {
  const result = ${
            kind === "redirect"
              ? '{ redirect: { destination: "/new", permanent: false } }'
              : "{ notFound: true }"
          };
  Object.defineProperty(result, Symbol.for("veryfront.dataControlResult"), { value: true });
  throw result;
}
export default function Page() {
  return <Suspense fallback={<p>Loading</p>}><Failed /></Suspense>;
}`,
        });
        const renderer = await createRenderer({
          projectDir: context.projectDir,
          mode: "production",
        });
        const failure = await render(renderer, "").then(() => undefined, (error: unknown) => error);
        assertEquals(
          findSSRControlOutcome(failure),
          kind === "redirect"
            ? { kind: "redirect", location: "/new", permanent: false }
            : { kind: "not-found" },
        );
      });
    });
  }

  for (
    const invalid of [
      "{ redirect: { destination: undefined, permanent: false } }",
      '{ redirect: { destination: "/new", permanent: false }, headers: { "cache-control": "no-store" } }',
    ]
  ) {
    it(`keeps the worker available after invalid render control data: ${invalid}`, async () => {
      await withTestContext("isolated-invalid-control", async (context) => {
        await enableSsrIsolation();
        await writePagesProject(context.projectDir, {
          "pages/index.tsx": `export default function Page() { return <p>healthy</p>; }`,
          "pages/broken.tsx": `import { Suspense } from "react";
function Failed() {
  const result = ${invalid};
  Object.defineProperty(result, Symbol.for("veryfront.dataControlResult"), { value: true });
  throw result;
}
export default function Page() {
  return <Suspense fallback={<p>Loading</p>}><Failed /></Suspense>;
}`,
        });
        const renderer = await createRenderer({
          projectDir: context.projectDir,
          mode: "production",
        });
        await render(renderer, "");
        const before = Object.keys(getWorkerPool().getStats().workers);
        assert(before.length > 0);
        await assertRejects(() => render(renderer, "broken"));
        const after = getWorkerPool().getStats().workers;
        assertEquals(Object.keys(after), before);
        for (const worker of Object.values(after)) assert(worker.status !== "crashed");
        await render(renderer, "");
        assertEquals(Object.keys(getWorkerPool().getStats().workers), before);
      });
    });
  }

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

  it("exposes the request path as the page context's path, as the host's provider does", async () => {
    await withTestContext("isolated-render-page-context", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        "pages/about.tsx": `import { usePageContext } from "veryfront/context";
export default function About() {
  return <p id="context">{usePageContext().path}</p>;
}
`,
      });
      const renderer = await createRenderer({ projectDir: context.projectDir, mode: "production" });
      const result = await render(renderer, "about");
      assertStringIncludes(result.html, '<p id="context">/about</p>');
    });
  });

  it("puts the App component around every page but those in a dot folder", async () => {
    await withTestContext("isolated-render-app", async (context) => {
      await writePagesProject(context.projectDir, {
        "pages/index.tsx": "export default () => <p>open</p>;",
        "pages/.drafts/note.tsx": "export default () => <p>draft</p>;",
        "components/app.tsx": `${REALM_PROBE}
export default ({ children }) => <div id="app" data-realm={realm()}>{children}</div>;`,
      });
      const renderer = await createRenderer({
        projectDir: context.projectDir,
        mode: "production",
      });
      for (const realm of ["host", "worker"]) {
        if (realm === "worker") await enableSsrIsolation();
        const open = await render(renderer, "");
        assertStringIncludes(open.html, `<div id="app" data-realm="${realm}"><p>open</p></div>`);
        const draft = await render(renderer, ".drafts/note");
        assertStringIncludes(draft.html, "<p>draft</p>");
        assertEquals(draft.html.includes('id="app"'), false);
      }
    });
  });

  it("renders a page and layout that export their component by name", async () => {
    await withTestContext("isolated-render-named", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        "pages/layout.tsx": `export const metadata = { title: "ignored" };
export function SiteLayout({ children }: { children: unknown }) {
  return <div id="named-layout">{children}</div>;
}
`,
        "pages/index.tsx": `export function HomePage() {
  return <p id="named-page">named</p>;
}
`,
      });

      const renderer = await createRenderer({ projectDir: context.projectDir, mode: "production" });
      const result = await render(renderer, "");

      assertStringIncludes(
        result.html,
        '<div id="named-layout"><p id="named-page">named</p></div>',
      );
    });
  });

  it("renders stylesheet and CSS module imports and hands their CSS to the document", async () => {
    await withTestContext("isolated-render-css", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        "styles/site.css": ".site-wide { color: rebeccapurple; }\n",
        "pages/card.module.css": ".card { border: 1px solid; }\n",
        "pages/index.tsx": `import "@/styles/site.css";
import styles from "./card.module.css";
import { card } from "./card.module.css";
export default function Page() {
  return <p id="styled" className={styles.card} data-named={card}>styled</p>;
}
`,
      });
      const pagePath = join(context.projectDir, "pages", "index.tsx");
      let documentCss: Array<string | CSSImportReference> | undefined;
      const result = await runWithExactSourceIntegrationPolicy(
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
            pageRenderer: {
              getRegisteredComponentNames: () => [],
              prepareIsolatedComponentBundle: () => Promise.resolve({}),
            },
            ssrOrchestrator: {
              assembleIsolatedDocument: (
                html: string,
                _head: unknown,
                generation: { cssImports?: Array<string | CSSImportReference> },
              ) => {
                documentCss = generation.cssImports;
                return Promise.resolve({ html });
              },
            },
            workerScope: "css-project",
            sourceGeneration: "g1",
          } as unknown as IsolatedPageRenderInput),
      );
      const html = (result.ssrResult as unknown as { html: string }).html;

      // The class names the host's CSS module transform gives the same import.
      const scoped = toScopedCssModuleClass(
        resolveCssModuleKey("./card.module.css", pagePath, context.projectDir),
        "card",
      );
      assertStringIncludes(html, `class="${scoped}" data-named="${scoped}"`);
      // Both stylesheets reach document assembly, with the CSS read at build.
      const references = (documentCss ?? []).filter((entry): entry is CSSImportReference =>
        typeof entry !== "string"
      );
      const css = await Promise.all(references.map((entry) => entry.read!()));
      assertEquals(references.length, 2);
      assert(
        css.some((text) => text.includes("rebeccapurple")),
        "site.css did not reach the document",
      );
      assert(
        css.some((text) => text.includes(".card")),
        "card.module.css did not reach the document",
      );
    });
  });

  it("refuses a stylesheet import from outside the project", async () => {
    await withTestContext("isolated-render-css-outside", async (context) => {
      await enableSsrIsolation();
      const outsideDir = await Deno.realPath(await makeTempDir({ prefix: "isolated-render-out-" }));
      await writeTextFile(join(outsideDir, "secret.css"), ".outside-secret { color: red; }\n");
      const relativeOutside = relativePath(join(context.projectDir, "pages"), outsideDir);
      await writePagesProject(context.projectDir, {
        "pages/index.tsx": `import "${relativeOutside}/secret.css";
export default function Page() {
  return <p>page</p>;
}
`,
      });

      const renderer = await createRenderer({ projectDir: context.projectDir, mode: "production" });
      const outcome = await render(renderer, "").then(
        (result) => result.html,
        (error: unknown) => `error: ${error}`,
      );

      assert(!outcome.includes("outside-secret"), "a stylesheet outside the project was read");
      assert(outcome.startsWith("error:"), "the render did not fail closed");
    });
  });

  it("refuses to build a page importing a project package that uses React, not one that does not", async () => {
    await withTestContext("isolated-render-packages", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        "package.json": JSON.stringify({
          name: "example-site",
          dependencies: {
            "example-ui": "1.0.0",
            "example-util": "1.0.0",
            "example-widgets": "1.0.0",
            "example-tools": "1.0.0",
          },
        }),
        "node_modules/example-ui/package.json": JSON.stringify({
          name: "example-ui",
          version: "1.0.0",
          type: "module",
          main: "index.js",
          peerDependencies: { react: "*" },
        }),
        "node_modules/example-ui/index.js": `import { useState } from "react";
export function useCount() { return useState(1)[0]; }
`,
        // Reaches React only through a dependency.
        "node_modules/example-widgets/package.json": JSON.stringify({
          name: "example-widgets",
          version: "1.0.0",
          type: "module",
          main: "index.js",
          dependencies: { "example-ui": "1.0.0" },
        }),
        "node_modules/example-widgets/index.js": `export { useCount } from "example-ui";
`,
        "pages/widgets.tsx": `import { useCount } from "example-widgets";
export default function Widgets() {
  return <p>{useCount()}</p>;
}
`,
        // Would load framework modules that a page gets only from its own build.
        "node_modules/example-tools/package.json": JSON.stringify({
          name: "example-tools",
          version: "1.0.0",
          type: "module",
          main: "index.js",
          peerDependencies: { veryfront: "*" },
        }),
        "node_modules/example-tools/index.js": `export { tool } from "veryfront/tool";
`,
        "pages/tools.tsx": `import { tool } from "example-tools";
export default function Tools() {
  return <p>{typeof tool}</p>;
}
`,
        "node_modules/example-util/package.json": JSON.stringify({
          name: "example-util",
          version: "1.0.0",
          type: "module",
          main: "index.js",
        }),
        "node_modules/example-util/index.js":
          `export function shout(text) { return text.toUpperCase(); }
`,
        "pages/index.tsx": `import { useCount } from "example-ui";
export default function Page() {
  return <p>{useCount()}</p>;
}
`,
        "pages/plain.tsx": `import { shout } from "example-util";
export default function Plain() {
  return <p id="plain">{shout("quiet")}</p>;
}
`,
      });

      // The module build decides; running the package is the worker's job.
      const prepare = (page: string) =>
        prepareRenderModule({
          projectDir: context.projectDir,
          modulePath: join(context.projectDir, "pages", page),
          adapter: denoAdapter,
          layoutPaths: [],
        });
      const error = await assertRejects(() => prepare("index.tsx"));
      assertStringIncludes(
        String((error as Error).message),
        'Isolated page rendering does not support the package "example-ui", which uses React,',
      );
      const transitive = await assertRejects(() => prepare("widgets.tsx"));
      assertStringIncludes(
        String((transitive as Error).message),
        '"example-widgets", which uses React',
      );
      const tools = await assertRejects(() => prepare("tools.tsx"));
      assertStringIncludes(
        String((tools as Error).message),
        '"example-tools", which uses the framework',
      );
      const plain = await prepare("plain.tsx");
      assertStringIncludes(plain.module.source, "example-util");
    });
  });

  it("reads a stylesheet within the request's project context", async () => {
    const options = {
      projectDir: "/project",
      stylesheets: [] as CSSImportReference[],
      sourceSnapshot: {
        read(path: string) {
          // An adapter-backed project resolves its files through this.
          if (getCurrentRequestContext()?.projectSlug !== "example-project") {
            return Promise.reject(new Error("no project context for the read"));
          }
          return Promise.resolve({ logicalPath: path, readPath: path, contents: ".a {}" });
        },
        readTextFile: () => Promise.reject(new Error("no package is read")),
      },
    };
    let load: ((args: OnLoadArgs) => Promise<unknown>) | undefined;
    const build = {
      onResolve() {},
      onLoad(options: { namespace?: string }, callback: (args: OnLoadArgs) => Promise<unknown>) {
        if (options.namespace === "vf-worker-render-stylesheet") load = callback;
      },
    };
    await runWithRequestContext({ projectSlug: "example-project", token: "test" }, () => {
      createWorkerRenderPlugin(options).setup(build as unknown as PluginBuild);
      return Promise.resolve();
    });
    assert(load, "the plugin did not register a stylesheet loader");

    // esbuild runs the callback outside the caller's async context.
    await runWithoutRequestContext(() =>
      load!({
        path: "/project/pages/a.css",
        namespace: "vf-worker-render-stylesheet",
        pluginData: { specifier: "./a.css", importer: "/project/pages/index.tsx" },
      } as unknown as OnLoadArgs)
    );
    assertEquals(options.stylesheets.length, 1);
  });

  it("fails closed naming the feature for a page the worker cannot render yet", async () => {
    await withTestContext("isolated-render-script", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        "pages/index.ts": 'export default "Hello";\n',
      });

      const renderer = await createRenderer({ projectDir: context.projectDir, mode: "production" });
      const error = await assertRejects(() => render(renderer, ""));

      assertStringIncludes(String((error as Error).message), "render only in its worker");
      assertStringIncludes(String((error as Error).message), "script pages");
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
        getRegisteredComponentNames: () => [],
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
          setTimeout(
            () => resolve({ module: { source: "", sha256: "0".repeat(64) }, stylesheets: [] }),
            600,
          )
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

  it("cancels only the render that timed out, not the one running", async () => {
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
              pageRenderer: {
                getRegisteredComponentNames: () => [],
                prepareIsolatedComponentBundle: () => Promise.resolve({}),
              },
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

  it("replaces a worker that reports it is full of modules, and renders once more", async () => {
    await withTestContext("isolated-render-capacity", async (context) => {
      await enableSsrIsolation();
      await writePagesProject(context.projectDir, {
        "pages/index.tsx": `export default function Page() {
  return <p id="after-capacity">rendered</p>;
}
`,
      });
      const pool = getWorkerPool();
      const execute = pool.execute.bind(pool);
      const evictWorker = pool.evictWorker.bind(pool);
      let attempts = 0;
      let evictions = 0;
      // A render worker answers a full module cache with an error response,
      // as the real worker does at its retention limit.
      pool.execute = ((...args: Parameters<typeof pool.execute>) => {
        if (args[2].type !== "render-ssr") return execute(...args);
        attempts++;
        if (attempts === 1) {
          return Promise.resolve({
            type: "error",
            id: "capacity",
            error: {
              name: "Error",
              message: "Worker prepared-module retention capacity exceeded",
            },
          });
        }
        return execute(...args);
      }) as typeof pool.execute;
      pool.evictWorker = (projectId: string) => {
        evictions++;
        evictWorker(projectId);
      };
      try {
        const renderer = await createRenderer({
          projectDir: context.projectDir,
          mode: "production",
        });
        const result = await render(renderer, "");

        assertStringIncludes(result.html, 'id="after-capacity"');
        assertEquals(attempts, 2);
        assert(evictions >= 1, "the full worker was not replaced");
      } finally {
        pool.execute = execute;
        pool.evictWorker = evictWorker;
      }
    });
  });
});
