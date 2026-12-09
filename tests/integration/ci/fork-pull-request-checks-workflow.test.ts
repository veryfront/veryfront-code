import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";
import { statusOfNeeds, workflowJobStarts } from "./workflow-condition.ts";

// Fork code never runs in this workflow on `pull_request`: every job skips, and
// the merge-group run of an enqueued fork pull request is the real gate. A
// required check that is skipped counts as passing, so the summary checks skip
// with the jobs they summarize instead of failing on their skipped inputs.

type YamlRecord = Record<string, unknown>;

const WORKFLOW_PATH = new URL("../../../.github/workflows/cicd.yml", import.meta.url);
const REPOSITORY = "veryfront/veryfront-code";
const FORK_GUARD =
  "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)";

// Each summary check and its `if:` before fork pull requests skipped it.
const SUMMARY_CHECKS = {
  tests: { name: "tests (integration)", previous: "${{ always() }}" },
  "quality-gate-merge": {
    name: "quality gate (merge)",
    previous: "${{ always() && github.event_name != 'push' }}",
  },
  "quality-gate-artifact": { name: "quality gate (artifact)", previous: "${{ always() }}" },
} as const;
type SummaryJob = keyof typeof SUMMARY_CHECKS;
const SUMMARY_JOBS = Object.keys(SUMMARY_CHECKS) as SummaryJob[];

interface Event {
  label: string;
  github: Record<string, string>;
}

function pullRequest(label: string, headRepository: string, author = "contributor"): Event {
  return {
    label,
    github: {
      "github.event_name": "pull_request",
      "github.ref": "refs/pull/5766/merge",
      "github.actor": author,
      "github.event.pull_request.head.repo.full_name": headRepository,
      "github.event.pull_request.user.login": author,
    },
  };
}

function nonPullRequest(label: string, eventName: string, ref: string): Event {
  return {
    label,
    github: {
      "github.event_name": eventName,
      "github.ref": ref,
      "github.actor": "maintainer",
      // GitHub has no pull request payload here; a missing property reads as ''.
      "github.event.pull_request.head.repo.full_name": "",
      "github.event.pull_request.user.login": "",
    },
  };
}

const FORK_PULL_REQUEST = pullRequest("fork pull request", "contributor/veryfront-code");
const SAME_REPOSITORY_PULL_REQUEST = pullRequest("same-repository pull request", REPOSITORY);
const DEPENDABOT_PULL_REQUEST = pullRequest(
  "Dependabot pull request",
  REPOSITORY,
  "dependabot[bot]",
);
const MERGE_GROUP = nonPullRequest(
  "merge-group run",
  "merge_group",
  "refs/heads/gh-readonly-queue/main/pr-5766-3ce4947cc8",
);
const PUSH_TO_MAIN = nonPullRequest("push to main", "push", "refs/heads/main");
const DISPATCH_ON_MAIN = nonPullRequest("dispatch on main", "workflow_dispatch", "refs/heads/main");
const TRUSTED_EVENTS = [
  SAME_REPOSITORY_PULL_REQUEST,
  DEPENDABOT_PULL_REQUEST,
  MERGE_GROUP,
  PUSH_TO_MAIN,
  DISPATCH_ON_MAIN,
];

function asRecord(value: unknown, context: string): YamlRecord {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${context} must be an object`,
  );
  return value as YamlRecord;
}

async function readJobs(): Promise<YamlRecord> {
  const workflow = asRecord(parse(await Deno.readTextFile(WORKFLOW_PATH)), "cicd workflow");
  return asRecord(workflow.jobs, "cicd workflow jobs");
}

function jobNeeds(job: YamlRecord): string[] {
  if (job.needs === undefined) return [];
  return typeof job.needs === "string" ? [job.needs] : job.needs as string[];
}

function jobCondition(job: YamlRecord): string | undefined {
  return job.if === undefined ? undefined : String(job.if);
}

/**
 * Expression context for one event. Dependency results come from the
 * simulation; outputs of jobs and repository variables and inputs read as ''.
 */
function expressionContext(event: Event, results: Map<string, string>): Record<string, string> {
  const values: Record<string, string> = {
    "github.repository": REPOSITORY,
    "github.run_attempt": "1",
    ...event.github,
  };
  return new Proxy(values, {
    has: () => true,
    get(target, key) {
      if (typeof key !== "string") return undefined;
      if (key in target) return target[key];
      const result = /^needs\.([\w-]+)\.result$/.exec(key);
      if (result) {
        const dependency = results.get(result[1]!);
        assert(dependency, `${key} is read before its job is simulated`);
        return dependency;
      }
      if (/^(?:needs\.[\w-]+\.outputs|vars|inputs)\./.test(key)) return "";
      throw new Error(`no test value for ${key}`);
    },
  });
}

/**
 * Which jobs start for an event. A job that starts finishes with
 * `outcome(job)`, or success.
 */
function simulate(
  jobs: YamlRecord,
  event: Event,
  outcome: (jobName: string) => string | undefined = () => undefined,
): Map<string, string> {
  const results = new Map<string, string>();
  const visit = (jobName: string, active: Set<string>): string => {
    const known = results.get(jobName);
    if (known) return known;
    assert(!active.has(jobName), `needs cycle at ${jobName}`);
    active.add(jobName);
    const job = asRecord(jobs[jobName], jobName);
    const needs = jobNeeds(job).map((dependency) => visit(dependency, active));
    active.delete(jobName);
    const starts = workflowJobStarts(
      jobCondition(job),
      expressionContext(event, results),
      statusOfNeeds(needs),
    );
    const result = starts ? outcome(jobName) ?? "success" : "skipped";
    results.set(jobName, result);
    return result;
  };
  for (const jobName of Object.keys(jobs)) visit(jobName, new Set());
  return results;
}

function summaryStep(job: YamlRecord): YamlRecord {
  assert(Array.isArray(job.steps), "summary job steps must be an array");
  assertEquals(job.steps.length, 1, "a summary job runs only its result check");
  return asRecord(job.steps[0], "summary step");
}

async function runSummaryStep(
  jobName: SummaryJob,
  dependencyResult: (expression: string) => string,
): Promise<Deno.CommandOutput> {
  const step = summaryStep(asRecord((await readJobs())[jobName], jobName));
  const env = Object.fromEntries(
    Object.entries(asRecord(step.env, `${jobName} env`)).map(([name, expression]) => [
      name,
      name === "REUSED_RUN_ID" ? "" : dependencyResult(String(expression)),
    ]),
  );
  return await new Deno.Command("bash", {
    args: ["-c", String(step.run)],
    env: { ...env, MERGED_COVERAGE_REQUIRED: "true", QLTY_REQUIRED: "true" },
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output();
}

describe("cicd checks on fork pull requests", () => {
  it("runs no job, summary checks included, for a fork pull request", async () => {
    const results = simulate(await readJobs(), FORK_PULL_REQUEST);
    const started = [...results].filter(([, result]) => result !== "skipped").map(([job]) => job);

    assertEquals(started, [], "fork code reaches CI only through the merge queue");
  });

  it("skips the summary checks on fork pull requests and nowhere else", async () => {
    const jobs = await readJobs();
    for (const jobName of SUMMARY_JOBS) {
      const job = asRecord(jobs[jobName], jobName);
      const condition = String(job.if);
      assertEquals(job.name, SUMMARY_CHECKS[jobName].name);
      assertStringIncludes(condition, "always()");
      assertStringIncludes(condition, FORK_GUARD);

      for (const event of [FORK_PULL_REQUEST, ...TRUSTED_EVENTS]) {
        for (const needs of [["success"], ["skipped"], ["failure"], ["cancelled"]]) {
          const context = expressionContext(event, new Map());
          const now = workflowJobStarts(condition, context, statusOfNeeds(needs));
          const before = workflowJobStarts(
            SUMMARY_CHECKS[jobName].previous,
            context,
            statusOfNeeds(needs),
          );
          assertEquals(
            now,
            event === FORK_PULL_REQUEST ? false : before,
            `${jobName} on a ${event.label} with ${needs[0]} dependencies`,
          );
        }
      }
    }
  });

  it("starts every summary check and the jobs it reads in a merge-group run", async () => {
    const jobs = await readJobs();
    const results = simulate(jobs, MERGE_GROUP);
    for (const jobName of SUMMARY_JOBS) {
      assertEquals(results.get(jobName), "success", `${jobName} must run in the merge queue`);
      for (const dependency of jobNeeds(asRecord(jobs[jobName], jobName))) {
        assertEquals(
          results.get(dependency),
          "success",
          `${jobName} must read a ${dependency} that ran in the merge queue`,
        );
      }
    }
  });

  it("starts every summary check for a failed or skipped dependency in a merge-group run", async () => {
    const jobs = await readJobs();
    for (const jobName of SUMMARY_JOBS) {
      for (const dependency of jobNeeds(asRecord(jobs[jobName], jobName))) {
        for (const result of ["failure", "skipped", "cancelled"]) {
          const results = simulate(
            jobs,
            MERGE_GROUP,
            (name) => name === dependency ? result : undefined,
          );
          assertEquals(
            results.get(jobName),
            "success",
            `${jobName} must start when ${dependency} finished with ${result}`,
          );
        }
      }
    }
  });

  it("fails every summary check closed on the skipped results a fork pull request produces", async () => {
    for (const jobName of SUMMARY_JOBS) {
      const passing = await runSummaryStep(jobName, () => "success");
      assertEquals(passing.code, 0, `${jobName} passes when every dependency succeeds`);

      for (const result of ["skipped", "failure", "cancelled"]) {
        const output = await runSummaryStep(jobName, () => result);
        assertEquals(output.code, 1, `${jobName} must fail when its dependencies are ${result}`);
        assertStringIncludes(new TextDecoder().decode(output.stdout), `finished with ${result}`);
      }
    }
  });
});
