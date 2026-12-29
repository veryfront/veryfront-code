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

export function parseIntegrationTimingLogs(
  logs: readonly string[],
): Record<string, number> {
  const durations: Record<string, number> = {};
  for (const log of logs) {
    const totals = new Map<string, number>();
    let serialFile: string | undefined;
    for (const raw of log.split("\n")) {
      // GitHub timestamps and Deno colors are presentation, not test names.
      // deno-lint-ignore no-control-regex
      const line = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\S+Z /, "");
      const header = /^running \d+ tests? from \.\/(.+\.tsx?)$/.exec(line);
      if (header) {
        serialFile = header[1]!;
        if (!totals.has(serialFile)) totals.set(serialFile, 0);
        continue;
      }
      if (/^(?:ok|FAILED) \|/.test(line)) serialFile = undefined;
      const parallel = /^\.\/([^ ]+\.tsx?) => (.+)$/.exec(line);
      const file = parallel?.[1] ?? serialFile;
      const result = parallel?.[2] ?? line;
      if (
        !file || /^\s/.test(result) || result.includes(" => ") ||
        result.split(" ... ").length !== 2
      ) continue;
      const timing = / \.\.\. ok \(((?:[\d.]+(?:µs|ms|s|m))+)\)$/.exec(result);
      if (!timing) continue;
      const scale: Record<string, number> = {
        µs: 0.000001,
        ms: 0.001,
        s: 1,
        m: 60,
      };
      const seconds = [...timing[1]!.matchAll(/([\d.]+)(µs|ms|s|m)/g)]
        .reduce((sum, part) => sum + Number(part[1]) * scale[part[2]!]!, 0);
      totals.set(file, (totals.get(file) ?? 0) + seconds);
    }
    for (const [file, seconds] of totals) {
      durations[file] = Math.max(
        durations[file] ?? 0,
        Math.max(1, Math.round(seconds * 10) / 10),
      );
    }
  }
  return Object.fromEntries(
    Object.entries(durations).sort(([a], [b]) => a < b ? -1 : Number(a > b)),
  );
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
  if (!Object.keys(durations).length) {
    throw new Error("No integration test timings found");
  }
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
