import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { SuiteFilePlan } from "./run-suite.ts";
import {
  durationDrift,
  formatDriftSummary,
  readRunLogs,
  STALE_SECONDS,
} from "./integration-durations-watch.ts";

const FILES = Array.from(
  { length: 18 },
  (_, i) => `tests/integration/f${String(i).padStart(2, "0")}.test.ts`,
);
const PLANS: SuiteFilePlan[] = [{
  version: 1,
  suite: "integration:legacy-tests-root",
  runner: "deno",
  files: FILES,
}];
const SLOW = FILES[0]!;

/** One run's shard log: every file at `seconds`, except overrides. */
function runLog(overrides: Record<string, number> = {}): string {
  return FILES.map((file) =>
    `./${file} => case ... ok (${overrides[file] ?? 40}s)`
  ).join("\n");
}

// [actual, listed] seconds. Four of the seven 300s files are listed as 10s, so
// the planner adds them last to whichever shards look light.
const PILE_UP = [
  [120, 120],
  [40, 40],
  [10, 10],
  [300, 300],
  [300, 10],
  [300, 300],
  [300, 10],
  [120, 120],
  [120, 120],
  [120, 120],
  [300, 300],
  [40, 40],
  [10, 10],
  [300, 10],
  [120, 120],
  [300, 10],
  [40, 40],
  [10, 10],
];
const PILE_UP_ACTUAL = Object.fromEntries(
  FILES.map((file, i) => [file, PILE_UP[i]![0]!]),
);
const PILE_UP_LISTED = Object.fromEntries(
  FILES.map((file, i) => [file, PILE_UP[i]![1]!]),
);

const runs = (overrides: Record<string, number>) =>
  [1, 2, 3].map((id) => ({ id, logs: [runLog(overrides)] }));

describe("integration duration watch", () => {
  it("flags a table whose underestimates pile onto one shard", () => {
    const report = durationDrift(PLANS, PILE_UP_LISTED, runs(PILE_UP_ACTUAL));

    assert(report.averageSaving >= STALE_SECONDS, `${report.averageSaving}`);
    assert(report.stale);
    assertEquals(report.refreshed[FILES[4]!], 300);
  });

  it("leaves an accurate table alone", () => {
    const current = Object.fromEntries(
      FILES.map((file) => [file, file === SLOW ? 400 : 40]),
    );
    const report = durationDrift(PLANS, current, runs({ [SLOW]: 400 }));

    assertEquals(report.averageSaving, 0);
    assert(!report.stale);
  });

  it("scores each run with a table built from the other runs", () => {
    // Only run 1 shows the real times. A table built from every run would fit
    // run 1 and beat the current one there; the table scored on run 1 comes
    // from runs 2 and 3, which match the current table, so it cannot.
    const report = durationDrift(PLANS, PILE_UP_LISTED, [
      { id: 1, logs: [runLog(PILE_UP_ACTUAL)] },
      { id: 2, logs: [runLog(PILE_UP_LISTED)] },
      { id: 3, logs: [runLog(PILE_UP_LISTED)] },
    ]);

    assertEquals(report.runs[0]!.refreshed, report.runs[0]!.current);
  });

  it("names the files the current table does not measure", () => {
    const current = Object.fromEntries(
      FILES.slice(1).map((file) => [file, 40]),
    );
    const report = durationDrift(PLANS, current, runs({}));

    assertEquals(report.unmeasured, [SLOW]);
    assertStringIncludes(
      formatDriftSummary(report),
      "Planned files missing from the current table: 1.",
    );
  });

  it("reads the newest successful runs that have every shard", async () => {
    const shardJobs = (total: number) =>
      Array.from({ length: total }, (_, i) =>
        JSON.stringify({
          id: i + 1,
          name: `tests (integration shard ${i + 1}/${total})`,
          conclusion: "success",
        })).join("\n");
    const jobs: Record<number, string> = {
      10: shardJobs(6),
      11: shardJobs(3), // an older layout
      12: shardJobs(6),
      13: shardJobs(6),
    };
    const listed: number[] = [];
    const api = (args: readonly string[]) => {
      const path = args.find((arg) => arg.startsWith("repos/"))!;
      if (path.includes("/workflows/")) {
        // Old runs first, as the API can return them.
        return Promise.resolve(JSON.stringify({
          workflow_runs: [
            {
              id: 13,
              conclusion: "success",
              created_at: "2026-12-29T00:00:00Z",
            },
            {
              id: 14,
              conclusion: "failure",
              created_at: "2026-12-31T03:00:00Z",
            },
            {
              id: 12,
              conclusion: "success",
              created_at: "2026-12-30T00:00:00Z",
            },
            {
              id: 11,
              conclusion: "success",
              created_at: "2026-12-31T02:00:00Z",
            },
            {
              id: 10,
              conclusion: "success",
              created_at: "2026-12-31T01:00:00Z",
            },
          ],
        }));
      }
      const run = /runs\/(\d+)\/jobs/.exec(path);
      if (run) {
        listed.push(Number(run[1]));
        return Promise.resolve(jobs[Number(run[1])]!);
      }
      return Promise.resolve("log");
    };

    const result = await readRunLogs("o/r", api, 2);

    assertEquals(result.map((run) => run.id), [10, 12]);
    assertEquals(listed, [11, 10, 12]);
    assertEquals(result[0]!.logs.length, 6);
    await assertRejects(
      () => readRunLogs("o/r", api, 4),
      Error,
      "Found 3/4 successful merge-queue runs",
    );
  });

  it("skips runs created within minutes of one already taken", async () => {
    const shards = Array.from({ length: 6 }, (_, i) =>
      JSON.stringify({
        id: i + 1,
        name: `tests (integration shard ${i + 1}/6)`,
        conclusion: "success",
      })).join("\n");
    // A merge burst at 17:57, then runs 15 and 40 minutes earlier.
    const created: Record<number, string> = {
      1: "2026-12-31T17:57:12Z",
      2: "2026-12-31T17:57:10Z",
      3: "2026-12-31T17:57:08Z",
      4: "2026-12-31T17:42:00Z",
      5: "2026-12-31T17:17:00Z",
    };
    const api = (args: readonly string[]) => {
      const path = args.find((arg) => arg.startsWith("repos/"))!;
      if (path.includes("/workflows/")) {
        return Promise.resolve(JSON.stringify({
          workflow_runs: Object.entries(created).map(([id, at]) => ({
            id: Number(id),
            conclusion: "success",
            created_at: at,
          })),
        }));
      }
      return Promise.resolve(path.includes("/jobs?") ? shards : "log");
    };

    const result = await readRunLogs("o/r", api, 3);

    assertEquals(result.map((run) => run.id), [1, 4, 5]);
    await assertRejects(
      () => readRunLogs("o/r", api, 4),
      Error,
      "Found 3/4 successful merge-queue runs",
    );
  });
});
