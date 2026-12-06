import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { runWithCSSCollector } from "#veryfront/modules/react-loader/css-import-collector.ts";
import {
  clearSSRModuleCache,
  SSRModuleLoader,
} from "#veryfront/modules/react-loader/ssr-module-loader/index.ts";

const LAYERS = 7;
const SIBLINGS = ["a", "b", "c", "d"];
const PAGE_PATH = "/app/app/page.tsx";
const PAGE_SOURCE = [
  'export * from "../layer1/index.ts";',
  "export default function Page() { return null; }",
].join("\n");

/**
 * A barrel graph: every layer's index re-exports four siblings, and every
 * sibling re-exports the next layer's index. The last index has 4^6 = 4096
 * distinct import paths from the page, but only four importers.
 */
function createBarrelGraph(): { files: Record<string, string>; importers: Map<string, number> } {
  const files: Record<string, string> = { "app/page.tsx": PAGE_SOURCE };
  const importers = new Map<string, number>([["layer1/index.ts", 1]]);
  for (let layer = 1; layer < LAYERS; layer++) {
    files[`layer${layer}/index.ts`] = SIBLINGS.map((name) => `export * from "./${name}.ts";`)
      .join("\n");
    for (const name of SIBLINGS) {
      files[`layer${layer}/${name}.ts`] = [
        `export * from "../layer${layer + 1}/index.ts";`,
        ...(layer === 3 && name === "b" ? ['import "./styles.css";'] : []),
        `export const ${name}${layer} = ${layer};`,
      ].join("\n");
      importers.set(`layer${layer}/${name}.ts`, 1);
    }
    importers.set(`layer${layer + 1}/index.ts`, SIBLINGS.length);
  }
  files[`layer${LAYERS}/index.ts`] = "export const leaf = 1;";
  files["layer3/styles.css"] = ".layer3 { color: green; }";
  return { files, importers };
}

function createCountingAdapter(
  files: Record<string, string>,
  reads: Map<string, number>,
): RuntimeAdapter {
  const normalize = (path: string) => path.replace(/^\/app\/+/, "");
  const read = (path: string): string => {
    const content = files[normalize(path)];
    if (content == null) throw new Error(`File not found: ${path}`);
    return content;
  };

  return {
    id: "deno",
    name: "dependency-walk-test",
    capabilities: denoAdapter.capabilities,
    fs: {
      symlinkSemantics: "none",
      readFile(path: string): Promise<string> {
        const key = normalize(path);
        reads.set(key, (reads.get(key) ?? 0) + 1);
        try {
          return Promise.resolve(read(path));
        } catch (error) {
          return Promise.reject(error);
        }
      },
      writeFile(): Promise<void> {
        return Promise.reject(new Error("writeFile is not supported in this test adapter"));
      },
      exists(path: string): Promise<boolean> {
        return Promise.resolve(files[normalize(path)] != null);
      },
      async *readDir(): AsyncIterableIterator<never> {},
      stat(path: string) {
        try {
          return Promise.resolve({
            size: read(path).length,
            mtime: new Date(0),
            isDirectory: false,
            isFile: true,
            isSymlink: false,
          });
        } catch (error) {
          return Promise.reject(error);
        }
      },
      mkdir(): Promise<void> {
        return Promise.resolve();
      },
      remove(): Promise<void> {
        return Promise.resolve();
      },
      async makeTempDir(prefix: string): Promise<string> {
        return await makeTempDir({ prefix });
      },
      watch: denoAdapter.fs.watch.bind(denoAdapter.fs),
      resolveFile(): Promise<string | null> {
        return Promise.resolve(null);
      },
    },
    env: denoAdapter.env,
    server: denoAdapter.server,
    serve: denoAdapter.serve.bind(denoAdapter),
  };
}

function loadPage(adapter: RuntimeAdapter, projectId: string) {
  // A new loader per load, as each render gets one. The module cache is process-wide, so the
  // second load of unchanged sources takes the memory-hit path.
  const loader = new SSRModuleLoader({
    projectDir: "/app",
    projectId,
    contentSourceId: "release-1",
    adapter,
    dev: true,
  });
  return runWithCSSCollector(() => loader.loadRawModule(PAGE_PATH, PAGE_SOURCE));
}

/**
 * These cases transform real modules with esbuild and write the outputs to
 * the module cache directory, so they live here instead of beside the source.
 */
describe("SSRModuleLoader dependency walk", () => {
  afterAll(async () => {
    clearSSRModuleCache();
    await stopEsbuild();
  });

  it("walks each module once per load on a barrel graph", async () => {
    clearSSRModuleCache();
    const { files, importers } = createBarrelGraph();
    const reads = new Map<string, number>();
    const adapter = createCountingAdapter(files, reads);

    await loadPage(adapter, "walk-once");
    reads.clear();
    const started = performance.now();
    const warm = await loadPage(adapter, "walk-once");
    const elapsedMs = Math.round(performance.now() - started);

    let totalReads = 0;
    const overRead: string[] = [];
    for (const [path, count] of reads) {
      if (!path.endsWith(".ts")) continue;
      totalReads += count;
      const limit = importers.get(path);
      assert(limit !== undefined, `unexpected read of ${path}`);
      if (count > limit) overRead.push(`${path}: ${count} reads, ${limit} importers`);
    }
    console.log(
      `warm barrel load: ${totalReads} source reads, layer${LAYERS}/index.ts read ${
        reads.get(`layer${LAYERS}/index.ts`) ?? 0
      } times, ${elapsedMs} ms`,
    );

    // A module is read once by each module that imports it, never once per import path.
    assertEquals(overRead, []);
    assertEquals(warm.result.leaf, 1);
    assertEquals(warm.result.a1, 1);
    assertEquals(warm.result.d6, 6);
    assert(
      warm.cssImports.some((path) => path.endsWith("layer3/styles.css")),
      `expected layer3/styles.css in ${JSON.stringify(warm.cssImports)}`,
    );
  });

  // Regression guard, not red before the fix: the first walk of a cached module
  // must still report what it finds.
  it("still reports a dependency that disappears between loads", async () => {
    clearSSRModuleCache();
    const { files } = createBarrelGraph();
    const adapter = createCountingAdapter(files, new Map());

    await loadPage(adapter, "walk-once-missing");
    delete files[`layer${LAYERS}/index.ts`];

    const error = await assertRejects(() => loadPage(adapter, "walk-once-missing"), Error);
    assert(
      error.message.includes("Component has missing dependencies"),
      `unexpected error: ${error.message}`,
    );
    assert(error.message.includes(`layer${LAYERS}`), `unexpected error: ${error.message}`);
  });
});
