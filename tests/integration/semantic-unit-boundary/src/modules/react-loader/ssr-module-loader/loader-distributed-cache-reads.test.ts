import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { type CacheBackend, CacheBackends } from "#veryfront/cache/backend.ts";
import { runWithCacheBatching } from "#veryfront/cache/request-cache-batcher.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import {
  clearSSRModuleCache,
  drainBackgroundWrites,
  initializeSSRDistributedCache,
} from "#veryfront/modules/react-loader/ssr-module-loader/cache/index.ts";
import { SSRModuleLoader } from "#veryfront/modules/react-loader/ssr-module-loader/index.ts";

const LAYERS = 5;
const SIBLINGS = ["a", "b", "c", "d"];
const PAGE_PATH = "/app/app/page.tsx";
const PAGE_SOURCE = [
  'export * from "../layer1/index.ts";',
  "export default function Page() { return null; }",
].join("\n");

/** Barrel graph: each layer's index re-exports four siblings that each re-export the next index. */
function createBarrelGraph(): Record<string, string> {
  const files: Record<string, string> = { "app/page.tsx": PAGE_SOURCE };
  for (let layer = 1; layer < LAYERS; layer++) {
    files[`layer${layer}/index.ts`] = SIBLINGS.map((name) => `export * from "./${name}.ts";`)
      .join("\n");
    for (const name of SIBLINGS) {
      files[`layer${layer}/${name}.ts`] = [
        `export * from "../layer${layer + 1}/index.ts";`,
        `export const ${name}${layer} = ${layer};`,
      ].join("\n");
    }
  }
  files[`layer${LAYERS}/index.ts`] = "export const leaf = 1;";
  return files;
}

/** Import edges in the barrel graph: page -> layer1, then index -> 4 siblings -> next index. */
const IMPORT_EDGES = 1 + 2 * SIBLINGS.length * (LAYERS - 1);

function createAdapter(files: Record<string, string>, reads: { count: number }): RuntimeAdapter {
  const normalize = (path: string) => path.replace(/^\/app\/+/, "");
  const read = (path: string): Promise<string> => {
    const content = files[normalize(path)];
    return content == null
      ? Promise.reject(new Error(`File not found: ${path}`))
      : Promise.resolve(content);
  };
  return {
    id: "deno",
    name: "distributed-cache-reads-test",
    capabilities: denoAdapter.capabilities,
    fs: {
      symlinkSemantics: "none",
      readFile: (path: string) => {
        reads.count++;
        return read(path);
      },
      writeFile: () => Promise.reject(new Error("writeFile is not supported")),
      exists: (path: string) => Promise.resolve(files[normalize(path)] != null),
      async *readDir(): AsyncIterableIterator<never> {},
      stat: async (path: string) => ({
        size: (await read(path)).length,
        mtime: new Date(0),
        isDirectory: false,
        isFile: true,
        isSymlink: false,
      }),
      mkdir: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      makeTempDir: async (prefix: string) => await makeTempDir({ prefix }),
      watch: denoAdapter.fs.watch.bind(denoAdapter.fs),
      resolveFile: () => Promise.resolve(null),
    },
    env: denoAdapter.env,
    server: denoAdapter.server,
    serve: denoAdapter.serve.bind(denoAdapter),
  };
}

/** A shared API-type cache that counts the requests a render sends to it. */
function createCountingBackend() {
  const store = new Map<string, string>();
  const requests = { get: 0, getBatch: 0 };
  const backend: CacheBackend = {
    type: "api",
    get(key) {
      requests.get++;
      return Promise.resolve(store.get(key) ?? null);
    },
    getBatch(keys) {
      requests.getBatch++;
      return Promise.resolve(new Map(keys.map((key) => [key, store.get(key) ?? null])));
    },
    set(key, value) {
      store.set(key, value);
      return Promise.resolve();
    },
    del(key) {
      store.delete(key);
      return Promise.resolve();
    },
  };
  return { backend, store, requests };
}

function render(adapter: RuntimeAdapter) {
  const loader = new SSRModuleLoader({
    projectDir: "/app",
    projectId: "distributed-reads",
    contentSourceId: "release-1",
    adapter,
    dev: true,
  });
  // A hosted render runs inside a request context and a request cache-batching scope.
  return runWithRuntimeRequestContext(
    {
      projectSlug: "distributed-reads",
      projectId: "distributed-reads",
      token: "test-token",
      productionMode: true,
    },
    () => runWithCacheBatching(() => loader.loadRawModule(PAGE_PATH, PAGE_SOURCE)),
  );
}

/**
 * These cases transform real modules with esbuild and write the outputs to
 * the module cache directory, so they live here instead of beside the source.
 */
describe("SSRModuleLoader distributed cache reads", () => {
  const originalSSRModuleBackend = CacheBackends.ssrModule;

  afterAll(async () => {
    CacheBackends.ssrModule = originalSSRModuleBackend;
    clearSSRModuleCache();
    await stopEsbuild();
  });

  it("sends one cache request per import wave on a fresh pod", async () => {
    const { backend, store, requests } = createCountingBackend();
    CacheBackends.ssrModule = () => Promise.resolve(backend);
    assert(await initializeSSRDistributedCache(), "distributed cache must initialize");

    const files = createBarrelGraph();
    const moduleCount = Object.keys(files).length;
    const sourceReads = { count: 0 };
    const adapter = createAdapter(files, sourceReads);

    clearSSRModuleCache();
    await render(adapter);
    await drainBackgroundWrites();
    assertEquals(store.size >= moduleCount, true, `expected ${moduleCount} cached modules`);

    // A fresh pod: the process cache is empty and the shared cache is warm.
    clearSSRModuleCache();
    requests.get = 0;
    requests.getBatch = 0;
    sourceReads.count = 0;
    const started = performance.now();
    const warm = await render(adapter);
    const elapsedMs = Math.round(performance.now() - started);
    const total = requests.get + requests.getBatch;
    console.log(
      `fresh-pod render of ${moduleCount} modules: ${total} cache requests ` +
        `(${requests.get} get, ${requests.getBatch} getBatch), ${sourceReads.count} source reads, ` +
        `${elapsedMs} ms`,
    );

    assertEquals(warm.leaf, 1);
    assertEquals(warm.d4, 4);
    // Each module is walked once per load: read once per importer, never once per import path.
    assert(
      sourceReads.count <= IMPORT_EDGES,
      `expected at most ${IMPORT_EDGES} source reads, got ${sourceReads.count}`,
    );
    // Modules are found a wave at a time (an index, then its siblings), so the
    // floor is one request per wave: never one per module or per import path.
    const waves = 2 * LAYERS;
    assert(
      total <= waves,
      `expected at most ${waves} cache requests for ${moduleCount} modules, got ${total}`,
    );
  });
});
