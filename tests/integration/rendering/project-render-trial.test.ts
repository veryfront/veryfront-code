/**
 * Pages of a chosen project that render in its worker, and in the server when
 * that fails.
 */
import "../../_helpers/context.ts";
import { spy, stub } from "#std/testing/mock";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  __resetPoolForTests,
  getWorkerPool,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { __setIsolatedRenderCheckSinkForTests } from "../../../src/rendering/orchestrator/isolated-page-check.ts";
import { PROJECT_RENDER_STAGES_ENV } from "../../../src/rendering/project-render-stage.ts";
import { __clearTranspiledModuleSourceCacheForTests } from "#veryfront/routing/api/module-loader/loader.ts";
import {
  backgroundBuildKey,
  getProjectBuildLimiter,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { isRendering } from "#veryfront/rendering/renderer-concurrency.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import { __setServerLoadForTests, __spareBuildForTests } from "#veryfront/rendering/spare-build.ts";
import {
  __resetRenderTrialsForTests,
  __setRenderTrialSinkForTests,
  RENDER_TRIAL_TIMEOUT_ENV,
} from "../../../src/rendering/project-render-trial.ts";
import { type SiteRequest, withStoredSite } from "../routing/stored-site.test-helpers.ts";

const RUNS = "__renderTrialRuns";
/** Records in the realm that runs it. Only the server's is seen here. */
const run = (name: string) => `(globalThis.${RUNS} ??= []).push("${name}");`;
/** True in the server and in no worker. */
const IN_SERVER = "globalThis.__renderTrialServer === true";

function takeRuns(): string[] {
  const runs = Reflect.get(globalThis, RUNS) as string[] | undefined;
  Reflect.deleteProperty(globalThis, RUNS);
  return runs ?? [];
}

const page = (name: string, before = "") =>
  `export default function Page() { ${run(name)} ${before} return <p>shown {${
    JSON.stringify(name)
  }}</p>; }\n`;
const LAYOUT = "export default ({ children }) => <main>{children}</main>;\n";

interface Trial {
  visit: (address: string, headers?: Record<string, string>) => Promise<Response>;
  /** Visit another page until the worker has started, which no visitor waits for. */
  startWorker: () => Promise<void>;
  /** What the log says about each page: file, outcome and reason. */
  outcomes: string[];
}

describe("rendering/project-render-trial", () => {
  afterEach(async () => {
    for (const name of ["ENABLED", "API", "PROCESS", "PROCESS_LAUNCHER"]) {
      Deno.env.delete(`WORKER_ISOLATION_${name}`);
    }
    Deno.env.delete(PROJECT_RENDER_STAGES_ENV);
    Deno.env.delete(RENDER_TRIAL_TIMEOUT_ENV);
    __setIsolatedRenderCheckSinkForTests(undefined);
    __setRenderTrialSinkForTests(undefined);
    __setServerLoadForTests(undefined);
    __resetRenderTrialsForTests();
    Reflect.deleteProperty(globalThis, "__renderTrialServer");
    takeRuns();
    await __resetPoolForTests();
  });

  /** Serve a stored project in the given stage once the check of its release is done. */
  async function inStage(
    name: string,
    stage: "trial" | "check" | "enforced",
    files: Record<string, string>,
    test: (trial: Trial) => Promise<void>,
  ): Promise<void> {
    const checked = Promise.withResolvers<void>();
    const outcomes: string[] = [];
    const times: unknown[] = [];
    Reflect.set(globalThis, "__renderTrialServer", true);
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_API", "1");
    Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
    Deno.env.set("WORKER_ISOLATION_PROCESS_LAUNCHER", "/usr/bin/env");
    // Builds on a busy machine take longer than visitors would wait.
    if (!Deno.env.get(RENDER_TRIAL_TIMEOUT_ENV)) Deno.env.set(RENDER_TRIAL_TIMEOUT_ENV, "10000");
    Deno.env.set(PROJECT_RENDER_STAGES_ENV, `${name}-pages-production:${stage}`);
    // The machine that runs the tests may be busy.
    __setServerLoadForTests({
      heapUsedPercent: () => 0,
      cpuShare: () => Promise.resolve(0),
    });
    __setIsolatedRenderCheckSinkForTests((_message, { projectId }) => {
      // The check of a site before this one can end late.
      if (projectId === `${name}-pages-production`) checked.resolve();
    });
    __setRenderTrialSinkForTests((_message, context) => {
      const { projectId, page, outcome, reason, renderMs, buildMs } = context;
      // A page that the test before rendered in the background can end only now.
      if (projectId !== `${name}-pages-production`) return;
      if (outcome === "rendered") times.push(renderMs, buildMs);
      outcomes.push([page, outcome, reason].filter(Boolean).join(" "));
    });
    const site = {
      name,
      router: "pages" as const,
      environment: "production" as const,
      rsc: false,
      allHandlers: true,
      files: {
        // Renders in the background too, so it doesn't note its runs.
        "pages/index.tsx": "export default () => <p>shown</p>;\n",
        "pages/layout.tsx": LAYOUT,
        "pages/started.tsx": page("started"),
        ...files,
      },
    };
    await withStoredSite(site, async (request: SiteRequest) => {
      const visit = (address: string, headers: Record<string, string> = {}) =>
        runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          // A cookie keeps every visit out of the page cache.
          () => request(address, "GET", { accept: "text/html", cookie: "own=1", ...headers }),
        );
      assertStringIncludes(await (await visit("/")).text(), "shown");
      await checked.promise;
      await __spareBuildForTests();
      const startWorker = async () => {
        const giveUpAt = Date.now() + 120_000;
        while (true) {
          // A page that failed once, such as on a busy machine, stays in this process.
          assert(Date.now() < giveUpAt, `Never rendered in the worker: ${outcomes.join("; ")}`);
          takeRuns();
          await assertShown(await visit("/started"), "started");
          await __spareBuildForTests();
          if (!takeRuns().includes("started")) break;
          await sleep(50);
        }
        outcomes.length = 0;
      };
      if (stage === "trial") await startWorker();
      takeRuns();
      outcomes.length = 0;
      await test({ visit, startWorker, outcomes });
      // Each page really took some time, in whole milliseconds.
      for (const ms of times) assert(Number.isInteger(ms) && Number(ms) > 0, String(times));
    });
  }

  async function assertShown(response: Response, text: string): Promise<string> {
    const html = await response.text();
    assertEquals(response.status, 200, html);
    assertStringIncludes(html, text);
    return html;
  }

  /** Without what differs from visit to visit. */
  const lasting = (html: string) =>
    html.replace(/(?:nonce|data-ssr-hash|data-vf-server-head-commit)="[^"]*"/g, "").replace(
      /"nonce":"[^"]*"/g,
      "",
    );

  it("answers with the worker's page, which is the same document", async () => {
    const files = {
      "pages/data.tsx": `export const getServerData = () => ({ props: { value: "loaded" } });
export default function Page({ value }) { ${run("data")} return <p>{value}</p>; }\n`,
      "pages/named.tsx": `import { Head } from "veryfront/head";
export const metadata = { title: "Named", description: "A page" };
export default () => <><Head><meta name="own" content="1" /></Head><p>named</p></>;\n`,
      "pages/words.mdx": "---\ntitle: Words\n---\n\n# Some words\n",
      "pages/item/layout.tsx": "export default ({ children }) => <section>{children}</section>;\n",
      "pages/item/[id].tsx": `import { useRouter } from "veryfront/router";
export default () => <p>item {useRouter().params.id}</p>;\n`,
    };
    const addresses = ["/data", "/named", "/words", "/item/1?a=b"];
    await inStage("trial-same", "check", files, async ({ visit, startWorker, outcomes }) => {
      const here = new Map<string, string>();
      for (const address of addresses) {
        here.set(address, lasting(await assertShown(await visit(address), "<main>")));
      }
      assertEquals([takeRuns(), outcomes], [["data"], []]);
      Deno.env.set(PROJECT_RENDER_STAGES_ENV, "trial-same-pages-production:trial");
      // The check kept no builds for a project that was not on trial.
      for (const address of addresses) {
        await (await visit(address)).body?.cancel();
        await __spareBuildForTests();
      }
      await startWorker();
      for (const address of addresses) {
        assertEquals(
          lasting(await assertShown(await visit(address), "<main>")),
          here.get(address),
        );
      }
      assertEquals(takeRuns(), []);
      assertEquals(
        outcomes,
        ["data.tsx", "named.tsx", "words.mdx", "item/[id].tsx"]
          .map((file) => `pages/${file} rendered`),
      );
    });
  });

  it("renders a page here while its worker starts, and there once it has", async () => {
    await inStage("trial-start", "trial", { "pages/a.tsx": page("a") }, async (trial) => {
      await __resetPoolForTests();
      for (const _visit of [1, 2]) await assertShown(await trial.visit("/a"), "shown");
      // Nobody waited, and the second visitor did not start another worker.
      assertEquals(takeRuns(), ["a", "a"]);
      assertEquals(trial.outcomes, Array(2).fill("pages/a.tsx not-started starting"));
      await trial.startWorker();
      await assertShown(await trial.visit("/a"), "shown");
      assertEquals([takeRuns(), trial.outcomes], [[], ["pages/a.tsx rendered"]]);
    });
  });

  it("loads the page here beside its data while no worker has started", async () => {
    const files = {
      "pages/beside/layout.tsx": `${run("layout")}
export default ({ children }) => <section>{children}</section>;\n`,
      "pages/beside/page.tsx": `export const getServerData = () => ({ props: { value: "loaded" } });
export default ({ value }) => <p>{value}</p>;\n`,
    };
    Deno.env.set("WORKER_ISOLATION_DATA", "1");
    try {
      await inStage("trial-beside", "trial", files, async ({ visit, outcomes }) => {
        await __resetPoolForTests();
        const pool = getWorkerPool();
        const execute = pool.execute.bind(pool);
        const isLoaded = () => (Reflect.get(globalThis, RUNS) ?? []).includes("layout");
        const loadedBeside: boolean[] = [];
        // The data ends once the layout is loaded here, or much later.
        using _data = stub(pool, "execute", async (...args: Parameters<typeof execute>) => {
          if (args[2].type === "fetch-data") {
            const giveUpAt = Date.now() + 8_000;
            while (!isLoaded() && Date.now() < giveUpAt) await sleep(10);
            loadedBeside.push(isLoaded());
          }
          return await execute(...args);
        });
        await assertShown(await visit("/beside/page"), "loaded");
        assert(loadedBeside.length > 0 && loadedBeside.every(Boolean), String(loadedBeside));
        assertEquals(outcomes, ["pages/beside/page.tsx not-started starting"]);
      });
    } finally {
      Deno.env.delete("WORKER_ISOLATION_DATA");
    }
  });

  it("renders a page here with the same data when it fails in the worker", async () => {
    const files = {
      "pages/fails.tsx": `export function getServerData() { ${
        run("data")
      } return { props: { value: "loaded once" } }; }
export default function Page({ value }) {
  ${run("page")}
  if (!(${IN_SERVER})) throw new Error("only in the worker");
  return <p>{value}</p>;
}\n`,
    };
    await inStage("trial-fails", "trial", files, async ({ visit, outcomes }) => {
      for (const _visit of [1, 2]) {
        await assertShown(await visit("/fails"), "loaded once");
        assertEquals(takeRuns(), ["data", "page"]);
      }
      // The second visitor went straight to the server.
      assertEquals(outcomes, ["pages/fails.tsx failed page-error"]);
    });
  });

  it("renders a page here that sends something, although it answers normally", async () => {
    const files = {
      "pages/sends.tsx": page(
        "sends",
        `if (!(${IN_SERVER})) {
    globalThis.sent ??= fetch("https://example.com/", { method: "POST" }).catch(() => {});
    React.use(globalThis.sent);
  }`,
      ).replace("export", 'import * as React from "react";\nexport'),
    };
    await inStage("trial-sends", "trial", files, async ({ visit, outcomes }) => {
      for (const _visit of [1, 2]) await assertShown(await visit("/sends"), "sends");
      assertEquals(takeRuns(), ["sends", "sends"]);
      assertEquals(outcomes, ["pages/sends.tsx failed sends-while-rendering"]);
    });
  });

  it("renders a page here whose result may only be right for another address", async () => {
    await inStage("trial-shared", "trial", { "pages/a.tsx": page("a") }, async (trial) => {
      // The home page can render once more in the background.
      const tried = () => trial.outcomes.filter((outcome) => outcome.startsWith("pages/a"));
      // Without a cookie the address without the param renders first, for all visitors.
      await assertShown(await trial.visit("/a?utm_source=x", { cookie: "" }), "shown");
      assertEquals([takeRuns(), tried()], [["a"], []]);
      await assertShown(await trial.visit("/a"), "shown");
      assertEquals([takeRuns(), tried()], [[], ["pages/a.tsx rendered"]]);
    });
  });

  it("keeps the worker's page for addresses with left-out params unless it takes the query", async () => {
    const plain = (body: string, head = "") =>
      `${head}export default function Page() { ${body} }\n`;
    const files = {
      "pages/plain.tsx": plain("return <p>shown</p>;"),
      "pages/path.tsx": plain(
        "return <p>shown {useRouter().pathname}</p>;",
        'import { useRouter } from "veryfront/router";\n',
      ),
      "pages/query.tsx": plain(
        'return <p>shown {useRouter().query.utm_source ?? "none"}</p>;',
        'import { useRouter } from "veryfront/router";\n',
      ),
      "pages/context.tsx": plain(
        'return <p>shown {usePageContext().query.utm_source ?? "none"}</p>;',
        'import { usePageContext } from "veryfront/context";\n',
      ),
      // The worker has no router until this page renders in it.
      "pages/late.tsx": 'import { lazy } from "react";\n' +
        'const Late = lazy(() => import("../ui/late.tsx"));\n' +
        plain("return <Late />;"),
      "ui/late.tsx": 'import { useRouter } from "veryfront/router";\n' +
        "export default function Late() {\n  const { pathname, query } = useRouter();\n" +
        '  return <p>{`shown ${pathname} `}<b>{query.utm_source ?? "none"}</b></p>;\n}\n',
      "pages/data.tsx": "export const getServerData = () => ({ props: {} });\n" +
        plain("return <p>shown</p>;"),
    };
    await inStage("trial-query", "trial", files, async ({ visit, outcomes }) => {
      const pool = getWorkerPool();
      const execute = pool.execute.bind(pool);
      const rendered: string[] = [];
      using _count = stub(pool, "execute", (...args: Parameters<typeof execute>) => {
        const request = args[2];
        if (request.type === "render-ssr") rendered.push(request.pageModulePath);
        return execute(...args);
      });
      const seen: Record<string, boolean> = {};
      for (const name of ["late", "plain", "path", "query", "context", "data"]) {
        const text = name === "late" ? "shown /late <" : "shown";
        await assertShown(await visit(`/${name}`, { cookie: "" }), text);
        rendered.length = 0;
        const html = await assertShown(
          await visit(`/${name}?utm_source=ad`, { cookie: "" }),
          "shown",
        );
        // Other pages can render in the background.
        seen[name] = !rendered.some((path) => path.endsWith(`/pages/${name}.tsx`));
        assertEquals(html.includes(">none<"), false, name);
      }
      assertEquals(seen, {
        late: false,
        plain: true,
        path: true,
        query: false,
        context: false,
        data: false,
      });
      assertEquals(outcomes.filter((outcome) => !outcome.endsWith(" rendered")), []);
    });
  });

  it("renders a page again that fails without a context that loads late", async () => {
    const files = {
      // Fails without the router, which the worker gets only while this renders.
      "pages/throws.tsx": 'import { lazy } from "react";\n' +
        'const Late = lazy(() => import("../ui/throws.tsx"));\n' +
        "export default () => <Late />;\n",
      "ui/throws.tsx": 'import { useRouter } from "veryfront/router";\n' +
        "export default function Late() {\n  const { pathname } = useRouter();\n" +
        '  if (pathname !== "/throws") throw new Error("no router");\n' +
        "  return <p>{`shown ${pathname}`}</p>;\n}\n",
    };
    await inStage("trial-late", "trial", files, async ({ visit, outcomes }) => {
      await assertShown(await visit("/throws"), "shown /throws");
      assertEquals(outcomes, ["pages/throws.tsx rendered"]);
    });
  });

  it("answers as before when the page fails in both", async () => {
    const files = { "pages/broken.tsx": page("broken", 'throw new Error("always");') };
    await inStage("trial-broken", "trial", files, async ({ visit, outcomes }) => {
      assertEquals((await visit("/broken")).status, 500);
      assertEquals(outcomes, ["pages/broken.tsx failed-in-both page-error"]);
    });
  });

  it("answers with a page's own redirect and not-found result without rendering again", async () => {
    const throwing = (result: string) =>
      page(
        "control",
        `const result = ${result};
Object.defineProperty(result, Symbol.for("veryfront.dataControlResult"), { value: true });
throw result;`,
      );
    const files = {
      "pages/moved.tsx": throwing('{ redirect: { destination: "/new", permanent: false } }'),
      "pages/gone.tsx": throwing("{ notFound: true }"),
    };
    await inStage("trial-control", "trial", files, async ({ visit, outcomes }) => {
      const moved = await visit("/moved");
      assertEquals([moved.status, moved.headers.get("location")], [302, "/new"]);
      assertEquals((await visit("/gone")).status, 404);
      assertEquals(takeRuns().includes("control"), false);
      assertEquals(outcomes, []);
    });
  });

  it("renders a page here while the project has no free worker, and tries it again", async () => {
    await inStage("trial-full", "trial", { "pages/a.tsx": page("a") }, async (trial) => {
      const full = stub(
        getWorkerPool(),
        "execute",
        () => Promise.reject(new WorkerPoolLimitError("project_queue_full", "full")),
      );
      try {
        await assertShown(await trial.visit("/a"), "shown");
      } finally {
        full.restore();
      }
      assertEquals(takeRuns(), ["a"]);
      await assertShown(await trial.visit("/a"), "shown");
      assertEquals(takeRuns(), []);
      assertEquals(trial.outcomes, [
        "pages/a.tsx not-started service-overloaded (project_queue_full)",
        "pages/a.tsx rendered",
      ]);
    });
  });

  for (
    const [kind, statement] of [
      ["fail", 'throw new Error("only in the worker");'],
      ["hang", "for (;;);"],
    ] as const
  ) {
    it(`keeps every other part of a project working when all its pages ${kind}`, async () => {
      // One more than what opens a breaker.
      const names = Array.from({ length: 6 }, (_, index) => `page-${index}`);
      const failing = `if (!(${IN_SERVER})) { ${statement} }`;
      const files: Record<string, string> = {
        "pages/api/ping.ts": 'export const GET = () => new Response("pong");\n',
        "pages/data.tsx": `export const getServerData = () => ({ props: { value: "loaded" } });\n${
          page("data", failing)
        }`,
      };
      for (const name of names) files[`pages/${name}.tsx`] = page(name, failing);
      // Every hanging page takes this long, and a new worker has to start in it.
      if (kind === "hang") Deno.env.set(RENDER_TRIAL_TIMEOUT_ENV, "5000");
      await inStage(`trial-${kind}`, "trial", files, async ({ visit, outcomes }) => {
        for (const name of names) await assertShown(await visit(`/${name}`), name);
        assertEquals(outcomes.length, names.length);
        assertEquals(await (await visit("/api/ping")).text(), "pong");
        await assertShown(await visit("/data"), "data");
        const data = await visit("/_veryfront/data/data.json");
        await assertShown(data, "loaded");
        for (const name of names) await assertShown(await visit(`/${name}`), name);
      });
    });
  }

  it("renders an enforced project's pages only in its worker", async () => {
    const files = {
      "pages/data.tsx": `export const getServerData = () => { ${
        run("data")
      } return { props: { value: "loaded" } }; };
export default function Page({ value }) { ${run("page")} return <p>{value}</p>; }\n`,
      "pages/fails.tsx": page("fails", `if (!(${IN_SERVER})) throw new Error("only there");`),
      "pages/500.tsx": page("error page"),
      "pages/404.tsx": page("missing page"),
      "components/Card.mdx": `# Card <>{${IN_SERVER} ? "server" : "worker"}</>\n`,
    };
    await inStage("only-worker", "enforced", files, async ({ visit, outcomes }) => {
      await assertShown(await visit("/data"), "loaded");
      for (const _visit of [1, 2]) {
        const failed = await visit("/fails");
        assertEquals(failed.status, 500);
        assertStringIncludes(await failed.text(), "error page");
      }
      const missing = await visit("/nowhere");
      assertEquals(missing.status, 404);
      assertStringIncludes(await missing.text(), "missing page");
      assertEquals((await visit("/@components/Card.mdx")).status, 503);
      await assertShown(await visit("/_veryfront/data/data.json"), "loaded");
      assertEquals([takeRuns(), outcomes], [[], []]);

      // Another project of the same server is not affected.
      Deno.env.set(PROJECT_RENDER_STAGES_ENV, "other:enforced");
      await assertShown(await visit("/data"), "loaded");
      assertEquals(takeRuns(), ["data", "page"]);

      // Without its worker the page is refused.
      Deno.env.set(PROJECT_RENDER_STAGES_ENV, "only-worker-pages-production:enforced");
      using _full = stub(
        getWorkerPool(),
        "execute",
        () => Promise.reject(new WorkerPoolLimitError("project_queue_full", "full")),
      );
      for (
        const address of [
          "/data",
          "/_veryfront/data/data.json",
          "/_veryfront/page-data/data.json",
          "/_veryfront/pages/data.js",
        ]
      ) {
        const refused = await visit(address);
        await refused.body?.cancel();
        const { status, headers } = refused;
        assertEquals(
          [address, status, headers.get("cache-control"), Number(headers.get("retry-after")) > 0],
          [address, 503, "no-store", true],
        );
      }
      assertEquals(takeRuns(), []);
    });
  });

  for (
    const [site, name, value] of [
      ["no-master", "ENABLED", undefined],
      ["no-process", "PROCESS", undefined],
      ["no-launcher", "PROCESS_LAUNCHER", undefined],
      ["relative-launcher", "PROCESS_LAUNCHER", "launcher"],
      ["missing-launcher", "PROCESS_LAUNCHER", "/no/such/launcher"],
    ] as const
  ) {
    it(`refuses an enforced project's pages with ${name} set to ${value}`, async () => {
      const setting = `WORKER_ISOLATION_${name}`;
      const files = {
        "pages/a.tsx": page("a"),
        "pages/data.tsx": `export const getServerData = () => { ${
          run("data")
        } return { props: {} }; };\n${page("data page")}`,
        "pages/500.tsx": page("error page"),
        "pages/404.tsx": page("missing page"),
      };
      await inStage(site, "enforced", files, async ({ visit }) => {
        // Rendered and stored while the settings were right.
        await assertShown(await visit("/a", { cookie: "" }), "shown");
        if (value) Deno.env.set(setting, value);
        else Deno.env.delete(setting);
        await __resetPoolForTests();
        const pool = getWorkerPool();
        using execute = spy(pool, "execute");
        // Refused before anything is looked up, so also where no page is.
        for (const address of ["/a", "/data", "/_veryfront/data/data.json", "/nowhere"]) {
          const refused = await visit(address, { cookie: "" });
          assertEquals([address, refused.status], [address, 503]);
          assertStringIncludes(await refused.text(), "a process of their own");
        }
        const script = await visit("/_veryfront/pages/a.js", { cookie: "" });
        await script.body?.cancel();
        assertEquals([script.status, script.headers.get("cache-control")], [503, "no-store"]);
        // Neither in the server nor in a worker inside it.
        assertEquals([takeRuns(), execute.calls.length], [[], 0]);

        // Another project of the same server is not affected.
        Deno.env.set(PROJECT_RENDER_STAGES_ENV, "other:enforced");
        await assertShown(await visit("/a"), "shown");
        assertEquals(takeRuns(), ["a"]);
      });
    });
  }

  it("leaves the previews of an enforced project to the server", async () => {
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
    Deno.env.set("WORKER_ISOLATION_PROCESS_LAUNCHER", "/usr/bin/env");
    Deno.env.set(PROJECT_RENDER_STAGES_ENV, "enforced-pages-preview:enforced");
    await withStoredSite({
      name: "enforced",
      router: "pages",
      environment: "preview",
      files: { "pages/index.tsx": page("home") },
    }, async (request) => {
      const visit = () => request("/", "GET", { accept: "text/html" });
      await assertShown(
        await runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          visit,
        ),
        "home",
      );
      assertEquals(takeRuns(), ["home"]);
    });
  });

  it("tries a page with the build of the check, or else after a later one", async () => {
    await inStage("trial-build", "trial", { "pages/a.tsx": page("a") }, async (trial) => {
      const { visit, outcomes } = trial;
      await assertShown(await visit("/a"), "shown");
      assertEquals([takeRuns(), outcomes.splice(0)], [[], ["pages/a.tsx rendered"]]);
      // It outlives the builds that visitors wait for.
      const now = Date.now;
      Date.now = () => now() + 30 * 60_000;
      try {
        // The worker has reached its age limit by then.
        await trial.startWorker();
        await assertShown(await visit("/a"), "shown");
      } finally {
        Date.now = now;
      }
      assertEquals([takeRuns(), outcomes.splice(0)], [[], []]);
      __clearTranspiledModuleSourceCacheForTests();
      // Nobody waits for the build.
      await assertShown(await visit("/a"), "shown");
      const waited = [takeRuns(), outcomes.splice(0)];
      assertEquals(waited, [["a"], ["pages/a.tsx not-built build-follows"]]);
      await __spareBuildForTests();
      await assertShown(await visit("/a"), "shown");
      assertEquals([takeRuns(), outcomes], [[], []]);
    });
  });

  it("keeps the check's builds of a page that renders only in its worker", async () => {
    await inStage("kept-builds", "enforced", { "pages/a.tsx": page("a") }, async ({ visit }) => {
      using builds = spy(getProjectBuildLimiter(), "run");
      await assertShown(await visit("/a"), "shown");
      // Only that of its data module, which the check makes apart from those of visits.
      assertEquals(builds.calls.length, 1);
    });
  });

  describe("a page that renders only in its worker, built too slowly", () => {
    /** Ends waits of about `limitMs` at once while builds are held, as if the time were over. */
    function holdBuilds(limitMs: number, isHeld: (build: number) => boolean) {
      const gate = Promise.withResolvers<void>();
      const limiter = getProjectBuildLimiter();
      const { run } = limiter;
      const realSetTimeout = globalThis.setTimeout;
      const held = { count: 0, started: 0, release: gate.resolve };
      const runStub = stub(
        limiter,
        "run",
        function (this: typeof limiter, key, build, startedAt) {
          return Reflect.apply(run, limiter, [key, async (scope: Parameters<typeof build>[0]) => {
            if (isHeld(held.started++)) {
              held.count++;
              await gate.promise;
            }
            return await build(scope);
          }, startedAt]);
        } as typeof run,
      );
      const timerStub = stub(
        globalThis,
        "setTimeout",
        ((callback: () => void, ms = 0) =>
          realSetTimeout(
            callback,
            ms > limitMs - 2_000 && ms <= limitMs ? 200 : ms,
          )) as typeof setTimeout,
      );
      return Object.assign(held, {
        [Symbol.dispose]() {
          gate.resolve();
          timerStub.restore();
          runStub.restore();
        },
      });
    }

    const assertComesBack = async (response: Response) => {
      const html = await response.text();
      const { status, headers } = response;
      assertEquals([status, headers.get("retry-after"), headers.get("cache-control")], [
        503,
        "5",
        "no-store",
      ]);
      assertStringIncludes(html, "Please try again");
    };

    for (
      const [part, limitMs, held] of [
        // Those of the page's and the layout's data come first.
        ["page", 20_000, (build: number) => build === 2],
        ["data", 15_000, (build: number) => build === 0],
      ] as const
    ) {
      it(`asks for another visit, which finds the build (${part})`, async () => {
        const files = { "pages/a.tsx": page("a"), "pages/500.tsx": page("error page") };
        await inStage(`slow-${part}`, "enforced", files, async ({ visit }) => {
          __clearTranspiledModuleSourceCacheForTests();
          {
            using builds = holdBuilds(limitMs, held);
            // Both wait for the same build.
            const visits = await Promise.all([visit("/a"), visit("/a", { cookie: "own=2" })]);
            for (const response of visits) await assertComesBack(response);
            assertEquals(builds.count, 1);
            assertEquals(takeRuns(), []);
            builds.release();
          }
          await assertShown(await visit("/a"), "shown");
          assertEquals(takeRuns(), []);
        });
      });
    }

    it("asks for another visit when the time is up after the builds", async () => {
      const files = {
        "pages/layout.tsx": `export const getServerData = () => ({ props: {} });
export default ({ children }) => <main>{children}</main>;\n`,
        "pages/a.tsx":
          `export const getServerData = () => new Promise(() => setTimeout(() => {}, 60_000));
${page("a")}`,
      };
      await inStage("slow-both", "enforced", files, async ({ visit }) => {
        __clearTranspiledModuleSourceCacheForTests();
        using _builds = holdBuilds(15_000, () => false);
        await assertComesBack(await visit("/a"));
      });
    });

    it("answers with the error once the same source was too large", async () => {
      const names = Array.from({ length: 9 }, (_, index) => `text${index}`);
      const imports = names.map((name) => `import { ${name} } from "../lib/${name}.ts";\n`);
      const files = {
        "pages/a.tsx": imports.join("") + page("a", `[${names.join()}].length;`),
        ...Object.fromEntries(names.map((name) => [
          `lib/${name}.ts`,
          `export const ${name} = "${"x".repeat(3_900_000)}";\n`,
        ])),
        "pages/500.tsx": page("error page"),
      };
      await inStage("slow-large", "enforced", files, async ({ visit }) => {
        __clearTranspiledModuleSourceCacheForTests();
        const failed = await visit("/a");
        assertEquals(failed.status, 500);
        await failed.body?.cancel();
        using builds = holdBuilds(20_000, (build) => build === 0);
        const again = await visit("/a");
        assertEquals([again.status, again.headers.get("retry-after")], [500, null]);
        assertEquals(builds.count, 1);
        await again.body?.cancel();
      });
    });

    it("doesn't ask for another visit when the page's own code is slow", async () => {
      const files = {
        "pages/a.tsx": `export const getServerData = ({ query }) =>
  query.get("hang") ? new Promise(() => setTimeout(() => {}, 60_000)) : { props: {} };
${page("a")}`,
      };
      await inStage("slow-code", "enforced", files, async ({ visit }) => {
        __clearTranspiledModuleSourceCacheForTests();
        await assertShown(await visit("/a"), "shown");
        using _builds = holdBuilds(15_000, () => false);
        const slow = await visit("/a?hang=1");
        assert(slow.status >= 500, String(slow.status));
        assertEquals((await slow.text()).includes("This page took too long to render"), false);
      });
    });

    for (
      const [part, limitMs, source] of [
        // The data module leaves out what only the page shows.
        ["page", 20_000, page("a", "label;")],
        [
          "data",
          15_000,
          `export const getServerData = () => ({ props: { label } });\n${page("a")}`,
        ],
      ] as const
    ) {
      it(`answers with the error once the same source failed to build (${part})`, async () => {
        const files = {
          "pages/a.tsx": `import { label } from "../lib/broken.ts";\n${source}`,
          "lib/broken.ts": "export const = 1;\n",
          "pages/500.tsx": page("error page"),
        };
        await inStage(`slow-failure-${part}`, "enforced", files, async ({ visit }) => {
          __clearTranspiledModuleSourceCacheForTests();
          const failed = await visit("/a");
          assertEquals(failed.status, 500);
          await failed.body?.cancel();
          using builds = holdBuilds(limitMs, (build) => build === 0);
          const again = await visit("/a");
          assertEquals([again.status, again.headers.get("retry-after")], [500, null]);
          assertStringIncludes(await again.text(), "error page");
          assertEquals([builds.count, takeRuns()], [1, []]);
        });
      });
    }
  });

  for (const stage of ["check", "trial", "enforced"] as const) {
    it(`builds nothing beside the first visit of a release (${stage})`, async () => {
      const limiter = getProjectBuildLimiter();
      let builds = 0;
      let beside = 0;
      const run = limiter.run;
      using _run = stub(
        limiter,
        "run",
        function (this: typeof limiter, ...args) {
          if (args[0].startsWith(backgroundBuildKey(""))) {
            builds++;
            if (isRendering() || limiter.hasForegroundBuilds) beside++;
          }
          return Reflect.apply(run, limiter, args);
        } as typeof run,
      );
      await inStage(`first-visit-${stage}`, stage, { "pages/a.tsx": page("a") }, async (trial) => {
        assertEquals([builds > 0, beside], [true, 0]);
        await assertShown(await trial.visit("/a"), "shown");
      });
    });
  }

  it("leaves a file that is no page to the server", async () => {
    const files = { "pages/text.ts": 'export default () => new Response("plain");\n' };
    await inStage("trial-script", "trial", files, async ({ visit, outcomes }) => {
      await assertShown(await visit("/text"), "plain");
      assertEquals(outcomes, []);
    });
  });

  it("renders no page of a server that may not run the project's code", async () => {
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set(PROJECT_RENDER_STAGES_ENV, "trial-refused-pages-production:trial");
    await withStoredSite({
      name: "trial-refused",
      router: "pages",
      environment: "production",
      files: { "pages/index.tsx": page("home") },
      hostExecution: false,
    }, async (request) => {
      const response = await request("/", "GET", { accept: "text/html" });
      await response.body?.cancel();
      assertEquals(response.status, 503);
      assertEquals(takeRuns(), []);
    });
  });
});
