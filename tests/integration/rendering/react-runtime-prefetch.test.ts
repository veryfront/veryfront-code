import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, remove, waitFor } from "#veryfront/testing/deno-compat.ts";
import {
  getProjectReact,
  getReactDOMServer,
  prefetchReactServerRuntime,
  resetReactCache,
} from "#veryfront/react/compat/ssr-adapter/server-loader.ts";
import { __setHttpModuleCacheDirResolverForTests } from "#veryfront/transforms/esm/http-cache.ts";
import { getHttpBundleCacheDir } from "#veryfront/utils/cache-dir.ts";
import {
  installOfflineReactTransportForTests,
  prepareOfflineReactModulesForTests,
} from "#veryfront/testing/offline-react-transport.ts";

await prepareOfflineReactModulesForTests();

describe("React server runtime prefetch", () => {
  afterEach(() => {
    resetReactCache();
  });

  it("downloads React and react-dom/server once for the loaders to reuse", async () => {
    const version = "19.1.1";
    const cacheDir = await makeTempDir({ prefix: "vf-react-prefetch-" });
    const requested: string[] = [];
    const restoreTransport = installOfflineReactTransportForTests({
      onRequest: (url) => requested.push(url.href),
    });
    const restoreCacheDir = __setHttpModuleCacheDirResolverForTests((_url, requestedDir) =>
      requestedDir === getHttpBundleCacheDir() ? cacheDir : undefined
    );
    try {
      prefetchReactServerRuntime(version);
      const entries = [
        `https://esm.sh/react@${version}`,
        `https://esm.sh/react-dom@${version}/server`,
      ];
      const paths = () => requested.map((href) => href.split("?")[0]);
      await waitFor(() => entries.every((entry) => paths().includes(entry)));

      const server = await getReactDOMServer(version);
      const react = await getProjectReact(version);

      assertEquals(server.version, version);
      assertEquals(react.version, version);
      assertEquals(requested.length, new Set(requested).size);
    } finally {
      restoreCacheDir();
      restoreTransport();
      await remove(cacheDir, { recursive: true });
    }
  });
});
