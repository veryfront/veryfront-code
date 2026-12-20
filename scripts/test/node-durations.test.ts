import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import nodeDurations from "./node-durations.json" with { type: "json" };
import { formatDurations, parseTimingLogs } from "./node-durations.ts";
import {
  medianDuration,
  planDurationShards,
  planSuiteFiles,
  selectDurationShard,
} from "./run-suite.ts";

const sorted = (values: readonly string[]) =>
  [...values].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);

describe("node shard durations", () => {
  it("reads timing lines from CI job logs and keeps the slowest measurement", () => {
    const first = [
      '2026-12-17T19:56:01.1Z vf-node-file-timing {"file":"src/b.test.ts","ms":1234}\r',
      "2026-12-17T19:56:01.2Z ✔ unrelated (3.2ms)",
      '2026-12-17T19:56:01.3Z vf-node-file-timing {"file":"src/a.test.ts","ms":40}',
    ].join("\n");
    const second =
      '2026-12-17T19:57:00.0Z vf-node-file-timing {"file":"src/b.test.ts","ms":2051}';

    const durations = parseTimingLogs([first, second]);

    assertEquals(durations, { "src/a.test.ts": 0.1, "src/b.test.ts": 2.1 });
    assertEquals(Object.keys(durations), ["src/a.test.ts", "src/b.test.ts"]);
    assertEquals(
      formatDurations(durations),
      '{\n  "src/a.test.ts": 0.1,\n  "src/b.test.ts": 2.1\n}\n',
    );
  });

  it("gives unmeasured files the median instead of one second", () => {
    assertEquals(medianDuration({ a: 60, b: 10, c: 10, d: 10 }), 10);
    assertEquals(medianDuration({ a: 20, b: 10 }), 15);
    assertEquals(medianDuration({}), 1);

    const durations = { a: 20, b: 10 };
    const shards = planDurationShards(
      ["a", "b", "x", "y"],
      2,
      durations,
      medianDuration(durations),
    );
    assertEquals(shards, [
      { files: ["a", "b"], load: 30 },
      { files: ["x", "y"], load: 30 },
    ]);
    // A one-second estimate would stack both new files beside "b".
    assertEquals(
      planDurationShards(["a", "b", "x", "y"], 2, durations).map((shard) =>
        shard.files
      ),
      [["a"], ["b", "x", "y"]],
    );
  });

  it("splits a long-tailed suite so no shard trails the others", () => {
    // The shape behind #5642: one minute-long file among many short ones.
    const files = Array.from(
      { length: 40 },
      (_, index) => `src/f${String(index).padStart(2, "0")}.test.ts`,
    );
    const durations: Record<string, number> = Object.fromEntries(
      files.map((file, index) => [file, index === 5 ? 60 : 4]),
    );
    const loads = planDurationShards(files, 4, durations).map((shard) =>
      shard.load
    );
    // Ordinal round-robin puts 64s on the long file's shard and 52s elsewhere;
    // longest-first leaves that file alone on its shard.
    assertEquals(loads, [60, 52, 52, 52]);
  });

  it("plans complete, disjoint and repeatable runtime:node shards", async () => {
    const { files } = await planSuiteFiles({ suite: "runtime:node" });
    const shards = await Promise.all(
      [1, 2, 3, 4].map(async (index) =>
        (await planSuiteFiles({
          suite: "runtime:node",
          shard: { index, total: 4 },
        })).files
      ),
    );
    assertEquals(sorted(shards.flat()), files);
    assertEquals(new Set(shards.flat()).size, files.length);
    for (const [offset, shard] of shards.entries()) {
      assert(shard.length > 0);
      assertEquals(
        shard,
        selectDurationShard(
          [...files].reverse(),
          { index: offset + 1, total: 4 },
          nodeDurations,
          medianDuration(nodeDurations),
        ),
      );
    }
  });
});
