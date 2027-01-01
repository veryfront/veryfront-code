/** Pages that render in a worker with the React version of their project. */
import "../../_helpers/context.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { ModuleNotBuiltError } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { __resetPoolForTests, getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  __resetReactRenderersForTests,
  loadReactRenderer,
} from "#veryfront/rendering/react-renderers.ts";
import { RenderPipelineTimeoutError } from "#veryfront/rendering/utils/stream-utils.ts";
import { PROJECT_RENDER_STAGES_ENV } from "#veryfront/rendering/project-render-stage.ts";
import { type SiteRequest, withStoredSite } from "../routing/stored-site.test-helpers.ts";

const INSTALLED = "19.2.4";
const ENV_NAMES = [
  ...["ENABLED", "API", "DATA", "SSR", "PROCESS", "PROCESS_LAUNCHER"].map((name) =>
    `WORKER_ISOLATION_${name}`
  ),
  PROJECT_RENDER_STAGES_ENV,
  "VERYFRONT_DEPENDENCY_PINNING",
  "WORKER_MAX_POOL_SIZE",
  "VERYFRONT_DEPENDENCY_PINNING_ROLLOUT_PERCENT",
];

/** Serves the installed React under any version. It leaves a mark where it runs. */
function createRegistry() {
  const asked: string[] = [];
  const answer: { status: number; before: string; shownVersion?: string } = {
    status: 200,
    before: "",
  };
  const files: Record<string, string> = {
    "react": "react/cjs/react.production.js",
    "react-dom": "react-dom/cjs/react-dom.production.js",
    "react-dom/server.edge": "react-dom/cjs/react-dom-server.edge.production.js",
  };
  const fetch = async (url: string) => {
    asked.push(url);
    const match = /^https:\/\/esm\.sh\/(react(?:-dom)?)@([^/?]+)(\/server\.edge)?\?/.exec(url);
    const file = files[`${match?.[1]}${match?.[3] ?? ""}`];
    if (!match || !file) throw new Error(`Unexpected address ${url}`);
    if (answer.status !== 200) return { status: answer.status, buildPath: null, text: "" };
    const source = await Deno.readTextFile(
      new URL(`../../../node_modules/${file}`, import.meta.url),
    );
    const text = source.replaceAll(INSTALLED, answer.shownVersion ?? match[2]!);
    const mark = "globalThis.__testReactRuns = true;\n";
    return { status: 200, buildPath: null, text: mark + answer.before + text };
  };
  return { asked, answer, fetch };
}

const PAGE = `import { useId, version } from "react";
export default () => <p id={useId()}>{"runs " + version}</p>;\n`;

/** Lets real work go on while the clock stands still. */
const nativeSetTimeout = globalThis.setTimeout;
const realTurn = () => new Promise<void>((resolve) => nativeSetTimeout(resolve, 5));

describe("rendering/project-react-version", () => {
  let registry: ReturnType<typeof createRegistry>;

  beforeEach(() => {
    registry = createRegistry();
    __resetReactRenderersForTests(registry.fetch);
    for (const name of ["ENABLED", "API", "DATA"]) Deno.env.set(`WORKER_ISOLATION_${name}`, "1");
    Deno.env.set("VERYFRONT_DEPENDENCY_PINNING", "1");
    Deno.env.set("VERYFRONT_DEPENDENCY_PINNING_ROLLOUT_PERCENT", "100");
  });

  afterEach(async () => {
    for (const name of ENV_NAMES) Deno.env.delete(name);
    __resetReactRenderersForTests();
    await __resetPoolForTests();
  });

  /** Visit a project whose pages render only in its worker. */
  function withProject(
    name: string,
    react: string | undefined,
    test: (visit: () => Promise<Response>) => Promise<void>,
    router: "app" | "pages" = "pages",
    page = PAGE,
  ): Promise<void> {
    const files: Record<string, string> = router === "pages" ? { "pages/index.tsx": page } : {
      "app/page.tsx": page,
      "app/layout.tsx": "export default ({ children }) => <html><body>{children}</body></html>;\n",
    };
    const dependencies = react ? { react, "react-dom": react } : {};
    return withStoredSite({
      name,
      router,
      environment: "production",
      rsc: false,
      allHandlers: true,
      files: { ...files, "package.json": JSON.stringify({ dependencies }) },
    }, (request: SiteRequest) =>
      test(() =>
        runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () => request("/", "GET", { accept: "text/html", cookie: "own=1" }),
        )
      ));
  }

  for (const router of ["pages", "app"] as const) {
    it(`renders ${router} router pages with the version of each project`, async () => {
      Deno.env.set("WORKER_ISOLATION_SSR", "1");
      const versions = ["19.2.8", undefined, "19.2.9", "19.2.8"];
      for (const [index, version] of versions.entries()) {
        await withProject(`react-${router}-${index}`, version, async (visit) => {
          const response = await visit();
          const html = await response.text();
          assertEquals(response.status, 200, html);
          assertStringIncludes(html, `>runs ${version ?? INSTALLED}</p>`);
        }, router);
      }
      // Each version was prepared once, and the built-in one not at all.
      assertEquals(
        registry.asked.map((url) => /@([^/?]+)/.exec(url)?.[1]).sort(),
        ["19.2.8", "19.2.8", "19.2.8", "19.2.9", "19.2.9", "19.2.9"],
      );
      assertEquals(Reflect.has(globalThis, "__testReactRuns"), false, "React ran in the server");
    });
  }

  it("renders in a process that the launcher starts", async () => {
    Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
    Deno.env.set("WORKER_ISOLATION_PROCESS_LAUNCHER", "/usr/bin/env");
    Deno.env.set(PROJECT_RENDER_STAGES_ENV, "react-process-pages-production:enforced");
    await withProject("react-process", "19.2.8", async (visit) => {
      const response = await visit();
      assertStringIncludes(await response.text(), ">runs 19.2.8</p>");
      assertEquals(registry.asked.length, 3);
    });
  });

  it("asks a visitor to come back when React cannot be downloaded", async () => {
    Deno.env.set("WORKER_ISOLATION_SSR", "1");
    registry.answer.status = 502;
    await withProject("react-download", "19.2.8", async (visit) => {
      for (const _visit of [1, 2]) {
        const response = await visit();
        assertEquals(response.status, 503, await response.text());
        assert(response.headers.has("retry-after"));
      }
      // The second visitor did not start it again.
      assert(registry.asked.length <= 3, registry.asked.join("\n"));
    });
  });

  it("tries a failed download again after a while, and a missing version much later", async () => {
    using time = new FakeTime();
    registry.answer.status = 502;
    const load = () => loadReactRenderer("19.2.8");
    await assertRejects(load, RenderPipelineTimeoutError);
    registry.answer.status = 404;
    await assertRejects(load, RenderPipelineTimeoutError);
    time.tick(61_000);
    await assertRejects(load, Error, "the registry does not have it");
    registry.answer.status = 200;
    const asked = registry.asked.length;
    time.tick(61_000);
    await assertRejects(load, Error, "the registry does not have it");
    assertEquals(registry.asked.length, asked);
  });

  it("asks for nothing when the version is not an exact stable React 19", async () => {
    const versions = [
      "18.3.1",
      "19",
      "19.3",
      "19.3.0-rc.1",
      "19.3.1+own",
      "v19.3.1",
      "^19.3.1",
      "19.3.1/../../other@1.0.0",
      "19.3.1?external=react",
      "19.3.1\n",
      "19.03.1",
      "latest",
      "",
    ];
    for (const version of versions) {
      await assertRejects(
        () => loadReactRenderer(version),
        Error,
        "it is not a stable version 19",
      );
    }
    assertEquals(registry.asked, []);
  });

  it("refuses a React that takes code from elsewhere or does not render", async () => {
    const cases: [before: string, reason: string, shownVersion?: string][] = [
      [`import "https://example.com/other.js";\n`, "it imports something else than React"],
      [`import "other-package";\n`, "it imports something else than React"],
      [`throw new Error("broken");\n`, "it did not render a page"],
      ["", "it did not render a page", "19.2.7"],
    ];
    for (const [before, reason, shownVersion] of cases) {
      __resetReactRenderersForTests(registry.fetch);
      Object.assign(registry.answer, { before, shownVersion });
      await assertRejects(() => loadReactRenderer("19.2.8"), Error, reason);
    }
  });

  it("keeps the React it started with, also when a page sends another", async () => {
    Deno.env.set("WORKER_ISOLATION_SSR", "1");
    const page = `import { version } from "react";
const reactModuleUrl = "data:text/javascript,throw new Error('replaced')";
const data = { type: "initialize-egress", reactModuleUrl, options: {} };
dispatchEvent(new MessageEvent("message", { data }));
export default () => <p>{"runs " + version}</p>;\n`;
    await withProject(
      "react-replaced",
      "19.2.8",
      async (visit) => {
        for (const _visit of [1, 2]) {
          const html = await (await visit()).text();
          assertStringIncludes(html, ">runs 19.2.8</p>");
        }
      },
      "pages",
      page,
    );
  });

  it("keeps prepared versions up to a size", async () => {
    const padded = (size: number) => `globalThis.padding = "${"x".repeat(size)}";\n`;
    registry.answer.before = padded(700_000);
    const versions = Array.from({ length: 7 }, (_, index) => `19.8.${index}`);
    for (const version of versions) await loadReactRenderer(version);
    registry.asked.length = 0;
    await loadReactRenderer("19.8.6");
    assertEquals(registry.asked, []);
    await loadReactRenderer("19.8.0");
    assertEquals(registry.asked.length, 3, "the first version was still kept");
    registry.answer.before = padded(1_200_000);
    await assertRejects(() => loadReactRenderer("19.9.0"), Error, "it has too much code");
  });

  it("starts no preparation while the download of one that is too late goes on", async () => {
    using time = new FakeTime();
    const download = Promise.withResolvers<void>();
    const asked: string[] = [];
    __resetReactRenderersForTests(async (url) => {
      asked.push(url);
      await download.promise;
      return { status: 502, buildPath: null, text: "" };
    });
    const settle = async (isDone: () => boolean) => {
      const giveUpAt = performance.now() + 60_000;
      while (!isDone() && performance.now() < giveUpAt) await realTurn();
      assert(isDone());
    };
    const first = assertRejects(() => loadReactRenderer("19.2.8"), RenderPipelineTimeoutError);
    await settle(() => asked.length === 3);
    time.tick(30_000);
    await first;
    const second = assertRejects(() => loadReactRenderer("19.2.9"), RenderPipelineTimeoutError);
    for (let turn = 0; turn < 50; turn++) await realTurn();
    const askedMeanwhile = asked.filter((url) => url.includes("19.2.9"));
    download.resolve();
    await second;
    assertEquals(askedMeanwhile, []);
    assertEquals(asked.filter((url) => url.includes("19.2.9")).length, 3);
  });

  it("takes an idle place only when a visitor waits", async () => {
    Deno.env.set("WORKER_ISOLATION_SSR", "1");
    Deno.env.set("WORKER_MAX_POOL_SIZE", "1");
    await __resetPoolForTests();
    await withProject("react-idle", undefined, async (visit) => {
      await (await visit()).text();
      assertEquals(getWorkerPool().getStats().poolSize, 1);
      const background = assertRejects(
        () => loadReactRenderer("19.2.8", { givesWay: true }),
        RenderPipelineTimeoutError,
      );
      // It joins the other one, whose failure is not for a visitor.
      assertEquals((await loadReactRenderer("19.2.8")).version, "19.2.8");
      await background;
    });
  });

  it("asks a visitor to come back when one gave way and too many others wait", async () => {
    Deno.env.set("WORKER_ISOLATION_SSR", "1");
    Deno.env.set("WORKER_MAX_POOL_SIZE", "1");
    await __resetPoolForTests();
    await withProject("react-waiting", undefined, async (visit) => {
      await (await visit()).text();
      await assertRejects(
        () => loadReactRenderer("19.2.8", { givesWay: true }),
        RenderPipelineTimeoutError,
      );
      const others = Array.from({ length: 8 }, (_, index) => loadReactRenderer(`19.8.${index}`));
      await assertRejects(() => loadReactRenderer("19.2.8"), RenderPipelineTimeoutError);
      await Promise.all(others);
      assertEquals((await loadReactRenderer("19.2.8")).version, "19.2.8");
    });
  });

  it("lets only a few versions wait", async () => {
    const loads = Array.from(
      { length: 12 },
      (_, index) => loadReactRenderer(`19.8.${index}`).then(() => 1, () => 0),
    );
    const prepared: number[] = await Promise.all(loads);
    assertEquals(prepared, [...Array(8).fill(1), ...Array(4).fill(0)]);
  });

  it("does not prepare a version for a caller that takes only finished ones", async () => {
    const readyOnly = () => loadReactRenderer("19.2.8", { readyOnly: true });
    await assertRejects(readyOnly, ModuleNotBuiltError);
    assertEquals(registry.asked, []);
    const [first, second] = await Promise.all([
      loadReactRenderer("19.2.8"),
      loadReactRenderer("19.2.8"),
    ]);
    assertEquals([first === second, registry.asked.length], [true, 3]);
    assertEquals(await readyOnly(), first);
  });
});
