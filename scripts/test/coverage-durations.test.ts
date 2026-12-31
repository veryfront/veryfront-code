import {
  assert,
  assertEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import coverageDurations from "./coverage-durations.json" with {
  type: "json",
};
import { parseCoverageLogs } from "./coverage-durations.ts";
import {
  COVERAGE_SHARD_RESERVED_SECONDS,
  COVERAGE_SHARD_TOTAL,
  medianDuration,
  planDurationShards,
  planSuiteFiles,
  selectDurationShard,
} from "./run-suite.ts";

const sorted = (values: readonly string[]) => [...values].sort();

describe("coverage shard durations", () => {
  it("reads parallel results and process-isolated serial batches from coverage logs", () => {
    const parallel = [
      "2026-12-30T20:05:59.1Z \x1b[0m\x1b[38;5;245m./src/a.test.ts =>\x1b[0m suite ... step ... \x1b[0m\x1b[32mok\x1b[0m (50ms)",
      "2026-12-30T20:06:00.0Z ./src/a.test.ts => suite ... ok (2m7s)",
      "2026-12-30T20:06:01.0Z ./src/a.test.ts => other ... ok (19s)",
    ].join("\n");
    // An isolated file runs alone; only the header names it.
    const serial = [
      "2026-12-30T20:07:00.0Z running 2 tests from ./src/isolated.test.ts",
      "2026-12-30T20:07:10.0Z routes a request ... ok (10s)",
      "2026-12-30T20:07:12.0Z   nested step ... ok (2s)",
      "2026-12-30T20:07:32.0Z streams a response ... ok (22s)",
      "2026-12-30T20:07:32.1Z ok | 2 passed | 0 failed (32s)",
    ].join("\n");

    assertEquals(
      parseCoverageLogs([parallel, serial], [
        "src/a.test.ts",
        "src/isolated.test.ts",
      ]),
      { "src/a.test.ts": 146, "src/isolated.test.ts": 32 },
    );
  });

  it("refuses logs that measure under 95% of the planned files", () => {
    const one = "./src/a.test.ts => suite ... ok (1s)";
    assertThrows(
      () => parseCoverageLogs([one], ["src/a.test.ts", "src/b.test.ts"]),
      Error,
      "Insufficient timing coverage: 1/2",
    );
  });

  it("refuses logs that miss a file the current table lists as slow", () => {
    const files = Array.from({ length: 40 }, (_, i) => `src/f${i}.test.ts`);
    // Every file but the slow one: 39/40 passes the 95% file count.
    const logs = files.slice(1).map((file) => `./${file} => t ... ok (1s)`);
    const previous = { "src/f0.test.ts": 174 };
    assertThrows(
      () => parseCoverageLogs(logs, files, previous),
      Error,
      "Missing slow files (src/f0.test.ts 174s)",
    );
    // A fast file may go unmeasured; it keeps the fallback.
    assertEquals(
      Object.keys(parseCoverageLogs(logs, files, { "src/f0.test.ts": 1 }))
        .length,
      39,
    );
  });

  it("keeps reserved load off a shard and leaves no shard empty", () => {
    const durations = { a: 10, b: 10, c: 10, d: 1, e: 1 };
    const files = Object.keys(durations);
    assertEquals(planDurationShards(files, 3, durations), [
      { files: ["a", "d"], load: 11 },
      { files: ["b", "e"], load: 11 },
      { files: ["c"], load: 10 },
    ]);
    // Shard 1 starts 5s in, so the short files go to the other shards.
    assertEquals(planDurationShards(files, 3, durations, 1, [5]), [
      { files: ["c"], load: 15 },
      { files: ["a", "d"], load: 11 },
      { files: ["b", "e"], load: 11 },
    ]);
    // A reserve above every other shard's load would leave shard 1 empty; it
    // takes the lightest file of the busiest shard instead.
    assertEquals(planDurationShards(files, 3, durations, 1, [100]), [
      { files: ["c"], load: 110 },
      { files: ["a"], load: 10 },
      { files: ["b", "d", "e"], load: 12 },
    ]);
  });

  it("plans complete, disjoint and repeatable coverage:unit shards", async () => {
    const { files } = await planSuiteFiles({ suite: "coverage:unit" });
    const shards = await Promise.all(
      Array.from(
        { length: COVERAGE_SHARD_TOTAL },
        async (_, offset) =>
          (await planSuiteFiles({
            suite: "coverage:unit",
            shard: { index: offset + 1, total: COVERAGE_SHARD_TOTAL },
          })).files,
      ),
    );
    assertEquals(sorted(shards.flat()), sorted(files));
    assertEquals(new Set(shards.flat()).size, files.length);
    for (const [offset, shard] of shards.entries()) {
      assert(shard.length > 0);
      assertEquals(
        shard,
        selectDurationShard(
          [...files].reverse(),
          { index: offset + 1, total: COVERAGE_SHARD_TOTAL },
          coverageDurations,
          medianDuration(coverageDurations),
          COVERAGE_SHARD_RESERVED_SECONDS,
        ),
      );
    }
  });

  it("gives the reserved shard less unit time than any other shard", () => {
    const shards = planDurationShards(
      Object.keys(coverageDurations),
      COVERAGE_SHARD_TOTAL,
      coverageDurations,
      medianDuration(coverageDurations),
      COVERAGE_SHARD_RESERVED_SECONDS,
    );
    const durations: Record<string, number> = coverageDurations;
    const unitSeconds = shards.map((shard) =>
      shard.files.reduce((sum, file) => sum + durations[file]!, 0)
    );
    // Measured from the files themselves, so a plan that ignored the reserve
    // and gave shard 1 a full share would fail here.
    assert(unitSeconds[0]! < Math.min(...unitSeconds.slice(1)));
  });
});
