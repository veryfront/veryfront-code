/**
 * Refresh and inspect `node-durations.json`, the per-file durations the
 * runtime:node shard planner balances (#5642).
 *
 *   deno run --config=scripts/test.deno.json --allow-read --allow-write \
 *     scripts/test/node-durations.ts update <job-log>...
 *   deno run --config=scripts/test.deno.json --allow-read \
 *     scripts/test/node-durations.ts predict [--shards=4] [--inner=2]
 *
 * `update` reads the "tests (node shard N/4)" job logs of one CI run (from
 * `gh api repos/<repo>/actions/jobs/<id>/logs`) and rewrites the file with
 * every measured file, in seconds. `predict` prints each shard's estimated
 * load for the current tree.
 */
import { parseArgs } from "#std/flags";
import { fileURLToPath } from "node:url";
import nodeDurations from "./node-durations.json" with { type: "json" };
import {
  medianDuration,
  planDurationShards,
  planSuiteFiles,
} from "./run-suite.ts";

const TIMING_LINE =
  /vf-node-file-timing (\{"file":"[^"\\]+","ms":\d+(?:\.\d+)?\})\s*$/;
const DURATIONS_PATH = fileURLToPath(
  new URL("./node-durations.json", import.meta.url),
);

/**
 * Collects per-file seconds from CI log text. A file measured more than once
 * keeps its longest duration, the cost a shard has to absorb.
 */
export function parseTimingLogs(
  logs: readonly string[],
): Record<string, number> {
  const durations = new Map<string, number>();
  for (const log of logs) {
    for (const line of log.split("\n")) {
      const match = TIMING_LINE.exec(line);
      if (!match) continue;
      const { file, ms } = JSON.parse(match[1]!) as {
        file: string;
        ms: number;
      };
      const seconds = Math.max(0.1, Math.round(ms / 100) / 10);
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

/** Formats a durations record the way `deno fmt` leaves the checked-in file. */
export function formatDurations(durations: Record<string, number>): string {
  return `${JSON.stringify(durations, null, 2)}\n`;
}

async function predict(shards: number, inner: number): Promise<void> {
  const plan = await planSuiteFiles({ suite: "runtime:node" });
  const fallback = medianDuration(nodeDurations);
  const known = plan.files.filter((file) => file in nodeDurations).length;
  console.log(
    `${plan.files.length} files, ${known} measured, ${fallback}s fallback`,
  );
  for (
    const [index, shard] of planDurationShards(
      plan.files,
      shards,
      nodeDurations,
      fallback,
    ).entries()
  ) {
    // The runner splits each shard again into `inner` node processes.
    const processes = planDurationShards(
      shard.files,
      inner,
      nodeDurations,
      fallback,
    ).map((entry) => entry.load.toFixed(0));
    console.log(
      `shard ${index + 1}/${shards}: ${shard.files.length} files, ` +
        `${shard.load.toFixed(0)}s total, processes ${processes.join(" / ")}s`,
    );
  }
}

if (import.meta.main) {
  const [command, ...rest] = Deno.args;
  const flags = parseArgs(rest, { string: ["shards", "inner"] });
  if (command === "update") {
    const paths = flags._.map(String);
    if (paths.length === 0) {
      console.error("update needs at least one job log path");
      Deno.exit(2);
    }
    const durations = parseTimingLogs(
      await Promise.all(paths.map((path) => Deno.readTextFile(path))),
    );
    if (Object.keys(durations).length === 0) {
      console.error("No vf-node-file-timing lines found in the logs");
      Deno.exit(1);
    }
    await Deno.writeTextFile(DURATIONS_PATH, formatDurations(durations));
    console.log(`Recorded ${Object.keys(durations).length} file durations`);
  } else if (command === "predict") {
    await predict(Number(flags.shards ?? 4), Number(flags.inner ?? 2));
  } else {
    console.error("Usage: node-durations.ts update <log>... | predict");
    Deno.exit(2);
  }
}
