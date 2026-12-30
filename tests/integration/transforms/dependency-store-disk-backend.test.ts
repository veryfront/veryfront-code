import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { computeHash } from "#veryfront/utils";
import { createDiskDependencyBackend } from "#veryfront/transforms/dependency-store/disk-backend.ts";
import {
  type DependencySource,
  DependencyStore,
} from "#veryfront/transforms/dependency-store/store.ts";

const RANGE = { name: "left-pad", version: "^1.0.0", subpath: "", query: "" };
const CODE = `export default function leftPad() { return "padded"; }\n`;

function countingSource(
  code: string,
  version: string,
): DependencySource & { calls: { resolve: number; build: number } } {
  const calls = { resolve: 0, build: 0 };
  return {
    calls,
    builderVersion: "test.1",
    resolveVersion() {
      calls.resolve += 1;
      return Promise.resolve(version);
    },
    build() {
      calls.build += 1;
      return Promise.resolve(code);
    },
  };
}

function storeOn(directory: string, source: DependencySource): DependencyStore {
  return new DependencyStore({
    local: createDiskDependencyBackend(directory),
    source,
    maxEntryBytes: 1024 * 1024,
    hash: computeHash,
  });
}

describe("disk dependency backend", () => {
  it("keeps the first value written to a key", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    const backend = createDiskDependencyBackend(directory);
    const other = createDiskDependencyBackend(directory);

    assertEquals(await backend.get("blob:abc"), null);
    const stored = await Promise.all(
      ["one", "two", "three", "four"].map((value, index) =>
        (index % 2 === 0 ? backend : other).putIfAbsent("index:test.1:abc", value)
      ),
    );

    assertEquals(new Set(stored).size, 1);
    assertEquals(await other.get("index:test.1:abc"), stored[0]);
    assertEquals(await backend.putIfAbsent("index:test.1:abc", "late"), stored[0]);
  });

  it("works as a store that survives a restart", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    await storeOn(directory, countingSource(CODE, "1.3.0")).load(RANGE);
    const restarted = countingSource("export default 'rebuilt';", "1.9.9");

    const entry = await storeOn(directory, restarted).load(RANGE);

    assertEquals([entry.version, entry.code], ["1.3.0", CODE]);
    assertEquals(restarted.calls, { resolve: 0, build: 0 });
  });

  it("keeps the first value when several processes write one key", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    const script = new URL("./fixtures/dependency-store-put.ts", import.meta.url);
    const config = new URL("../../../deno.json", import.meta.url);

    const outputs = await Promise.all(["one", "two", "three", "four"].map(async (value) => {
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--allow-read",
          "--allow-write",
          "--allow-env",
          // Reuse the parent test run's locked, installed dependencies.
          "--node-modules-dir=manual",
          "--frozen",
          `--config=${fileURLToPath(config)}`,
          fileURLToPath(script),
          directory,
          "index:test.1:abc",
          value,
        ],
      }).output();
      return output;
    }));

    const values = outputs.map(({ success, code, signal, stdout, stderr }) => {
      const decoder = new TextDecoder();
      const text = decoder.decode(stdout);
      assertEquals(
        success,
        true,
        `child exited with code ${code}, signal ${signal}\n${text}\n${decoder.decode(stderr)}`,
      );
      return text.trim();
    });
    assertEquals(new Set(values).size, 1);
    assertEquals(await createDiskDependencyBackend(directory).get("index:test.1:abc"), values[0]);
    assertEquals(await readdir(join(directory, "index", "test.1")), ["abc"]);
  });

  it("removes unfinished writes an earlier process left behind", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    await mkdir(join(directory, "blob"), { recursive: true });
    const stale = join(directory, "blob", "abc.0000.tmp");
    const recent = join(directory, "blob", "def.0000.tmp");
    await writeFile(stale, "half");
    await writeFile(recent, "half");
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await utimes(stale, yesterday, yesterday);

    await createDiskDependencyBackend(directory).putIfAbsent("blob:fff", "whole");

    assertEquals((await readdir(join(directory, "blob"))).sort(), ["def.0000.tmp", "fff"]);
  });

  it("refuses a write that would take the directory over its size limit", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    await createDiskDependencyBackend(directory).putIfAbsent("blob:aaa", "x".repeat(60));
    const limited = createDiskDependencyBackend(directory, { maxBytes: 100 });

    await assertRejects(
      () => limited.putIfAbsent("blob:bbb", "y".repeat(60)),
      Error,
      "VERYFRONT_DEPENDENCY_STORE_MAX_BYTES",
    );
    assertEquals(await limited.get("blob:bbb"), null);
    assertEquals(await limited.putIfAbsent("blob:ccc", "z".repeat(30)), "z".repeat(30));
    // What is stored is still returned, whatever the limit.
    assertEquals(await limited.putIfAbsent("blob:aaa", "late"), "x".repeat(60));
  });

  it("counts writes made at once, and by another server, against the size limit", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    const first = createDiskDependencyBackend(directory, { maxBytes: 100 });
    const second = createDiskDependencyBackend(directory, { maxBytes: 100 });
    // Both have looked at the empty directory before either stores a module.
    await first.putIfAbsent("blob:aaa", "a");
    await second.putIfAbsent("blob:bbb", "b");

    const atOnce = await Promise.allSettled([
      first.putIfAbsent("blob:ccc", "c".repeat(60)),
      first.putIfAbsent("blob:ddd", "d".repeat(60)),
    ]);
    assertEquals(atOnce.map((result) => result.status).sort(), ["fulfilled", "rejected"]);

    await assertRejects(
      () => second.putIfAbsent("blob:eee", "e".repeat(60)),
      Error,
      "VERYFRONT_DEPENDENCY_STORE_MAX_BYTES",
    );
  });

  it("returns the stored value to every writer of one key under a size limit", async () => {
    const directory = await makeTempDir({ prefix: "dependency-store-" });
    const backend = createDiskDependencyBackend(directory, { maxBytes: 100 });

    const stored = await Promise.all([
      backend.putIfAbsent("blob:aaa", "a".repeat(60)),
      backend.putIfAbsent("blob:aaa", "b".repeat(60)),
    ]);

    assertEquals(new Set(stored).size, 1);
  });

  it("refuses a key that is not a store key", async () => {
    const backend = createDiskDependencyBackend(await makeTempDir({ prefix: "dependency-store-" }));

    await assertRejects(() => backend.get("blob:../../etc/passwd"), TypeError, "Invalid");
    await assertRejects(() => backend.putIfAbsent("blob", "x"), TypeError, "Invalid");
  });
});
