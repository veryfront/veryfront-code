import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { assertEquals, assertMatch, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { stop } from "#veryfront/extensions/bundler/index.ts";
import {
  __setProjectBuildLimiterForTests,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import {
  createDependencyStore,
  createDiskDependencyBackend,
  type DependencyEntry,
  type DependencySource,
  DependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";
import { ESM_SH_BUILDER_VERSION } from "#veryfront/transforms/dependency-store/esm-sh-source.ts";
import { MAX_BUNDLE_CHUNK_SIZE_BYTES } from "#veryfront/utils/constants/buffers.ts";

// The .live.ts suffix keeps real registry calls outside ordinary test discovery.
const ESM = { name: "escape-string-regexp", version: "5.0.0", subpath: "", query: "" };
const COMMON_JS = { name: "left-pad", version: "1.3.0", subpath: "", query: "" };
const OVERSIZED = { name: "shiki", version: "1.29.2", subpath: "", query: "" };

const offlineSource: DependencySource = {
  builderVersion: ESM_SH_BUILDER_VERSION,
  resolveVersion() {
    throw new Error("A stored exact version must not need the registry");
  },
  build() {
    throw new Error("A stored module must load without rebuilding");
  },
};

async function withStore(test: (directory: string, store: DependencyStore) => Promise<void>) {
  const directory = await Deno.makeTempDir({ prefix: "dependency-store-live-" });
  try {
    await test(directory, createDependencyStore({ directory, exactVersionsOnly: true }));
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

async function assertStored(directory: string, entry: DependencyEntry): Promise<void> {
  const sha256 = createHash("sha256").update(entry.code).digest("hex");
  assertMatch(sha256, /^[0-9a-f]{64}$/);
  assertEquals(entry.sha256, sha256);
  assertEquals(entry.bytes, new TextEncoder().encode(entry.code).byteLength);
  const backend = createDiskDependencyBackend(directory);
  assertEquals(await backend.get(`blob:${sha256}`), entry.code);

  const restarted = new DependencyStore({
    local: createDiskDependencyBackend(directory),
    source: offlineSource,
    exactVersionsOnly: true,
    maxEntryBytes: MAX_BUNDLE_CHUNK_SIZE_BYTES,
    hash: (text) => Promise.resolve(createHash("sha256").update(text).digest("hex")),
  });
  assertEquals(await restarted.load(entry), entry);
}

async function loadModule(directory: string, code: string): Promise<{ default: unknown }> {
  const file = `${directory}/loaded.mjs`;
  await Deno.writeTextFile(file, code);
  return await import(pathToFileURL(file).href);
}

describe("dependency store against real esm.sh packages", () => {
  afterEach(async () => {
    __setProjectBuildLimiterForTests(undefined)?.close();
    await stop();
  });

  it("stores a pinned pure-ESM package by SHA-256 and reloads it from disk", async () => {
    await withStore(async (directory, store) => {
      const entry = await store.load(ESM);
      assertEquals(entry.version, ESM.version);
      await assertStored(directory, entry);
      const module = await loadModule(directory, entry.code);
      const escape = module.default as (text: string) => string;
      assertEquals(escape("[hello].*"), "\\[hello\\]\\.\\*");
    });
  });

  it("bundles a CommonJS-only package into one working ES module", async () => {
    await withStore(async (directory, store) => {
      const entry = await store.load(COMMON_JS);
      assertEquals(entry.version, COMMON_JS.version);
      await assertStored(directory, entry);
      const module = await loadModule(directory, entry.code);
      const leftPad = module.default as (text: string, length: number, pad: string) => string;
      assertEquals(leftPad("x", 4, "_"), "___x");
    });
  });

  it("refuses a real package above the one-dependency limit without storing it", async () => {
    await withStore(async (directory, store) => {
      await assertRejects(
        () => store.load(OVERSIZED),
        Error,
        `over the ${MAX_BUNDLE_CHUNK_SIZE_BYTES}-byte limit`,
      );
      const entries = [];
      for await (const entry of Deno.readDir(directory)) entries.push(entry.name);
      assertEquals(entries, []);
    });
  });
});
