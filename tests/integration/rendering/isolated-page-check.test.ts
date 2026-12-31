import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join, relative } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import type { RenderPipeline } from "../../../src/rendering/orchestrator/pipeline.ts";
import { getRendererForProject } from "../../../src/server/shared/renderer-factory.ts";
import { withStoredSite } from "../routing/stored-site.test-helpers.ts";
import { withTestContext } from "../../_helpers/context.ts";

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
  "pages/note.mdx": `import { Card } from "../components/Card.tsx";\n\n# Note\n\n<Card />\n`,
};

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
  "pages/script.ts": [`export default () => new Response("x");\n`, "script pages"],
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
    await inProject({ ...FILES, ...Object.fromEntries(sources) }, async (projectDir, renderer) => {
      assertEquals(await check(projectDir, renderer), {
        "pages/broken.tsx": ["a module that does not build"],
        "pages/data.tsx": [],
        "pages/index.tsx": [],
        "pages/item/[id].tsx": [],
        "pages/loose.mdx": [UNSUPPORTED["pages/loose.mdx"]![1]],
        "pages/meta.mdx": [UNSUPPORTED["pages/meta.mdx"]![1]],
        "pages/note.mdx": [],
        "pages/script.ts": ["script pages"],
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
        const slug = path.replace(/^pages\/|\.\w+$/g, "").replace("[id]", "7").replace("index", "");
        const url = new URL(`http://localhost/${slug}`);
        const { html } = await renderer.renderPage(slug, { url, request: new Request(url) });
        assertEquals(/shown|card/.test(html), true, path);
      }
      assertEquals(takeEvaluatedOnHost(), []);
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

  for (const environment of ["production", "preview"] as const) {
    it(`checks a stored project (${environment})`, async () => {
      const files = {
        ...FILES,
        "layouts/custom.tsx": `${mark("named")}export default ({ children }) => children;\n`,
        "pages/lost.mdx": "---\nlayout: nowhere\n---\n\n# Lost\n",
        "pages/named.mdx": "---\nlayout: custom\n---\n\n# Named\n",
        "pages/broken.tsx": UNSUPPORTED["pages/broken.tsx"]![0],
      };
      const site = { name: "page-check", router: "pages", environment, files } as const;
      await withStoredSite(site, async (_request, _handlers, ctx) => {
        const renderer = await getRendererForProject(ctx);
        const results = await renderer.checkIsolatedRender();
        assertEquals(
          Object.fromEntries(
            results.map(({ path, problems }) => [relative(ctx.projectDir, path), problems]),
          ),
          {
            "pages/broken.tsx": ["a module that does not build"],
            "pages/data.tsx": [],
            "pages/index.tsx": [],
            "pages/item/[id].tsx": [],
            "pages/lost.mdx": ["layouts or packages that cannot be read"],
            "pages/named.mdx": [],
            "pages/note.mdx": [],
          },
        );
        assertEquals(takeEvaluatedOnHost(), []);
      });
    });
  }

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
