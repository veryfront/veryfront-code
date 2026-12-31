/**
 * Report when integration-durations.json has drifted from current CI timings.
 *
 *   GH_TOKEN=... deno run --config=scripts/test.deno.json -A \
 *     scripts/test/integration-durations-watch.ts <output-dir>
 *
 * Reads the integration shard logs of the latest successful merge-queue runs,
 * refreshes the table from them, and scores the current and refreshed tables'
 * plans against each run's own times, the refreshed one built from the other
 * runs so it is never scored on its own data. When the refresh would shorten the
 * slowest shard by {@link STALE_SECONDS} or more on average, it writes the
 * refreshed table to `<output-dir>/integration-durations.json` and exits 1, so
 * the scheduled run fails with a summary of what to commit. `--report-only`,
 * for pull requests that change this check, reports drift without failing on
 * it. Errors still fail: too few runs, a failed GitHub call, or logs that
 * measure under 95% of the planned files.
 */
import {
  allocateIntegrationShards,
  estimateIntegrationProfileSeconds,
  INTEGRATION_SHARD_SUITES,
  planSuiteFiles,
  type SuiteFilePlan,
} from "./run-suite.ts";
import {
  parseIntegrationTimingLogs,
  validateTimingCoverage,
} from "./integration-durations.ts";
import currentDurations from "./integration-durations.json" with {
  type: "json",
};

export const INTEGRATION_SHARD_TOTAL = 6;
export const RUNS_TO_READ = 4;
/**
 * Merge-queue runs created this close together usually test nearly the same
 * code on the same runners, so they are not independent samples.
 */
export const MIN_RUN_GAP_MINUTES = 10;
/**
 * Average held-out saving on the slowest shard that makes a refresh worth it.
 * The held-out table comes from runs alongside the one scored, which a
 * committed table never is, so it overstates what a refresh gains later: on
 * 2026-12-31, a 44s held-out saving matched about 20s on the following runs.
 * 60s here is roughly 30s of real gain.
 */
export const STALE_SECONDS = 60;

const SHARD_JOB = /^tests \(integration shard (\d+)\/(\d+)\)$/;

export type ShardLoads = readonly number[];

/** Each shard's estimated seconds, planned with `planned`, costed with `actual`. */
export function shardLoads(
  plans: readonly SuiteFilePlan[],
  planned: Readonly<Record<string, number>>,
  actual: Readonly<Record<string, number>>,
  total = INTEGRATION_SHARD_TOTAL,
): ShardLoads {
  return allocateIntegrationShards(plans, planned, total).map((shard) =>
    shard.reduce(
      (sum, plan) =>
        sum + estimateIntegrationProfileSeconds(
          plan.files,
          actual,
          plan.suite === "integration:cli" ? 25 : 50,
        ),
      0,
    )
  );
}

export interface DriftReport {
  readonly runs: readonly { id: number; current: number; refreshed: number }[];
  readonly averageSaving: number;
  readonly stale: boolean;
  readonly refreshed: Record<string, number>;
  readonly unmeasured: readonly string[];
}

/** Compare the current table with one refreshed from `runLogs`, run by run. */
export function durationDrift(
  plans: readonly SuiteFilePlan[],
  current: Readonly<Record<string, number>>,
  runLogs: readonly { id: number; logs: readonly string[] }[],
): DriftReport {
  const files = new Set(plans.flatMap((plan) => plan.files));
  const planned = (durations: Record<string, number>) =>
    Object.fromEntries(
      Object.entries(durations).filter(([file]) => files.has(file)),
    );
  const refreshed = planned(
    parseIntegrationTimingLogs(runLogs.flatMap((run) => run.logs)),
  );
  validateTimingCoverage(refreshed, [...files]);
  // Score out of sample: a table built from some runs always fits those runs
  // better, so each run is scored with a table built from the others.
  const runs = runLogs.map(({ id, logs }, index) => {
    const actual = parseIntegrationTimingLogs(logs);
    const others = runLogs.filter((_, other) => other !== index);
    const heldOut = planned(
      parseIntegrationTimingLogs(others.flatMap((run) => run.logs)),
    );
    return {
      id,
      current: Math.max(...shardLoads(plans, current, actual)),
      refreshed: Math.max(...shardLoads(plans, heldOut, actual)),
    };
  });
  const averageSaving = runs.reduce(
    (sum, run) => sum + run.current - run.refreshed,
    0,
  ) / runs.length;
  return {
    runs,
    averageSaving,
    stale: averageSaving >= STALE_SECONDS,
    refreshed,
    unmeasured: [...files].filter((file) => !(file in current)).sort((a, b) =>
      a < b ? -1 : Number(a > b)
    ),
  };
}

export function formatDriftSummary(report: DriftReport): string {
  const lines = [
    "## Integration shard durations",
    "",
    "Slowest integration shard on each merge-queue run's own times. The refreshed column uses a table built from the other runs, so it is not scored on its own data:",
    "",
    "| run | current table | refreshed table |",
    "| --- | --- | --- |",
    ...report.runs.map((run) =>
      `| ${run.id} | ${run.current.toFixed(0)}s | ${
        run.refreshed.toFixed(0)
      }s |`
    ),
    "",
    `Average saving: ${
      report.averageSaving.toFixed(0)
    }s (refresh at ${STALE_SECONDS}s or more).`,
    `Planned files missing from the current table: ${report.unmeasured.length}.`,
    "",
    report.stale
      ? "**The table has drifted.** Download the `integration-durations` artifact, replace `scripts/test/integration-durations.json` with it, and open a pull request citing the runs above."
      : "The table is current.",
  ];
  return `${lines.join("\n")}\n`;
}

type GitHubApi = (args: readonly string[]) => Promise<string>;

/**
 * Integration shard logs of the latest successful merge-queue runs with every
 * shard, at least {@link MIN_RUN_GAP_MINUTES} apart.
 */
export async function readRunLogs(
  repository: string,
  api: GitHubApi,
  count = RUNS_TO_READ,
): Promise<{ id: number; logs: string[] }[]> {
  // The API's `status=success` filter can return old runs first, so filter and
  // order the latest merge-queue runs here.
  const { workflow_runs: recent } = JSON.parse(
    await api([
      `repos/${repository}/actions/workflows/cicd.yml/runs?event=merge_group&per_page=100`,
    ]),
  ) as {
    workflow_runs: {
      id: number;
      conclusion: string | null;
      created_at: string;
    }[];
  };
  const candidates = recent
    .filter((run) => run.conclusion === "success")
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const runs: { id: number; logs: string[] }[] = [];
  const taken: number[] = [];
  const gap = MIN_RUN_GAP_MINUTES * 60_000;
  for (const { id, created_at } of candidates) {
    if (runs.length === count) break;
    const created = Date.parse(created_at);
    if (taken.some((time) => Math.abs(time - created) < gap)) continue;
    // `--paginate` prints each page separately, so ask for one JSON line per job.
    const jobs = (await api([
      `repos/${repository}/actions/runs/${id}/jobs?per_page=100`,
      "--paginate",
      "--jq",
      ".jobs[] | {id, name, conclusion} | tojson",
    ])).split("\n").filter(Boolean).map((line) =>
      JSON.parse(line) as { id: number; name: string; conclusion: string }
    );
    const shards = jobs.filter((job) =>
      SHARD_JOB.exec(job.name)?.[2] === String(INTEGRATION_SHARD_TOTAL) &&
      job.conclusion === "success"
    );
    if (shards.length !== INTEGRATION_SHARD_TOTAL) continue;
    taken.push(created);
    runs.push({
      id,
      logs: await Promise.all(
        shards.map((job) =>
          api([
            ESCAPES_FLAG,
            `repos/${repository}/actions/jobs/${job.id}/logs`,
          ])
        ),
      ),
    });
  }
  if (runs.length < count) {
    throw new Error(
      `Found ${runs.length}/${count} successful merge-queue runs with every integration shard, ${MIN_RUN_GAP_MINUTES} minutes apart`,
    );
  }
  return runs;
}

const ESCAPES_FLAG = "--allow-escape-sequences";

async function gh(args: readonly string[]): Promise<string> {
  const result = await new Deno.Command("gh", {
    args: ["api", ...args],
    stderr: "piped",
  }).output();
  const stderr = new TextDecoder().decode(result.stderr);
  // Job logs carry ANSI colour codes, which newer gh refuses to print without
  // this flag; older gh does not know the flag and prints them anyway.
  if (
    !result.success && args.includes(ESCAPES_FLAG) &&
    stderr.includes(`unknown flag: ${ESCAPES_FLAG}`)
  ) {
    return gh(args.filter((arg) => arg !== ESCAPES_FLAG));
  }
  if (!result.success) {
    console.error(stderr);
    throw new Error(`gh api ${args.at(-1)} failed`);
  }
  return new TextDecoder().decode(result.stdout);
}

if (import.meta.main) {
  const reportOnly = Deno.args.includes("--report-only");
  const [outputDir] = Deno.args.filter((arg) => arg !== "--report-only");
  const repository = Deno.env.get("GITHUB_REPOSITORY");
  if (!outputDir || !repository) {
    throw new Error(
      "Usage: GITHUB_REPOSITORY=owner/name integration-durations-watch.ts <output-dir>",
    );
  }
  const plans = await Promise.all(
    INTEGRATION_SHARD_SUITES.map((suite) => planSuiteFiles({ suite })),
  );
  const report = durationDrift(
    plans,
    currentDurations,
    await readRunLogs(repository, gh),
  );
  const summary = formatDriftSummary(report);
  console.log(summary);
  const stepSummary = Deno.env.get("GITHUB_STEP_SUMMARY");
  if (stepSummary) {
    await Deno.writeTextFile(stepSummary, summary, { append: true });
  }
  if (report.stale && !reportOnly) {
    await Deno.mkdir(outputDir, { recursive: true });
    await Deno.writeTextFile(
      `${outputDir}/integration-durations.json`,
      `${JSON.stringify(report.refreshed, null, 2)}\n`,
    );
    console.log(
      `::error title=Integration durations drifted::The refreshed table would shorten the slowest integration shard by ${
        report.averageSaving.toFixed(0)
      }s on average. Commit the integration-durations artifact.`,
    );
    Deno.exit(1);
  }
}
