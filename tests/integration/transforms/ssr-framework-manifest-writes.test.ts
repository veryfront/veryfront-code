import "#veryfront/schemas/_test-setup.ts";
/**
 * The first render of a page compiles the framework modules it imports. That
 * work must not wait on the distributed cache once per module.
 */

import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, remove, withTempDir, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { deleteEnv, getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { join } from "#veryfront/compat/path/index.ts";
import { DiskCacheBackend } from "#veryfront/cache/backends/disk.ts";
import {
  createBundleManifest,
  storeBundleManifest,
  validateBundleGroup,
} from "#veryfront/transforms/esm/bundle-manifest.ts";
import { flushDistributedWrites } from "#veryfront/transforms/esm/http-cache-batcher.ts";
import { ssrVfModulesPlugin } from "#veryfront/transforms/pipeline/stages/ssr-vf-modules/index.ts";
import type { TransformContext } from "#veryfront/transforms/pipeline/types.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";

// The manifest store memoizes the first backend it resolves, so the disk
// backend is configured once for the whole file. API and Redis win over disk.
const MANAGED_ENV = ["VF_DISK_CACHE_DIR", "VERYFRONT_API_BASE_URL", "REDIS_URL"] as const;
const MANIFEST_KEY_PREFIX = "bm:";

describe("bundle manifest writes", () => {
  const originalEnv = new Map<string, string | undefined>();
  const originalSet = DiskCacheBackend.prototype.set;
  let cacheDir = "";
  let manifestWrites = 0;
  let writeGate: Promise<void> | undefined;

  beforeAll(async () => {
    cacheDir = await makeTempDir({ prefix: "vf-manifest-writes-" });
    for (const name of MANAGED_ENV) {
      originalEnv.set(name, getHostEnv(name));
      deleteEnv(name);
    }
    setEnv("VF_DISK_CACHE_DIR", cacheDir);
    DiskCacheBackend.prototype.set = async function (key, value, ttl) {
      if (key.startsWith(MANIFEST_KEY_PREFIX)) manifestWrites++;
      await writeGate;
      return await originalSet.call(this, key, value, ttl);
    };
  });

  afterAll(async () => {
    await flushDistributedWrites();
    DiskCacheBackend.prototype.set = originalSet;
    for (const [name, value] of originalEnv) {
      if (value === undefined) deleteEnv(name);
      else setEnv(name, value);
    }
    await stopEsbuild();
    await remove(cacheDir, { recursive: true });
  });

  it("writes no manifest for the framework modules behind veryfront/chat", async () => {
    manifestWrites = 0;
    let modules = 0;
    await withTempDir(async (projectDir) => {
      const code = await ssrVfModulesPlugin.transform({
        code: `import { Chat } from "/_vf_modules/_veryfront/chat/index.js";`,
        target: "ssr",
        projectDir,
        reactVersion: REACT_DEFAULT_VERSION,
        onProgress: ({ phase }) => {
          if (phase === "framework:module-transformed") modules++;
        },
      } as TransformContext);
      assert(String(code).includes("file://"), "the framework import is rewritten");
    }, { prefix: "vf-manifest-project-" });
    await flushDistributedWrites();

    assert(modules > 100, `the fixture must cover a large graph, got ${modules} modules`);
    assertEquals(manifestWrites, 0, "framework modules never use their manifest ID");
  });

  it("queues a manifest write, and this process reads it before it is sent", async () => {
    const gate = Promise.withResolvers<void>();
    writeGate = gate.promise;
    try {
      await withTempDir(async (bundleDir) => {
        const hash = "abc123";
        await writeTextFile(join(bundleDir, `http-${hash}.mjs`), "export const a = 1;");
        const manifest = await createBundleManifest([
          { hash, url: "https://esm.sh/a@1", sizeBytes: 19 },
        ]);

        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"blocked">((resolve) => {
          timer = setTimeout(() => resolve("blocked"), 2_000);
        });
        const outcome = await Promise.race([
          storeBundleManifest(manifest).then(() => "queued" as const),
          deadline,
        ]);
        clearTimeout(timer);
        assertEquals(outcome, "queued", "storing must not wait for the distributed write");
        assertEquals((await validateBundleGroup(manifest.manifestId, bundleDir)).valid, true);

        gate.resolve();
        await flushDistributedWrites();
        assertEquals((await validateBundleGroup(manifest.manifestId, bundleDir)).valid, true);
      }, { prefix: "vf-manifest-bundles-" });
    } finally {
      gate.resolve();
      writeGate = undefined;
    }
  });
});
