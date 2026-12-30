/**
 * Audit the seven complete UTC days before today, or before a supplied date.
 * deno run --no-config --allow-run=gh scripts/ci/queue-tree-audit.ts 2026-12-23
 *
 * Read only. The report never changes queue checks or enables reuse.
 * A clean week needs at least one match and a single observation per entry.
 * Reruns and unfinished matches cannot prove that the original pipeline passed.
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
  const notices = job.annotations.nodes.filter((note) => note.title === "Queue tree dry run");
  if (notices.length === 1) return notices[0]!.message;
}

async function readRuns(window: string, api: typeof github): Promise<Run[]> {
  const pages = await api([
    `repos/${repository}/actions/workflows/cicd.yml/runs?event=merge_group&created=${window}&per_page=100`,
    "--paginate",
    "--slurp",
  ]) as { total_count: number; workflow_runs: Run[] }[];
  const runs = pages.flatMap((page) => page.workflow_runs);
  // Filtered Actions searches stop at 1,000. Split capped windows down to
  // inclusive seconds rather than interpreting a truncated list as a week.
  // GitHub can append an empty page with total_count=0 after the capped pages.
  if (pages.length && pages[0]!.total_count >= 1000) {
    const [from, through] = window.split("..");
    const start = Date.parse(from!);
    const end = Date.parse(
      through!.length === 10 ? `${through}T23:59:59Z` : through!,
    );
    if (start >= end) {
      throw new Error("Workflow search cap reached within one second");
    }
    const middle = Math.floor((start + end) / 2000) * 1000;
    const stamp = (time: number) => new Date(time).toISOString().replace(".000Z", "Z");
    const left = await readRuns(`${stamp(start)}..${stamp(middle)}`, api);
    const right = await readRuns(`${stamp(middle + 1000)}..${stamp(end)}`, api);
    const combined = [...left, ...right];
    if (combined.length !== pages[0]!.total_count) {
      throw new Error("Incomplete or duplicated workflow run list");
    }
    assertUniqueRuns(combined);
    return combined;
  }
  if (
    !pages.length || runs.length >= 1000 ||
    pages.some((page) => page.total_count !== runs.length)
  ) {
    throw new Error("Incomplete or duplicated workflow run list");
  }

  assertUniqueRuns(runs);
  return runs;
}

function assertUniqueRuns(runs: Run[]) {
  if (
    new Set(runs.map((r) => r.id)).size !== runs.length ||
    new Set(runs.map((r) => r.check_suite_node_id)).size !== runs.length
  ) throw new Error("Incomplete or duplicated workflow run list");
}

async function readSuites(batch: Run[], api: typeof github) {
  const result = await api([
    "graphql",
    "-f",
    `query=${query}`,
    ...batch.flatMap((run) => ["-F", `ids[]=${run.check_suite_node_id}`]),
  ]) as { data: { nodes: (Suite | null)[] }; errors?: unknown[] };
  if (result.errors?.length) {
    throw new Error("Incomplete check suite response");
  }
  return new Map(
    result.data.nodes.filter((suite) => suite !== null).map((
      suite,
    ) => [suite.id, suite]),
  );
}

interface Evidence {
  hits: number;
  passedHits: number;
  misses: number;
  failedHits: { run: number; prRun: number; job?: number }[];
  inconclusive: number[];
}

function recordRun(evidence: Evidence, run: Run, suite: Suite) {
  // A later successful attempt cannot establish what the first one measured.
  const notice = run.run_attempt === 1 ? observation(suite) ?? "" : "";
  const hit = /^would reuse run ([1-9]\d*) \(tree [a-f0-9]{40}\); dry run, full pipeline retained$/
    .exec(notice);
  if (!hit) {
    if (
      notice.startsWith("would not reuse") &&
      notice.endsWith("; full pipeline retained")
    ) {
      evidence.misses++;
    } else {
      evidence.inconclusive.push(run.id);
    }
    return;
  }

  evidence.hits++;
  const failure = suite.failures.nodes[0];
  if (
    failure ||
    ["failure", "timed_out", "action_required", "startup_failure"].includes(
      run.conclusion ?? "",
    )
  ) {
    evidence.failedHits.push({
      run: run.id,
      prRun: Number(hit[1]),
      ...(failure && { job: failure.databaseId }),
    });
  } else if (run.conclusion === "success") {
    evidence.passedHits++;
  } else {
    evidence.inconclusive.push(run.id);
  }
}

function verdict({ failedHits, inconclusive, hits }: Evidence) {
  if (failedHits.length) return "blocked";
  if (inconclusive.length || !hits) return "inconclusive";
  return "clean";
}

export async function auditQueueTrees(before: Date, api = github) {
  const date = (daysAgo: number) =>
    new Date(before.getTime() - daysAgo * dayMs).toISOString().slice(0, 10);
  const window = `${date(7)}..${date(1)}`;
  const runs = await readRuns(window, api);
  const evidence: Evidence = {
    hits: 0,
    passedHits: 0,
    misses: 0,
    failedHits: [],
    inconclusive: [],
  };
  for (let start = 0; start < runs.length; start += 25) {
    const batch = runs.slice(start, start + 25);
    const suites = await readSuites(batch, api);
    for (const run of batch) {
      const suite = suites.get(run.check_suite_node_id);
      if (!suite) throw new Error(`Missing check suite for run ${run.id}`);
      recordRun(evidence, run, suite);
    }
  }
  return {
    window,
    total: runs.length,
    ...evidence,
    hitRatePercent: runs.length ? Number((100 * evidence.hits / runs.length).toFixed(2)) : null,
    verdict: verdict(evidence),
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
