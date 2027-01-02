import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { readTextFile, remove, withTempDir } from "#veryfront/testing/deno-compat.ts";
import {
  getProjectReact,
  getReactDOMServer,
  resetReactCache,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";
import {
  installOfflineReactTransportForTests,
  prepareOfflineReactModulesForTests,
} from "#veryfront/testing/offline-react-transport.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { LayoutApplicator } from "#veryfront/rendering/layouts/layout-applicator.ts";
import { createLayoutComponentCache } from "#veryfront/rendering/layouts/utils/component-loader.ts";
import { transformToESM } from "#veryfront/transforms/esm/index.ts";
import { extractFrameworkBundlePaths } from "#veryfront/transforms/shared/framework-bundle-paths.ts";
import { runWithCacheDir } from "#veryfront/utils/cache-dir.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import type { VeryfrontConfig } from "#veryfront/config";

await prepareOfflineReactModulesForTests();

describe("legacy framework providers", () => {
  afterAll(async () => {
    resetReactCache();
    await stopEsbuild();
  });

  it("restores a deleted server render context before rendering", async () => {
    const restoreTransport = installOfflineReactTransportForTests();
    try {
      await withTempDir((projectDir) =>
        runWithCacheDir(projectDir, async () => {
          const adapter = createMockAdapter();
          const projectId = crypto.randomUUID();
          const reactVersion = REACT_DEFAULT_VERSION;
          // Warm the framework graph without importing it into the runtime module registry.
          const warmup = await transformToESM(
            'export { PageContextProvider } from "veryfront/context";',
            projectDir + "/warmup.ts",
            projectDir,
            adapter,
            { projectId, dev: false, ssr: true, reactVersion },
          );
          const [core] = extractFrameworkBundlePaths(warmup);
          assert(core, "Expected a cached React runtime entry");
          const dependencies = extractFrameworkBundlePaths(await readTextFile(core));
          const files = await Promise.all(
            dependencies.map(async (path) => ({ path, code: await readTextFile(path) })),
          );
          const context = files.find((file) =>
            file.code.includes("veryfront.react.server-render-context-registry")
          );
          assert(context);
          await remove(context.path);

          const applicator = new LayoutApplicator({
            projectDir,
            projectId,
            projectSlug: "legacy-providers",
            contentSourceId: "preview-main",
            adapter,
            config: {} as VeryfrontConfig,
            layoutCache: createLayoutComponentCache(),
            mergedComponents: {},
            mode: "production",
            environment: "preview",
            reactVersion,
          });
          const { PageContextProvider, RouterProvider } = await applicator.loadFrameworkProviders();
          const { createElement } = await getProjectReact(reactVersion);
          const { renderToString } = await getReactDOMServer(reactVersion);
          const tree = createElement(
            RouterProvider,
            null,
            createElement(PageContextProvider, null, "ready"),
          );
          assertEquals(renderToString(tree), "ready");
          assertEquals(await readTextFile(context.path), context.code);
        })
      );
    } finally {
      restoreTransport();
    }
  });
});
