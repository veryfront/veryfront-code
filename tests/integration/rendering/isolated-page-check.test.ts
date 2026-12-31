import { withTestContext } from "../../_helpers/context.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, readTextFile, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join, relative } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  DEFAULT_PROJECT_BUILD_LIMITS,
  getProjectBuildLimiter,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { withEntityResolutionAdmission } from "#veryfront/types/entities/getEntityInfo.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { parallelMap } from "#veryfront/utils/parallel.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { realpath, stat, symlink } from "node:fs/promises";
import { FILE_NOT_FOUND } from "#veryfront/errors";
import { MAX_WORKER_MODULE_SOURCE_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { runInBackground } from "#veryfront/transforms/mdx/compiler/content-limit.ts";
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
): Promise<Record<string, readonly string[]>> {
  const pipeline = Reflect.get(renderer, "renderPipeline") as RenderPipeline;
  const results = await pipeline.checkIsolatedRender({ abortSignal });
  return Object.fromEntries(
    results.map(({ path, problems }) => [relative(projectDir, path), problems]),
  );
}

describe("rendering/isolated-page-check", () => {
  afterEach(async () => {
    for (const flag of FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
    takeEvaluatedOnHost();
  });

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
      try {
        const problems = await check(projectDir, renderer);
        assertEquals(problems["pages/item/[id].tsx"], []);
        assertEquals(problems["pages/index.tsx"], []);
        assertEquals(problems["pages/named.mdx"], []);
      } finally {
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

  it("holds back every page of a project with its own App component", async () => {
    const app = `${mark("app")}export default ({ children }) => children;\n`;
    await inProject({ ...FILES, "components/app.tsx": app }, async (projectDir, renderer) => {
      const problems = Object.values(await check(projectDir, renderer));
      assertEquals(problems, problems.map(() => ["a custom App component"]));
      assertEquals(takeEvaluatedOnHost(), []);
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
    assertEquals(await visitStoredProject({ name: "page-check", stage: "check" }, 3), [
      { ...release, pageCount: 8, readyCount: 6 },
      page("pages/broken.tsx", "a module that does not build"),
      page("pages/lost.mdx", "layouts or packages that cannot be read"),
    ]);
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
      return (lines.at(-1)?.problems as string[])[0];
    };
    for (const name of ["react@^18 || 17", "@/lib/a.css", "../a.css", "@scope/pkg/part"]) {
      assertEquals(loggedProblem(`the import "${name}" here`), `the import "${name}" here`);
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
      assertEquals(loggedProblem(`the import "${name}" here`), 'the import "[redacted]"');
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
