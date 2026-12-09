import "#veryfront/schemas/_test-setup.ts";
/**
 * Every `veryfront init` template's pages through the hosted isolation paths.
 *
 * A hosted project runs page and layout data in its project worker
 * (`WORKER_ISOLATION_DATA`, implied by `WORKER_ISOLATION_SSR`). The worker
 * never renders, so the data module is built from what the page's data
 * functions use, not from the component graph: a chat page's `veryfront/chat`
 * and its renderer's `react-markdown@9.0.3` are UI the worker does not need
 * (veryfront-issue-inbox#5346).
 *
 * Each template is served as `veryfront init` writes it, through an adapter
 * and without `node_modules`, as a hosted project is. The router names modules
 * relative to the project, as the hosted router does. Each component page runs
 * as written and again with a `getServerData` export added, so the data module
 * is built and its data function really runs in the worker.
 *
 * @module tests/integration/rendering/template-pages-worker-isolation
 */

import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { basename, dirname, fromFileUrl, join } from "#veryfront/compat/path";
import { cwd } from "#veryfront/compat/process.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  RenderPipeline,
  type RenderPipelineConfig,
} from "#veryfront/rendering/orchestrator/pipeline.ts";
import { TEMPLATES } from "../../../cli/commands/init/catalog.ts";

const TEMPLATE_FILES = fromFileUrl(new URL("../../../templates/files/", import.meta.url));
const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;
const PAGE_FILE = /^page\.(?:tsx|ts|jsx|js|mdx|md)$/;
const COMPONENT_PAGE = /\.(?:tsx|ts|jsx|js)$/;
const LAYOUT_FILE = "layout.tsx";

/**
 * The isolation paths a hosted project's page data runs through. SSR
 * isolation resolves a page's data in the worker this same way before it
 * renders the page there.
 */
const ISOLATION_PATHS = {
  data: ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_DATA"],
  ssr: ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_SSR"],
} as const satisfies Record<string, ReadonlyArray<(typeof ISOLATION_FLAGS)[number]>>;

interface TemplatePage {
  /** Project-relative, as the hosted router names it. */
  pagePath: string;
  slug: string;
  /** Project-relative, outermost first. */
  layoutPaths: string[];
}

interface DataResolution {
  pageProps: Record<string, unknown>;
  layoutProps: Map<string, Record<string, unknown>>;
}

/** A template's files, keyed by project-relative path. */
async function readTemplate(dir: string, prefix = ""): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for await (const entry of Deno.readDir(dir)) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory) {
      for (const [path, source] of await readTemplate(join(dir, entry.name), relativePath)) {
        files.set(path, source);
      }
    } else if (entry.isFile) {
      files.set(relativePath, await Deno.readTextFile(join(dir, entry.name)));
    }
  }
  return files;
}

/** The app router layouts that wrap a page, outermost first. */
function layoutsFor(files: ReadonlyMap<string, string>, pagePath: string): string[] {
  const layouts: string[] = [];
  for (let dir = dirname(pagePath);; dir = dirname(dir)) {
    const layout = `${dir}/${LAYOUT_FILE}`;
    if (files.has(layout)) layouts.unshift(layout);
    if (dir === "app") return layouts;
  }
}

/** A URL that matches the page's route; a dynamic segment gets a sample value. */
function slugFor(pagePath: string): string {
  return dirname(pagePath)
    .split("/")
    .slice(1)
    .map((segment) =>
      segment.startsWith("[...") ? "a/b" : segment.startsWith("[") ? "example" : segment
    )
    .join("/");
}

/**
 * A hosted project as `veryfront init` writes it. The hosted server has no
 * project files on disk: it runs with the project directory as its working
 * directory and its adapter serves the source, so the router names a page
 * "app/page.tsx", relative to it.
 */
async function scaffold(
  templateId: string,
  edit: (files: Map<string, string>, pages: TemplatePage[]) => void = () => {},
): Promise<{ projectDir: string; adapter: RuntimeAdapter; pages: TemplatePage[] }> {
  const files = await readTemplate(join(TEMPLATE_FILES, templateId));
  const pages: TemplatePage[] = [...files.keys()]
    .filter((path) => path.startsWith("app/") && PAGE_FILE.test(basename(path)))
    .sort()
    .map((pagePath) => ({
      pagePath,
      slug: slugFor(pagePath),
      layoutPaths: layoutsFor(files, pagePath),
    }));
  edit(files, pages);

  const projectDir = cwd();
  const adapter = createMockAdapter();
  for (const [path, source] of files) adapter.fs.files.set(join(projectDir, path), source);
  return { projectDir, adapter, pages };
}

function createPipeline(
  projectDir: string,
  adapter: RuntimeAdapter,
  projectId: string,
): RenderPipeline {
  const config: RenderPipelineConfig = {
    pageResolver: {} as RenderPipelineConfig["pageResolver"],
    cacheCoordinator: {} as RenderPipelineConfig["cacheCoordinator"],
    pageRenderer: {} as RenderPipelineConfig["pageRenderer"],
    layoutOrchestrator: {} as RenderPipelineConfig["layoutOrchestrator"],
    ssrOrchestrator: {} as RenderPipelineConfig["ssrOrchestrator"],
    adapter,
    mode: "production",
    projectDir,
    projectId,
    isLocalProject: false,
  };
  return new RenderPipeline(config);
}

function resolveData(pipeline: RenderPipeline, page: TemplatePage): Promise<DataResolution> {
  const url = new URL(`http://localhost/${page.slug}`);
  return runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () =>
      // deno-lint-ignore no-explicit-any
      (pipeline as any).resolveDataFetching(
        page.slug,
        page.pagePath,
        page.layoutPaths.map((componentPath) => ({ kind: "tsx", componentPath })),
        { url, request: new Request(url), releaseId: "rel_template" },
      ) as Promise<DataResolution>,
  );
}

/** A data function added to a real template page, as a project would add one. */
function serverDataExport(pagePath: string): string {
  return `
export function getServerData() {
  let realm = "worker";
  try {
    // A project worker may read only the project and framework sources.
    Deno.statSync("/");
    realm = "host";
  } catch {
    // The worker.
  }
  return { props: { page: ${JSON.stringify(pagePath)}, realm } };
}
`;
}

// The bundler service and the build limiter outlive a single build by design.
describe("template pages under hosted worker isolation", {
  sanitizeResources: false,
  sanitizeOps: false,
}, () => {
  afterEach(async () => {
    for (const name of ISOLATION_FLAGS) Deno.env.delete(name);
    await __resetPoolForTests();
  });

  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  for (const [isolation, flags] of Object.entries(ISOLATION_PATHS)) {
    for (const template of TEMPLATES) {
      it(`${isolation} isolation: resolves every ${template.id} page's data in the project worker`, async () => {
        for (const flag of flags) Deno.env.set(flag, "1");
        await __resetPoolForTests();
        const { projectDir, adapter, pages } = await scaffold(template.id);
        const pipeline = createPipeline(projectDir, adapter, `${template.id}-${isolation}`);

        for (const page of pages) {
          const resolution = await resolveData(pipeline, page);
          // No template module exports a data function: each one built and ran
          // in the worker, which reported none.
          assertEquals(resolution.pageProps, {}, page.pagePath);
          assertEquals([...resolution.layoutProps.keys()], [], page.pagePath);
        }
      });

      it(`${isolation} isolation: runs a getServerData added to each ${template.id} page in the project worker`, async () => {
        for (const flag of flags) Deno.env.set(flag, "1");
        await __resetPoolForTests();
        const { projectDir, adapter, pages } = await scaffold(template.id, (files, pages) => {
          for (const { pagePath } of pages) {
            if (COMPONENT_PAGE.test(pagePath)) {
              files.set(pagePath, files.get(pagePath) + serverDataExport(pagePath));
            }
          }
        });
        const componentPages = pages.filter((page) => COMPONENT_PAGE.test(page.pagePath));
        const pipeline = createPipeline(projectDir, adapter, `${template.id}-${isolation}-data`);

        for (const page of componentPages) {
          const resolution = await resolveData(pipeline, page);
          assertEquals(
            resolution.pageProps,
            { page: page.pagePath, realm: "worker" },
            page.pagePath,
          );
        }
      });
    }
  }
});
