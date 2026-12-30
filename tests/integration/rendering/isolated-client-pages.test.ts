import "#veryfront/schemas/_test-setup.ts";
/**
 * Client pages and page data with pages rendered in the project worker
 * (`WORKER_ISOLATION_SSR`), compared with the host.
 *
 * @module tests/integration/rendering/isolated-client-pages
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  __resetPoolForTests,
  getWorkerPool,
  isSSRIsolationEnabled,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { __pageCssCacheForTests } from "../../../src/rendering/orchestrator/css-cache.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { resolveSSRFailure } from "../../../src/rendering/ssr-outcome.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

const EVALUATED = "__isolatedClientPagesEvaluated";
/** Records, in the realm that evaluates it, that a module ran. */
const mark = (name: string) => `(globalThis.${EVALUATED} ??= []).push("${name}");\n`;

function takeEvaluatedOnHost(): string[] {
  const evaluated = Reflect.get(globalThis, EVALUATED) as string[] | undefined;
  Reflect.deleteProperty(globalThis, EVALUATED);
  return [...new Set(evaluated)].sort();
}

const ROOT_LAYOUT = `${mark("layout")}export default function RootLayout({ children }) {
  return <html lang="en"><body><main>{children}</main></body></html>;
}
`;

const COUNTER = `"use client";
${mark("page")}import { useId, useState } from "react";
export default function Counter({ params }) {
  const [count, setCount] = useState(1);
  return <button id={useId()} onClick={() => setCount(count + 1)}>{params.id ?? "none"} {count}</button>;
}
`;

const CLIENT_LAYOUT = `"use client";
${mark("client layout")}export default function Shell({ children }) {
  return <section>{children}</section>;
}
`;

async function setIsolation(on: boolean): Promise<void> {
  for (const flag of ISOLATION_FLAGS) {
    if (on) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
  assertEquals(isSSRIsolationEnabled(), on);
}

async function inProject(
  files: Record<string, string>,
  run: (projectDir: string) => Promise<void>,
): Promise<void> {
  await withTestContext("isolated-client-pages", async ({ projectDir }) => {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    await run(projectDir);
  });
}

async function withRenderer<T>(
  projectDir: string,
  slug: string,
  isolated: boolean,
  run: (
    renderer: Awaited<ReturnType<typeof createRenderer>>,
    options: { url: URL; request: Request },
  ) => Promise<T>,
): Promise<T> {
  await setIsolation(isolated);
  const url = new URL(`http://localhost/${slug}`);
  const renderer = await createRenderer({ projectDir, mode: "production" });
  return await runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () => run(renderer, { url, request: new Request(url) }),
  );
}

function render(projectDir: string, slug: string, isolated: boolean): Promise<string> {
  return withRenderer(projectDir, slug, isolated, async (renderer, options) => {
    const { html } = await renderer.renderPage(slug, {
      ...options,
      skipCacheCheck: true,
      skipCachePersist: true,
    });
    return html;
  });
}

function pageData(projectDir: string, slug: string, isolated: boolean) {
  return withRenderer(
    projectDir,
    slug,
    isolated,
    (renderer, options) => renderer.resolvePageData(slug, options),
  );
}

describe("client pages rendered in the project worker", () => {
  afterEach(async () => {
    takeEvaluatedOnHost();
    await setIsolation(false);
  });

  const LAYOUTS: Array<[string, Record<string, string>]> = [
    ["no layout", {}],
    ["a server layout", { "app/layout.tsx": ROOT_LAYOUT }],
    ["a client layout", { "app/items/layout.tsx": CLIENT_LAYOUT }],
    ["client layouts inside a server layout", {
      "app/layout.tsx": ROOT_LAYOUT,
      "app/items/layout.tsx": CLIENT_LAYOUT,
      "app/items/[id]/layout.tsx": CLIENT_LAYOUT.replaceAll("section", "article"),
    }],
    ["a loading component", {
      "app/layout.tsx": ROOT_LAYOUT,
      "app/loading.tsx": `export default function Loading() { return <p>Loading</p>; }`,
    }],
  ];
  for (const [name, layouts] of LAYOUTS) {
    it(`gives a client page with ${name} the host's document`, async () => {
      await inProject({ ...layouts, "app/items/[id]/page.tsx": COUNTER }, async (projectDir) => {
        // The host keeps the modules it evaluates, so the worker goes first.
        const isolated = await render(projectDir, "items/7", true);
        assertEquals(takeEvaluatedOnHost(), []);

        const host = await render(projectDir, "items/7", false);
        assertStringIncludes(host, '<div id="veryfront-page-island">');
        assert(takeEvaluatedOnHost().includes("page"));
        assertEquals(isolated, host);
      });
    });
  }

  it("answers a client page that throws with the host's error document", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/items/layout.tsx": CLIENT_LAYOUT,
      "app/error.tsx": `"use client";
export default function Failed({ error }) { return <p>{error.message}</p>; }`,
      "app/items/page.tsx": `"use client";
export default function Page() { throw new Error("no items"); }`,
    }, async (projectDir) => {
      const answer = async (isolated: boolean) => {
        const failure = resolveSSRFailure(
          await render(projectDir, "items", isolated).then(
            () => new Error("The page rendered"),
            (error) => error,
          ),
          { isLocalProject: false },
        );
        assert(failure.kind === "app-router-error-boundary", failure.kind);
        return failure.html;
      };
      const host = await answer(false);
      assertStringIncludes(host, "<p>no items</p>");
      assertEquals(await answer(true), host);
    });
  });

  it("refuses a server layout below a client layout as the host does", async () => {
    await inProject({
      "app/layout.tsx": CLIENT_LAYOUT,
      "app/items/layout.tsx": `export default ({ children }) => <div>{children}</div>;`,
      "app/items/page.tsx": COUNTER,
    }, async (projectDir) => {
      for (const isolated of [false, true]) {
        await assertRejects(
          () => render(projectDir, "items", isolated),
          Error,
          "A server layout cannot appear below a client layout",
        );
      }
    });
  });
});

describe("page data with pages rendered in the project worker", () => {
  afterEach(async () => {
    takeEvaluatedOnHost();
    await setIsolation(false);
  });

  it("gives the host's data and evaluates no module on the host", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/error.tsx": `${mark("error")}export default function Failed() { return <p>Failed</p>; }`,
      "app/items/[id]/page.tsx": COUNTER,
      "app/about/page.tsx": `${mark("page")}export default function About() {
  return <p className="text-red-500">About</p>;
}
`,
    }, async (projectDir) => {
      for (const slug of ["items/7", "about"]) {
        // The host keeps the modules it evaluates and the styles it generates,
        // so the worker goes first.
        __pageCssCacheForTests.clear();
        const isolated = await pageData(projectDir, slug, true);
        assertEquals(isolated.cssError, undefined);
        assertEquals(takeEvaluatedOnHost(), []);

        __pageCssCacheForTests.clear();
        const host = await pageData(projectDir, slug, false);
        assertEquals(host.errorPath, "app/error.tsx");
        assert(takeEvaluatedOnHost().includes("page"));
        // The worker doesn't report which params a page reads, so only the host can tell.
        const { ignoresLeftOutParams, ...hostData } = host;
        assertEquals(ignoresLeftOutParams, true);
        assertEquals(isolated, hostData);
      }
    });
  });

  it("fails, rather than answering without styles, while the worker pool is full", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/about/page.tsx": `export default function About() { return <p>About</p>; }`,
    }, async (projectDir) => {
      __pageCssCacheForTests.clear();
      const full = new WorkerPoolLimitError("pool_queue_full", "the pool queue is full");
      const error = await assertRejects(() =>
        withRenderer(projectDir, "about", true, (renderer, options) => {
          getWorkerPool().execute = () => Promise.reject(full);
          return renderer.resolvePageData("about", options);
        })
      );
      assertEquals(error, full);
    });
  });

  it("stops waiting for a file lookup when the request is cancelled", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/about/page.tsx": `export default function About() { return <p>About</p>; }`,
    }, async (projectDir) => {
      await setIsolation(true);
      const cancel = new AbortController();
      const { fs } = denoAdapter;
      const stallingFs = Object.assign(Object.create(fs), {
        readFile(path: string) {
          if (!path.includes("/error.")) return fs.readFile(path);
          cancel.abort(new Error("request cancelled"));
          return new Promise(() => {});
        },
      });
      const renderer = await createRenderer({
        projectDir,
        mode: "production",
        adapter: Object.assign(Object.create(denoAdapter), { fs: stallingFs }),
      });
      const url = new URL("http://localhost/about");
      const error = await assertRejects(() =>
        runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () =>
            renderer.resolvePageData("about", {
              url,
              request: new Request(url),
              abortSignal: cancel.signal,
            }),
        ), Error);
      assertStringIncludes(String(error), "request cancelled");
    });
  });

  it("refuses the data of a page that cannot be rendered", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/env/page.tsx": `import { getEnv } from "veryfront";
export default function Page() { return <p>{getEnv("GREETING")}</p>; }
`,
    }, async (projectDir) => {
      const error = await assertRejects(() => pageData(projectDir, "env", true));
      assertEquals(resolveSSRFailure(error, { isLocalProject: false }).kind, "overloaded");
      assertEquals(takeEvaluatedOnHost(), []);
    });
  });
});
