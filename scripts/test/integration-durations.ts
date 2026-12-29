/**
 * Refresh integration-durations.json from successful integration shard job logs:
 * deno run --config=scripts/test.deno.json --allow-read --allow-write \
 *   scripts/test/integration-durations.ts <job-log>...
 *
 * Sum top-level test durations per file, excluding nested steps (already counted
 * by their parent). Parallel Deno output prefixes each result with its file;
 * serial batches identify the file with a `running ... from` header instead.
 */
import { planSuiteFiles } from "./run-suite.ts";

const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function resultSeconds(result: string): number | undefined {
  if (
    /^\s/.test(result) || result.includes(" => ") ||
    result.split(" ... ").length !== 2
  ) return undefined;
  const timing = / \.\.\. ok \(((?:[\d.]+(?:µs|ms|s|m))+)\)$/.exec(result);
  if (!timing) return undefined;
  const scale: Record<string, number> = {
    µs: 0.000001,
    ms: 0.001,
    s: 1,
    m: 60,
  };
  return [...timing[1]!.matchAll(/([\d.]+)(µs|ms|s|m)/g)]
    .reduce((sum, part) => sum + Number(part[1]) * scale[part[2]!]!, 0);
}

function parseTimingLog(log: string): Map<string, number> {
  const totals = new Map<string, number>();
  let serialFile: string | undefined;
  for (const raw of log.split("\n")) {
    const line = raw.replace(ANSI_COLOR, "").replace(/^\S+Z /, "");
    const header = /^running \d+ tests? from \.\/(.+\.tsx?)$/.exec(line);
    if (header) {
      serialFile = header[1]!;
      if (!totals.has(serialFile)) totals.set(serialFile, 0);
      continue;
    }
    if (/^(?:ok|FAILED) \|/.test(line)) serialFile = undefined;
    const parallel = /^\.\/([^ ]+\.tsx?) => (.+)$/.exec(line);
    const file = parallel?.[1] ?? serialFile;
    const seconds = resultSeconds(parallel?.[2] ?? line);
    if (file && seconds !== undefined) {
      totals.set(file, (totals.get(file) ?? 0) + seconds);
    }
  }
  return totals;
}

export function parseIntegrationTimingLogs(
  logs: readonly string[],
): Record<string, number> {
  const durations: Record<string, number> = {};
  for (const log of logs) {
    for (const [file, seconds] of parseTimingLog(log)) {
      durations[file] = Math.max(
        durations[file] ?? 0,
        Math.max(0.01, Math.round(seconds * 100) / 100),
      );
    }
  }
  return Object.fromEntries(
    Object.entries(durations).sort(([a], [b]) => a < b ? -1 : Number(a > b)),
  );
}

/** Refuse an incomplete refresh rather than replace the table with one shard. */
export function validateTimingCoverage(
  durations: Readonly<Record<string, number>>,
  files: readonly string[],
): void {
  const measured = files.filter((file) => file in durations).length;
  if (measured / files.length < 0.95 || files.length === 0) {
    throw new Error(
      `Insufficient timing coverage: ${measured}/${files.length}. Supply all successful shard logs.`,
    );
  }
}

if (import.meta.main) {
  if (!Deno.args.length) {
    throw new Error("Expected successful integration shard job logs");
  }
  const measured = parseIntegrationTimingLogs(
    await Promise.all(Deno.args.map((path) => Deno.readTextFile(path))),
  );
  const plans = await Promise.all(
    (["integration:legacy-tests-root", "integration:cli"] as const).map((
      suite,
    ) => planSuiteFiles({ suite })),
  );
  const files = new Set(plans.flatMap((plan) => plan.files));
  const durations = Object.fromEntries(
    Object.entries(measured).filter(([file]) => files.has(file)),
  );
  validateTimingCoverage(durations, [...files]);
  await Deno.writeTextFile(
    new URL("./integration-durations.json", import.meta.url),
    `${JSON.stringify(durations, null, 2)}\n`,
  );
  console.log(
    `Recorded ${
      Object.keys(durations).length
    }/${files.size} integration file durations`,
  );
}
