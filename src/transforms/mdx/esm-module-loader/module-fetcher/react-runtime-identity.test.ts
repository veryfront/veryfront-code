import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { createModuleFetcherContext } from "./index.ts";
import { getModuleFetcherRuntimeScope } from "./react-runtime-identity.ts";
import { getTransformCacheKey, getVersionedPathCacheKey } from "./cache-keys.ts";

describe("MDX local manifest cache identity", () => {
  it("distinguishes manifest creation and removal without parsing unrelated declarations", async () => {
    const adapter = createMockAdapter();
    const scope = () =>
      getModuleFetcherRuntimeScope(
        createModuleFetcherContext("/cache", adapter, "/project", "project", {
          isLocalProject: true,
        }),
      );
    const missing = await scope();
    adapter.fs.files.set("/project/package.json", "null");
    assertEquals(await scope() === missing, false);
    adapter.fs.files.delete("/project/package.json");
    assertEquals(await scope(), missing);
  });

  it("keeps pinned and hosted graphs independent of live local manifests", async () => {
    const adapter = createMockAdapter();
    for (
      const options of [
        { isLocalProject: true, dependencyPinningCacheKey: "on:snapshot" },
        { isLocalProject: false, dependencyPinningCacheKey: "off" },
      ]
    ) {
      const scope = () =>
        getModuleFetcherRuntimeScope(
          createModuleFetcherContext("/cache", adapter, "/project", "project", options),
        );
      adapter.fs.files.set("/project/package.json", '{"dependencies":{"fs":"1.0.0"}}');
      const first = await scope();
      adapter.fs.files.set("/project/package.json", '{"dependencies":{"fs":"2.0.0"}}');
      assertEquals(await scope(), first);
    }
  });

  it("changes unpinned cache keys after a manifest edit while retaining one graph's identity", async () => {
    const adapter = createMockAdapter();
    const context = () =>
      createModuleFetcherContext("/cache", adapter, "/project", "project", {
        isLocalProject: true,
        dependencyPinningCacheKey: "off",
      });
    adapter.fs.files.set("/project/package.json", '{"dependencies":{"fs":"1.0.0"}}');
    const first = context();
    const firstScope = await getModuleFetcherRuntimeScope(first);
    adapter.fs.files.set("/project/package.json", '{"dependencies":{"fs":"2.0.0"}}');
    const secondScope = await getModuleFetcherRuntimeScope(context());
    assertEquals(await getModuleFetcherRuntimeScope(first), firstScope);
    assertEquals(firstScope === secondScope, false);
    const pathKey = (scope: string | undefined) =>
      getVersionedPathCacheKey(
        "_vf_modules/lib/data.ts.js",
        "19.2.4",
        "off",
        undefined,
        undefined,
        true,
        scope,
      );
    const transformKey = (scope: string | undefined) =>
      getTransformCacheKey(
        "project",
        "preview-main",
        "19.2.4",
        "_vf_modules/lib/data.ts.js",
        "same-source",
        "off",
        undefined,
        undefined,
        true,
        scope,
      );
    assertEquals(pathKey(firstScope) === pathKey(secondScope), false);
    assertEquals(transformKey(firstScope) === transformKey(secondScope), false);
  });
});
