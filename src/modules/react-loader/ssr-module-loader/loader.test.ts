import "#veryfront/schemas/_test-setup.ts";
import "../../../transforms/plugins/__tests__/code-parser-setup.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { stub } from "#std/testing/mock";
import { FakeTime } from "#std/testing/time";
import { join } from "#veryfront/compat/path";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { clearSSRModuleCache, clearSSRModuleCacheForProject, SSRModuleLoader } from "./index.ts";
import { __ssrModuleLoaderInternals } from "./loader.ts";
import {
  acquireTransformSlot,
  failedComponents,
  getTransformSemaphore,
  globalInProgress,
  globalModuleCache,
  releaseTransformSlot,
} from "./cache/memory.ts";
import {
  getTransformAcquireTimeoutMs,
  TRANSFORM_ACQUIRE_TIMEOUT_DEV_MS,
  TRANSFORM_ACQUIRE_TIMEOUT_MS,
  TRANSFORM_IN_PROGRESS_STALE_EVICTION_MS,
  TRANSFORM_IN_PROGRESS_WAIT_TIMEOUT_MS,
} from "./constants.ts";
import { verifiedHttpBundlePaths } from "./http-bundle-helpers.ts";
import {
  buildSSRModuleCacheKey as buildUnscopedSSRModuleCacheKey,
  isKeyForProject,
} from "../../../cache/keys.ts";
import { RUNTIME_VERSION } from "#veryfront/utils/version.ts";
import { computeConfigHashSync } from "../../../cache/config-hash.ts";
import { hashCodeHex } from "#veryfront/utils/hash-utils.ts";
import {
  deleteEnv,
  getEnv,
  makeTempDir,
  mkdir,
  remove,
  setEnv,
  writeTextFile,
} from "#veryfront/testing/deno-compat.ts";
import { injectNodePositions } from "#veryfront/transforms/plugins/babel-node-positions.ts";
import { MockCacheBackend } from "#veryfront/cache/testing/index.ts";
import { __injectCachesForTests } from "#veryfront/transforms/esm/transform-cache.ts";
import { tokenizeAllVeryFrontPaths } from "#veryfront/cache";
import {
  buildMdxEsmModuleRecoveryCacheKey,
  buildMdxEsmPathCacheKey,
} from "#veryfront/transforms/mdx/esm-module-loader/cache-format.ts";
import { getSSRReactRuntimeCacheScope } from "#veryfront/transforms/esm/http-cache-helpers.ts";
import {
  getMdxModuleCacheVariant,
} from "#veryfront/transforms/mdx/esm-module-loader/module-fetcher/cache-keys.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { FileSystem } from "#veryfront/platform/compat/fs.ts";
import type { ModuleCacheEntry } from "./types.ts";
import {
  clearModulePathCache,
  getMdxEsmSsrCacheDir,
  getModulePathCache,
  verifiedModuleDeps,
  waitForDiskCleanup,
} from "#veryfront/transforms/mdx/esm-module-loader/cache/index.ts";

const CANONICAL_PIN_KEY = "on:z7bg3qnfgtcb";

/** Hash source as the loader sees it (after node position injection for .tsx in dev/preview) */
function hashAsLoader(source: string, filePath: string, projectDir: string): string {
  const rel = filePath.startsWith(projectDir)
    ? filePath.slice(projectDir.length).replace(/^\/+/, "")
    : filePath;
  return hashCodeHex(injectNodePositions(source, { filePath: rel }));
}

function createProxyProjectAdapter(files: Record<string, string>): RuntimeAdapter {
  const normalize = (path: string) => path.replace(/^\/app\/+/, "");

  return {
    id: "deno",
    name: "proxy-project-test",
    capabilities: denoAdapter.capabilities,
    fs: {
      symlinkSemantics: "none",
      async readFile(path: string): Promise<string> {
        const normalized = normalize(path);
        const content = files[normalized];
        if (content == null) throw new Error(`File not found: ${path}`);
        return content;
      },
      async writeFile(): Promise<void> {
        throw new Error("writeFile is not supported in this test adapter");
      },
      async exists(path: string): Promise<boolean> {
        return files[normalize(path)] != null;
      },
      async *readDir(): AsyncIterableIterator<never> {},
      async stat(path: string) {
        const content = files[normalize(path)];
        if (content == null) throw new Error(`File not found: ${path}`);
        return {
          size: content.length,
          mtime: new Date(0),
          isDirectory: false,
          isFile: true,
          isSymlink: false,
        };
      },
      async mkdir(): Promise<void> {},
      async remove(): Promise<void> {},
      async makeTempDir(prefix: string): Promise<string> {
        return await makeTempDir({ prefix });
      },
      watch: denoAdapter.fs.watch.bind(denoAdapter.fs),
      async resolveFile(): Promise<string | null> {
        return null;
      },
    },
    env: denoAdapter.env,
    server: denoAdapter.server,
    serve: denoAdapter.serve.bind(denoAdapter),
  };
}

/**
 * Downstream proof for the SSR dev-mode gate (issue 555). Every branch these
 * cases cover used to take the dev path on the hosted runtime because the
 * render mode was discarded before it reached SSRModuleLoader.
 */
const PRODUCTION_GATE_CONTENT_SOURCE_ID = "local-main";
const PRODUCTION_GATE_JSX_SOURCE =
  'export default function Widget() { return <div id="w">hi</div>; }';

function productionGateCacheKey(
  projectId: string,
  filePath: string,
  contentHash: string,
  dev: boolean,
  mode?: "preview",
): string {
  // Mirrors SSRCacheManager.getConfigHash, which suffixes ":preview" so a
  // preview compile never shares a cache entry with production.
  const configHash = `${computeConfigHashSync({ dev })}${mode === "preview" ? ":preview" : ""}`;
  return buildSSRModuleCacheKey(
    RUNTIME_VERSION,
    projectId,
    `${PRODUCTION_GATE_CONTENT_SOURCE_ID}:default:${configHash}:${filePath}:${contentHash}`,
  );
}

function productionGateRelativePath(filePath: string, projectDir: string): string {
  return filePath.startsWith(projectDir)
    ? filePath.slice(projectDir.length).replace(/^\/+/, "")
    : filePath;
}

/** A regressed cycle waits out the 45 s in-progress transform deadline. */
function assertCycleReportedPromptly(started: number): void {
  const elapsed = performance.now() - started;
  assert(
    elapsed < TRANSFORM_IN_PROGRESS_WAIT_TIMEOUT_MS / 3,
    `cycle took ${Math.round(elapsed)} ms to report`,
  );
}

const TEST_REACT_RUNTIME_SCOPE = await getSSRReactRuntimeCacheScope();
function buildSSRModuleCacheKey(
  ...args: Parameters<typeof buildUnscopedSSRModuleCacheKey>
): string {
  return buildUnscopedSSRModuleCacheKey(
    args[0],
    args[1],
    `${args[2]}:react-runtime:${TEST_REACT_RUNTIME_SCOPE}`,
  );
}

describe("SSRModuleLoader", { sanitizeResources: false, sanitizeOps: false }, () => {
  it("reads one peer scope for concurrent modules in a graph and refreshes the next graph", async () => {
    const { createDependencyHashCache } = await import("#veryfront/cache/dependency-graph.ts");
    let reads = 0;
    const readScope = () => Promise.resolve(`scope-${++reads}`);
    const graph = createDependencyHashCache();
    const scopes = await Promise.all(
      Array.from(
        { length: 20 },
        () => __ssrModuleLoaderInternals.getGraphReactRuntimeScope(graph, readScope),
      ),
    );
    assertEquals(new Set(scopes), new Set(["scope-1"]));
    assertEquals(reads, 1);
    assertEquals(
      await __ssrModuleLoaderInternals.getGraphReactRuntimeScope(
        createDependencyHashCache(),
        readScope,
      ),
      "scope-2",
    );
  });

  it("runs one distributed lookup per module for a graph", async () => {
    const { createDependencyHashCache } = await import("#veryfront/cache/dependency-graph.ts");
    const graph = createDependencyHashCache();
    let lookups = 0;
    const entry: ModuleCacheEntry = { tempPath: "/tmp/shared.js", contentHash: "shared" };
    const lookup = () => {
      lookups++;
      return Promise.resolve(entry);
    };

    const entries = await Promise.all(
      Array.from(
        { length: 20 },
        () => __ssrModuleLoaderInternals.lookupDistributedOnce(graph, "module-key", lookup),
      ),
    );
    assertEquals(new Set(entries), new Set([entry]));
    assertEquals(lookups, 1);
    // A second load reads the shared cache again, because it may have changed.
    await __ssrModuleLoaderInternals.lookupDistributedOnce(
      createDependencyHashCache(),
      "module-key",
      lookup,
    );
    assertEquals(lookups, 2);
  });

  it("gives an importer its own distributed lookup after a shared one was aborted", async () => {
    const { createDependencyHashCache } = await import("#veryfront/cache/dependency-graph.ts");
    const graph = createDependencyHashCache();
    const aborted = new DOMException("render cancelled", "AbortError");
    const entry: ModuleCacheEntry = { tempPath: "/tmp/retried.js", contentHash: "retried" };
    let lookups = 0;
    // The first importer's lookup is aborted under its own signal; later ones succeed.
    const lookup = () => ++lookups === 1 ? Promise.reject(aborted) : Promise.resolve(entry);
    const live = new AbortController();

    const leader = __ssrModuleLoaderInternals.lookupDistributedOnce(graph, "module-key", lookup);
    const follower = __ssrModuleLoaderInternals.lookupDistributedOnce(
      graph,
      "module-key",
      lookup,
      live.signal,
    );
    // The importer that started the aborted lookup still sees its own failure.
    assertStrictEquals(await leader.then(() => null, (error: unknown) => error), aborted);
    // The one that joined it does not: its own signal is live, so it runs its own lookup.
    assertStrictEquals(await follower, entry);
    assertEquals(lookups, 2);

    // The rejection is not kept for the rest of the load either.
    assertStrictEquals(
      await __ssrModuleLoaderInternals.lookupDistributedOnce(graph, "module-key", lookup),
      entry,
    );
    assertEquals(lookups, 2);
  });

  it("retries the depth limit of another importer's chain, not its cycle", async () => {
    const { createDependencyHashCache } = await import("#veryfront/cache/dependency-graph.ts");
    const { importChainTooLongError } = await import("./ssr-dependency-validator.ts");
    const entry: ModuleCacheEntry = { tempPath: "/tmp/deep.js", contentHash: "deep" };

    // The depth limit belongs to the chain that hit it, so a shorter chain retries.
    const tooLong = importChainTooLongError("/app/deep.ts", 60, ["/app/deep.ts"], "/app");
    const depthGraph = createDependencyHashCache();
    let depthLookups = 0;
    const depthLookup = () =>
      ++depthLookups === 1 ? Promise.reject(tooLong) : Promise.resolve(entry);
    const depthLeader = __ssrModuleLoaderInternals.lookupDistributedOnce(
      depthGraph,
      "module-key",
      depthLookup,
    );
    const depthJoiner = __ssrModuleLoaderInternals.lookupDistributedOnce(
      depthGraph,
      "module-key",
      depthLookup,
    );
    assertStrictEquals(await depthLeader.then(() => null, (error: unknown) => error), tooLong);
    assertStrictEquals(await depthJoiner, entry);
    assertEquals(depthLookups, 2);

    // A build failure of the module itself holds for every importer of it.
    const buildFailure = new Error("Circular import is not supported in SSR: a -> b -> a");
    const cycleGraph = createDependencyHashCache();
    let cycleLookups = 0;
    const cycleLookup = () => {
      cycleLookups++;
      return Promise.reject(buildFailure);
    };
    const joiners = Array.from(
      { length: 5 },
      () =>
        __ssrModuleLoaderInternals.lookupDistributedOnce(cycleGraph, "module-key", cycleLookup)
          .then(() => null, (error: unknown) => error),
    );
    assertEquals(await Promise.all(joiners), Array.from({ length: 5 }, () => buildFailure));
    assertEquals(cycleLookups, 1);
  });

  it("keeps a failed shared lookup for an importer whose own signal aborted", async () => {
    const { createDependencyHashCache } = await import("#veryfront/cache/dependency-graph.ts");
    const graph = createDependencyHashCache();
    const aborted = new DOMException("render cancelled", "AbortError");
    let lookups = 0;
    const lookup = () => {
      lookups++;
      return Promise.reject(aborted);
    };
    // The whole request is gone, so a joiner has nothing left to look up.
    const cancelled = new AbortController();
    cancelled.abort(aborted);

    const leader = __ssrModuleLoaderInternals.lookupDistributedOnce(graph, "module-key", lookup);
    const joiner = __ssrModuleLoaderInternals.lookupDistributedOnce(
      graph,
      "module-key",
      lookup,
      cancelled.signal,
    );
    assertStrictEquals(await leader.then(() => null, (error: unknown) => error), aborted);
    assertStrictEquals(await joiner.then(() => null, (error: unknown) => error), aborted);
    assertEquals(lookups, 1);
  });

  afterAll(async () => {
    await stopEsbuild();
  });

  it("does not count request cancellation as a component failure", async () => {
    clearSSRModuleCache();
    const controller = new AbortController();
    const reason = new DOMException("render cancelled", "AbortError");
    controller.abort(reason);
    const loader = new SSRModuleLoader({
      projectDir: "/project",
      projectId: "cancelled-project",
      contentSourceId: "local-main",
      adapter: denoAdapter,
      dev: true,
      signal: controller.signal,
    });

    await assertRejects(
      () => loader.loadRawModule("/project/Page.tsx", "export default () => null"),
      Error,
      "render cancelled",
    );
    assertEquals(failedComponents.size, 0);
  });

  it("normalizes an aborted host signal without a reason", async () => {
    clearSSRModuleCache();
    const signal = {
      aborted: true,
      reason: undefined,
      throwIfAborted: () => {
        throw undefined;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as AbortSignal;
    const loader = new SSRModuleLoader({
      projectDir: "/project",
      projectId: "cancelled-host-project",
      contentSourceId: "local-main",
      adapter: denoAdapter,
      dev: true,
      signal,
    });

    const error = await assertRejects(
      () => loader.loadRawModule("/project/Page.tsx", "export default () => null"),
      DOMException,
      "The operation was aborted",
    );
    assert(error instanceof DOMException);
    assertEquals(error.name, "AbortError");
    assertEquals(failedComponents.size, 0);
  });

  it("preserves project package.json imports from transformed cache modules", async () => {
    clearSSRModuleCache();
    const projectDir = await makeTempDir({ prefix: "vf-ssr-project-json-" });
    try {
      await mkdir(join(projectDir, "app"), { recursive: true });
      await writeTextFile(
        join(projectDir, "package.json"),
        JSON.stringify({ name: "project-manifest" }),
      );
      const filePath = join(projectDir, "app", "page.tsx");
      const source = 'import manifest from "../package.json" with { type: "json" };\n' +
        "export const packageName = manifest.name;\n" +
        "export default function Page() { return null; }";
      const loader = new SSRModuleLoader({
        projectDir,
        projectId: "project-json-import",
        contentSourceId: "preview-json-import",
        adapter: denoAdapter,
        dev: true,
      });

      const mod = await loader.loadRawModule(filePath, source);

      assertEquals(mod.packageName, "project-manifest");
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("materializes relative and alias JSON imports from proxy project adapters", async () => {
    clearSSRModuleCache();
    const projectDir = "/app";
    const filePath = "/app/app/page.tsx";
    const adapter = createProxyProjectAdapter({
      "app/data.json": JSON.stringify({ source: "relative adapter" }),
      "settings.json": JSON.stringify({ source: "alias adapter" }),
    });
    const source = [
      'import relativeData from "./data.json" with { type: "json" };',
      'import aliasData from "@/settings.json" with { type: "json" };',
      "export const sources = [relativeData.source, aliasData.source];",
      "export default function Page() { return null; }",
    ].join("\n");
    const loader = new SSRModuleLoader({
      projectDir,
      projectId: "project-proxy-adapter-json",
      contentSourceId: "release-json",
      adapter,
      dev: true,
    });

    const mod = await loader.loadRawModule(filePath, source);

    assertEquals(mod.sources, ["relative adapter", "alias adapter"]);
  });

  it("isolates cache by projectId", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "Widget.tsx");

    try {
      await mkdir(componentsDir, { recursive: true });

      const sourceA = "export default function WidgetA() { return null; }";
      const sourceB = "export default function WidgetB() { return null; }";

      await writeTextFile(filePath, sourceA);

      const loaderA = new SSRModuleLoader({
        projectDir,
        projectId: "project-a",
        contentSourceId: "local-main",
        adapter: denoAdapter,
        dev: true,
      });

      const loaderB = new SSRModuleLoader({
        projectDir,
        projectId: "project-b",
        contentSourceId: "local-main",
        adapter: denoAdapter,
        dev: true,
      });

      const componentA = await loaderA.loadModule(filePath, sourceA);
      const componentB = await loaderB.loadModule(filePath, sourceB);

      assertEquals(componentA.name, "WidgetA");
      assertEquals(componentB.name, "WidgetB");
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("uses the writer's origin-aware MDX cache variant for lookup and invalidation", async () => {
    const originA = await __ssrModuleLoaderInternals.getMdxEsmCacheVariant({
      dependencyPinningCacheKey: CANONICAL_PIN_KEY,
      moduleServerOrigin: "https://a.example",
      dev: false,
    });
    const originB = await __ssrModuleLoaderInternals.getMdxEsmCacheVariant({
      dependencyPinningCacheKey: CANONICAL_PIN_KEY,
      moduleServerOrigin: "https://b.example",
      dev: false,
    });

    assert(originA?.startsWith(`${CANONICAL_PIN_KEY}:origin:`));
    assert(originB?.startsWith(`${CANONICAL_PIN_KEY}:origin:`));
    assert(originA !== originB);
    assertEquals(
      await __ssrModuleLoaderInternals.getMdxEsmCacheVariant({
        dependencyPinningCacheKey: "off",
        moduleServerOrigin: "https://a.example",
        dev: false,
      }),
      `on:react-runtime-${await getSSRReactRuntimeCacheScope()}`,
    );
    const externalA = await __ssrModuleLoaderInternals.getMdxEsmCacheVariant({
      serverExternalPackages: ["knex", "@prisma/client"],
      dev: false,
    });
    const externalB = await __ssrModuleLoaderInternals.getMdxEsmCacheVariant({
      serverExternalPackages: ["@prisma/client", "knex"],
      dev: false,
    });
    assertEquals(externalB, externalA);
    assert(externalA?.startsWith("on:server-externals-"));
    assertEquals(
      await __ssrModuleLoaderInternals.getMdxEsmCacheVariant({
        serverExternalPackages: ["knex", "@prisma/client"],
        dev: true,
      }),
      getMdxModuleCacheVariant(
        undefined,
        undefined,
        ["knex", "@prisma/client"],
        true,
        await getSSRReactRuntimeCacheScope(),
      ),
    );
  });

  it("invalidates stale cache entries with missing local dependencies and retransforms", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-p1-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "CacheInvalTest.tsx");
    const projectId = "project-p1-test";
    const contentSourceId = "local-main";

    try {
      await mkdir(componentsDir, { recursive: true });

      const source = "export default function CacheInvalTest() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const uniqueId = crypto.randomUUID().slice(0, 8);
      const brokenTempPath = join(projectDir, `broken-${uniqueId}.mjs`);
      const missingDependencyPath = join(projectDir, `this-file-does-not-exist-${uniqueId}.mjs`);
      await writeTextFile(
        brokenTempPath,
        `import { missing } from "file://${missingDependencyPath}";\nexport default function CacheInvalTest() { return null; }`,
      );

      const fakeEntry = { tempPath: brokenTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, fakeEntry);
      globalModuleCache.set(filePathCacheKey, fakeEntry);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "CacheInvalTest");

      assertEquals(
        globalModuleCache.has(filePathCacheKey),
        true,
        "Cache entry should be refreshed after invalidating the stale module",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("rebuilds a verified stale cache entry when dynamic import finds a missing local dependency", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-verified-stale-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "VerifiedStaleCache.tsx");
    const projectId = "project-verified-stale-test";
    const contentSourceId = "preview-main";

    try {
      await mkdir(componentsDir, { recursive: true });

      const source = "export default function VerifiedStaleCache() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const staleTempPath = join(projectDir, `verified-stale-${crypto.randomUUID()}.mjs`);
      const missingDependencyPath = join(
        projectDir,
        `missing-framework-core-${crypto.randomUUID()}.mjs`,
      );
      await writeTextFile(
        staleTempPath,
        [
          `import { missing } from "file://${missingDependencyPath}";`,
          `export default function VerifiedStaleCache() {`,
          `  return missing;`,
          `}`,
        ].join("\n"),
      );

      const staleEntry = { tempPath: staleTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, staleEntry);
      globalModuleCache.set(filePathCacheKey, staleEntry);
      verifiedHttpBundlePaths.set(`${staleTempPath}:${contentHash}`, true);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "VerifiedStaleCache");

      const rebuiltEntry = globalModuleCache.get(contentCacheKey);
      assert(
        !!rebuiltEntry && rebuiltEntry.tempPath !== staleTempPath,
        "Expected verified stale cache entry to be replaced with retransformed output",
      );
      assertEquals(
        verifiedHttpBundlePaths.get(`${staleTempPath}:${contentHash}`),
        undefined,
        "Expected stale verification marker to be cleared",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("rebuilds a verified stale cache entry when the cached output file is missing", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-missing-output-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "MissingCachedOutput.tsx");
    const projectId = "project-missing-cached-output-test";
    const contentSourceId = "preview-main";

    try {
      await mkdir(componentsDir, { recursive: true });

      const source = "export default function MissingCachedOutput() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const staleTempPath = join(projectDir, `missing-cached-output-${crypto.randomUUID()}.mjs`);
      const staleEntry = { tempPath: staleTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, staleEntry);
      globalModuleCache.set(filePathCacheKey, staleEntry);
      verifiedHttpBundlePaths.set(`${staleTempPath}:${contentHash}`, true);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "MissingCachedOutput");

      const rebuiltEntry = globalModuleCache.get(contentCacheKey);
      assert(
        !!rebuiltEntry && rebuiltEntry.tempPath !== staleTempPath,
        "Expected missing verified cache output to be replaced with retransformed output",
      );
      assertEquals(
        verifiedHttpBundlePaths.get(`${staleTempPath}:${contentHash}`),
        undefined,
        "Expected stale verification marker to be cleared",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("invalidates stale cache indexes when cached output cannot be inspected", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-unreadable-output-" });
    const filePath = join(projectDir, "UnreadableCachedOutput.tsx");
    const projectId = "project-unreadable-cached-output-test";
    const contentSourceId = "preview-main";
    const source = "export default function UnreadableCachedOutput() { return null; }";
    const contentHash = hashAsLoader(source, filePath, projectDir);
    const configHash = computeConfigHashSync({ dev: true });
    const reactVersion = "default";
    const filePathCacheKey = buildSSRModuleCacheKey(
      RUNTIME_VERSION,
      projectId,
      `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
    );
    const contentCacheKey = buildSSRModuleCacheKey(
      RUNTIME_VERSION,
      projectId,
      `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
    );
    const staleEntry = {
      tempPath: join(projectDir, "unreadable-cache-output.mjs"),
      contentHash,
    };
    globalModuleCache.set(contentCacheKey, staleEntry);
    globalModuleCache.set(filePathCacheKey, staleEntry);
    verifiedHttpBundlePaths.set(`${staleEntry.tempPath}:${contentHash}`, true);

    const loader = new SSRModuleLoader({
      projectDir,
      projectId,
      contentSourceId,
      adapter: denoAdapter,
      dev: true,
    });
    const cacheManager = (loader as unknown as {
      cache: { fs: FileSystem; getFs(): FileSystem };
    }).cache;
    const originalFs = cacheManager.getFs();
    cacheManager.fs = {
      stat: () => Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" })),
    } as unknown as FileSystem;

    try {
      await assertRejects(
        () => loader.loadModule(filePath, source),
        Error,
        "permission denied",
      );
      assertEquals(globalModuleCache.get(contentCacheKey), undefined);
      assertEquals(globalModuleCache.get(filePathCacheKey), undefined);
      assertEquals(verifiedHttpBundlePaths.get(`${staleEntry.tempPath}:${contentHash}`), undefined);
    } finally {
      cacheManager.fs = originalFs;
      await remove(projectDir, { recursive: true });
    }
  });

  it("preserves an operational cache error when MDX invalidation also fails", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-invalidation-failure-" });
    const filePath = join(projectDir, "InvalidationFailure.tsx");
    const projectId = "project-invalidation-failure-test";
    const contentSourceId = "preview-main";
    const source = "export default function InvalidationFailure() { return null; }";
    const contentHash = hashAsLoader(source, filePath, projectDir);
    const configHash = computeConfigHashSync({ dev: true });
    const reactVersion = "default";
    const filePathCacheKey = buildSSRModuleCacheKey(
      RUNTIME_VERSION,
      projectId,
      `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
    );
    const contentCacheKey = buildSSRModuleCacheKey(
      RUNTIME_VERSION,
      projectId,
      `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
    );
    const staleEntry = {
      tempPath: join(projectDir, "unreadable-cache-output.mjs"),
      contentHash,
    };
    globalModuleCache.set(contentCacheKey, staleEntry);
    globalModuleCache.set(filePathCacheKey, staleEntry);
    verifiedHttpBundlePaths.set(`${staleEntry.tempPath}:${contentHash}`, true);

    const loader = new SSRModuleLoader({
      projectDir,
      projectId,
      contentSourceId,
      adapter: denoAdapter,
      dev: true,
    });
    const mutableLoader = loader as unknown as {
      cache: { fs: FileSystem; getFs(): FileSystem };
      invalidateMdxEsmCacheEntry(
        filePath: string,
        cacheEntry: ModuleCacheEntry,
      ): Promise<void>;
    };
    const originalFs = mutableLoader.cache.getFs();
    mutableLoader.cache.fs = {
      stat: () => Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" })),
    } as unknown as FileSystem;
    mutableLoader.invalidateMdxEsmCacheEntry = () =>
      Promise.reject(new Error("invalidation failed"));

    try {
      await assertRejects(
        () => loader.loadModule(filePath, source),
        Error,
        "permission denied",
      );
      assertEquals(globalModuleCache.get(filePathCacheKey), undefined);
      assertEquals(globalModuleCache.get(contentCacheKey), undefined);
      assertEquals(verifiedHttpBundlePaths.get(`${staleEntry.tempPath}:${contentHash}`), undefined);
    } finally {
      mutableLoader.cache.fs = originalFs;
      await remove(projectDir, { recursive: true });
    }
  });

  it("clears verified MDX-ESM path cache before retrying stale local dependencies", async () => {
    clearSSRModuleCache();
    clearModulePathCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-verified-mdx-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "VerifiedMdxStaleCache.tsx");
    const projectId = "project-verified-mdx-stale-test";
    const contentSourceId = "preview-main";

    const mdxCacheDir = getMdxEsmSsrCacheDir(projectId, contentSourceId);
    const mdxComponentDir = join(mdxCacheDir, "components");

    try {
      await mkdir(componentsDir, { recursive: true });
      await mkdir(mdxComponentDir, { recursive: true });

      const source = "export default function VerifiedMdxStaleCache() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const staleTempPath = join(mdxComponentDir, `verified-mdx-stale-${crypto.randomUUID()}.js`);
      const missingDependencyPath = join(
        mdxComponentDir,
        `missing-runtime-core-${crypto.randomUUID()}.js`,
      );
      await writeTextFile(
        staleTempPath,
        [
          `import { missing } from "file://${missingDependencyPath}";`,
          `export default function VerifiedMdxStaleCache() {`,
          `  return missing;`,
          `}`,
        ].join("\n"),
      );

      const mdxPathCacheKey = buildMdxEsmPathCacheKey(
        "_vf_modules/components/VerifiedMdxStaleCache.tsx.js",
        undefined,
        getMdxModuleCacheVariant(
          undefined,
          undefined,
          undefined,
          true,
          await getSSRReactRuntimeCacheScope(),
        ),
      );
      const mdxPathCache = await getModulePathCache(mdxCacheDir);
      mdxPathCache.set(mdxPathCacheKey, staleTempPath);
      verifiedModuleDeps.set(`${staleTempPath}:${mdxPathCacheKey}`, true);

      const staleEntry = { tempPath: staleTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, staleEntry);
      globalModuleCache.set(filePathCacheKey, staleEntry);
      verifiedHttpBundlePaths.set(`${staleTempPath}:${contentHash}`, true);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "VerifiedMdxStaleCache");
      assert(
        mdxPathCache.get(mdxPathCacheKey) !== staleTempPath,
        "Expected stale MDX-ESM path-cache entry to be cleared before retry",
      );
    } finally {
      await waitForDiskCleanup();
      clearModulePathCache();
      await remove(mdxCacheDir, { recursive: true }).catch(() => {});
      await remove(projectDir, { recursive: true });
    }
  });

  it("persists MDX-ESM path cache invalidation when stale SSR cache is hit cold", async () => {
    clearSSRModuleCache();
    clearModulePathCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-cold-mdx-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "ColdMdxStaleCache.tsx");
    const projectId = "project-cold-mdx-stale-test";
    const contentSourceId = "preview-main";

    const mdxCacheDir = getMdxEsmSsrCacheDir(projectId, contentSourceId);
    const mdxComponentDir = join(mdxCacheDir, "components");

    try {
      await mkdir(componentsDir, { recursive: true });
      await mkdir(mdxComponentDir, { recursive: true });

      const source = "export default function ColdMdxStaleCache() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const staleTempPath = join(mdxComponentDir, `cold-mdx-stale-${crypto.randomUUID()}.js`);
      const missingDependencyPath = join(
        mdxComponentDir,
        `missing-cold-runtime-${crypto.randomUUID()}.js`,
      );
      await writeTextFile(
        staleTempPath,
        [
          `import { missing } from "file://${missingDependencyPath}";`,
          `export default function ColdMdxStaleCache() {`,
          `  return missing;`,
          `}`,
        ].join("\n"),
      );

      const mdxPathCacheKey = buildMdxEsmPathCacheKey(
        "_vf_modules/components/ColdMdxStaleCache.tsx.js",
        undefined,
        getMdxModuleCacheVariant(
          undefined,
          undefined,
          undefined,
          true,
          await getSSRReactRuntimeCacheScope(),
        ),
      );
      await writeTextFile(
        join(mdxCacheDir, "_index.json"),
        JSON.stringify({ [mdxPathCacheKey]: staleTempPath }),
      );
      clearModulePathCache();

      const staleEntry = { tempPath: staleTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, staleEntry);
      globalModuleCache.set(filePathCacheKey, staleEntry);
      verifiedHttpBundlePaths.set(`${staleTempPath}:${contentHash}`, true);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "ColdMdxStaleCache");

      await waitForDiskCleanup();
      clearModulePathCache();
      const reloadedMdxPathCache = await getModulePathCache(mdxCacheDir);
      assertEquals(
        reloadedMdxPathCache.get(mdxPathCacheKey),
        undefined,
        "Expected stale MDX-ESM path-cache entry to stay cleared after reload",
      );
    } finally {
      await waitForDiskCleanup();
      clearModulePathCache();
      await remove(mdxCacheDir, { recursive: true }).catch(() => {});
      await remove(projectDir, { recursive: true });
    }
  });

  it("persists stale MDX-ESM invalidation with slash-containing content source ids", async () => {
    clearSSRModuleCache();
    clearModulePathCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-branch-mdx-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "BranchMdxStaleCache.tsx");
    const projectId = "project-branch-mdx-stale-test";
    const contentSourceId = "preview-feature/refactor";

    const mdxCacheDir = getMdxEsmSsrCacheDir(projectId, contentSourceId);
    const mdxComponentDir = join(mdxCacheDir, "components");

    try {
      await mkdir(componentsDir, { recursive: true });
      await mkdir(mdxComponentDir, { recursive: true });

      const source = "export default function BranchMdxStaleCache() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const staleTempPath = join(mdxComponentDir, `branch-mdx-stale-${crypto.randomUUID()}.js`);
      const missingDependencyPath = join(
        mdxComponentDir,
        `missing-branch-runtime-${crypto.randomUUID()}.js`,
      );
      await writeTextFile(
        staleTempPath,
        [
          `import { missing } from "file://${missingDependencyPath}";`,
          `export default function BranchMdxStaleCache() {`,
          `  return missing;`,
          `}`,
        ].join("\n"),
      );

      const mdxPathCacheKey = buildMdxEsmPathCacheKey(
        "_vf_modules/components/BranchMdxStaleCache.tsx.js",
        undefined,
        getMdxModuleCacheVariant(
          undefined,
          undefined,
          undefined,
          true,
          await getSSRReactRuntimeCacheScope(),
        ),
      );
      await writeTextFile(
        join(mdxCacheDir, "_index.json"),
        JSON.stringify({ [mdxPathCacheKey]: staleTempPath }),
      );
      clearModulePathCache();

      const staleEntry = { tempPath: staleTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, staleEntry);
      globalModuleCache.set(filePathCacheKey, staleEntry);
      verifiedHttpBundlePaths.set(`${staleTempPath}:${contentHash}`, true);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "BranchMdxStaleCache");

      await waitForDiskCleanup();
      clearModulePathCache();
      const reloadedMdxPathCache = await getModulePathCache(mdxCacheDir);
      assertEquals(
        reloadedMdxPathCache.get(mdxPathCacheKey),
        undefined,
        "Expected slash-containing content source stale path-cache entry to stay cleared",
      );
    } finally {
      await waitForDiskCleanup();
      clearModulePathCache();
      await remove(mdxCacheDir, { recursive: true }).catch(() => {});
      await remove(projectDir, { recursive: true });
    }
  });

  it("recovers missing vfmod dependencies before invalidating cached SSR modules", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-recover-vfmod-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "RecoveredViaCache.tsx");
    const projectId = "project-recover-vfmod";
    const contentSourceId = "preview-main";
    const distributedCache = new MockCacheBackend({ type: "redis", ignoreTtl: true });

    try {
      __injectCachesForTests({ cacheBackend: distributedCache });
      await mkdir(componentsDir, { recursive: true });

      const source = "export default function RecoveredViaCache() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const vfmodDir = getMdxEsmSsrCacheDir(projectId, contentSourceId);
      const childPath = join(vfmodDir, "vfmod-child.mjs");
      const cachedTempPath = join(projectDir, `recover-vfmod-${crypto.randomUUID()}.mjs`);

      await distributedCache.set(
        buildMdxEsmModuleRecoveryCacheKey(projectId, contentSourceId, "vfmod-child.mjs"),
        tokenizeAllVeryFrontPaths(`export default null;`),
      );

      await writeTextFile(
        cachedTempPath,
        [
          `import child from "file://${childPath}";`,
          `export default function RecoveredViaCache() {`,
          `  return child;`,
          `}`,
        ].join("\n"),
      );

      const fakeEntry = { tempPath: cachedTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, fakeEntry);
      globalModuleCache.set(filePathCacheKey, fakeEntry);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "RecoveredViaCache");
      assertEquals(globalModuleCache.has(filePathCacheKey), true);
    } finally {
      __injectCachesForTests(null);
      await remove(getMdxEsmSsrCacheDir(projectId, contentSourceId), { recursive: true })
        .catch(() => {});
      await remove(projectDir, { recursive: true });
    }
  });

  it("keeps cache when import fails with a non-module-resolution error", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-non-resolution-error-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "CacheRetainOnRuntimeError.tsx");
    const projectId = "project-runtime-error-test";
    const contentSourceId = "local-main";

    try {
      await mkdir(componentsDir, { recursive: true });

      const source = "export default function CacheRetainOnRuntimeError() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const runtimeErrorTempPath = join(projectDir, `runtime-error-${crypto.randomUUID()}.mjs`);
      await writeTextFile(
        runtimeErrorTempPath,
        `throw new Error("intentional-runtime-error");\nexport default function CacheRetainOnRuntimeError() { return null; }`,
      );

      const fakeEntry = { tempPath: runtimeErrorTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, fakeEntry);
      globalModuleCache.set(filePathCacheKey, fakeEntry);
      verifiedHttpBundlePaths.set(`${runtimeErrorTempPath}:${contentHash}`, true);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      try {
        await loader.loadModule(filePath, source);
        assert(false, "Expected loadModule to throw runtime error");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        assert(msg.includes("intentional-runtime-error"), `Unexpected error message: ${msg}`);
      }

      assertEquals(
        globalModuleCache.has(filePathCacheKey),
        true,
        "Cache entry should remain for non-module-resolution import failures",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("retains cache when import succeeds", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-retain-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "Good.tsx");

    try {
      await mkdir(componentsDir, { recursive: true });

      const source = "export default function Good() { return null; }";
      await writeTextFile(filePath, source);

      const projectId = "project-retain-test";
      const contentSourceId = "local-main";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";
      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "Good");

      assertEquals(
        globalModuleCache.has(contentCacheKey),
        true,
        "content-hash entry must be published after a successful import",
      );
      assertEquals(
        globalModuleCache.has(filePathCacheKey),
        true,
        "file-path index must be published so dev invalidation and HMR can find the entry",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("accumulates a parser failure before dynamic import through captured array authority", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-missing-dep-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "NeedsMissingDependency.tsx");
    const originalPush = Array.prototype.push;

    try {
      await mkdir(componentsDir, { recursive: true });

      const source = [
        `import Missing from "./does-not-exist.js";`,
        `export default function NeedsMissingDependency() {`,
        `  return Missing;`,
        `}`,
      ].join("\n");

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId: "project-missing-dep-test",
        contentSourceId: "local-main",
        adapter: denoAdapter,
        dev: true,
      });

      try {
        Array.prototype.push = function (this: unknown[], ...values: unknown[]): number {
          const first = values[0];
          if (
            typeof first === "object" && first !== null &&
            "specifier" in first && "fromFile" in first && "reason" in first
          ) return this.length;
          return Reflect.apply(originalPush, this, values) as number;
        };
        await loader.loadModule(filePath, source);
        assert(false, "Expected loadModule to throw for missing dependency");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        assert(
          msg.includes("missing dependencies") &&
            msg.includes("./does-not-exist.js"),
          `Expected missing dependency details in error, got: ${msg}`,
        );
      }
    } finally {
      Array.prototype.push = originalPush;
      await remove(projectDir, { recursive: true });
    }
  });

  it("loads project-relative dependencies through the runtime adapter for proxy project paths", async () => {
    clearSSRModuleCache();

    const projectDir = "/app";
    const filePath = "/app/app/layout.tsx";
    const adapter = createProxyProjectAdapter({
      "app/runtime-registry.ts": `export const registered = true;`,
    });

    const loader = new SSRModuleLoader({
      projectDir,
      projectId: "project-proxy-adapter-deps",
      contentSourceId: "release-1",
      adapter,
      dev: true,
    });

    const component = await loader.loadModule(
      filePath,
      [
        `import "./runtime-registry.ts";`,
        `export default function RootLayout() {`,
        `  return null;`,
        `}`,
      ].join("\n"),
    );

    assertEquals(component.name, "RootLayout");
  });

  it("loads relative and aliased JSON through the runtime adapter for proxy project paths", async () => {
    clearSSRModuleCache();

    const projectDir = "/app";
    const filePath = "/app/app/page.tsx";
    const adapter = createProxyProjectAdapter({
      "package.json": `{ "name": "adapter-project" }`,
      "data/site.json": `{ "title": "Adapter data" }`,
    });
    const loader = new SSRModuleLoader({
      projectDir,
      projectId: "project-proxy-adapter-json",
      contentSourceId: "release-1",
      adapter,
      dev: true,
    });

    const module = await loader.loadRawModule(
      filePath,
      [
        `import manifest from "../package.json" with { type: "json" };`,
        `import site from "@/data/site.json" with { type: "json" };`,
        `export const summary = manifest.name + ":" + site.title;`,
        `export default function Page() { return null; }`,
      ].join("\n"),
    );

    assertEquals(module.summary, "adapter-project:Adapter data");
  });

  it("finishes an in-flight load when project invalidation revokes cache publication", async () => {
    clearSSRModuleCache();

    const projectDir = "/app";
    const filePath = "/app/app/page.tsx";
    const projectId = "project-invalidated-transform";
    const baseAdapter = createProxyProjectAdapter({
      "app/dependency.ts": `export const dependencyValue = "ready";`,
    });
    let releaseDependencyRead!: () => void;
    const dependencyReadReleased = new Promise<void>((resolve) => {
      releaseDependencyRead = resolve;
    });
    let signalDependencyRead!: () => void;
    const dependencyReadStarted = new Promise<void>((resolve) => {
      signalDependencyRead = resolve;
    });
    let blockedDependencyRead = false;
    const adapter: RuntimeAdapter = {
      ...baseAdapter,
      fs: {
        ...baseAdapter.fs,
        async readFile(path: string): Promise<string> {
          if (path.endsWith("/dependency.ts") && !blockedDependencyRead) {
            blockedDependencyRead = true;
            signalDependencyRead();
            await dependencyReadReleased;
          }
          return await baseAdapter.fs.readFile(path);
        },
      },
    };
    const source = [
      `import { dependencyValue } from "./dependency.ts";`,
      `export default function Page() {`,
      `  return dependencyValue;`,
      `}`,
    ].join("\n");
    const loader = new SSRModuleLoader({
      projectDir,
      projectId,
      contentSourceId: "release-1",
      adapter,
      dev: true,
    });

    try {
      const leaderLoad = loader.loadRawModule(filePath, source);
      await dependencyReadStarted;
      const followerLoad = loader.loadRawModule(filePath, source);
      await new Promise((resolve) => setTimeout(resolve, 0));
      clearSSRModuleCacheForProject(projectId);
      releaseDependencyRead();

      const modules = await Promise.all([leaderLoad, followerLoad]);
      for (const module of modules) {
        assertEquals((module.default as () => string)(), "ready");
      }
    } finally {
      releaseDependencyRead();
      clearSSRModuleCache();
    }
  });

  it("invalidates stale cache entries with unresolved _vf_modules imports and retransforms", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-unresolved-vf-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "RebuildAfterStaleCache.tsx");
    const projectId = "project-unresolved-vf-test";
    const contentSourceId = "local-main";

    try {
      await mkdir(componentsDir, { recursive: true });

      const source = "export default function RebuildAfterStaleCache() { return null; }";
      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";

      const filePathCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}`,
      );
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const staleTempPath = join(projectDir, `stale-unresolved-${crypto.randomUUID()}.mjs`);
      await writeTextFile(
        staleTempPath,
        [
          `import x from "/_vf_modules/react@18.3.1/some-module.js";`,
          `export default function Stale() { return x; }`,
        ].join("\n"),
      );

      const staleEntry = { tempPath: staleTempPath, contentHash };
      globalModuleCache.set(contentCacheKey, staleEntry);
      globalModuleCache.set(filePathCacheKey, staleEntry);

      await writeTextFile(filePath, source);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "RebuildAfterStaleCache");

      const rebuiltEntry = globalModuleCache.get(contentCacheKey);
      assert(
        !!rebuiltEntry && rebuiltEntry.tempPath !== staleTempPath,
        "Expected stale cache entry to be replaced with retransformed output",
      );
      assertEquals(
        verifiedHttpBundlePaths.get(`${staleTempPath}:${contentHash}`),
        undefined,
        "Expected stale verification marker to be cleared",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("retries transform when stale in-progress promise rejects", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-stale-in-progress-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "RetryAfterInProgressError.tsx");
    const projectId = "project-stale-in-progress";
    const contentSourceId = "local-main";

    try {
      await mkdir(componentsDir, { recursive: true });

      const source = "export default function RetryAfterInProgressError() { return null; }";
      await writeTextFile(filePath, source);

      const contentHash = hashAsLoader(source, filePath, projectDir);
      const configHash = computeConfigHashSync({ dev: true });
      const reactVersion = "default";
      const contentCacheKey = buildSSRModuleCacheKey(
        RUNTIME_VERSION,
        projectId,
        `${contentSourceId}:${reactVersion}:${configHash}:${filePath}:${contentHash}`,
      );

      const staleInProgress = Promise.reject(new Error("stale in-progress transform failed"));
      staleInProgress.catch(() => {});
      globalInProgress.set(contentCacheKey, staleInProgress);

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });

      const component = await loader.loadModule(filePath, source);
      assertEquals(component.name, "RetryAfterInProgressError");
      assertEquals(globalInProgress.has(contentCacheKey), false);
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("returns a dependency error to followers already waiting on its leader", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-retained-follower-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "RetainedFollower.tsx");
    const projectId = "project-retained-follower";
    const contentSourceId = "local-main";
    const source = "export default function RetainedFollower() { return null; }";
    const dependencyError = new Error("dependency failed");
    let finishTransform!: () => void;
    let rejectLeader!: (error: Error) => void;
    let retained: Promise<ModuleCacheEntry> | null = null;
    let follower: Promise<React.ComponentType<Record<string, unknown>>> | undefined;
    let contentCacheKey = "";

    try {
      await mkdir(componentsDir, { recursive: true });
      await writeTextFile(filePath, source);

      const contentHash = hashAsLoader(source, filePath, projectDir);
      const leader = new Promise<ModuleCacheEntry>((_, reject) => {
        rejectLeader = reject;
      });
      leader.catch(() => {});
      const transformSettlement = new Promise<void>((resolve) => {
        finishTransform = resolve;
      });

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });
      contentCacheKey = (loader as unknown as {
        cache: { getCacheKey(value: string, runtimeScope?: string): string };
      }).cache.getCacheKey(`${filePath}:${contentHash}`, TEST_REACT_RUNTIME_SCOPE);
      globalInProgress.set(contentCacheKey, leader);
      __ssrModuleLoaderInternals.registerInProgressTransformObservers(contentCacheKey, leader);

      follower = loader.loadModule(filePath, source);
      let attempts = 0;
      while (
        __ssrModuleLoaderInternals.inProgressTransformObserverCount(leader) === 0 &&
        attempts++ < 100
      ) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assertEquals(__ssrModuleLoaderInternals.inProgressTransformObserverCount(leader), 1);

      retained = __ssrModuleLoaderInternals.retainInProgressTransformUntilSettled(
        contentCacheKey,
        leader,
        transformSettlement,
        dependencyError,
      );
      assert(retained);
      rejectLeader(dependencyError);

      let followerError: unknown;
      void follower.catch((error) => followerError = error);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertStrictEquals(followerError, dependencyError);
      assertStrictEquals(globalInProgress.get(contentCacheKey), retained);
    } finally {
      rejectLeader?.(dependencyError);
      finishTransform?.();
      await retained?.catch(() => {});
      await follower?.catch(() => {});
      if (contentCacheKey) globalInProgress.delete(contentCacheKey);
      clearSSRModuleCache();
      await remove(projectDir, { recursive: true });
    }
  });

  it("returns a dependency error to followers after retained work already settled", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-loader-settled-follower-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "SettledFollower.tsx");
    const projectId = "project-settled-follower";
    const contentSourceId = "local-main";
    const source = "export default function SettledFollower() { return null; }";
    const dependencyError = new Error("dependency failed");
    let rejectLeader!: (error: Error) => void;
    let follower: Promise<React.ComponentType<Record<string, unknown>>> | undefined;
    let contentCacheKey = "";

    try {
      await mkdir(componentsDir, { recursive: true });
      await writeTextFile(filePath, source);

      const contentHash = hashAsLoader(source, filePath, projectDir);
      const leader = new Promise<ModuleCacheEntry>((_, reject) => {
        rejectLeader = reject;
      });
      leader.catch(() => {});

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId,
        adapter: denoAdapter,
        dev: true,
      });
      contentCacheKey = (loader as unknown as {
        cache: { getCacheKey(value: string, runtimeScope?: string): string };
      }).cache.getCacheKey(`${filePath}:${contentHash}`, TEST_REACT_RUNTIME_SCOPE);
      globalInProgress.set(contentCacheKey, leader);
      __ssrModuleLoaderInternals.registerInProgressTransformObservers(contentCacheKey, leader);

      follower = loader.loadModule(filePath, source);
      let attempts = 0;
      while (
        __ssrModuleLoaderInternals.inProgressTransformObserverCount(leader) === 0 &&
        attempts++ < 100
      ) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assertEquals(__ssrModuleLoaderInternals.inProgressTransformObserverCount(leader), 1);

      __ssrModuleLoaderInternals.retainInProgressTransformUntilSettled(
        contentCacheKey,
        leader,
        Promise.resolve(),
        dependencyError,
      );
      rejectLeader(dependencyError);

      const error = await assertRejects(() => follower!, Error, "dependency failed");
      assertStrictEquals(error, dependencyError);
    } finally {
      rejectLeader?.(dependencyError);
      await follower?.catch(() => {});
      if (contentCacheKey) globalInProgress.delete(contentCacheKey);
      clearSSRModuleCache();
      await remove(projectDir, { recursive: true });
    }
  });

  it("allows one rejected shared transform retry per caller", () => {
    assertEquals(
      __ssrModuleLoaderInternals.shouldRetryRejectedInProgressTransform(1),
      true,
    );
    assertEquals(
      __ssrModuleLoaderInternals.shouldRetryRejectedInProgressTransform(2),
      false,
    );
  });

  it("starts a module transform before recursive dependencies settle", async () => {
    const events: string[] = [];
    let finishTransform!: (value: string) => void;

    const result = await __ssrModuleLoaderInternals.runTransformAndDependencies(
      async () => {
        events.push("transform:start");
        return await new Promise<string>((resolve) => {
          finishTransform = resolve;
        });
      },
      async () => {
        events.push("dependencies:start");
        assertEquals(events, ["transform:start", "dependencies:start"]);
        finishTransform("compiled");
        return await Promise.resolve("resolved");
      },
    );

    assertEquals(result, { transformed: "compiled", dependencies: "resolved" });
  });

  it("returns a dependency error without draining a stalled transform", async () => {
    const dependencyError = new Error("dependency failed");
    let finishTransform!: () => void;
    let failedTransformSettlement: Promise<void> | undefined;
    let observedDependencyError: unknown;
    let resultSettled = false;

    const result = __ssrModuleLoaderInternals.runTransformAndDependencies(
      () =>
        new Promise<void>((resolve) => {
          finishTransform = resolve;
        }),
      () => Promise.reject(dependencyError),
      (error, transformSettlement) => {
        observedDependencyError = error;
        failedTransformSettlement = transformSettlement;
      },
    );
    void result.then(
      () => resultSettled = true,
      () => resultSettled = true,
    );
    const rejected = assertRejects(
      () => result,
      Error,
      "dependency failed",
    );

    try {
      await Promise.resolve();
      await Promise.resolve();
      assertEquals(resultSettled, true);
      const error = await rejected;
      assertStrictEquals(error, dependencyError);
      assertStrictEquals(observedDependencyError, dependencyError);
      assert(failedTransformSettlement);
    } finally {
      finishTransform();
    }
    await failedTransformSettlement;
  });

  it("retains a failed leader until its abandoned transform releases capacity", async () => {
    const key = "test:retained-failed-transform";
    const dependencyError = new Error("dependency failed");
    const leader = new Promise<ModuleCacheEntry>(() => {});
    let finishTransform!: () => void;
    const transformSettlement = new Promise<void>((resolve) => {
      finishTransform = resolve;
    });
    globalInProgress.set(key, leader);

    const retained = __ssrModuleLoaderInternals.retainInProgressTransformUntilSettled(
      key,
      leader,
      transformSettlement,
      dependencyError,
    );

    try {
      assert(retained);
      assertStrictEquals(globalInProgress.get(key), retained);
      let retainedSettled = false;
      void retained.catch(() => retainedSettled = true);
      await Promise.resolve();
      assertEquals(retainedSettled, false);

      finishTransform();
      const error = await assertRejects(
        () => retained,
        Error,
        "dependency failed",
      );
      assertStrictEquals(error, dependencyError);
      assertEquals(globalInProgress.has(key), false);
    } finally {
      globalInProgress.delete(key);
      finishTransform();
    }
  });

  it("bounds a caller wait without evicting the shared transform", async () => {
    using time = new FakeTime();
    const key = "test:shared-transform-wait";
    const pending = new Promise<ModuleCacheEntry>(() => {});
    globalInProgress.set(key, pending);

    try {
      const wait = __ssrModuleLoaderInternals.waitForInProgressTransform(
        pending,
        "/app/SlowPage.tsx",
      );
      const waitRejected = assertRejects(
        () => wait,
        Error,
        "Timed out waiting for in-progress SSR transform",
      );
      await time.tickAsync(TRANSFORM_IN_PROGRESS_WAIT_TIMEOUT_MS);
      await waitRejected;
      assertEquals(globalInProgress.get(key), pending);
    } finally {
      globalInProgress.delete(key);
    }
  });

  it("cancels an in-progress transform only after its final observer detaches", async () => {
    const key = "test:observed-shared-transform";
    const pending = new Promise<ModuleCacheEntry>(() => {});
    globalInProgress.set(key, pending);
    const sharedSignal = __ssrModuleLoaderInternals.registerInProgressTransformObservers(
      key,
      pending,
    );
    const firstController = new AbortController();
    const secondController = new AbortController();

    try {
      const first = __ssrModuleLoaderInternals.waitForInProgressTransform(
        pending,
        "/app/SharedLayout.tsx",
        firstController.signal,
      );
      const second = __ssrModuleLoaderInternals.waitForInProgressTransform(
        pending,
        "/app/SharedLayout.tsx",
        secondController.signal,
      );

      firstController.abort(new DOMException("first render cancelled", "AbortError"));
      await assertRejects(() => first, Error, "first render cancelled");
      assertEquals(sharedSignal.aborted, false);
      assertEquals(globalInProgress.get(key), pending);

      secondController.abort(new DOMException("second render cancelled", "AbortError"));
      await assertRejects(() => second, Error, "second render cancelled");
      assertEquals(sharedSignal.aborted, true);
      assertEquals(globalInProgress.has(key), false);
    } finally {
      globalInProgress.delete(key);
    }
  });

  it("evicts only the exact transform that exceeds the stale safety window", async () => {
    using time = new FakeTime();
    const key = "test:stale-transform-eviction";
    const stale = new Promise<ModuleCacheEntry>(() => {});
    const replacement = new Promise<ModuleCacheEntry>(() => {});
    globalInProgress.set(key, stale);
    const timer = __ssrModuleLoaderInternals.scheduleStaleInProgressTransformEviction(
      key,
      stale,
      "/app/StalledPage.tsx",
    );

    try {
      await time.tickAsync(TRANSFORM_IN_PROGRESS_STALE_EVICTION_MS - 1);
      assertEquals(globalInProgress.get(key), stale);

      globalInProgress.set(key, replacement);
      await time.tickAsync(1);
      assertEquals(globalInProgress.get(key), replacement);
    } finally {
      clearTimeout(timer);
      globalInProgress.delete(key);
    }
  });

  it("allows retry after the current transform exceeds the stale safety window", async () => {
    using time = new FakeTime();
    const key = "test:current-stale-transform-eviction";
    const stale = new Promise<ModuleCacheEntry>(() => {});
    globalInProgress.set(key, stale);
    const timer = __ssrModuleLoaderInternals.scheduleStaleInProgressTransformEviction(
      key,
      stale,
      "/app/StalledPage.tsx",
    );

    try {
      await time.tickAsync(TRANSFORM_IN_PROGRESS_STALE_EVICTION_MS);
      assertEquals(globalInProgress.has(key), false);
    } finally {
      clearTimeout(timer);
      globalInProgress.delete(key);
    }
  });

  it("does not let an evicted loader leader overwrite replacement cache entries", () => {
    const inProgressKey = "test:late-loader-publication";
    const contentCacheKey = "test:late-loader-content";
    const filePathCacheKey = "test:late-loader-path";
    const oldLeader = new Promise<ModuleCacheEntry>(() => {});
    const replacementLeader = new Promise<ModuleCacheEntry>(() => {});
    const replacementEntry = { tempPath: "/cache/replacement.mjs", contentHash: "replacement" };
    const oldEntry = { tempPath: "/cache/old.mjs", contentHash: "old" };
    const timer = setTimeout(() => {}, 60_000);
    let distributedWrites = 0;

    globalInProgress.set(inProgressKey, replacementLeader);
    globalModuleCache.set(contentCacheKey, replacementEntry);
    globalModuleCache.set(filePathCacheKey, replacementEntry);

    try {
      const published = __ssrModuleLoaderInternals.publishTransformCacheIfCurrent({
        inProgressKey,
        transformPromise: oldLeader,
        staleEvictionTimer: timer,
        contentCacheKey,
        filePathCacheKey,
        entry: oldEntry,
        publishDistributed: () => distributedWrites++,
      });

      assertEquals(published, false);
      assertEquals(distributedWrites, 0);
      assertEquals(globalModuleCache.get(contentCacheKey), replacementEntry);
      assertEquals(globalModuleCache.get(filePathCacheKey), replacementEntry);
    } finally {
      clearTimeout(timer);
      globalInProgress.delete(inProgressKey);
      globalModuleCache.delete(contentCacheKey);
      globalModuleCache.delete(filePathCacheKey);
    }
  });

  it("refuses a cross-project import without contacting the registry", async () => {
    clearSSRModuleCache();

    const filePath = "/app/app/page.tsx";
    const projectId = "project-cold-cross-project-refusal";
    const specifier = "acme-ui@1.2.3/@/components/Button.tsx";
    const source = [
      `import Button from "${specifier}";`,
      `export default function Page() {`,
      `  return Button;`,
      `}`,
    ].join("\n");

    const fetched: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("acme-ui")) fetched.push(url);
      return originalFetch(input, init);
    }) as typeof fetch;

    const loader = new SSRModuleLoader({
      projectDir: "/app",
      projectId,
      contentSourceId: "release-1",
      adapter: createProxyProjectAdapter({ "app/page.tsx": source }),
      apiBaseUrl: "https://registry.example.test/api",
      dev: true,
    });

    try {
      const error = await assertRejects(() => loader.loadRawModule(filePath, source));
      assert(error instanceof Error);
      assertStringIncludes(
        error.message,
        `Cross-project import "${specifier}" is not supported. ` +
          "Copy the module into this project or install it as a package.",
      );
      assertEquals(fetched, []);
      assertEquals(
        [...globalModuleCache.keys()].filter((key) => isKeyForProject(key, projectId)),
        [],
      );
    } finally {
      globalThis.fetch = originalFetch;
      clearSSRModuleCache();
    }
  });

  it("uses the 5s acquire deadline in production and the 30s deadline in dev", () => {
    assertEquals(getTransformAcquireTimeoutMs(false), TRANSFORM_ACQUIRE_TIMEOUT_MS);
    assertEquals(getTransformAcquireTimeoutMs(false), 5_000);
    assertEquals(getTransformAcquireTimeoutMs(true), TRANSFORM_ACQUIRE_TIMEOUT_DEV_MS);
    assertEquals(getTransformAcquireTimeoutMs(true), 30_000);
  });

  it("skips node position injection for production tsx transforms", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-prod-gate-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "Widget.tsx");
    const projectId = "prod-gate-positions";

    try {
      await mkdir(componentsDir, { recursive: true });
      await writeTextFile(filePath, PRODUCTION_GATE_JSX_SOURCE);

      const rel = productionGateRelativePath(filePath, projectDir);
      const injected = injectNodePositions(PRODUCTION_GATE_JSX_SOURCE, { filePath: rel });
      assertNotEquals(
        injected,
        PRODUCTION_GATE_JSX_SOURCE,
        "the parser extension must be active for this assertion to mean anything",
      );

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId: PRODUCTION_GATE_CONTENT_SOURCE_ID,
        adapter: denoAdapter,
        dev: false,
      });
      await loader.loadRawModule(filePath, PRODUCTION_GATE_JSX_SOURCE);

      const rawKey = productionGateCacheKey(
        projectId,
        filePath,
        hashCodeHex(PRODUCTION_GATE_JSX_SOURCE),
        false,
      );
      const injectedKey = productionGateCacheKey(projectId, filePath, hashCodeHex(injected), false);

      assertEquals(
        globalModuleCache.has(rawKey),
        true,
        "production must transform the untouched source",
      );
      assertEquals(
        globalModuleCache.has(injectedKey),
        false,
        "production must not run injectNodePositions on tsx",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("compiles _vf_modules imports for production without an inline sourcemap", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-vfmod-gate-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "Widget.tsx");
    const projectId = "prod-gate-vf-modules";
    const mdxCacheDir = getMdxEsmSsrCacheDir(projectId, PRODUCTION_GATE_CONTENT_SOURCE_ID);
    const source = [
      `import { used } from "/_vf_modules/util.js";`,
      `export default function Widget() { return used(); }`,
    ].join("\n");

    try {
      await mkdir(componentsDir, { recursive: true });
      await writeTextFile(filePath, source);
      await writeTextFile(
        join(projectDir, "util.ts"),
        ["function unusedHelper() { return 2; }", "export const used = () => 1;"].join("\n"),
      );

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId: PRODUCTION_GATE_CONTENT_SOURCE_ID,
        adapter: denoAdapter,
        dev: false,
      });
      await loader.loadRawModule(filePath, source);

      const pathCache = await getModulePathCache(mdxCacheDir);
      const artifactPath = pathCache.get(buildMdxEsmPathCacheKey(
        "_vf_modules/util.js",
        undefined,
        getMdxModuleCacheVariant(
          undefined,
          undefined,
          undefined,
          false,
          await getSSRReactRuntimeCacheScope(),
        ),
      ));
      assert(artifactPath !== undefined, "expected the _vf_modules artifact to be cached");

      const artifact = await Deno.readTextFile(artifactPath);
      assertEquals(
        artifact.includes("sourceMappingURL=data:"),
        false,
        "production must not ship an inline sourcemap for _vf_modules imports",
      );
      assertEquals(artifact.includes("unusedHelper"), false, "production must tree-shake");
    } finally {
      await waitForDiskCleanup();
      clearModulePathCache();
      await remove(mdxCacheDir, { recursive: true }).catch(() => {});
      await remove(projectDir, { recursive: true });
    }
  });

  it("injects node positions for dev tsx transforms", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-dev-gate-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "Widget.tsx");
    const projectId = "dev-gate-positions";

    try {
      await mkdir(componentsDir, { recursive: true });
      await writeTextFile(filePath, PRODUCTION_GATE_JSX_SOURCE);

      const rel = productionGateRelativePath(filePath, projectDir);
      const injected = injectNodePositions(PRODUCTION_GATE_JSX_SOURCE, { filePath: rel });

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId: PRODUCTION_GATE_CONTENT_SOURCE_ID,
        adapter: denoAdapter,
        dev: true,
      });
      await loader.loadRawModule(filePath, PRODUCTION_GATE_JSX_SOURCE);

      const injectedKey = productionGateCacheKey(projectId, filePath, hashCodeHex(injected), true);
      assertEquals(
        globalModuleCache.has(injectedKey),
        true,
        "dev must keep injecting node positions for Studio Navigator",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("injects node positions for preview tsx transforms", async () => {
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-preview-gate-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "Widget.tsx");
    const projectId = "preview-gate-positions";

    try {
      await mkdir(componentsDir, { recursive: true });
      await writeTextFile(filePath, PRODUCTION_GATE_JSX_SOURCE);

      const rel = productionGateRelativePath(filePath, projectDir);
      const injected = injectNodePositions(PRODUCTION_GATE_JSX_SOURCE, { filePath: rel });

      const loader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId: PRODUCTION_GATE_CONTENT_SOURCE_ID,
        adapter: denoAdapter,
        dev: false,
        mode: "preview",
      });
      await loader.loadRawModule(filePath, PRODUCTION_GATE_JSX_SOURCE);

      assertEquals(
        globalModuleCache.has(
          productionGateCacheKey(projectId, filePath, hashCodeHex(injected), false, "preview"),
        ),
        true,
        "preview must keep injecting node positions for Studio Navigator",
      );
      assertEquals(
        globalModuleCache.has(
          productionGateCacheKey(
            projectId,
            filePath,
            hashCodeHex(PRODUCTION_GATE_JSX_SOURCE),
            false,
            "preview",
          ),
        ),
        false,
        "preview must not cache the uninjected source under the same identity",
      );
    } finally {
      await remove(projectDir, { recursive: true });
    }
  });

  it("lets a wide graph finish behind its own transforms while another project renders", async () => {
    const previousLimit = getEnv("SSR_TRANSFORM_PER_PROJECT_LIMIT");
    setEnv("SSR_TRANSFORM_PER_PROJECT_LIMIT", "1");
    clearSSRModuleCache();
    const adapter = createProxyProjectAdapter({
      "app/a.ts": "export const a = 1;",
      "app/b.ts": "export const b = 2;",
    });
    const loader = (projectId: string) =>
      new SSRModuleLoader({
        projectDir: "/app",
        projectId,
        contentSourceId: "release-1",
        adapter,
        dev: false,
      });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const semaphore = getTransformSemaphore();
    const acquire = semaphore.tryAcquireWithReport.bind(semaphore);
    let first = true;
    using _permit = stub(semaphore, "tryAcquireWithReport", async (...args) => {
      const report = await acquire(...args);
      if (first) {
        first = false;
        started.resolve();
        await finish.promise;
      }
      return report;
    });
    using time = new FakeTime();
    try {
      const page = loader("wide").loadRawModule(
        "/app/app/page.ts",
        'import { a } from "./a.ts"; import { b } from "./b.ts"; export const total = a + b;',
      );
      await Promise.race([started.promise, page]);
      const peer = await loader("peer").loadRawModule(
        "/app/app/peer.ts",
        "export const ok = true;",
      );
      assertEquals(peer.ok, true);
      assertEquals(acquireTransformSlot("wide"), false);
      await time.tickAsync(TRANSFORM_ACQUIRE_TIMEOUT_MS + 1);
      finish.resolve();
      assertEquals((await page).total, 3);
    } finally {
      finish.resolve();
      if (previousLimit === undefined) deleteEnv("SSR_TRANSFORM_PER_PROJECT_LIMIT");
      else setEnv("SSR_TRANSFORM_PER_PROJECT_LIMIT", previousLimit);
      clearSSRModuleCache();
    }
  });

  it("applies the per-project transform cap in production and bypasses it in dev", async () => {
    const previousLimit = getEnv("SSR_TRANSFORM_PER_PROJECT_LIMIT");
    setEnv("SSR_TRANSFORM_PER_PROJECT_LIMIT", "1");
    clearSSRModuleCache();

    const projectDir = await makeTempDir({ prefix: "vf-ssr-cap-gate-" });
    const componentsDir = join(projectDir, "components");
    const filePath = join(componentsDir, "Capped.tsx");
    const source = "export default function Capped() { return null; }";
    const projectId = "prod-gate-capacity";
    let held = false;

    try {
      await mkdir(componentsDir, { recursive: true });
      await writeTextFile(filePath, source);

      // Occupy the only per-project slot for this project.
      held = acquireTransformSlot(projectId);
      assertEquals(held, true);

      const devLoader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId: PRODUCTION_GATE_CONTENT_SOURCE_ID,
        adapter: denoAdapter,
        dev: true,
      });
      // Dev bypasses the per-project cap, so this completes while the slot is held.
      const devModule = await devLoader.loadRawModule(filePath, source);
      assert(typeof devModule.default === "function");

      const prodLoader = new SSRModuleLoader({
        projectDir,
        projectId,
        contentSourceId: PRODUCTION_GATE_CONTENT_SOURCE_ID,
        adapter: denoAdapter,
        dev: false,
      });

      // The deadline is a timer, so drive it with fake time instead of burning
      // 5s of wall clock and asserting on a Date.now() delta. Ticking to one
      // millisecond short of the production deadline and only then over it
      // pins the exact value: a shorter deadline settles early, and the 30s dev
      // deadline never settles at all.
      using time = new FakeTime();
      let settled = false;
      const rejection = prodLoader.loadRawModule(filePath, source).then(
        () => undefined,
        (error: unknown) => error,
      ).finally(() => {
        settled = true;
      });

      // Let the loader reach the capacity wait without advancing the clock.
      for (let i = 0; i < 50 && !settled; i++) await time.tickAsync(0);
      assertEquals(settled, false, "production must not fail before the deadline");

      await time.tickAsync(TRANSFORM_ACQUIRE_TIMEOUT_MS - 1);
      assertEquals(
        settled,
        false,
        `production must wait the full ${TRANSFORM_ACQUIRE_TIMEOUT_MS}ms deadline`,
      );

      await time.tickAsync(1);
      // Crossing the deadline fires the timer; the rejection still has to walk
      // the promise chain. Flush it without advancing the clock, so the 30s dev
      // deadline would still read as unsettled here.
      for (let i = 0; i < 10 && !settled; i++) await time.tickAsync(0);
      assertEquals(
        settled,
        true,
        `production must reject at the ${TRANSFORM_ACQUIRE_TIMEOUT_MS}ms deadline, not the ` +
          `${TRANSFORM_ACQUIRE_TIMEOUT_DEV_MS}ms dev deadline`,
      );

      const error = await rejection;
      assert(error instanceof Error, `expected a rejection, got ${String(error)}`);
      assertEquals(error.message.includes(projectId), false);
      assert(
        (error as Error).message.includes("at transform capacity"),
        `unexpected rejection: ${(error as Error).message}`,
      );
    } finally {
      if (held) releaseTransformSlot(projectId);
      if (previousLimit === undefined) {
        deleteEnv("SSR_TRANSFORM_PER_PROJECT_LIMIT");
      } else {
        setEnv("SSR_TRANSFORM_PER_PROJECT_LIMIT", previousLimit);
      }
      clearSSRModuleCache();
      await remove(projectDir, { recursive: true });
    }
  });

  it("loads an acyclic import chain deeper than the old limit of 15", async () => {
    clearSSRModuleCache();
    const projectDir = await makeTempDir({ prefix: "vf-ssr-deep-chain-" });
    try {
      const length = 30;
      for (let index = 0; index < length; index++) {
        await writeTextFile(
          join(projectDir, `m${index}.ts`),
          index === length - 1
            ? "export const value = 42;\n"
            : `export { value } from "./m${index + 1}.ts";\n`,
        );
      }
      const loader = new SSRModuleLoader({
        projectDir,
        projectId: "deep-import-chain",
        contentSourceId: "local-main",
        adapter: denoAdapter,
        dev: false,
      });

      const mod = await loader.loadRawModule(
        join(projectDir, "page.tsx"),
        'export { value } from "./m0.ts";\nexport default function Page() { return null; }',
      );

      assertEquals(mod.value, 42);
    } finally {
      clearSSRModuleCache();
      await remove(projectDir, { recursive: true });
    }
  });

  it("reports an import cycle with its chain instead of waiting on itself", async () => {
    // Waiting on the cycle's own transform would hide the cycle behind a timeout.
    clearSSRModuleCache();
    const projectDir = await makeTempDir({ prefix: "vf-ssr-import-cycle-" });
    try {
      await writeTextFile(
        join(projectDir, "a.ts"),
        'import { b } from "./b.ts";\nexport function a() { return b.name; }\n',
      );
      await writeTextFile(
        join(projectDir, "b.ts"),
        'import { a } from "./a.ts";\nexport function b() { return a.name; }\n',
      );
      const loader = new SSRModuleLoader({
        projectDir,
        projectId: "import-cycle",
        contentSourceId: "local-main",
        adapter: denoAdapter,
        dev: false,
      });
      const started = performance.now();

      const error = await assertRejects(
        () =>
          loader.loadRawModule(
            join(projectDir, "page.tsx"),
            'import { a } from "./a.ts";\nexport const name = a();\n' +
              "export default function Page() { return null; }",
          ),
        Error,
        "Circular import is not supported in SSR",
      );
      assertCycleReportedPromptly(started);
      assert(error instanceof Error);
      assert(
        /a\.ts -> \S*b\.ts -> \S*a\.ts/.test(error.message),
        `cycle chain missing from: ${error.message}`,
      );
      assert(!error.message.includes(projectDir), `machine path in: ${error.message}`);
    } finally {
      clearSSRModuleCache();
      await remove(projectDir, { recursive: true });
    }
  });

  it("reports an import cycle between modules a page imports side by side", async () => {
    // Sibling imports start separate transforms for a.ts and b.ts. Each one's
    // own import chain is acyclic, yet a.ts waits on b.ts while b.ts waits
    // on a.ts.
    clearSSRModuleCache();
    const projectDir = await makeTempDir({ prefix: "vf-ssr-sibling-cycle-" });
    try {
      await writeTextFile(
        join(projectDir, "a.ts"),
        'import { b } from "./b.ts";\nexport function a() { return b.name; }\n',
      );
      await writeTextFile(
        join(projectDir, "b.ts"),
        'import { a } from "./a.ts";\nexport function b() { return a.name; }\n',
      );
      const loader = new SSRModuleLoader({
        projectDir,
        projectId: "sibling-import-cycle",
        contentSourceId: "local-main",
        adapter: denoAdapter,
        dev: false,
      });
      const started = performance.now();

      await assertRejects(
        () =>
          loader.loadRawModule(
            join(projectDir, "page.tsx"),
            'import { a } from "./a.ts";\nimport { b } from "./b.ts";\n' +
              "export const names = [a(), b()];\n" +
              "export default function Page() { return null; }",
          ),
        Error,
        "Circular import is not supported in SSR",
      );
      assertCycleReportedPromptly(started);
    } finally {
      clearSSRModuleCache();
      await remove(projectDir, { recursive: true });
    }
  });

  it("reports an import cycle that leads back to the page", async () => {
    clearSSRModuleCache();
    const projectDir = await makeTempDir({ prefix: "vf-ssr-page-cycle-" });
    try {
      const pagePath = join(projectDir, "page.tsx");
      const pageSource = 'import { helper } from "./helper.ts";\n' +
        "export const title = 'page';\n" +
        "export default function Page() { return helper; }";
      await writeTextFile(pagePath, pageSource);
      await writeTextFile(
        join(projectDir, "helper.ts"),
        'import { title } from "./page.tsx";\nexport function helper() { return title; }\n',
      );
      const loader = new SSRModuleLoader({
        projectDir,
        projectId: "page-import-cycle",
        contentSourceId: "local-main",
        adapter: denoAdapter,
        dev: false,
      });
      const started = performance.now();

      await assertRejects(
        () => loader.loadRawModule(pagePath, pageSource),
        Error,
        "Circular import is not supported in SSR",
      );
      assertCycleReportedPromptly(started);
    } finally {
      clearSSRModuleCache();
      await remove(projectDir, { recursive: true });
    }
  });
});
