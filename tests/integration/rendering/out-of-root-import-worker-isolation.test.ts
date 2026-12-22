import "#veryfront/schemas/_test-setup.ts";
/**
 * A page whose relative import has one "../" too many, with page data
 * isolation off and on.
 *
 * `app/page.tsx` imports "../../components/label.ts". The file is at
 * `components/label.ts`, so the import names a path one level above the
 * project. The page fails either way: with isolation off the render path
 * cannot find the module, and with data isolation on the data build refuses
 * the import and says why.
 *
 * The hosted server has no project files on disk. Its router names a page
 * "app/page.tsx", relative to the project, and its adapter serves the source
 * by project-relative path, so the adapter here passes every path through the
 * hosted adapter's own path normalizer.
 *
 * @module tests/integration/rendering/out-of-root-import-worker-isolation
 */

import { assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { cwd } from "#veryfront/compat/process.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { PathNormalizer } from "#veryfront/platform/adapters/fs/veryfront/path-normalizer.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  RenderPipeline,
  type RenderPipelineConfig,
} from "#veryfront/rendering/orchestrator/pipeline.ts";

/** The hosted server runs with the project directory as its working directory. */
const PROJECT_DIR = cwd();
const ISOLATION_FLAGS = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_DATA"] as const;

const FILES: Record<string, string> = {
  "app/page.tsx": `import { LABEL } from "../../components/label.ts";

export function getServerData() {
  return { props: { label: LABEL } };
}

export default function Page({ label }: { label: string }) {
  return <p>{label}</p>;
}
`,
  "components/label.ts": `export const LABEL = "from components/label.ts";\n`,
};

/**
 * An adapter that holds the project by project-relative path and resolves
 * every path it is given as the hosted adapter does.
 */
function hostedAdapter(): RuntimeAdapter {
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(FILES)) adapter.fs.files.set(path, source);

  const normalizer = new PathNormalizer(PROJECT_DIR);
  const fs = new Proxy(adapter.fs, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (typeof args[0] !== "string") return value.apply(target, args);
        let path: string;
        try {
          path = normalizer.normalize(args[0]);
        } catch (error) {
          // The hosted adapter reports a path it refuses as a missing file.
          if (property === "exists") return Promise.resolve(false);
          throw error;
        }
        return value.apply(target, [path, ...args.slice(1)]);
      };
    },
  });
  return { ...adapter, fs } as RuntimeAdapter;
}

function resolvePageData(projectId: string): Promise<{ pageProps: Record<string, unknown> }> {
  const config: RenderPipelineConfig = {
    pageResolver: {} as RenderPipelineConfig["pageResolver"],
    cacheCoordinator: {} as RenderPipelineConfig["cacheCoordinator"],
    pageRenderer: {} as RenderPipelineConfig["pageRenderer"],
    layoutOrchestrator: {} as RenderPipelineConfig["layoutOrchestrator"],
    ssrOrchestrator: {} as RenderPipelineConfig["ssrOrchestrator"],
    adapter: hostedAdapter(),
    mode: "production",
    projectDir: PROJECT_DIR,
    projectId,
    isLocalProject: false,
  };
  const pipeline = new RenderPipeline(config);
  const url = new URL("http://localhost/");
  return runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () =>
      // deno-lint-ignore no-explicit-any
      (pipeline as any).resolveDataFetching(
        "",
        "app/page.tsx",
        [],
        { url, request: new Request(url), releaseId: "rel_out_of_root" },
      ),
  );
}

describe("a page whose relative import names a path above the project", () => {
  afterEach(async () => {
    for (const name of ISOLATION_FLAGS) Deno.env.delete(name);
    await __resetPoolForTests();
  });

  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  it("isolation off: the render path cannot find the module", async () => {
    await __resetPoolForTests();
    await assertRejects(
      () => resolvePageData("out-of-root-off"),
      Error,
      "Critical page module(s) failed to load",
    );
  });

  it("data isolation on: the data build refuses the import", async () => {
    for (const flag of ISOLATION_FLAGS) Deno.env.set(flag, "1");
    await __resetPoolForTests();
    await assertRejects(
      () => resolvePageData("out-of-root-on"),
      Error,
      "Relative import escapes project",
    );
  });
});
