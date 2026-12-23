/**
 * Audit the seven complete UTC days before today, or before a supplied date.
 * deno run --no-config --allow-run=gh scripts/ci/queue-tree-audit.ts 2026-12-23
 *
 * Read only. The report never changes queue checks or enables reuse.
 */
const repository = "veryfront/veryfront-code";
const dayMs = 86_400_000;

interface Run {
  id: number;
  check_suite_node_id: string;
  conclusion: string | null;
  run_attempt: number;
}

interface Suite {
  id: string;
  observation: {
    nodes: {
      conclusion: string;
      annotations: {
        nodes: { title: string; message: string }[];
        pageInfo: { hasNextPage: boolean };
      };
    }[];
  };
  failures: { nodes: { databaseId: number }[] };
}

// A failed shard can cancel the workflow. Read the underlying checks even
// when the run conclusion is "cancelled". ALL lists newest first, so take
// the oldest failure to link to the shard before its downstream gates.
const query = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on CheckSuite {
      id
      observation: checkRuns(first: 2, filterBy: {
        checkName: "queue tree observation (dry run)", checkType: ALL
      }) {
        nodes {
          conclusion
          annotations(first: 10) { nodes { title message } pageInfo { hasNextPage } }
        }
      }
      failures: checkRuns(last: 1, filterBy: {
        conclusions: [FAILURE, TIMED_OUT, ACTION_REQUIRED, STARTUP_FAILURE], checkType: ALL
      }) { nodes { databaseId } }
    }
  }
}`;

async function github(args: string[]): Promise<unknown> {
  const result = await new Deno.Command("gh", {
    args: ["api", ...args],
    stderr: "inherit",
  }).output();
  if (!result.success) throw new Error("Cannot read GitHub Actions evidence");
  return JSON.parse(new TextDecoder().decode(result.stdout));
}

function observation(suite: Suite): string | undefined {
  const [job] = suite.observation.nodes;
  if (
    suite.observation.nodes.length !== 1 || job?.conclusion !== "SUCCESS" ||
    job.annotations.pageInfo.hasNextPage
  ) return;
  const notices = job.annotations.nodes.filter((note) =>
    note.title === "Queue tree dry run"
  );
  if (notices.length === 1) return notices[0]!.message;
}

export async function auditQueueTrees(before: Date, api = github) {
  const date = (daysAgo: number) =>
    new Date(before.getTime() - daysAgo * dayMs).toISOString().slice(0, 10);
  const window = `${date(7)}..${date(1)}`;
  const pages = await api([
    `repos/${repository}/actions/workflows/cicd.yml/runs?event=merge_group&created=${window}&per_page=100`,
    "--paginate",
    "--slurp",
  ]) as { total_count: number; workflow_runs: Run[] }[];
  const runs = pages.flatMap((page) => page.workflow_runs);
  // A filtered Actions search can stop at 1,000. Never clear a partial week.
  if (
    !pages.length || runs.length >= 1000 ||
    pages.some((page) => page.total_count !== runs.length) ||
    new Set(runs.map((r) => r.id)).size !== runs.length ||
    new Set(runs.map((r) => r.check_suite_node_id)).size !== runs.length
  ) {
    throw new Error("Incomplete or duplicated workflow run list");
  }

  let hits = 0;
  let passedHits = 0;
  let misses = 0;
  const failedHits: { run: number; prRun: number; job?: number }[] = [];
  const inconclusive: number[] = [];
  for (let start = 0; start < runs.length; start += 25) {
    const batch = runs.slice(start, start + 25);
    const result = await api([
      "graphql",
      "-f",
      `query=${query}`,
      ...batch.flatMap((run) => ["-F", `ids[]=${run.check_suite_node_id}`]),
    ]) as { data: { nodes: Suite[] }; errors?: unknown[] };
    if (result.errors?.length) {
      throw new Error("Incomplete check suite response");
    }
    const suites = new Map(result.data.nodes.map((suite) => [suite.id, suite]));
    for (const run of batch) {
      const suite = suites.get(run.check_suite_node_id);
      if (!suite) throw new Error(`Missing check suite for run ${run.id}`);
      // A later successful attempt cannot establish what the first one measured.
      const notice = run.run_attempt === 1 ? observation(suite) ?? "" : "";
      const hit =
        /^would reuse run ([1-9]\d*) \(tree [a-f0-9]{40}\); dry run, full pipeline retained$/
          .exec(notice);
      if (!hit) {
        if (
          notice.startsWith("would not reuse") &&
          notice.endsWith("; full pipeline retained")
        ) {
          misses++;
        } else {
          inconclusive.push(run.id);
        }
        continue;
      }
      hits++;
      const failure = suite.failures.nodes[0];
      if (
        failure ||
        ["failure", "timed_out", "action_required", "startup_failure"].includes(
          run.conclusion ?? "",
        )
      ) {
        failedHits.push({
          run: run.id,
          prRun: Number(hit[1]),
          ...(failure && { job: failure.databaseId }),
        });
      } else if (run.conclusion === "success") {
        passedHits++;
      } else {
        inconclusive.push(run.id);
      }
    }
  }
  return {
    window,
    total: runs.length,
    hits,
    misses,
    hitRatePercent: runs.length
      ? Number((100 * hits / runs.length).toFixed(2))
      : null,
    passedHits,
    failedHits,
    inconclusive,
    verdict: failedHits.length
      ? "blocked"
      : inconclusive.length || !hits
      ? "inconclusive"
      : "clean",
  };
}

if (import.meta.main) {
  const [cutoff] = Deno.args;
  const today = new Date().toISOString().slice(0, 10);
  const before = new Date(cutoff ?? today);
  if (
    Deno.args.length > 1 || !Number.isFinite(before.getTime()) ||
    cutoff && (before.toISOString().slice(0, 10) !== cutoff || cutoff > today)
  ) {
    throw new Error("Supply a UTC date through today in YYYY-MM-DD format");
  }
  console.log(JSON.stringify(await auditQueueTrees(before), null, 2));
}
