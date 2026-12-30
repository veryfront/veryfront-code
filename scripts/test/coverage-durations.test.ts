import { assert, assertEquals } from "#veryfront/testing/assert.ts";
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
  it("sums each file's top-level tests from coverage logs and keeps the slowest run", () => {
    const first = [
      "2026-12-30T20:05:59.1Z \x1b[0m\x1b[38;5;245m./src/a.test.ts =>\x1b[0m suite ... step ... \x1b[0m\x1b[32mok\x1b[0m (50ms)",
      "2026-12-30T20:06:00.0Z ./src/a.test.ts => suite ... ok (2m7s)",
      "2026-12-30T20:06:01.0Z ./src/a.test.ts => other ... ok (19s)",
      "2026-12-30T20:06:02.0Z ./src/b.test.tsx => tiny ... ok (900µs)",
      "2026-12-30T20:06:03.0Z ./src/c.test.ts => broken ... FAILED (3s)",
    ].join("\n");
    const second = "./src/a.test.ts => suite ... ok (1m)";

    assertEquals(parseCoverageLogs([first, second]), {
      "src/a.test.ts": 146,
      "src/b.test.tsx": 0.1,
    });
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

  it("keeps the reserved shard lighter in files than the rest", () => {
    const loads = planDurationShards(
      Object.keys(coverageDurations),
      COVERAGE_SHARD_TOTAL,
      coverageDurations,
      medianDuration(coverageDurations),
      COVERAGE_SHARD_RESERVED_SECONDS,
    );
    const reserved = loads[0]!;
    const busiest = Math.max(...loads.slice(1).map((shard) => shard.load));
    // Its unit files add less than the busiest other shard carries.
    assert(reserved.load - COVERAGE_SHARD_RESERVED_SECONDS[0]! < busiest);
  });
});
