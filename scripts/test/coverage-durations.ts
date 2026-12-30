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
 * (from `gh run view --job <id> --log`) and rewrites the file with every
 * measured file, in seconds. `predict` prints each shard's estimated load for
 * the current tree, reserved seconds included.
 */
import { fileURLToPath } from "node:url";
import coverageDurations from "./coverage-durations.json" with {
  type: "json",
};
import { formatDurations } from "./node-durations.ts";
import {
  COVERAGE_SHARD_RESERVED_SECONDS,
  COVERAGE_SHARD_TOTAL,
  medianDuration,
  planDurationShards,
  planSuiteFiles,
} from "./run-suite.ts";

// `./path.test.ts => name ... ok (1m2s)`. A step's line carries its parents'
// names joined by " ... ", so a name without one is a top-level test.
const RESULT_LINE =
  /\.\/(\S+\.test\.[cm]?[jt]sx?) => (.+?) \.\.\. ok \(([^)]+)\)\s*$/;
// deno test prints colours in CI logs.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const UNIT_SECONDS: Record<string, number> = {
  h: 3600,
  m: 60,
  s: 1,
  ms: 0.001,
  "µs": 0.000_001,
  ns: 0.000_000_001,
};
const DURATIONS_PATH = fileURLToPath(
  new URL("./coverage-durations.json", import.meta.url),
);

function parseDenoDuration(text: string): number {
  let seconds = 0;
  for (const [, value, unit] of text.matchAll(/([\d.]+)(ms|µs|ns|h|m|s)/g)) {
    seconds += Number(value) * UNIT_SECONDS[unit!]!;
  }
  return seconds;
}

/**
 * Collects per-file seconds from coverage shard logs: the sum of a file's
 * top-level test durations. A file measured in several runs keeps its longest
 * total, the cost a shard has to absorb.
 */
export function parseCoverageLogs(
  logs: readonly string[],
): Record<string, number> {
  const durations = new Map<string, number>();
  for (const log of logs) {
    const totals = new Map<string, number>();
    for (const line of log.replace(ANSI, "").split("\n")) {
      const match = RESULT_LINE.exec(line);
      if (!match || match[2]!.includes(" ... ")) continue;
      const [, file, , elapsed] = match;
      totals.set(file!, (totals.get(file!) ?? 0) + parseDenoDuration(elapsed!));
    }
    for (const [file, total] of totals) {
      const seconds = Math.max(0.1, Math.round(total * 10) / 10);
      durations.set(file, Math.max(durations.get(file) ?? 0, seconds));
    }
  }
  // UTF-16 code-unit order, the planner's file order.
  const files = [...durations.keys()].sort((a, b) =>
    a < b ? -1 : Number(a > b)
  );
  return Object.fromEntries(
    files.map((file) => [file, durations.get(file)!]),
  );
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
    const durations = parseCoverageLogs(
      await Promise.all(paths.map((path) => Deno.readTextFile(path))),
    );
    if (Object.keys(durations).length === 0) {
      console.error("No deno test result lines found in the logs");
      Deno.exit(1);
    }
    await Deno.writeTextFile(DURATIONS_PATH, formatDurations(durations));
    console.log(`Recorded ${Object.keys(durations).length} file durations`);
  } else if (command === "predict") {
    await predict();
  } else {
    console.error("Usage: coverage-durations.ts update <log>... | predict");
    Deno.exit(2);
  }
}
