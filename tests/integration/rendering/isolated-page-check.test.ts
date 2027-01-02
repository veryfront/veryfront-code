import { FakeTime } from "#std/testing/time";
import { spy, stub } from "#std/testing/mock";
import { Renderer } from "../../../src/rendering/renderer.ts";
import { ReleaseCheckQueue } from "../../../src/rendering/release-check-queue.ts";
import { withTestContext } from "../../_helpers/context.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, readTextFile, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join, relative } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  DEFAULT_PROJECT_BUILD_LIMITS,
  getProjectBuildLimiter,
  ProjectBuildLimitError,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { withEntityResolutionAdmission } from "#veryfront/types/entities/getEntityInfo.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { parallelMap } from "#veryfront/utils/parallel.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { realpath, stat, symlink } from "node:fs/promises";
import { DYNAMIC_ROUTE_ERROR, FILE_NOT_FOUND, INVALID_ROUTE_FILE } from "#veryfront/errors";
import { MAX_WORKER_MODULE_SOURCE_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { runInBackground } from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import { __setServerLoadForTests } from "../../../src/rendering/spare-build.ts";
import { findAppRouterComponents } from "../../../src/rendering/orchestrator/isolated-app-router.ts";
import type { RenderPipeline } from "../../../src/rendering/orchestrator/pipeline.ts";
import {
  __setIsolatedRenderCheckSinkForTests,
  logIsolatedRenderCheck,
  logIsolatedRenderCheckFailure,
} from "../../../src/rendering/orchestrator/isolated-page-check.ts";
import { PROJECT_RENDER_STAGES_ENV } from "../../../src/rendering/project-render-stage.ts";
import { withStoredSite } from "../routing/stored-site.test-helpers.ts";

const FLAGS = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_DATA", "WORKER_ISOLATION_SSR"];
const EVALUATED = "__isolatedPageCheckEvaluated";
/** Records, in the realm that evaluates it, that a module ran. */
const mark = (name: string) => `(globalThis.${EVALUATED} ??= []).push("${name}");\n`;

function takeEvaluatedOnHost(): string[] {
  const evaluated = Reflect.get(globalThis, EVALUATED) as string[] | undefined;
  Reflect.deleteProperty(globalThis, EVALUATED);
  return [...new Set(evaluated)].sort();
}

const PAGE = `${mark("page")}import { label } from "../lib/label.ts";
export default function Page() { return <p>{label}</p>; }
`;
const FILES: Record<string, string> = {
  "lib/label.ts": `${mark("label")}export const label = "shown";\n`,
  "components/Card.tsx": `${
    mark("card")
  }export function Card() { return <b>card</b>; }\nexport default Card;\n`,
  "pages/layout.tsx": `${
    mark("layout")
  }export default function Layout({ children }) { return <main>{children}</main>; }\n`,
  "pages/index.tsx": PAGE,
  "pages/data.tsx": `${PAGE}export function getServerData() { ${
    mark("data")
  } return { props: {} }; }\n`,
  "pages/item/[id].tsx": PAGE.replaceAll("../lib", "../../lib"),
  "pages/words.mdx":
    '---\ndescription: metadata\n---\n\nexport const text = "metadata";\n\n# Metadata\n\nAll of `* from` and metadata is shown; export metadata too.\n',
  "pages/note.mdx": `import { Card } from "../components/Card.tsx";\n\n# Note\n\n<Card />\n`,
};

const IDLE = { heapUsedPercent: () => 0, cpuShare: () => Promise.resolve(0) };

/** More text than one step of the check compiles. */
const LONG = "word ".repeat(50_000);

/** A short file whose frontmatter is long once its aliases are read. */
const ALIASES = `---\ntext: &text ${"x".repeat(10_000)}\nlist: [${
  Array(90).fill("*text").join(", ")
}]\n---\n\n# Aliases\n`;

/** Neither its text nor its frontmatter is long, but both together are. */
const LONG_TOGETHER = `---\ntext: &text ${"x".repeat(9_000)}\nlist: [${
  Array(12).fill("*text").join(", ")
}]\n---\n\n${"Some words. ".repeat(9_000)}\n`;

/** Pages the worker cannot render, with the reason the check gives. */
const UNSUPPORTED: Record<string, [source: string, problem: string]> = {
  "pages/broken.tsx": [
    `export default function Page() { return <p>; }`,
    "a module that does not build",
  ],
  "pages/loose.mdx": ["# Loose\n\n<Card />\n", 'the component "Card" without an import in MDX'],
  "pages/meta.mdx": [
    `export function generateMetadata() { return { title: "t" }; }\n\n# Meta\n`,
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-list.mdx": [
    `import { info } from "../lib/info.ts";\n\nexport {\n  info as metadata\n}\n\n# Meta\n`,
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-all.mdx": [
    `export * from "../lib/info.ts";\n\n# Meta\n`,
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-line.mdx": [
    `export const size = 1; export const metadata = { title: "t" };\n\n# Meta\n`,
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-text.mdx": [
    `export const mark = ";", metadata = {\n  title: "t",\n  unused: () => 1\n};\n\n# Meta\n`,
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-hidden.mdx": [
    "export const text = `\nconst frontmatter = {\n};\nexport const headings = [{\n`;\n" +
    "export const metadata = [{\n  unused: () => 1\n}];\n\n# Meta\n",
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-own.mdx": [
    `export const frontmatter = { a: 1 };\nexport const metadata = { title: "t" };\n\n# Meta\n`,
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-import.mdx": [
    "export const text = `\nimport x`, metadata = { unused: () => 1 };\n\n# Meta\n",
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-pattern.mdx": [
    `import { all } from "../lib/info.ts";\n\nexport const { metadata } = all;\n\n# Meta\n`,
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/meta-second.mdx": [
    `export const size = 1, metadata = { title: "t" };\n\n# Meta\n`,
    "metadata in MDX that is not plain frontmatter",
  ],
  "pages/limit.mdx": [
    "---\nlimit: .inf\n---\n\n# Limit\n",
    "frontmatter values other than plain data",
  ],
  "pages/deep.mdx": [
    `---\ndeep: ${"[".repeat(63)}${"]".repeat(63)}\n---\n\n# Deep\n`,
    "frontmatter values other than plain data",
  ],
  "pages/aliases.md": [
    ALIASES,
    "a page longer than the check reads",
  ],
  "pages/front.md": [
    `---\ntext: ${LONG}\n---\n\n# Front\n`,
    "a page longer than the check reads",
  ],
  "pages/long.md": [LONG, "a page longer than the check reads"],
  "pages/imported.mdx": [
    `import Body from "../lib/long.md";\n\n<Body />\n`,
    "a module that does not build",
  ],
  "pages/aliased.mdx": [
    `import Body from "../lib/aliases.md";\n\n<Body />\n`,
    "a module that does not build",
  ],
  "pages/together.mdx": [
    `import Body from "../lib/together.md";\n\n<Body />\n`,
    "a module that does not build",
  ],
  "pages/capital.tsx": [
    `import Body from "../lib/Capital.MDX";\nexport default () => <Body />;\n`,
    'the component "Missing" without an import in MDX',
  ],
  "pages/capital-md.tsx": [
    `import Body from "../lib/Capital.MD";\nexport default () => <Body />;\n`,
    'the component "Missing" without an import in MDX',
  ],
  "pages/dependency.tsx": [
    `import Body from "../node_modules/docs/body.mdx";\nexport default () => <Body />;\n`,
    'the component "Missing" without an import in MDX',
  ],
  "pages/folder/index.mdx": ["# Folder\n", "layouts or packages that cannot be read"],
  "pages/wide.mdx": [
    "---\nlayout: wide\n---\n\n# Wide\n",
    "layouts or packages that cannot be read",
  ],
  "pages/headings.md": [
    "# H\n".repeat(7_300),
    "frontmatter values other than plain data",
  ],
  "pages/inner.tsx": [
    `import Body from "../lib/body.mdx";\nexport default () => <Body />;\n`,
    'the component "Lost" without an import in MDX',
  ],
  "pages/absent.mdx": [
    "# Absent\n\n<Nowhere />\n",
    'the component "Nowhere" without an import in MDX',
  ],
  "pages/script.ts": [`export default () => new Response("x");\n`, "script pages"],
};

/** A stored project: the pages above and some the check holds back. */
const STORED: Record<string, string> = {
  ...FILES,
  "layouts/custom.tsx": `${mark("named")}export default ({ children }) => children;\n`,
  "pages/broken.tsx": UNSUPPORTED["pages/broken.tsx"]![0],
  "pages/lost.mdx": "---\nlayout: nowhere\n---\n\n# Lost\n",
  "pages/named.mdx": "---\nlayout: custom\n---\n\n# Named\n",
};

async function inProject(
  files: Record<string, string>,
  run: (projectDir: string, renderer: Awaited<ReturnType<typeof createRenderer>>) => Promise<void>,
): Promise<void> {
  await withTestContext("isolated-page-check", async ({ projectDir }) => {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    const renderer = await createRenderer({ projectDir, mode: "production" });
    // A renderer for one local project loads its `components/` when it starts.
    takeEvaluatedOnHost();
    await runWithExactSourceIntegrationPolicy(
      { schemaVersion: 1, mode: "unrestricted" },
      () => run(projectDir, renderer),
    );
  });
}

async function check(
  projectDir: string,
  renderer: Awaited<ReturnType<typeof createRenderer>>,
  abortSignal?: AbortSignal,
): Promise<Record<string, readonly string[] | null>> {
  const pipeline = Reflect.get(renderer, "renderPipeline") as RenderPipeline;
  const results = await pipeline.checkIsolatedRender({ abortSignal });
  return Object.fromEntries(
    results.map(({ path, problems }) => [relative(projectDir, path), problems]),
  );
}

/** The pages that a log line names with a build time in whole milliseconds, without the times. */
function withBuiltPages({ builds, ...line }: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(builds)) return line;
  for (const { buildMs } of builds) assert(Number.isInteger(buildMs) && buildMs >= 0);
  return { ...line, builds: builds.map(({ page }) => page).sort() };
}

describe("rendering/isolated-page-check", () => {
  // The machine that runs the tests may be busy.
  beforeEach(() => __setServerLoadForTests(IDLE));

  afterEach(async () => {
    __setServerLoadForTests(undefined);
    for (const flag of FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
    takeEvaluatedOnHost();
  });

  async function checkRelease(
    files: Record<string, string>,
    run: (visit: () => Promise<void>, pipeline: RenderPipeline) => Promise<void>,
  ) {
    const logged: Record<string, unknown>[] = [];
    await inProject(files, async (projectDir, local) => {
      const renderer = new Renderer();
      const pipeline = Reflect.get(local, "renderPipeline") as RenderPipeline;
      // One after the other, so that the work after a check tells when it is done.
      const queue = new ReleaseCheckQueue({
        ...Reflect.get(Reflect.get(renderer, "releaseChecks"), "options"),
        maxRunning: 1,
      });
      Reflect.set(renderer, "releaseChecks", queue);
      Reflect.set(renderer, "createServicesForContext", () => ({ pipeline }));
      const ctx = {
        projectDir,
        projectId: "trial",
        releaseId: "release",
        mode: "production",
        environment: "production",
      };
      let turn = 0;
      const visit = async () => {
        Reflect.get(renderer, "scheduleIsolatedRenderCheck").call(renderer, ctx, {});
        const drained = Promise.withResolvers<void>();
        queue.add(
          { project: "after", release: String(++turn) },
          async () => drained.resolve(),
          drained.reject,
        );
        await drained.promise;
      };
      Deno.env.set(PROJECT_RENDER_STAGES_ENV, "trial:check");
      __setIsolatedRenderCheckSinkForTests((_message, context) => logged.push(context));
      try {
        await run(visit, pipeline);
      } finally {
        __setIsolatedRenderCheckSinkForTests(undefined);
        Deno.env.delete(PROJECT_RENDER_STAGES_ENV);
        await renderer.destroy();
      }
    });
    return logged;
  }

  async function visitWhileBusy(visit: () => Promise<void>): Promise<void> {
    using _busy = stub(
      getProjectBuildLimiter(),
      "run",
      () => Promise.reject(new ProjectBuildLimitError("busy")),
    );
    await visit();
  }

  // Asks twice before it lists the pages and before the page, and once for each
  // of the two route folders. Then before each Markdown file it compiles: the
  // layout, and the page for server and browser.
  for (const [page, turnsBefore] of [["pages/data.tsx", 7], ["pages/note.mdx", 9]] as const) {
    it(`works on ${page} only while no visitor waits`, async () => {
      const { "lib/label.ts": label = "", "components/Card.tsx": card = "" } = FILES;
      const files = {
        "lib/label.ts": label,
        "components/Card.tsx": card,
        "pages/layout.mdx": "<main>{props.children}</main>\n",
        [page]: FILES[page]!,
      };
      await inProject(files, async (projectDir, renderer) => {
        const asked = Promise.withResolvers<void>();
        let visitors = true, turns = 0;
        __setServerLoadForTests({
          ...IDLE,
          hasVisitors: () => {
            asked.resolve();
            if (!visitors) turns++;
            return visitors;
          },
        });
        const limiter = getProjectBuildLimiter();
        const run = limiter.run;
        /** The turns before each build, and those in it. */
        const builds: [before: number, within: number][] = [];
        using _run = stub(
          limiter,
          "run",
          async function (this: typeof limiter, ...args) {
            const before = turns;
            const result = await Reflect.apply(run, limiter, args);
            builds.push([before, turns - before]);
            return result;
          } as typeof run,
        );
        const checked = check(projectDir, renderer);
        await asked.promise;
        assertEquals(builds, []);
        visitors = false;
        assertEquals(await checked, { [page]: [] });
        assertEquals(builds[0]?.[0], turnsBefore);
        assertEquals(builds.every(([, within]) => within > 0), true);
      });
    });
  }

  it("tries a busy build again and logs the page as ready", async () => {
    const logged = await checkRelease(
      { "pages/index.tsx": "export default () => null;" },
      async (visit) => {
        await visitWhileBusy(visit);
        await visit();
        await visit();
      },
    );
    const release = { projectId: "trial", releaseId: "release" };
    assertEquals(logged.map(withBuiltPages), [
      { ...release, pageCount: 1, readyCount: 0, incomplete: true, uncheckedCount: 1 },
      { ...release, page: "pages/index.tsx", checked: false, failure: "service-overloaded" },
      { ...release, pageCount: 1, readyCount: 1, builds: ["pages/index.tsx"] },
    ]);
  });

  it("reports invalid content and conflicting routes as page problems", async () => {
    const mdx = "<Unclosed>\n";
    const yaml = "---\ntitle: [\n---\n\n# Page\n";
    const component = "export default () => null;";
    await inProject({
      "pages/tag.mdx": mdx,
      "pages/header.mdx": yaml,
      "pages/tagged/layout.mdx": mdx,
      "pages/tagged/index.tsx": component,
      "pages/nested/layout.mdx": yaml,
      "pages/nested/index.tsx": component,
      "pages/a.tsx": component,
      "pages/a.mdx": "# Page",
      "pages/named.mdx": "---\nlayout: custom\n---\n\n# Page\n",
      "layouts/custom.tsx": component,
      "layouts/custom.mdx": "# Layout",
    }, async (projectDir, renderer) => {
      const layout = ["layouts or packages that cannot be read"];
      const route = ["an address that does not lead to one page"];
      assertEquals(await check(projectDir, renderer), {
        "pages/tag.mdx": ["a module that does not build"],
        "pages/header.mdx": ["a module that does not build"],
        "pages/tagged/index.tsx": layout,
        "pages/nested/index.tsx": layout,
        "pages/a.tsx": route,
        "pages/a.mdx": route,
        "pages/named.mdx": layout,
      });
    });
  });

  it("leaves route adapter faults unchecked and logs only their kind", async () => {
    for (const fault of [INVALID_ROUTE_FILE, DYNAMIC_ROUTE_ERROR]) {
      const logged = await checkRelease({ "pages/index.tsx": PAGE }, async (visit, pipeline) => {
        const { pageResolver } = Reflect.get(pipeline, "config");
        using _lookup = stub(
          pageResolver,
          "resolvePage",
          () => Promise.reject(fault.create({ detail: "private adapter detail" })),
        );
        await visit();
      });
      assertEquals(logged.at(-1), {
        projectId: "trial",
        releaseId: "release",
        page: "pages/index.tsx",
        checked: false,
        failure: fault.slug,
      });
    }
  });

  it("leaves a failed source read unchecked and checks the next page", async () => {
    const files = {
      "pages/index.tsx": PAGE,
      "lib/label.ts": FILES["lib/label.ts"]!,
      "pages/next.tsx": "export default () => null;",
    };
    await inProject(files, async (projectDir, renderer) => {
      const pipeline = Reflect.get(renderer, "renderPipeline");
      const { adapter } = Reflect.get(pipeline, "config") as { adapter: RuntimeAdapter };
      const readFile = adapter.fs.readFile.bind(adapter.fs);
      using _unavailable = stub(adapter.fs, "readFile", (path, options) => {
        if (path.endsWith("/lib/label.ts")) return Promise.reject(new Error("unavailable"));
        return readFile(path, options);
      });
      assertEquals(await check(projectDir, renderer), {
        "pages/index.tsx": null,
        "pages/next.tsx": [],
      });
    });
  });

  it("limits retries when the layout lookup stays unavailable", async () => {
    const logged = await checkRelease(
      { "pages/index.tsx": "export default () => null;" },
      async (visit, pipeline) => {
        const { layoutOrchestrator } = Reflect.get(pipeline, "config");
        using lookup = stub(
          layoutOrchestrator,
          "collectLayouts",
          () => Promise.reject(new Error("unavailable")),
        );
        for (let attempt = 0; attempt < 4; attempt++) {
          await visit();
        }
        assertEquals(lookup.calls.length, 3);
      },
    );
    const release = { projectId: "trial", releaseId: "release" };
    assertEquals(
      logged,
      Array.from({ length: 3 }, () => [
        { ...release, pageCount: 1, readyCount: 0, incomplete: true, uncheckedCount: 1 },
        { ...release, page: "pages/index.tsx", checked: false, failure: "Error" },
      ]).flat(),
    );
  });

  it("logs completed pages as incomplete when the next page hangs", async () => {
    const logged = await checkRelease(
      { "pages/a.tsx": "", "pages/b.tsx": "" },
      async (visit, pipeline) => {
        using clock = new FakeTime();
        let pages = 0;
        Reflect.set(pipeline, "checkPageFile", () => {
          if (++pages === 1) return Promise.resolve(["script pages"]);
          clock.tick(10 * 60_000);
          return new Promise(() => {});
        });
        await visit();
        assertEquals(pages, 2);
      },
    );
    const release = { projectId: "trial", releaseId: "release" };
    assertEquals(logged, [
      { ...release, pageCount: 1, readyCount: 0, incomplete: true },
      { ...release, page: "pages/a.tsx", problems: ["script pages"] },
      { ...release, failure: "TimeoutError" },
    ]);
  });

  for (const name of ["deno.json", "package.json"]) {
    it(`does not read ${name} linked outside the project during a page check`, async () => {
      await withTempDir(async (outside) => {
        const target = join(outside, name);
        await writeTextFile(target, "{}");
        await inProject(
          { "pages/index.tsx": "export default () => null;" },
          async (projectDir, renderer) => {
            const link = join(projectDir, name);
            await symlink(target, link);
            const before = Deno.env.get("VERYFRONT_DEPENDENCY_PINNING");
            Deno.env.set("VERYFRONT_DEPENDENCY_PINNING", "1");
            try {
              using sync = spy(Deno, "readTextFileSync");
              using asyncRead = spy(Deno, "readTextFile");
              await assertRejects(
                () => check(projectDir, renderer),
                RangeError,
                "not inside the project",
              );
              const canonicalLink = join(await realpath(projectDir), name);
              const paths = new Set([link, canonicalLink, target, await realpath(target)]);
              const reads = [...sync.calls, ...asyncRead.calls];
              assertEquals(reads.some(({ args }) => paths.has(String(args[0]))), false);
            } finally {
              if (before === undefined) Deno.env.delete("VERYFRONT_DEPENDENCY_PINNING");
              else Deno.env.set("VERYFRONT_DEPENDENCY_PINNING", before);
            }
          },
        );
      });
    });
  }

  it("names what each page needs, without running the project's code", async () => {
    const sources = Object.entries(UNSUPPORTED).map(([path, [source]]) => [path, source]);
    await inProject({
      ...FILES,
      ...Object.fromEntries(sources),
      "lib/body.mdx": "# Body\n\n<Lost />\n",
      "lib/long.md": LONG,
      "lib/info.ts":
        `export const info = { title: "t" };\nexport const all = { metadata: info };\n`,
      "lib/aliases.md": ALIASES,
      "lib/together.md": LONG_TOGETHER,
      "lib/Capital.MDX": "# Capital\n\n<Missing />\n",
      "node_modules/docs/body.mdx": "# Body\n\n<Missing />\n",
      "lib/Capital.MD": "# Capital\n\n<Missing />\n",
      "pages/folder/layout.mdx": ALIASES,
      "layouts/wide.md": LONG,
    }, async (projectDir, renderer) => {
      const problems = Object.entries(UNSUPPORTED).map(([path, [, problem]]) => [path, [problem]]);
      assertEquals(await check(projectDir, renderer), {
        "pages/data.tsx": [],
        "pages/index.tsx": [],
        "pages/item/[id].tsx": [],
        "pages/note.mdx": [],
        "pages/words.mdx": [],
        ...Object.fromEntries(problems),
      });
      assertEquals(takeEvaluatedOnHost(), []);
    });
  });

  it("agrees with a render in the project worker", async () => {
    for (const flag of FLAGS) Deno.env.set(flag, "1");
    await __resetPoolForTests();
    await inProject(FILES, async (projectDir, renderer) => {
      for (const [path, problems] of Object.entries(await check(projectDir, renderer))) {
        assertEquals(problems, [], path);
        const slug = path.replace(/(?:^pages\/)|(?:\.\w+$)/g, "").replace("[id]", "7").replace(
          "index",
          "",
        );
        const url = new URL(`http://localhost/${slug}`);
        const { html } = await renderer.renderPage(slug, { url, request: new Request(url) });
        assertEquals(/shown|card/.test(html), true, path);
      }
      assertEquals(takeEvaluatedOnHost(), []);
    });
  });

  it("takes no turn from the builds and lookups that requests need", async () => {
    const named = STORED["pages/named.mdx"]!;
    const layout = STORED["layouts/custom.tsx"]!;
    const files = {
      ...FILES,
      "pages/named.mdx": named,
      "layouts/custom.tsx": layout,
      "pages/item/layout.mdx": "<section>{props.children}</section>\n",
    };
    await inProject(files, async (projectDir, renderer) => {
      const requests = Promise.withResolvers<void>();
      const { maxConcurrentBuildsPerProject } = DEFAULT_PROJECT_BUILD_LIMITS;
      const builds = Array.from(
        { length: maxConcurrentBuildsPerProject },
        () => getProjectBuildLimiter().run(`dir:${projectDir}`, () => requests.promise),
      );
      const { adapter, projectId } = Reflect.get(
        Reflect.get(renderer, "renderPipeline"),
        "config",
      ) as {
        adapter: RuntimeAdapter;
        projectId?: string;
      };
      // Requests look up named layouts without a key of their own.
      const lookups = [{ scopeKey: projectId ?? projectDir }, {}].flatMap((options) =>
        Array.from({ length: 4 }, () =>
          withEntityResolutionAdmission(
            projectDir,
            adapter,
            options,
            (session) => session.awaitOperation(() => requests.promise),
          ))
      );
      const reads = parallelMap(Array(20).fill(0), () => requests.promise);
      // The check would wait for these builds, as visitors go first.
      __setServerLoadForTests({ ...IDLE, hasVisitors: () => false });
      try {
        const problems = await check(projectDir, renderer);
        assertEquals(problems["pages/item/[id].tsx"], []);
        assertEquals(problems["pages/index.tsx"], []);
        assertEquals(problems["pages/named.mdx"], []);
      } finally {
        __setServerLoadForTests(undefined);
        requests.resolve();
        await Promise.all([...builds, ...lookups, reads]);
      }
    });
  });

  it("reads what an error component imports", async () => {
    const files = {
      "app/layout.tsx": "export default ({ children }) => <main>{children}</main>;\n",
      "app/page.tsx": "export default () => <p>shown</p>;\n",
      "app/error.tsx":
        `"use client";\nimport Help from "../lib/help.mdx";\nexport default () => <Help />;\n`,
      "lib/help.mdx": "# Help\n\n<Lost />\n",
    };
    await inProject(files, async (projectDir, renderer) => {
      assertEquals(await check(projectDir, renderer), {
        "app/page.tsx": ['the component "Lost" without an import in MDX'],
      });
    });
  });

  it("reads no layout outside the project", async () => {
    await withTempDir(async (outside) => {
      await writeTextFile(join(outside, "layout.mdx"), "<b>{props.children}</b>\n");
      await inProject(FILES, async (projectDir, renderer) => {
        await symlink(join(outside, "layout.mdx"), join(projectDir, "pages/item/layout.mdx"));
        const problems = await check(projectDir, renderer);
        assertEquals(problems["pages/index.tsx"], []);
        assertEquals(problems["pages/item/[id].tsx"], ["layouts or packages that cannot be read"]);
      });
    });
  });

  it("reads no layout, loading or error component that is too long for the worker", async () => {
    const long = `// ${"x".repeat(MAX_WORKER_MODULE_SOURCE_BYTES)}\n`;
    const layout = "export default ({ children }) => <div>{children}</div>;\n";
    const files = {
      "app/layout.tsx": layout,
      "app/page.tsx": "export default () => <p>shown</p>;\n",
      "app/tsx/layout.tsx": long + layout,
      "app/mdx/layout.mdx": `${long}{props.children}\n`,
      "app/loading/loading.tsx": `${long}export default () => null;\n`,
      "app/error/error.tsx": `${long}export default () => null;\n`,
    };
    const folders = ["tsx", "mdx", "loading", "error"];
    const pages = folders.map((name) => [`app/${name}/page.tsx`, files["app/page.tsx"]]);
    await inProject({ ...files, ...Object.fromEntries(pages) }, async (projectDir, renderer) => {
      const { adapter } = Reflect.get(Reflect.get(renderer, "renderPipeline"), "config") as {
        adapter: RuntimeAdapter;
      };
      const reads: string[] = [];
      const { fs } = adapter;
      const readFile = fs.readFile;
      fs.readFile = (path, options) => {
        reads.push(relative(projectDir, path));
        return readFile.call(fs, path, options);
      };
      try {
        const unread = ["layouts or packages that cannot be read"];
        assertEquals(await check(projectDir, renderer), {
          "app/page.tsx": [],
          "app/tsx/page.tsx": unread,
          "app/mdx/page.tsx": unread,
          "app/loading/page.tsx": ["a module that does not build"],
          "app/error/page.tsx": ["a module that does not build"],
        });
      } finally {
        fs.readFile = readFile;
      }
      assertEquals(reads.filter((path) => /^app\/\w+\/(?!page)/.test(path)), []);
    });
  });

  it("reads nothing that a page imports and that is too long for the worker", async () => {
    const text = "x".repeat(MAX_WORKER_MODULE_SOURCE_BYTES);
    const page = (name: string) =>
      `import value from "../lib/${name}";\nexport default () => <p>{String(value)}</p>;\n`;
    const files = {
      "pages/code.tsx": page("long.ts"),
      "pages/json.tsx": page("long.json"),
      "pages/plain.tsx": "export default () => <p>shown</p>;\n",
      "lib/long.ts": `// ${text}\nexport default 1;\n`,
      "lib/long.json": JSON.stringify({ text }),
    };
    const unread = ["a module that does not build"];
    await inProject(files, async (projectDir, renderer) => {
      assertEquals(await check(projectDir, renderer), {
        "pages/code.tsx": unread,
        "pages/json.tsx": unread,
        "pages/plain.tsx": [],
      });
    });
    const plain = { "pages/plain.tsx": files["pages/plain.tsx"] };
    await inProject({ ...plain, "deno.json": files["lib/long.json"] }, async (dir, renderer) => {
      assertEquals(await check(dir, renderer), { "pages/plain.tsx": unread });
    });
  });

  it("reads no loading or error component outside the project", async () => {
    await withTempDir(async (outside) => {
      await writeTextFile(join(outside, "own.tsx"), "export default () => null;\n");
      for (const name of ["loading", "error"]) {
        await inProject({ "app/page.tsx": "" }, async (projectDir) => {
          await symlink(join(outside, "own.tsx"), join(projectDir, `app/${name}.tsx`));
          const reads: string[] = [];
          const fs = {
            realPath: (path: string) => realpath(path),
            stat: (path: string) => stat(path),
            readFile: (path: string) => {
              reads.push(relative(projectDir, path));
              return readTextFile(path);
            },
          };
          const page = {
            pagePath: join(projectDir, "app/page.tsx"),
            projectDir,
            adapter: { fs } as unknown as RuntimeAdapter,
            config: undefined,
          };
          const find = () => findAppRouterComponents({ ...page, resolvedRouter: "app" });
          await assertRejects(() => runInBackground(find));
          assertEquals(reads.includes(`app/${name}.tsx`), false);
          await find();
          assertEquals(reads.includes(`app/${name}.tsx`), true);
        });
      }
    });
  });

  for (
    const [name, app, problem] of [
      ["works", "export default ({ children }) => children;\n", undefined],
      ["does not build", "export default (\n", "a module that does not build"],
    ] as const
  ) {
    it(`checks every page with the project's App component when it ${name}`, async () => {
      const files = { ...FILES, "components/app.tsx": `${mark("app")}${app}` };
      await inProject(files, async (projectDir, renderer) => {
        const problems = Object.values(await check(projectDir, renderer));
        assertEquals(problems.length > 0, true);
        assertEquals(problems, problems.map(() => problem ? [problem] : []));
        assertEquals(takeEvaluatedOnHost(), []);
      });
    });
  }

  it("holds back every page of a project with an App component in a .md file", async () => {
    const files = { ...FILES, "components/app.md": "<main>{props.children}</main>\n" };
    await inProject(files, async (projectDir, renderer) => {
      const problems = Object.values(await check(projectDir, renderer));
      assertEquals(problems.length > 0, true);
      assertEquals(problems, problems.map(() => ["an App component in a .md file"]));
      assertEquals(takeEvaluatedOnHost(), []);
    });
  });

  it("holds back a page whose component only the App component may pass", async () => {
    await inProject({
      "pages/index.mdx": "# Given\n\n<Card />\n",
      "components/app.tsx": `import { cloneElement } from "react";
export default ({ children }) => cloneElement(children, { components: { Card: () => "card" } });\n`,
    }, async (projectDir, renderer) => {
      assertEquals(await check(projectDir, renderer), {
        "pages/index.mdx": ['the component "Card" without an import in MDX'],
      });
    });
  });

  /** Visit a stored project's home page twice and return what was logged. */
  async function visitStoredProject(
    { name, environment = "production", stage, router = "pages", files = STORED }: {
      name: string;
      environment?: "production" | "preview";
      stage: string;
      router?: "app" | "pages";
      files?: Record<string, string>;
    },
    expected: number,
  ): Promise<Record<string, unknown>[]> {
    const project = `${name}-${router}-${environment}`;
    const logged: Record<string, unknown>[] = [];
    const done = Promise.withResolvers<void>();
    __setIsolatedRenderCheckSinkForTests((_message, context) => {
      logged.push(context);
      if (logged.length === expected) done.resolve();
    });
    Deno.env.set(PROJECT_RENDER_STAGES_ENV, `other:check,${project}:${stage}`);
    try {
      await withStoredSite({ name, router, environment, files }, async (request) => {
        for (const _visit of [1, 2]) {
          const response = await request("/", "GET", { accept: "text/html" });
          assertStringIncludes(await response.text(), "shown");
        }
        if (expected > 0) await done.promise;
      });
    } finally {
      Deno.env.delete(PROJECT_RENDER_STAGES_ENV);
      __setIsolatedRenderCheckSinkForTests(undefined);
    }
    return logged;
  }

  it("logs the result once for a release of a chosen project", async () => {
    const release = { projectId: "page-check-pages-production", releaseId: "release-1" };
    const page = (path: string, problem: string) => ({
      ...release,
      page: path,
      problems: [problem],
    });
    const logged = await visitStoredProject({ name: "page-check", stage: "check" }, 3);
    assertEquals(logged.map(withBuiltPages), [
      {
        ...release,
        pageCount: 8,
        readyCount: 6,
        builds: [
          "pages/data.tsx",
          "pages/index.tsx",
          "pages/item/[id].tsx",
          "pages/named.mdx",
          "pages/note.mdx",
          "pages/words.mdx",
        ],
      },
      page("pages/broken.tsx", "a module that does not build"),
      page("pages/lost.mdx", "layouts or packages that cannot be read"),
    ]);
  });

  it("names the slowest builds first, and no more than a hundred", () => {
    const logged: Record<string, unknown>[] = [];
    __setIsolatedRenderCheckSinkForTests((_message, context) => logged.push(context));
    try {
      const pages = Array.from({ length: 120 }, (_, index) => ({
        path: `/project/pages/p${index}.tsx`,
        problems: [],
        buildMs: index,
      }));
      logIsolatedRenderCheck({ projectId: "one", releaseId: "r" }, pages, "/project");
    } finally {
      __setIsolatedRenderCheckSinkForTests(undefined);
    }
    assertEquals(logged.length, 1);
    const builds = logged[0]!.builds as unknown[];
    assertEquals(builds.length, 100);
    assertEquals(builds[0], { page: "pages/p119.tsx", buildMs: 119 });
    assertEquals(builds.at(-1), { page: "pages/p20.tsx", buildMs: 20 });
  });

  it("logs the kind of a failure and not its message", () => {
    const release = { projectId: "one", releaseId: "release-1" };
    const detail = "no such directory: /srv/files/pages";
    const logged: Record<string, unknown>[] = [];
    __setIsolatedRenderCheckSinkForTests((_message, context) => logged.push(context));
    try {
      logIsolatedRenderCheckFailure(release, new Deno.errors.NotFound(detail));
      logIsolatedRenderCheckFailure(release, FILE_NOT_FOUND.create({ detail }));
      logIsolatedRenderCheckFailure(release, detail);
    } finally {
      __setIsolatedRenderCheckSinkForTests(undefined);
    }
    assertEquals(logged, [
      { ...release, failure: "NotFound" },
      { ...release, failure: "file-not-found" },
      { ...release, failure: "unknown" },
    ]);
  });

  it("logs the names of modules but no absolute paths or addresses", () => {
    const loggedProblem = (problem: string) => {
      const pages = [{ path: "/project/page.tsx", problems: [problem] }];
      const lines: Record<string, unknown>[] = [];
      __setIsolatedRenderCheckSinkForTests((_message, context) => lines.push(context));
      try {
        logIsolatedRenderCheck({ projectId: "one", releaseId: "r" }, pages, "/project");
      } finally {
        __setIsolatedRenderCheckSinkForTests(undefined);
      }
      return lines.at(-1)?.problems;
    };
    for (const name of ["react@^18 || 17", "@/lib/a.css", "../a.css", "@scope/pkg/part"]) {
      assertEquals(loggedProblem(`the import "${name}" here`), [`the import "${name}" here`]);
    }
    const hidden = [
      "/srv/a",
      "file:///srv/a",
      "pkg@file:/srv/a",
      "pkg@/srv/a",
      "C:\\a",
      'a"/srv/a',
    ];
    for (const name of hidden) {
      assertEquals(loggedProblem(`the import "${name}" here`), ['the import "[redacted]"']);
    }
  });

  it("finds a server layout inside a client layout", async () => {
    const client = '"use client";\n';
    const wrap = "export default ({ children }) => <div>{children}</div>;\n";
    const files = {
      "app/layout.tsx": "export default ({ children }) => <html><body>{children}</body></html>;\n",
      "app/page.tsx": "export default () => <p>shown</p>;\n",
      "app/outer/layout.tsx": client + wrap,
      "app/outer/inner/layout.tsx": wrap,
      "app/outer/inner/page.tsx": `${client}export default () => <p>inner</p>;\n`,
      "app/outer/page.tsx": `${client}export default () => <p>outer</p>;\n`,
    };
    const site = { name: "page-check-layouts", router: "app", stage: "check", files } as const;
    const logged = await visitStoredProject(site, 2);
    assertEquals(logged.map(({ page, problems, readyCount }) => [page, problems, readyCount]), [
      [undefined, undefined, 2],
      [
        "app/outer/inner/page.tsx",
        ["a server layout below a client layout"],
        undefined,
      ],
    ]);
  });

  it("reads the file that a request reads for an import without an ending", async () => {
    const label = 'export const label = "shown";\n';
    const files = {
      "lib/label.ts": label,
      "lib/label.tsx": `import "veryfront/schemas";\n${label}`,
      "pages/index.tsx": PAGE.replace("label.ts", "label"),
    };
    const logged = await visitStoredProject(
      { name: "page-check-ending", stage: "check", files },
      2,
    );
    assertEquals(logged.at(-1)?.problems, ['the framework import "veryfront/schemas"']);
  });

  it("checks no preview and no project without a known stage", async () => {
    const preview = { name: "page-check-preview", environment: "preview", stage: "check" } as const;
    assertEquals(await visitStoredProject(preview, 0), []);
    assertEquals(await visitStoredProject({ name: "page-check-later", stage: "later" }, 0), []);
  });

  it("gives no result when it is cancelled", async () => {
    await inProject(FILES, async (projectDir, renderer) => {
      const cancelled = new Error("cancelled");
      await assertRejects(
        () => check(projectDir, renderer, AbortSignal.abort(cancelled)),
        Error,
        "cancelled",
      );
    });
  });
});
