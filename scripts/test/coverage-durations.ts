/**
 * Refresh and inspect `coverage-durations.json`, the per-file durations the
 * coverage:unit shard planner balances.
 *
 *   deno run --config=scripts/test.deno.json --allow-read --allow-write \
 *     scripts/test/coverage-durations.ts update <job-log>...
 *   deno run --config=scripts/test.deno.json --allow-read \
 *     scripts/test/coverage-durations.ts predict
 *
 * `update` reads the "coverage shard N/16" job logs of one or more CI runs
 * (from `gh api repos/<repo>/actions/jobs/<id>/logs`) and rewrites the file with
 * every planned coverage:unit file it measured, in seconds. It refuses logs that
 * measure under 95% of the planned files or miss a file the current table lists
 * as slow, so every shard's log has to be supplied. `predict` prints each shard's estimated load for the current tree,
 * reserved seconds included.
 */
import { fileURLToPath } from "node:url";
import coverageDurations from "./coverage-durations.json" with {
  type: "json",
};
import {
  parseIntegrationTimingLogs,
  validateTimingCoverage,
} from "./integration-durations.ts";
import { formatDurations } from "./node-durations.ts";
import {
  COVERAGE_SHARD_RESERVED_SECONDS,
  COVERAGE_SHARD_TOTAL,
  medianDuration,
  planDurationShards,
  planSuiteFiles,
} from "./run-suite.ts";

const DURATIONS_PATH = fileURLToPath(
  new URL("./coverage-durations.json", import.meta.url),
);

/** A planned file the current table measured at least this long must be measured again. */
export const SLOW_FILE_SECONDS = 5;

/**
 * Per-file seconds for the planned coverage:unit files, from coverage shard job
 * logs. Uses the integration parser, which reads both parallel result lines and
 * the `running N tests from` header of a process-isolated file's serial batch.
 *
 * Refuses logs that measure under 95% of the planned files, or that miss a file
 * `previous` lists at {@link SLOW_FILE_SECONDS} or more. The planner gives the
 * slowest files a shard of their own, so a missing shard log can drop one slow
 * file while the file count still looks complete.
 */
export function parseCoverageLogs(
  logs: readonly string[],
  files: readonly string[],
  previous: Readonly<Record<string, number>> = coverageDurations,
): Record<string, number> {
  const planned = new Set(files);
  const durations = Object.fromEntries(
    Object.entries(parseIntegrationTimingLogs(logs)).filter(([file]) =>
      planned.has(file)
    ),
  );
  validateTimingCoverage(durations, files);
  const missingSlow = files.filter((file) =>
    !(file in durations) && (previous[file] ?? 0) >= SLOW_FILE_SECONDS
  );
  if (missingSlow.length > 0) {
    throw new Error(
      `Missing slow files (${
        missingSlow.map((file) => `${file} ${previous[file]}s`).join(", ")
      }). Supply every coverage shard's log.`,
    );
  }
  return durations;
}

async function predict(): Promise<void> {
  const plan = await planSuiteFiles({ suite: "coverage:unit" });
  const fallback = medianDuration(coverageDurations);
  const known = plan.files.filter((file) => file in coverageDurations).length;
  console.log(
    `${plan.files.length} files, ${known} measured, ${fallback}s fallback`,
  );
  for (
    const [index, shard] of planDurationShards(
      plan.files,
      COVERAGE_SHARD_TOTAL,
      coverageDurations,
      fallback,
      COVERAGE_SHARD_RESERVED_SECONDS,
    ).entries()
  ) {
    const reserved = COVERAGE_SHARD_RESERVED_SECONDS[index] ?? 0;
    console.log(
      `shard ${
        index + 1
      }/${COVERAGE_SHARD_TOTAL}: ${shard.files.length} files, ` +
        `${shard.load.toFixed(0)}s total` +
        (reserved ? ` (${reserved}s reserved)` : ""),
    );
  }
}

if (import.meta.main) {
  const [command, ...paths] = Deno.args;
  if (command === "update") {
    if (paths.length === 0) {
      console.error("update needs at least one job log path");
      Deno.exit(2);
    }
    const { files } = await planSuiteFiles({ suite: "coverage:unit" });
    const durations = parseCoverageLogs(
      await Promise.all(paths.map((path) => Deno.readTextFile(path))),
      files,
    );
    await Deno.writeTextFile(DURATIONS_PATH, formatDurations(durations));
    console.log(
      `Recorded ${
        Object.keys(durations).length
      }/${files.length} coverage file durations`,
    );
  } else if (command === "predict") {
    await predict();
  } else {
    console.error("Usage: coverage-durations.ts update <log>... | predict");
    Deno.exit(2);
  }
}
