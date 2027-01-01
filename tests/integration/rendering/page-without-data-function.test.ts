import "#veryfront/schemas/_test-setup.ts";
/**
 * Pages that render only in the project worker and have no data function.
 *
 * The build tells when a module's source cannot export one. Such a module is
 * not sent to a worker, every other one is.
 *
 * @module tests/integration/rendering/page-without-data-function
 */

import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { dirname, join } from "#veryfront/compat/path";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests, getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import {
  RenderPipeline,
  type RenderPipelineConfig,
} from "#veryfront/rendering/orchestrator/pipeline.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

function createPipeline(
  projectDir: string,
): RenderPipeline {
  const config: RenderPipelineConfig = {
    pageResolver: {} as RenderPipelineConfig["pageResolver"],
    cacheCoordinator: {} as RenderPipelineConfig["cacheCoordinator"],
    pageRenderer: {} as RenderPipelineConfig["pageRenderer"],
    layoutOrchestrator: {} as RenderPipelineConfig["layoutOrchestrator"],
    ssrOrchestrator: {} as RenderPipelineConfig["ssrOrchestrator"],
    adapter: denoAdapter,
    mode: "production",
    projectDir,
    projectId: "project-a",
    isLocalProject: true,
  };
  return new RenderPipeline(config);
}

interface DataResolution {
  pageProps: Record<string, unknown>;
  layoutProps: Map<string, Record<string, unknown>>;
  redirect?: { destination: string };
}

interface Project {
  files: Record<string, string>;
  page?: string;
  layouts?: string[];
  env?: Record<string, string>;
}

interface Resolved {
  /** What the worker answered for each module it was asked about. */
  asked: string[];
  resolution: DataResolution;
}

/** Resolve a page's data, with pages rendered only in the worker or on the host. */
async function resolve(project: Project, rendersOnlyInWorker: boolean): Promise<Resolved> {
  Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
  Deno.env.set(rendersOnlyInWorker ? "WORKER_ISOLATION_SSR" : "WORKER_ISOLATION_DATA", "1");
  Deno.env.delete(rendersOnlyInWorker ? "WORKER_ISOLATION_DATA" : "WORKER_ISOLATION_SSR");
  await __resetPoolForTests();
  const pool = getWorkerPool();
  const execute = pool.execute.bind(pool);
  const asked: string[] = [];
  pool.execute = async (...args) => {
    const response = await execute(...args);
    if (args[2].type === "fetch-data") {
      asked.push(response.type === "data-result" ? response.fetcher ?? "unnamed" : response.type);
    }
    return response;
  };
  let resolution: DataResolution | undefined;
  await withTempDir(async (dir) => {
    const projectDir = await Deno.realPath(dir);
    for (const [path, source] of Object.entries(project.files)) {
      await Deno.mkdir(dirname(join(projectDir, path)), { recursive: true });
      await Deno.writeTextFile(join(projectDir, path), source);
    }
    const url = new URL("http://localhost/");
    const layouts = (project.layouts ?? []).map((path) => ({
      kind: "tsx",
      componentPath: join(projectDir, path),
    }));
    resolution = await runWithProjectEnv(
      project.env ?? {},
      () =>
        runWithExactSourceIntegrationPolicy(
          { schemaVersion: 1, mode: "unrestricted" },
          () =>
            // deno-lint-ignore no-explicit-any
            (createPipeline(projectDir) as any).resolveDataFetching(
              "",
              join(projectDir, project.page ?? "pages/index.tsx"),
              layouts,
              { url, request: new Request(url), dependencyPinningCacheKey: "off" },
            ) as Promise<DataResolution>,
        ),
    );
  });
  return { asked, resolution: resolution! };
}

const PAGE = "export default function Page() { return <main>page</main>; }\n";
const LAYOUT = "export default function Layout({ children }) { return children; }\n";
const DATA = `export const getServerData = () => ({ props: { from: "data" } });\n`;
const CONDITIONAL = `export const getServerData = process.env.SHOW_DATA === "1"
  ? () => ({ props: { from: "data" } })
  : undefined;
`;

/** Each project, and what a worker answers about its modules, layouts after the page. */
const PROJECTS: Record<string, Project & { asked: string[]; answers?: string[] }> = {
  "a page and a layout without one": {
    files: { "pages/index.tsx": PAGE, "pages/layout.tsx": LAYOUT },
    layouts: ["pages/layout.tsx"],
    asked: [],
    answers: ["none", "none"],
  },
  "a data function": { files: { "pages/index.tsx": DATA + PAGE }, asked: ["server"] },
  "a data function under a condition that holds": {
    files: { "pages/index.tsx": CONDITIONAL + PAGE },
    env: { SHOW_DATA: "1" },
    asked: ["server"],
  },
  "a data function under a condition that does not hold": {
    files: { "pages/index.tsx": CONDITIONAL + PAGE },
    env: { SHOW_DATA: "0" },
    asked: ["none"],
  },
  "a star export": {
    files: { "pages/index.tsx": `export * from "../x.ts";\n` + PAGE, "x.ts": DATA },
    asked: ["server"],
  },
  "a star export without one": {
    files: {
      "pages/index.tsx": `export * from "../x.ts";\n` + PAGE,
      "x.ts": "export const title = 1;\n",
    },
    asked: ["none"],
  },
  "a re-export under another name": {
    files: {
      "pages/index.tsx": `export { load as getServerData } from "../x.ts";\n` + PAGE,
      "x.ts": `export const load = () => ({ props: { from: "data" } });\n`,
    },
    asked: ["server"],
  },
  "a renamed import": {
    files: {
      "pages/index.tsx": `import { load as read } from "../x.ts";\n` +
        "export { read as getStaticData };\n" + PAGE,
      "x.ts": `export const load = () => ({ props: { from: "data" } });\n`,
    },
    asked: ["static"],
  },
  "a layout with one above a page without one": {
    files: { "pages/index.tsx": PAGE, "pages/layout.tsx": DATA + LAYOUT },
    layouts: ["pages/layout.tsx"],
    asked: ["server"],
    answers: ["none", "server"],
  },
  "an MDX page below a layout with one": {
    files: { "pages/index.mdx": "# Title\n", "pages/layout.tsx": DATA + LAYOUT },
    page: "pages/index.mdx",
    layouts: ["pages/layout.tsx"],
    asked: ["server"],
  },
  "a page that only names an export object": {
    files: { "pages/index.tsx": PAGE.replace("page<", "module<") },
    asked: ["none"],
  },
};

describe("pages without a data function, rendered only in the project worker", () => {
  afterEach(async () => {
    for (const flag of ISOLATION_FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
  });

  for (const [name, { asked, answers = asked, ...project }] of Object.entries(PROJECTS)) {
    it(`resolves ${name} as a worker that is asked about every module`, async () => {
      const own = await resolve(project, true);
      const every = await resolve(project, false);
      assertEquals(own.asked, asked);
      assertEquals(every.asked, answers);
      assertEquals(own.resolution.pageProps, every.resolution.pageProps);
      assertEquals(
        [...own.resolution.layoutProps.values()],
        [...every.resolution.layoutProps.values()],
      );
    });
  }

  it("follows a data function that redirects", async () => {
    const files = {
      "pages/index.tsx":
        `export const getServerData = () => ({ redirect: { destination: "/login" } });\n` + PAGE,
    };
    for (const rendersOnlyInWorker of [true, false]) {
      await assertRejects(
        () => resolve({ files }, rendersOnlyInWorker),
        Error,
        "Redirect to /login",
      );
    }
  });

  it("reports a page that does not build", async () => {
    await assertRejects(
      () => resolve({ files: { "pages/index.tsx": "export default function Page( {\n" } }, true),
      Error,
      "Failed to prepare isolated data module",
    );
  });
});
