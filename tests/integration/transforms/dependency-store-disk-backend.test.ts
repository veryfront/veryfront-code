import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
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

  it("refuses a key that is not a store key", async () => {
    const backend = createDiskDependencyBackend(await makeTempDir({ prefix: "dependency-store-" }));

    await assertRejects(() => backend.get("blob:../../etc/passwd"), TypeError, "Invalid");
    await assertRejects(() => backend.putIfAbsent("blob", "x"), TypeError, "Invalid");
  });
});
