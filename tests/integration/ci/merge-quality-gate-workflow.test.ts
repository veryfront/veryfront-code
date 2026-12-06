import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";
import { inlinePublicPoolJobs } from "../../../scripts/ci/public-pool-jobs.ts";
import { normalizeLcovSourcePaths } from "../../../scripts/test/coverage-ci.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";

type YamlRecord = Record<string, unknown>;

const WORKFLOW_PATH = new URL(
  "../../../.github/workflows/cicd.yml",
  import.meta.url,
);
// Cancellation runs from an immutable main commit, never the queued revision.
const TRUSTED_CANCELLATION_WORKFLOW =
  "veryfront/veryfront-code/.github/workflows/cancel-failed-merge-group.yml@03903775fbf92852f23cccc1ba6243192042ff64";
const REQUIRED_DEPENDENCIES = [
  "ci",
  "coverage",
  "tests",
  "tests-node",
  "tests-node-sandbox",
  "tests-bun",
  "tests-binary-e2e",
  "tests-e2e-rsc-browser",
  "sonar-quality-gate",
  "tested-run",
] as const;
const RESULT_ENV = {
  SOURCE_CHECKS_RESULT: "${{ needs.ci.result }}",
  COVERAGE_RESULT: "${{ needs.coverage.result }}",
  SONAR_RESULT: "${{ needs.sonar-quality-gate.result }}",
  INTEGRATION_TESTS_RESULT: "${{ needs.tests.result }}",
  NODE_RUNTIME_TESTS_RESULT: "${{ needs.tests-node.result }}",
  NODE_SANDBOX_TESTS_RESULT: "${{ needs.tests-node-sandbox.result }}",
  BUN_RUNTIME_TESTS_RESULT: "${{ needs.tests-bun.result }}",
  BINARY_E2E_RESULT: "${{ needs.tests-binary-e2e.result }}",
  RSC_BROWSER_E2E_RESULT: "${{ needs.tests-e2e-rsc-browser.result }}",
} as const;
const SONAR_REQUIRED_CONDITION =
  "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && (github.event_name != 'pull_request' || github.event.pull_request.user.login != 'dependabot[bot]')";
const SONAR_REQUIRED_EXPRESSION = `\${{ ${SONAR_REQUIRED_CONDITION} }}`;
const SONAR_COVERAGE_JOB_EXPRESSION =
  `\${{ !cancelled() && (needs.tested-run.outputs.reuse != 'true' || needs.version-check.outputs.is_stable != 'false') && (needs.tested-run.outputs.reuse == 'true' || (needs.coverage-shards.result == 'success' && needs.coverage-node-executor.result == 'success' && needs.coverage-integration-client.result == 'success')) && needs.source-coverage-context-ownership.result == 'success' && needs.source-coverage-connected-local.result == 'success' && (${SONAR_REQUIRED_CONDITION}) }}`;
const SONAR_JOB_EXPRESSION =
  `\${{ !cancelled() && (needs.tested-run.outputs.reuse != 'true' || needs.version-check.outputs.is_stable != 'false') && needs.sonar-coverage.result == 'success' && (${SONAR_REQUIRED_CONDITION}) }}`;
const MAIN = "github.ref == 'refs/heads/main'";
const MAIN_WITHOUT_MAINTENANCE = `${MAIN} && inputs.maintenance_release_number == ''`;
const MAINTENANCE =
  "(github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != '' && startsWith(github.ref, 'refs/heads/maintenance/rc.'))";
const MAIN_OR_MAINTENANCE = `(${MAIN_WITHOUT_MAINTENANCE}) || ${MAINTENANCE}`;
const REUSED_RUN_ID_EXPRESSION =
  "${{ needs.tested-run.outputs.reuse == 'true' && needs.tested-run.outputs.run_id || '' }}";
const TESTED_RUN_ID_EXPRESSION = "${{ needs.tested-run.outputs.run_id || github.run_id }}";
const TESTED_RUN_DOWNLOAD = {
  "run-id": TESTED_RUN_ID_EXPRESSION,
  "github-token": "${{ github.token }}",
};
const SONAR_GATE_JOB_EXPRESSION = `\${{ always() && ${SONAR_REQUIRED_CONDITION} }}`;
const SONAR_JOB_TIMEOUT_MINUTES = 28;
const SONAR_JOB_TIMEOUT_EXPRESSION =
  "${{ (github.event_name == 'push' || github.event_name == 'workflow_dispatch') && 85 || 28 }}";
const SONAR_QUALITY_GATE_TIMEOUT_SECONDS = 1200;
const SONAR_CHECK_NAME = "SonarQube Cloud quality gate";
const SONAR_SCAN_CHECK_NAME = "SonarQube Cloud scan";
const MERGE_QUEUE_RESPONSE_TIMEOUT_MINUTES = 70;
const MERGE_QUEUE_SCHEDULING_HEADROOM_MINUTES = 8;
// tested-run waits for a queue run only on main. In a merge-queue run every
// step skips and the job finishes within seconds of starting.
const MERGE_QUEUE_JOB_MINUTES: Record<string, number> = { "tested-run": 0 };

function asRecord(value: unknown, context: string): YamlRecord {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${context} must be an object`,
  );
  return value as YamlRecord;
}

async function readWorkflow(): Promise<YamlRecord> {
  const workflow = asRecord(
    parse(await Deno.readTextFile(WORKFLOW_PATH)),
    "cicd workflow",
  );
  return { ...workflow, jobs: await inlinePublicPoolJobs(workflow) };
}

async function readRepoFile(path: string): Promise<string> {
  return await Deno.readTextFile(new URL(`../../../${path}`, import.meta.url));
}

function parseProperties(content: string): Map<string, string> {
  const properties = new Map<string, string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
    assert(separator > 0, `invalid property line: ${line}`);
    properties.set(
      line.slice(0, separator).trim(),
      line.slice(separator + 1).trim(),
    );
  }

  return properties;
}

function jobNeeds(job: YamlRecord, context: string): string[] {
  if (job.needs === undefined) return [];
  if (typeof job.needs === "string") return [job.needs];
  assert(
    Array.isArray(job.needs),
    `${context} needs must be a string or array`,
  );
  assert(
    job.needs.every((dependency) => typeof dependency === "string"),
    `${context} needs entries must be job names`,
  );
  return job.needs as string[];
}

function longestJobPathMinutes(
  jobs: YamlRecord,
  jobName: string,
  memo = new Map<string, number>(),
  active = new Set<string>(),
): number {
  const cached = memo.get(jobName);
  if (cached !== undefined) return cached;
  assert(
    !active.has(jobName),
    `workflow jobs must not contain a needs cycle at ${jobName}`,
  );

  const job = asRecord(jobs[jobName], `${jobName} job`);
  // This traversal models merge-queue execution, never the main-only scan budget.
  const configuredTimeout = job["timeout-minutes"] === SONAR_JOB_TIMEOUT_EXPRESSION
    ? SONAR_JOB_TIMEOUT_MINUTES
    : Number(job["timeout-minutes"]);
  assert(
    Number.isFinite(configuredTimeout) && configuredTimeout > 0,
    `${jobName} must have a positive timeout-minutes value`,
  );
  const timeout = MERGE_QUEUE_JOB_MINUTES[jobName] ?? configuredTimeout;

  active.add(jobName);
  const dependencies = jobNeeds(job, `${jobName} job`);
  const dependencyMinutes = dependencies.length === 0 ? 0 : Math.max(
    ...dependencies.map((dependency) => longestJobPathMinutes(jobs, dependency, memo, active)),
  );
  active.delete(jobName);

  const total = timeout + dependencyMinutes;
  memo.set(jobName, total);
  return total;
}

async function readMergeGate(): Promise<YamlRecord> {
  const workflow = await readWorkflow();
  const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
  return asRecord(jobs["quality-gate-merge"], "merge quality gate job");
}

async function readSonarGate(): Promise<YamlRecord> {
  const workflow = await readWorkflow();
  const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
  return asRecord(
    jobs["sonar-quality-gate"],
    "SonarQube Cloud quality gate job",
  );
}

function gateStep(job: YamlRecord): YamlRecord {
  assert(Array.isArray(job.steps), "merge quality gate steps must be an array");
  const step = job.steps.find((value) =>
    asRecord(value, "merge quality gate step").name ===
      "Require merge correctness dependencies"
  );
  assert(step, "merge quality gate must require its dependencies");
  return asRecord(step, "merge quality gate result step");
}

function sonarGateStep(job: YamlRecord): YamlRecord {
  assert(
    Array.isArray(job.steps),
    "SonarQube Cloud quality gate steps must be an array",
  );
  const step = job.steps.find((value) =>
    asRecord(value, "SonarQube Cloud quality gate step").name ===
      "Require server-side quality gate"
  );
  assert(step, "SonarQube Cloud quality gate must require the scanner result");
  return asRecord(step, "SonarQube Cloud quality gate result step");
}

async function runGate(
  overrides: Partial<Record<keyof typeof RESULT_ENV, string>> = {},
  options: { sonarRequired?: boolean; reusedRunId?: string } = {},
): Promise<Deno.CommandOutput> {
  const job = await readMergeGate();
  const step = gateStep(job);
  const env = Object.fromEntries(
    Object.keys(RESULT_ENV).map((name) => {
      const resultName = name as keyof typeof RESULT_ENV;
      return [resultName, overrides[resultName] ?? "success"];
    }),
  );
  return await new Deno.Command("bash", {
    args: ["-c", String(step.run)],
    env: {
      ...env,
      SONAR_REQUIRED: String(options.sonarRequired ?? true),
      REUSED_RUN_ID: options.reusedRunId ?? "",
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

async function runSonarGate(
  sonarResult: string,
): Promise<Deno.CommandOutput> {
  const step = sonarGateStep(await readSonarGate());
  return await new Deno.Command("bash", {
    args: ["-c", String(step.run)],
    env: {
      SONAR_RESULT: sonarResult,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

describe("merge quality gate workflow", () => {
  it("runs fixture generator regressions in the script task and required source checks", async () => {
    const config = JSON.parse(await readRepoFile("deno.json"));
    assertStringIncludes(
      config.tasks["test:scripts"],
      " scripts/generate-runs-fixtures.test.ts",
    );
    const jobs = asRecord((await readWorkflow()).jobs, "workflow jobs");
    const sourceChecks = asRecord(jobs.ci, "source checks");
    const steps = sourceChecks.steps as YamlRecord[];
    const fixtureStep = steps.find((step) =>
      step.run === "deno task test:file scripts/generate-runs-fixtures.test.ts"
    );
    assert(
      fixtureStep,
      "source checks must execute the fixture generator suite",
    );
    assertEquals(fixtureStep.if, "${{ matrix.check == 'typecheck' }}");
    const gate = asRecord(jobs["quality-gate-merge"], "merge quality gate");
    assert((gate.needs as string[]).includes("ci"));
  });

  it("runs all integration and CLI files across three duration-balanced shards", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "jobs");
    const integration = asRecord(jobs["tests-integration"], "integration");
    const strategy = asRecord(integration.strategy, "strategy");
    const matrix = asRecord(strategy.matrix, "matrix");
    assertEquals(matrix.shard, [1, 2, 3]);
    assertEquals(integration.name, "tests (integration shard ${{ matrix.shard }}/3)");
    const steps = integration.steps as YamlRecord[];
    const run = steps.find((step) => step.name === "Run integration shard")!;
    assertEquals(run.if, undefined);
    assertStringIncludes(String(run.run), "planIntegrationShard({ index, total: 3 })");
    assertStringIncludes(String(run.run), "DENO_SUITE_PROFILES[suite]");
    assertStringIncludes(String(run.run), "buildDenoSuiteCommandArgs(suite, files");
    // The shard must execute the reviewed dependency graph, not resolve new
    // transitive versions that can conflict with the dependency-age policy.
    assertStringIncludes(String(run.run), 'passthroughArgs: ["--frozen"]');
    assertEquals(String(run.run).includes("--no-lock"), false);
    assertStringIncludes(String(run.run), "buildTestProcessEnv(Deno.env.toObject(), profile.env)");
    assertStringIncludes(String(run.run), "if (!status.success) Deno.exit(status.code)");
    const aggregate = asRecord(jobs.tests, "integration aggregate");
    assertEquals(aggregate.name, "tests (integration)");
    assertEquals(aggregate.needs, ["tested-run", "tests-integration"]);
  });

  it("scans queue commits as PRs and rejects invalid queue refs", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "jobs");
    const scan = asRecord(jobs.sonar, "Sonar job");
    const steps = scan.steps as YamlRecord[];
    const step = steps.find((step) => step.id === "sonar-scan")!;
    const dir = await makeTempDir();
    try {
      await Deno.writeTextFile(`${dir}/node`, '#!/bin/sh\nprintf "%s" "$INPUT_ARGS"\n');
      await Deno.chmod(`${dir}/node`, 0o755);
      await Deno.writeTextFile(
        `${dir}/timeout`,
        '#!/bin/sh\nlimit=1590s\ncase "$SONAR_EVENT_NAME" in push|workflow_dispatch) limit=2280s;; esac\n[ "$1" = "--signal=TERM" ] && [ "$2" = "--kill-after=30s" ] && [ "$3" = "$limit" ] || exit 99\nshift 3\nexec "$@"\n',
      );
      await Deno.chmod(`${dir}/timeout`, 0o755);
      await Deno.writeTextFile(`${dir}/uptime`, "1000.00 0.00\n");
      const ref = "gh-readonly-queue/main/pr-4910-abcdef012345";
      for (
        const [event, branch, expected, code] of [
          [
            "merge_group",
            ref,
            `-Dsonar.pullrequest.key=4910 -Dsonar.pullrequest.branch=${ref} -Dsonar.pullrequest.base=main`,
            0,
          ],
          ["pull_request", "feature/test", "", 0],
          ["push", "main", "", 0],
          ["workflow_dispatch", "maintenance/rc.123", "", 0],
          ["merge_group", "main", "Invalid merge queue ref", 1],
          [
            "merge_group",
            "gh-readonly-queue/main/pr-4910-bad;echo unsafe",
            "Invalid merge queue ref",
            1,
          ],
        ] as const
      ) {
        const output = await new Deno.Command("bash", {
          args: [
            "-c",
            'PATH="$FIXTURE_BIN_DIR:$PATH"\n' +
            String(step.run).replaceAll("/proc/uptime", `${dir}/uptime`),
          ],
          env: {
            FIXTURE_BIN_DIR: dir,
            RUNNER_TEMP: dir,
            SONAR_EVENT_NAME: event,
            SONAR_JOB_DEADLINE: ["push", "workflow_dispatch"].includes(event) ? "6040" : "2620",
            SONAR_REF_NAME: branch,
            INPUT_ARGS: "",
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, code);
        const log = new TextDecoder().decode(output.stdout);
        assertEquals(
          log,
          code === 0
            ? `Sonar scan attempt 1 of 2\n${expected}`
            : "::error::Invalid merge queue ref for Sonar PR analysis\n",
        );
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("exposes one stable check name for branch protection", async () => {
    const gate = await readMergeGate();

    assertEquals(gate.name, "quality gate (merge)");
  });

  it("reports the same gate on pull requests and merge queue runs", async () => {
    const workflow = await readWorkflow();
    const triggers = asRecord(workflow.on, "cicd workflow triggers");

    assert("pull_request" in triggers, "workflow must run for pull requests");
    assert(
      "merge_group" in triggers,
      "workflow must run for merge queue entries",
    );
  });

  it("shows merge-queue CI status without including release failures in the README badge", async () => {
    const readme = await readRepoFile("README.md");

    assertStringIncludes(
      readme,
      "actions/workflows/cicd.yml/badge.svg?event=merge_group",
    );
    assertEquals(
      readme.includes("actions/workflows/cicd.yml/badge.svg?branch=main"),
      false,
    );
  });

  it("always reads every required dependency result", async () => {
    const gate = await readMergeGate();
    const step = gateStep(gate);

    assertEquals(gate.needs, REQUIRED_DEPENDENCIES);
    assertEquals(gate.if, "${{ always() && github.event_name != 'push' }}");
    assertEquals(
      asRecord(step.env, "merge quality gate result env"),
      {
        REUSED_RUN_ID: REUSED_RUN_ID_EXPRESSION,
        SONAR_REQUIRED: SONAR_REQUIRED_EXPRESSION,
        ...RESULT_ENV,
      },
    );
  });

  it("keeps Sonar execution and merge-gate enforcement on the same trust condition", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
    const sonar = asRecord(jobs.sonar, "sonar job");
    const sonarGate = asRecord(
      jobs["sonar-quality-gate"],
      "SonarQube Cloud quality gate job",
    );
    const sonarGateEnv = asRecord(
      sonarGateStep(sonarGate).env,
      "SonarQube Cloud quality gate env",
    );
    const gate = asRecord(jobs["quality-gate-merge"], "merge quality gate job");
    const step = gateStep(gate);
    const gateEnv = asRecord(step.env, "merge quality gate result env");

    assertEquals(sonar.if, SONAR_JOB_EXPRESSION);
    assertEquals(
      asRecord(jobs["sonar-coverage"], "sonar coverage job").if,
      SONAR_COVERAGE_JOB_EXPRESSION,
    );
    assertEquals(sonarGate.if, SONAR_GATE_JOB_EXPRESSION);
    assertEquals(
      sonarGateEnv.SONAR_RESULT,
      "${{ needs.tested-run.outputs.reuse == 'true' && needs.version-check.outputs.is_stable == 'false' && needs.sonar-main.result || needs.sonar.result }}",
    );
    assertEquals(gateEnv.SONAR_REQUIRED, SONAR_REQUIRED_EXPRESSION);
  });

  it("makes the required Sonar check wait for the server-side quality gate", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
    const sonar = asRecord(jobs.sonar, "sonar job");
    const sonarGate = asRecord(
      jobs["sonar-quality-gate"],
      "SonarQube Cloud quality gate job",
    );
    assertEquals(sonar.name, SONAR_SCAN_CHECK_NAME);
    assertEquals(sonarGate.name, SONAR_CHECK_NAME);
    assertEquals(sonarGate.needs, ["sonar", "sonar-main", "tested-run", "version-check"]);
    assertEquals(sonarGate.if, SONAR_GATE_JOB_EXPRESSION);
    const sonarProperties = parseProperties(
      await readRepoFile("sonar-project.properties"),
    );

    assertEquals(sonar["timeout-minutes"], SONAR_JOB_TIMEOUT_EXPRESSION);
    assertEquals(
      asRecord(jobs["sonar-main"], "reused main Sonar job")["timeout-minutes"],
      SONAR_JOB_TIMEOUT_EXPRESSION,
    );
    assertEquals(
      sonarProperties.get("sonar.qualitygate.wait"),
      "true",
    );
    assertEquals(
      sonarProperties.get("sonar.qualitygate.timeout"),
      String(SONAR_QUALITY_GATE_TIMEOUT_SECONDS),
    );
  });

  it("makes the canonical Sonar check fail closed for required analysis", async () => {
    assertEquals((await runSonarGate("success")).code, 0);
    for (const result of ["failure", "skipped", "cancelled"]) {
      assertEquals(
        (await runSonarGate(result)).code,
        1,
        `required Sonar result ${result} must fail the canonical check`,
      );
    }
  });

  it("imports one normalized merged coverage report with pinned actions and no private-measures API", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
    const producer = asRecord(jobs["sonar-coverage"], "sonar coverage job");
    assert(
      Array.isArray(producer.steps),
      "sonar coverage steps must be an array",
    );
    const producerSteps = producer.steps.map((step) => asRecord(step, "sonar coverage step"));
    const downloadIndex = producerSteps.findIndex((step) =>
      step.name === "Download unit coverage lcov files"
    );
    const nativeDownloadIndex = producerSteps.findIndex((step) =>
      step.name === "Download native executor coverage lcov"
    );
    const clientDownloadIndex = producerSteps.findIndex((step) =>
      step.name === "Download integration client coverage lcov"
    );
    const setupIndex = producerSteps.findIndex((step) =>
      step.uses === "./.github/actions/setup-deno"
    );
    const mergeIndex = producerSteps.findIndex((step) =>
      step.name === "Merge coverage reports for SonarQube"
    );
    const uploadIndex = producerSteps.findIndex((step) =>
      step.name === "Upload merged Sonar coverage"
    );
    const coverageScript = await readRepoFile("scripts/test/coverage-ci.ts");

    assertEquals(asRecord(producer.permissions, "sonar coverage permissions"), {
      actions: "read",
      contents: "read",
    });
    assertEquals(asRecord(producerSteps[downloadIndex].with, "unit coverage options"), {
      path: "coverage-profiles",
      pattern: "coverage-shard-*",
      ...TESTED_RUN_DOWNLOAD,
    });
    assertEquals(producer.needs, [
      "tested-run",
      "version-check",
      "coverage-shards",
      "coverage-node-executor",
      "coverage-integration-client",
      "source-coverage-context-ownership",
      "source-coverage-connected-local",
    ]);
    assert(
      downloadIndex >= 0,
      "sonar coverage must download the coverage artifacts",
    );
    assert(
      nativeDownloadIndex > downloadIndex,
      "sonar coverage must download native coverage",
    );
    assert(clientDownloadIndex > nativeDownloadIndex);
    assertEquals(
      asRecord(
        producerSteps[nativeDownloadIndex].with,
        "native coverage download options",
      ),
      {
        name: "coverage-native-executor",
        path: "coverage-profiles/coverage-native-executor",
        ...TESTED_RUN_DOWNLOAD,
      },
    );
    assertEquals(
      asRecord(
        producerSteps[clientDownloadIndex].with,
        "integration client coverage options",
      ),
      {
        name: "coverage-integration-client",
        path: "coverage-profiles/coverage-integration-client",
        ...TESTED_RUN_DOWNLOAD,
      },
    );
    assert(
      setupIndex > clientDownloadIndex,
      "sonar coverage must install pinned Deno after downloading coverage",
    );
    assert(
      mergeIndex > setupIndex,
      "sonar coverage must merge and normalize every report before upload",
    );
    const mergeRun = String(producerSteps[mergeIndex].run);
    assertStringIncludes(
      mergeRun,
      "deno task coverage:ci:merge -- --threshold=0",
    );
    assertStringIncludes(mergeRun, "coverage-profiles/coverage-shard-*");
    assertStringIncludes(
      mergeRun,
      "coverage-profiles/coverage-native-executor",
    );
    assertStringIncludes(
      mergeRun,
      "coverage-profiles/coverage-integration-client",
    );
    assert(
      !producerSteps.some((step) => step.name === "Normalize lcov paths"),
      "sonar coverage path normalization must stay inside the merge task",
    );
    assertStringIncludes(
      coverageScript,
      "export function normalizeLcovSourcePaths",
    );
    assertStringIncludes(
      coverageScript,
      String.raw`/^\/home\/runner\/_?work\/([^/]+)\/\1\/(.+)$/`,
    );
    assertStringIncludes(
      coverageScript,
      "function githubWorkspaceRoots",
    );
    assertEquals(
      normalizeLcovSourcePaths(
        [
          "SF:/home/runner/.cache/veryfront/veryfront-mdx-esm/v0-1-1271/id-project/src/app/page.tsx.v0-1-1271.12345678.mjs",
          "DA:1,99",
          "end_of_record",
          "SF:/home/runner/.cache/veryfront/src/app/page.tsx.mjs",
          "DA:2,7",
          "end_of_record",
          "SF:/home/runner/_work/veryfront-code/veryfront-code/src/eval/runner.ts",
          "DA:3,5",
          "end_of_record",
        ].join("\n"),
        ["/local/checkout"],
        (path) => path === "src/eval/runner.ts",
      ),
      [
        "SF:src/eval/runner.ts",
        "DA:3,5",
        "end_of_record",
      ].join("\n"),
    );
    assertStringIncludes(
      coverageScript,
      "normalizeLcovArtifacts(",
    );
    assertStringIncludes(
      coverageScript,
      "checkoutSourceExists",
    );
    assertStringIncludes(
      coverageScript,
      "LCOV source path does not exist in the project",
    );
    assert(
      uploadIndex > mergeIndex,
      "sonar coverage must upload the normalized report",
    );
    assertEquals(
      asRecord(
        producerSteps[uploadIndex].with,
        "merged coverage upload options",
      ),
      {
        name: "coverage-sonar",
        path: "coverage/lcov.info",
        "retention-days": 1,
      },
    );
    assertEquals(
      JSON.stringify(producer).includes("secrets."),
      false,
      "the job that runs repository code must not receive secrets",
    );

    const sonar = asRecord(jobs.sonar, "sonar job");
    assert(Array.isArray(sonar.steps), "sonar steps must be an array");
    const steps = sonar.steps.map((step) => asRecord(step, "sonar step"));
    assertEquals(sonar.needs, ["sonar-coverage", "tested-run", "version-check"]);
    const clock = steps[0];
    assertEquals(clock.name, "Record the monotonic Sonar job deadline");
    assertEquals(clock.id, "sonar-clock");
    assertEquals(clock.shell, "bash");
    assertEquals(clock.uses, undefined);
    assertEquals(clock.env, { SONAR_EVENT_NAME: "${{ github.event_name }}" });
    assertEquals(
      clock.run,
      `set -euo pipefail
read -r uptime _ < /proc/uptime
job_started=\${uptime%%.*}
case "$SONAR_EVENT_NAME" in
  push|workflow_dispatch) job_seconds=$((85 * 60)) ;;
  *) job_seconds=$((28 * 60)) ;;
esac
# Leave one minute for the gate fold, action post steps and job cleanup.
echo "deadline=$((job_started + job_seconds - 60))" >> "$GITHUB_OUTPUT"
`,
    );
    const sonarDownloadIndex = steps.findIndex((step) =>
      step.name === "Download merged Sonar coverage"
    );
    const scanIndex = steps.findIndex((step) =>
      step.name === "Scan with one Sonar server-error retry"
    );
    assertEquals(
      asRecord(
        steps[sonarDownloadIndex].with,
        "merged coverage download options",
      ),
      {
        name: "coverage-sonar",
        path: "coverage",
      },
    );
    assert(
      scanIndex > sonarDownloadIndex,
      "sonar must scan after downloading merged coverage",
    );
    const fetchIndex = steps.findIndex((step) =>
      step.name ===
        "Fetch the pinned official Sonar action outside the scan workspace"
    );
    const nodeIndex = steps.findIndex((step) =>
      step.name === "Set up Node for the pinned Sonar action"
    );
    assert(
      nodeIndex > sonarDownloadIndex && fetchIndex > nodeIndex &&
        scanIndex > fetchIndex,
    );
    assertEquals(asRecord(steps[nodeIndex].with, "Sonar Node inputs"), {
      "node-version": "24",
    });
    const fetchStep = steps[fetchIndex];
    assertEquals(fetchStep.shell, "bash");
    assertEquals(
      fetchStep.env,
      undefined,
      "fetching the official action receives no secrets",
    );
    assertEquals(
      fetchStep.run,
      `set -euo pipefail
action_dir="$RUNNER_TEMP/sonarqube-scan-action"
action_ref=SonarSource/sonarqube-scan-action@22918119ff8e1ca75a623e15c8296b6ea4fbe28f # v8.2.1
action_repository="\${action_ref%@*}"
action_sha="\${action_ref##*@}"
git init "$action_dir"
git -C "$action_dir" fetch --depth=1 "https://github.com/$action_repository.git" "$action_sha"
test "$(git -C "$action_dir" rev-parse FETCH_HEAD)" = "$action_sha"
git -C "$action_dir" checkout --detach FETCH_HEAD
`,
      "the fetch shell must run only the reviewed pinned upstream checkout",
    );
    const scanStep = steps[scanIndex];
    assertEquals(scanStep.shell, "bash");
    assertEquals(scanStep["continue-on-error"], undefined);
    assertEquals(
      scanStep.run,
      `set -euo pipefail
# Queue scans replace the originating PR decoration, never main.
# PR mode reuses the analysis cache for the exact queue checkout.
if [ "$SONAR_EVENT_NAME" = "merge_group" ]; then
  if [[ ! "$SONAR_REF_NAME" =~ ^gh-readonly-queue/main/pr-([0-9]+)-[0-9a-f]+$ ]]; then
    echo "::error::Invalid merge queue ref for Sonar PR analysis"
    exit 1
  fi
  export INPUT_ARGS="-Dsonar.pullrequest.key=\${BASH_REMATCH[1]} -Dsonar.pullrequest.branch=$SONAR_REF_NAME -Dsonar.pullrequest.base=main"
fi
# Preserve the official action and its signature verification. Only a
# failed Compute Engine task or a scanner exit 3 from a report upload
# that timed out (or got a 502/503/504 from api/ce/submit) before any
# quality gate result may retry; a red quality gate, crash, OOM or
# other exit never does.
write_sonar_summary() {
  [ -n "\${GITHUB_STEP_SUMMARY:-}" ] || return 0
  {
    echo '### Sonar scanner output (last 200 non-DEBUG lines)'
    echo '\`\`\`text'
    cat "$RUNNER_TEMP"/sonar-attempt-*.log 2>/dev/null | grep -Ev '(^|[[:space:]])DEBUG[[:space:]]' | tail -n 200 || true
    echo '\`\`\`'
  } >> "$GITHUB_STEP_SUMMARY" || true
}
trap write_sonar_summary EXIT
attempt_seconds=$((27 * 60))
case "$SONAR_EVENT_NAME" in
  push|workflow_dispatch) attempt_seconds=$((38 * 60)) ;;
esac
[[ "$SONAR_JOB_DEADLINE" =~ ^[0-9]{1,12}$ ]] || exit 1
status=124
for attempt in 1 2; do
  read -r uptime _ < /proc/uptime
  remaining_seconds=$((SONAR_JOB_DEADLINE - \${uptime%%.*}))
  if [ "$attempt" -gt 1 ] && [ "$remaining_seconds" -lt "$((attempt_seconds + 30))" ]; then
    echo "::error::Insufficient budget for a complete Sonar attempt; refusing an automatic retry"
    exit "$status"
  fi
  timeout_seconds=$((remaining_seconds - 30))
  if [ "$timeout_seconds" -gt "$attempt_seconds" ]; then timeout_seconds=$attempt_seconds; fi
  if [ "$timeout_seconds" -le 0 ]; then
    echo "::error::Sonar job budget exhausted during setup; refusing to start a scanner"
    exit "$status"
  fi
  log="$RUNNER_TEMP/sonar-attempt-$attempt.log"
  echo "Sonar scan attempt $attempt of 2"
  set +e
  timeout --signal=TERM --kill-after=30s "\${timeout_seconds}s" node "$RUNNER_TEMP/sonarqube-scan-action/dist/index.js" 2>&1 | tee "$log"
  statuses=("\${PIPESTATUS[@]}")
  set -e
  if [ "\${statuses[1]}" -ne 0 ]; then
    exit "\${statuses[1]}"
  fi
  status="\${statuses[0]}"
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    echo "::error::Sonar attempt exceeded its \${timeout_seconds}-second bound; refusing an automatic retry"
    exit "$status"
  fi
  if [ "$status" -eq 0 ] || [ "$attempt" -eq 2 ]; then
    exit "$status"
  fi
  if grep -Fq 'CE Task finished abnormally' "$log" && ! grep -Fq 'QUALITY GATE STATUS: FAILED' "$log"; then
    echo "::warning::Retrying Sonar once after CE Task finished abnormally"
    continue
  fi
  # The action exits 1 and reports the scanner's own exit 3 in its log.
  if { [ "$status" -eq 3 ] || grep -Eq "sonar-scanner' failed with exit code 3([^0-9]|$)" "$log"; } \\
    && grep -Fq 'ReportPublisher.upload' "$log" \\
    && { grep -Fq 'HttpTimeoutException' "$log" || grep -Eq '(api/ce/submit[]:[:space:]]+(HTTP[[:space:]]+)?50[234]([^0-9]|$))|((Error|HTTP|status)[[:space:]:]+50[234][^0-9].*api/ce/submit)' "$log"; } \\
    && ! grep -Fq 'QUALITY GATE STATUS' "$log"; then
    echo "::warning::Retrying Sonar once after report upload timeout"
    continue
  fi
  exit "$status"
done
`,
      "the secret-bearing shell may execute only the pinned upstream scanner and bounded classifier",
    );
    assertEquals(asRecord(scanStep.env, "Sonar scan environment"), {
      SONAR_TOKEN: "\${{ secrets.SONAR_TOKEN }}",
      SONAR_JOB_DEADLINE: "${{ steps.sonar-clock.outputs.deadline }}",
      SONAR_EVENT_NAME: "${{ github.event_name }}",
      SONAR_REF_NAME: "${{ github.ref_name }}",
      INPUT_ARGS: "",
      INPUT_PROJECTBASEDIR: ".",
      INPUT_SCANNERVERSION: "8.1.0.6389",
      INPUT_SCANNERBINARIESURL: "https://binaries.sonarsource.com/Distribution/sonar-scanner-cli",
      INPUT_SKIPSIGNATUREVERIFICATION: "false",
      INPUT_SCANNERBINARIESAUTHHEADER: "",
    });
    const retryContract = await readRepoFile(
      ".github/workflows/sonar-retry-contract.yml",
    );
    assertStringIncludes(retryContract, "mixed gate and server text");
    assertStringIncludes(retryContract, "failed log capture");
    assertStringIncludes(retryContract, "case_wrapper], env=env");
    for (const [index, step] of steps.entries()) {
      if (index === 0 || index === fetchIndex || index === scanIndex) continue;
      if (step.name === "Require server-side quality gate") {
        assertEquals(index, scanIndex + 1);
        assertEquals(step.run, sonarGateStep(await readSonarGate()).run);
        assertEquals(step.env, { SONAR_RESULT: "${{ steps.sonar-scan.outcome }}" });
        assertEquals(step.if, "${{ always() }}");
        continue;
      }
      assertEquals(
        step.run,
        undefined,
        "only the pinned upstream fetch and scan may run shell",
      );
      assert(step.env === undefined, "other Sonar steps receive no secrets");
      assert(
        typeof step.uses === "string" && !step.uses.startsWith("./"),
        "the job holding SONAR_TOKEN must not run repository actions",
      );
    }

    const sonarProperties = parseProperties(
      await readRepoFile("sonar-project.properties"),
    );
    assertEquals(
      sonarProperties.get("sonar.javascript.lcov.reportPaths"),
      "coverage/lcov.info",
    );

    for (const step of [...producerSteps, ...steps]) {
      if (typeof step.uses !== "string" || step.uses.startsWith("./")) continue;
      assert(
        /^[^@]+@[0-9a-f]{40}$/.test(step.uses),
        `third-party action must be pinned to a commit SHA: ${step.uses}`,
      );
    }

    const runCommands = [...producerSteps, ...steps].map((step) => String(step.run ?? "")).join(
      "\n",
    );
    assertEquals(runCommands.includes("api/measures"), false);
    assertEquals(runCommands.includes("api/qualitygates"), false);
    assertEquals(runCommands.includes("curl"), false);
  });

  it("analyses the root TypeScript program before Storybook and template programs", async () => {
    const properties = parseProperties(await readRepoFile("sonar-project.properties"));
    const configPaths = properties.get("sonar.typescript.tsconfigPaths")?.split(",");
    assertEquals(configPaths, [
      "tsconfig.json",
      "storybook/tsconfig.json",
      "templates/files/ai-agent/tsconfig.json",
      "templates/files/agentic-workflow/tsconfig.json",
      "templates/files/coding-agent/tsconfig.json",
      "templates/files/docs-agent/tsconfig.json",
      "templates/files/minimal/tsconfig.json",
      "templates/files/multi-agent-system/tsconfig.json",
      "templates/files/saas-starter/tsconfig.json",
    ]);
    for (const path of configPaths!) {
      const config = asRecord(JSON.parse(await readRepoFile(path)), path);
      assert(Array.isArray(config.include), `${path} must include its source files`);
    }
    assertEquals(properties.get("sonar.sources"), ".");
    assertEquals(properties.get("sonar.exclusions"), "coverage-profiles/**");
  });

  it("includes previously orphaned source roots and JavaScript in the root analysis program", async () => {
    const config = asRecord(JSON.parse(await readRepoFile("tsconfig.json")), "root tsconfig");
    const options = asRecord(config.compilerOptions, "root compiler options");
    assertEquals(options.allowJs, true);
    assert(Array.isArray(config.include), "root program must include all source roots");
    for (const root of ["src", "cli", "tests", "scripts", "extensions", "react"]) {
      assert(config.include.includes(`${root}/**/*`), `${root} must belong to the root program`);
    }
    assert(
      config.include.includes("templates/*.ts"),
      "template loaders must belong to the root program",
    );
    assert(
      config.include.includes("templates/integrations/**/*"),
      "integration scaffold sources must belong to the root program",
    );
    assert(
      config.include.includes("templates/auth/**/*"),
      "auth scaffold sources must belong to the root program",
    );
    assertEquals(config.exclude, ["node_modules", "dist", ".cache", "npm"]);
  });

  it("collects context ownership coverage in the head-owned Sonar job while keeping the pool trusted", async () => {
    const jobs = asRecord(
      asRecord(parse(await Deno.readTextFile(WORKFLOW_PATH)), "workflow").jobs,
      "jobs",
    );
    const shards = asRecord(jobs["coverage-shards"], "coverage shards");
    assertEquals(shards.uses, "veryfront/veryfront-code/.github/workflows/ci-public-pool.yml@main");
    const sonar = asRecord(jobs["sonar-coverage"], "Sonar coverage");
    assert(Array.isArray(sonar.steps));
    const steps = sonar.steps.map((step) => asRecord(step, "Sonar coverage step"));
    const sourceJob = asRecord(
      jobs["source-coverage-context-ownership"],
      "source coverage producer",
    );
    assertEquals(sourceJob.needs, ["tested-run"]);
    for (
      const jobName of ["source-coverage-context-ownership", "source-coverage-connected-local"]
    ) {
      const job = asRecord(jobs[jobName], jobName);
      assert(Array.isArray(job.steps));
      const jobSteps = job.steps.map((step) => asRecord(step, "coverage producer step"));
      const start = jobSteps.findIndex((step) => step.id === "host-resources-start");
      const collect = jobSteps.findIndex((step) => String(step.name ?? "").startsWith("Collect "));
      const finish = jobSteps.findIndex((step) =>
        step.name === "Finish source coverage host observations"
      );
      const report = jobSteps.find((step) =>
        step.name === "Preserve source coverage host observations"
      );
      assert(start >= 0 && start < collect && finish > collect);
      assertEquals(
        jobSteps[finish].if,
        "always() && steps.host-resources-start.outcome == 'success'",
      );
      assert(report);
      assertEquals(report.if, jobSteps[finish].if);
      const upload = asRecord(report.with, "host report artifact");
      assertEquals(upload.path, "${{ runner.temp }}/posture-host-observation/report.json");
      assertEquals(upload.archive, true);
      assertEquals(upload["if-no-files-found"], "error");
      assertStringIncludes(String(upload.name), "ci-source-coverage-host-");
    }

    assert(Array.isArray(sourceJob.steps));
    const sourceSteps = sourceJob.steps.map((step) => asRecord(step, "source coverage step"));
    const collectorIndex = sourceSteps.findIndex((step) =>
      step.name === "Collect context ownership coverage from checked-out source"
    );
    const mergeIndex = steps.findIndex((step) =>
      step.name === "Merge coverage reports for SonarQube"
    );
    assert(
      collectorIndex >= 0 && mergeIndex >= 0,
      "Independent head-owned tests must produce coverage for the final merge",
    );
    const collector = sourceSteps[collectorIndex];
    const merge = steps[mergeIndex];
    assert(collector);
    assert(merge);
    assertEquals(
      asRecord(collector.env, "context ownership coverage environment").DENO_COVERAGE_DIR,
      "coverage-profiles/coverage-context-ownership",
    );
    const command = String(collector.run);
    assertStringIncludes(
      command,
      "deno task test:file --coverage=coverage-profiles/coverage-context-ownership",
    );
    for (
      const target of [
        "tests/integration/semantic-unit-boundary/server/handlers/request/project-run-runtime-ownership-probe.test.ts",
        "tests/integration/semantic-unit-boundary/cli/commands/knowledge/indexing.test.ts",
        "src/provider/veryfront-cloud/embedding-capture.test.ts",
        "src/embedding/veryfront-cloud/provider.test.ts",
        "src/runtime/embedding-model-call-context.test.ts",
        "src/runtime/model-call-capture-receipt.test.ts",
        "src/agent/hosted/durable-run-event-sink.embedding.test.ts",
        "src/agent/conversation/run-chunk-mirror.test.ts",
        "src/agent/conversation/root-run-lifecycle.test.ts",
        "src/agent/hosted/canonical-inherited-child.test.ts",
        "tests/integration/agent/project-run-inference-embedding.test.ts",
        "tests/integration/internal-agents/project-event-writer.test.ts",
        "tests/integration/agent/managed-recovery",
        "tests/integration/server/agent-stream.project-event-persistence.test.ts",
        "tests/integration/knowledge/hosted-runtime-lookup.test.ts",
      ]
    ) assertStringIncludes(command, target);
    assertStringIncludes(
      command,
      "scripts/test/coverage-ci.ts report coverage-profiles/coverage-context-ownership",
    );
    assertEquals(command.includes("coverage:ci:merge"), false);
    assertStringIncludes(
      String(merge.run),
      "coverage-profiles/coverage-context-ownership",
    );
    const localJob = asRecord(
      jobs["source-coverage-connected-local"],
      "local source coverage producer",
    );
    assertEquals(localJob.needs, ["tested-run"]);
    assert(Array.isArray(localJob.steps));
    const onboarding = localJob.steps.map((step) => asRecord(step, "local coverage step")).find((
      step,
    ) => step.name === "Collect connected local CLI coverage from checked-out source");
    assert(onboarding, "Relocated onboarding tests must contribute to the Sonar report");
    assertStringIncludes(String(onboarding.run), "--coverage-raw-data-only");
    assertEquals(
      asRecord(onboarding.env, "onboarding coverage environment").DENO_COVERAGE_DIR,
      "coverage-profiles/coverage-connected-local",
    );
    for (
      const target of [
        "tests/integration/cli/dev/proxy-mode.test.ts",
        "tests/integration/cli/dev/display-options.test.ts",
        "tests/integration/cli/pull/project-bootstrap.test.ts",
        "tests/integration/cli/shared/cloud-project.test.ts",
        "tests/integration/agent/connected-local-inference.test.ts",
        "tests/integration/agent/connected-local-tools.test.ts",
        "tests/integration/agent/connected-local-platform-boundary.test.ts",
        "tests/integration/agent/inherited-local-platform-scope.test.ts",
        "tests/integration/agent/run-stream-project-observation.test.ts",
        "tests/integration/agent/connected-writer-verifier.test.ts",
        "tests/integration/agent/connected-local-setup-cleanup.test.ts",
        "tests/integration/agent/connected-platform-cleanup.test.ts",
        "tests/integration/semantic-unit-boundary/cli/commands/dev/connected-dev.test.ts",
        "tests/integration/semantic-unit-boundary/src/agent/ag-ui/connected-local-runtime-security.test.ts",
        "tests/integration/semantic-unit-boundary/src/agent/service/external-worker-client.test.ts",
      ]
    ) assertStringIncludes(String(onboarding.run), target);
    assertStringIncludes(
      String(onboarding.run),
      "scripts/test/coverage-ci.ts report coverage-profiles/coverage-connected-local",
    );
    assertStringIncludes(String(merge.run), "coverage-profiles/coverage-connected-local");
    const selection = steps.findIndex((step) =>
      step.name === "Verify and select current-source coverage receipts"
    );
    assert(
      selection >= 0 && selection < mergeIndex,
      "Both receipts must verify before merging coverage",
    );
    const sourceDownload = steps.find((step) =>
      step.name === "Download current-source coverage receipts from this run"
    );
    assert(sourceDownload);
    assertEquals(asRecord(sourceDownload.with, "source receipt download"), {
      pattern: "coverage-source-*-attempt-*",
      path: "source-coverage-receipts",
    });
    for (const name of ["sonar-coverage", "sonar-coverage-main"]) {
      const consumer = asRecord(jobs[name], name);
      assert(Array.isArray(consumer.needs));
      for (const label of ["context-ownership", "connected-local"]) {
        assert(consumer.needs.includes(`source-coverage-${label}`));
        assertStringIncludes(
          String(consumer.if),
          `needs.source-coverage-${label}.result == 'success'`,
        );
      }
    }

    assertEquals(
      steps.filter((step) => String(step.run ?? "").includes("coverage:ci:merge")).length,
      1,
    );
  });

  it("retains the reviewed shared host observer without source drift", async () => {
    const provenance = JSON.parse(await readRepoFile(".github/ci-host-observer-source.json")) as {
      revision: string;
      files: { source_path: string; target_path: string; sha256: string }[];
    };
    assertEquals(provenance.revision, "e1d89778c879fa0487f9c06ceb79574fd5e4fff7");
    assertEquals(provenance.files.map((file) => file.target_path), [
      "scripts/ci/observe_ci_host.py",
      "scripts/ci/test_observe_ci_host.py",
    ]);
    const results = await Promise.allSettled(provenance.files.map(async (file) => {
      const bytes = new TextEncoder().encode(await readRepoFile(file.target_path));
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      const digest = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      assertEquals(digest, file.sha256, file.target_path);
    }));
    for (const result of results) assertEquals(result.status, "fulfilled", String(result));
  });

  it("uploads raw shard reports so block ids are normalized only in the final merge", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "cicd workflow jobs");
    const shards = asRecord(jobs["coverage-shards"], "coverage shards job");
    assert(
      Array.isArray(shards.steps),
      "coverage shard steps must be an array",
    );
    const steps = shards.steps.map((step) => asRecord(step, "coverage shard step"));
    const runCommands = steps.map((step) => String(step.run ?? "")).join("\n");
    assertEquals(runCommands.includes("mergeLcovReports"), false);
    assertStringIncludes(
      runCommands,
      "tests/integration/semantic-unit-boundary/server/handlers/request/project-run-runtime-ownership-probe.test.ts",
    );
    assertStringIncludes(
      runCommands,
      "tests/integration/semantic-unit-boundary/cli/commands/knowledge/indexing.test.ts",
    );
    assertStringIncludes(runCommands, "> coverage-shard-1/history/lcov.info");
    assertStringIncludes(runCommands, "> coverage-shard-1/cli/lcov.info");
    const upload = steps.find((step) => step.name === "Upload unit coverage lcov");
    assert(upload, "coverage shards must upload their reports");
    assertEquals(
      asRecord(upload.with, "coverage shard upload options").path,
      "coverage-shard-${{ matrix.shard }}/**/lcov.info",
    );
  });

  it("runs native executor coverage independently without extending the unit coverage path", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "cicd workflow jobs");
    const native = asRecord(
      jobs["coverage-node-executor"],
      "native executor coverage job",
    );
    assertEquals(native.needs, ["tested-run"]);
    assert(Number(native["timeout-minutes"]) <= 10);
    assert(Array.isArray(native.steps));
    const steps = native.steps.map((step) => asRecord(step, "native coverage step"));
    assert(steps.some((step) => step.uses === "./.github/actions/setup-deno"));
    const node = steps.find((step) => String(step.uses).startsWith("actions/setup-node@"));
    assert(node);
    assertEquals(
      asRecord(node.with, "native coverage Node version")["node-version"],
      "22",
    );
    const commands = steps.map((step) => String(step.run ?? "")).join("\n");
    assertStringIncludes(
      commands,
      "npm ci --ignore-scripts --prefix tests/node/resolver-dependencies",
    );
    assertStringIncludes(commands, "deno task coverage:ci:node-executor");
    const upload = steps.find((step) => String(step.uses).startsWith("actions/upload-artifact@"));
    assert(upload);
    assertEquals(asRecord(upload.with, "native coverage artifact options"), {
      name: "coverage-native-executor",
      path: "coverage/node-executor/lcov.info",
      "retention-days": 1,
      "if-no-files-found": "error",
    });
    const config = JSON.parse(await readRepoFile("deno.json"));
    assertEquals(
      config.tasks["coverage:ci:node-executor"],
      "node scripts/test/coverage-node-executor.mjs",
    );
    assertStringIncludes(
      config.tasks["fmt:check"],
      "deno fmt --check --config=scripts/test.deno.json scripts/test/",
    );
    const ciFormat = config.tasks["lint:ci-typescript"].split(" && ").find((
      command: string,
    ) => command.startsWith("deno fmt "));
    assert(ciFormat);
    assertEquals(
      ciFormat.includes("scripts/test/coverage-node-executor.mjs"),
      false,
    );
  });

  it("keeps the longest merge-gate path within the merge queue response budget", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
    const mergeGatePathMinutes = longestJobPathMinutes(
      jobs,
      "quality-gate-merge",
    );
    const mergeGateTimeoutMinutes = Number(
      asRecord(
        jobs["quality-gate-merge"],
        "merge quality gate job",
      )["timeout-minutes"],
    );
    const sonarPathMinutes = longestJobPathMinutes(jobs, "sonar-quality-gate") +
      mergeGateTimeoutMinutes;
    const qualityGates = await readRepoFile(".github/QUALITY_GATES.md");

    assert(
      mergeGatePathMinutes + MERGE_QUEUE_SCHEDULING_HEADROOM_MINUTES <=
        MERGE_QUEUE_RESPONSE_TIMEOUT_MINUTES,
      "merge queue response timeout must cover the longest transitive merge-gate path with scheduling headroom",
    );
    assertStringIncludes(
      qualityGates,
      `at least ${MERGE_QUEUE_RESPONSE_TIMEOUT_MINUTES} minutes`,
    );
    assertStringIncludes(qualityGates, `${sonarPathMinutes}-minute maximum`);
  });

  it("documents Sonar enforcement for manually dispatched runs", async () => {
    const qualityGates = await readRepoFile(".github/QUALITY_GATES.md");

    assertStringIncludes(qualityGates, "manually dispatched runs");
  });

  it("blocks every release path on the complete merge correctness gate", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "cicd workflow jobs");

    for (const jobName of ["prerelease", "release"] as const) {
      const job = asRecord(jobs[jobName], `${jobName} job`);
      assert(Array.isArray(job.needs), `${jobName} needs must be an array`);
      assert(
        job.needs.includes("sonar"),
        `${jobName} must wait for Sonar and evaluate the complete merge correctness gate`,
      );
    }
  });

  it("stops the heavy coverage collector only for cancelled merge-group runs", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "cicd workflow jobs");
    const coverage = asRecord(jobs.coverage, "coverage gate job");
    assertEquals(
      coverage.if,
      "${{ always() && (github.event_name != 'merge_group' || !cancelled()) && needs.tested-run.outputs.reuse != 'true' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}",
    );
    for (const name of ["tests", "sonar-quality-gate", "quality-gate-merge"]) {
      assertStringIncludes(String(asRecord(jobs[name], name).if), "always()");
    }
  });

  it("preserves all required coverage shards, the aggregate gate, and the floor", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
    const coverageShards = asRecord(
      jobs["coverage-shards"],
      "coverage shards job",
    );
    const strategy = asRecord(
      coverageShards.strategy,
      "coverage shard strategy",
    );
    const matrix = asRecord(strategy.matrix, "coverage shard matrix");
    const coverage = asRecord(jobs.coverage, "coverage gate job");

    assertEquals(matrix.shard, Array.from({ length: 16 }, (_, i) => i + 1));
    assertEquals(coverageShards.name, "coverage shard ${{ matrix.shard }}/16");
    assertEquals(strategy["fail-fast"], "${{ github.event_name == 'merge_group' }}");
    const steps = (coverageShards.steps as unknown[]).map((step) =>
      asRecord(step, "coverage shard step")
    );
    const run = steps.find((step) => step.name === "Run unit coverage shard");
    assert(run, "every shard must execute the coverage suite");
    assertStringIncludes(
      String(run.run),
      "--shard=${{ matrix.shard }}/16 --coverage-dir=coverage-shard-${{ matrix.shard }}",
    );
    const codecov = asRecord(jobs["codecov-upload"], "codecov job");
    const codecovUpload = (codecov.steps as unknown[]).map((step) => asRecord(step, "codecov step"))
      .find((step) => step.name === "Upload coverage to Codecov");
    assert(codecovUpload, "Codecov must consume all coverage shards");
    const uploadInputs = asRecord(codecovUpload.with, "codecov inputs");
    const filesTemplate = String(uploadInputs.files);
    const optionalPrefix = "${{ steps.canonical-coverage.outputs.prefix }}";
    assert(filesTemplate.startsWith(optionalPrefix));
    assertEquals(uploadInputs.disable_search, true);
    const paths = filesTemplate.slice(optionalPrefix.length).split(",");
    assertEquals(paths, [
      "coverage-profiles/coverage-shard-1/lcov.info",
      "coverage-profiles/coverage-shard-1/history/lcov.info",
      "coverage-profiles/coverage-shard-1/cli/lcov.info",
      ...Array.from({ length: 15 }, (_, i) => i + 2).map((shard) =>
        `coverage-profiles/coverage-shard-${shard}/lcov.info`
      ),
    ]);
    const selector = (codecov.steps as unknown[]).map((step) => asRecord(step, "codecov step"))
      .find((step) => step.id === "canonical-coverage");
    assert(selector, "Codecov must select the optional report without omitting required shards");
    for (const present of [false, true]) {
      const directory = await makeTempDir();
      try {
        const report = "coverage-profiles/coverage-shard-1/canonical/lcov.info";
        if (present) {
          await Deno.mkdir(`${directory}/coverage-profiles/coverage-shard-1/canonical`, {
            recursive: true,
          });
          await Deno.writeTextFile(`${directory}/${report}`, "");
        }
        const outputFile = `${directory}/outputs`;
        const result = await new Deno.Command("bash", {
          args: ["-e", "-c", String(selector.run)],
          cwd: directory,
          env: { GITHUB_OUTPUT: outputFile },
          stdout: "piped",
          stderr: "piped",
          signal: AbortSignal.timeout(10_000),
        }).output();
        assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
        const prefix = present ? `${report},` : "";
        assertEquals(await Deno.readTextFile(outputFile), `prefix=${prefix}\n`);
        assertEquals(
          filesTemplate.replace(optionalPrefix, prefix).split(","),
          present ? [report, ...paths] : paths,
        );
      } finally {
        await Deno.remove(directory, { recursive: true });
      }
    }
    const testedRun = asRecord(jobs["tested-run"], "tested-run job");
    const decide = (testedRun.steps as unknown[])
      .map((step) => asRecord(step, "tested-run step"))
      .find((step) => step.id === "decide");
    assert(decide, "reuse must verify every coverage artifact");
    const artifacts = String(decide.run).match(/\bcoverage-shard-\d+\b/g);
    assertEquals(
      artifacts,
      Array.from({ length: 16 }, (_, i) => `coverage-shard-${i + 1}`),
    );
    assertEquals("unit-tests" in jobs, false);
    assertEquals(coverage.name, "coverage gate");
    assertEquals(coverage.needs, ["coverage-shards", "tested-run"]);
    assertStringIncludes(
      await readRepoFile("scripts/test/coverage-ci.ts"),
      'readOption(args, "--threshold") ?? "80"',
    );
  });

  it("runs changed CI TypeScript through one reproducible static gate", async () => {
    const denoConfig = JSON.parse(await readRepoFile("deno.json")) as {
      tasks: Record<string, string>;
    };
    const task = denoConfig.tasks["lint:ci-typescript"];

    assert(task, "deno.json must define lint:ci-typescript");
    assertStringIncludes(
      task,
      "deno check --unstable-sloppy-imports --frozen --config=scripts/test.deno.json",
    );
    assertStringIncludes(task, "scripts/ci/npm-compatibility-artifact.ts");
    assertStringIncludes(task, "scripts/ci/registry-release-integrity.ts");
    assertStringIncludes(task, "tests/integration/ci/");
    const formatCommand = task.split(" && ").find((command) =>
      command.startsWith("deno fmt --check")
    );
    assert(formatCommand, "lint:ci-typescript must include a format check");
    for (
      const ciTypeScriptFile of [
        "scripts/ci/npm-compatibility-artifact.ts",
        "scripts/ci/registry-release-integrity.ts",
        "scripts/ci/registry-release-integrity.test.ts",
      ]
    ) {
      assertStringIncludes(
        formatCommand,
        ciTypeScriptFile,
        `${ciTypeScriptFile} must be covered by the format check`,
      );
    }
    for (const entrypoint of ["lint:ci", "verify", "verify:quick"]) {
      const entrypointTask = denoConfig.tasks[entrypoint];
      assert(entrypointTask, `deno.json must define ${entrypoint}`);
      assertStringIncludes(
        entrypointTask,
        "deno task lint:ci-typescript",
        `${entrypoint} must run the CI TypeScript static gate`,
      );
    }
  });

  it("succeeds only when every required dependency succeeds", async () => {
    const result = await runGate();

    assertEquals(result.code, 0);
  });

  it("fails closed for every non-success dependency result", async () => {
    for (const resultName of Object.keys(RESULT_ENV)) {
      for (const dependencyResult of ["failure", "skipped", "cancelled"]) {
        const result = await runGate({
          [resultName]: dependencyResult,
        });
        const output = new TextDecoder().decode(result.stdout);

        assertEquals(
          result.code,
          1,
          `${resultName}=${dependencyResult} must fail the merge gate`,
        );
        assertStringIncludes(
          output,
          `${resultName} finished with ${dependencyResult}`,
        );
      }
    }
  });

  it("accepts tests skipped because main reuses the green merge-queue run", async () => {
    const skipped = Object.fromEntries(
      Object.keys(RESULT_ENV)
        .filter((name) => name !== "SONAR_RESULT")
        .map((name) => [name, "skipped"]),
    );
    const result = await runGate(skipped, { reusedRunId: "36825693208" });

    assertEquals(result.code, 0);
    assertStringIncludes(
      new TextDecoder().decode(result.stdout),
      "COVERAGE_RESULT passed in merge-queue run 36825693208",
    );
  });

  it("still requires Sonar and real failures when main reuses the merge-queue run", async () => {
    for (
      const [resultName, dependencyResult] of [
        ["SONAR_RESULT", "skipped"],
        ["SONAR_RESULT", "failure"],
        ["COVERAGE_RESULT", "failure"],
        ["INTEGRATION_TESTS_RESULT", "cancelled"],
      ] as const
    ) {
      const result = await runGate(
        { [resultName]: dependencyResult },
        { reusedRunId: "36825693208" },
      );

      assertEquals(result.code, 1, `${resultName}=${dependencyResult} must fail the merge gate`);
    }
  });

  it("allows intentional Sonar skips when pull requests cannot receive secrets", async () => {
    for (const dependencyResult of ["skipped", "success"]) {
      const result = await runGate(
        { SONAR_RESULT: dependencyResult },
        { sonarRequired: false },
      );

      assertEquals(
        result.code,
        0,
        `SONAR_RESULT=${dependencyResult} must not fail the merge gate when Sonar is intentionally skipped`,
      );
    }
  });
});

describe("main release gate folding", () => {
  it("runs the main Sonar gate before dispatch and preserves publisher correctness", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "jobs");
    for (const name of ["quality-gate-merge"]) {
      assertStringIncludes(String(asRecord(jobs[name], name).if), "github.event_name != 'push'");
    }
    const scan = asRecord(jobs.sonar, "sonar");
    const folded = sonarGateStep(scan);
    assertEquals(folded.if, "${{ always() }}");
    assertEquals(
      asRecord(folded.env, "scan gate env").SONAR_RESULT,
      "${{ steps.sonar-scan.outcome }}",
    );
    for (const name of ["prerelease", "release"]) {
      const publisher = asRecord(jobs[name], name);
      assertEquals(jobNeeds(publisher, name).includes("quality-gate-merge"), false);
      const aggregate = gateStep(publisher);
      const original = gateStep(await readMergeGate());
      if (name === "release") {
        assertEquals(aggregate.run, original.run);
      } else {
        assertEquals(
          aggregate.run,
          String(original.run).replace(
            '[ "$result_name" != "SONAR_RESULT" ] && ',
            "",
          ),
        );
      }
      assertEquals(asRecord(aggregate.env, "publisher env"), {
        ...asRecord(original.env, "original env"),
        SONAR_RESULT: "${{ needs.sonar.result }}",
      });
      for (const dependency of REQUIRED_DEPENDENCIES) {
        assert(
          jobNeeds(publisher, name).includes(
            dependency === "sonar-quality-gate" ? "sonar" : dependency,
          ),
        );
      }
      const steps = publisher.steps as YamlRecord[];
      assertEquals(
        steps[0],
        aggregate,
        "correctness must pass before any repository or publisher code runs",
      );
    }
  });

  it("folded publisher blocks every failed dependency and preserves authoritative reuse", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "jobs");
    for (const name of ["prerelease", "release"]) {
      const aggregate = gateStep(asRecord(jobs[name], name));
      const run = async (overrides: Record<string, string>, reusedRunId = "") => {
        const env = Object.fromEntries(Object.keys(RESULT_ENV).map((key) => [key, "success"]));
        return await new Deno.Command("bash", {
          args: ["-c", String(aggregate.run)],
          env: { ...env, SONAR_REQUIRED: "true", REUSED_RUN_ID: reusedRunId, ...overrides },
          stdout: "piped",
          stderr: "piped",
        }).output();
      };
      assertEquals((await run({})).code, 0);
      for (const key of Object.keys(RESULT_ENV)) {
        for (const result of ["failure", "cancelled", "skipped"]) {
          assertEquals((await run({ [key]: result })).code, 1, `${name} ${key}=${result}`);
          if (result !== "skipped" || (key === "SONAR_RESULT" && name === "release")) {
            assertEquals((await run({ [key]: result }, "12345")).code, 1);
          }
        }
      }
      const reused = Object.fromEntries(
        Object.keys(RESULT_ENV).filter((key) => key !== "SONAR_RESULT").map((
          key,
        ) => [key, "skipped"]),
      );
      assertEquals((await run(reused, "12345")).code, 0);
      assertEquals(
        (await run({ ...reused, SONAR_RESULT: "skipped" }, "12345")).code,
        name === "prerelease" ? 0 : 1,
      );
      assertEquals((await run(reused)).code, 1);
    }
  });
});

describe("trusted merge-group cancellation workflow", () => {
  it("keeps self-pin updates manual without disabling weekly third-party updates", async () => {
    const config = asRecord(
      parse(await readRepoFile(".github/dependabot.yml")),
      "Dependabot config",
    );
    assert(Array.isArray(config.updates));
    const updates = config.updates.map((entry) => asRecord(entry, "Dependabot update"));
    const actions = updates.filter((entry) => entry["package-ecosystem"] === "github-actions");
    assertEquals(actions.length, 1);
    const action = actions[0];
    assert(action);
    assertEquals(action.directory, "/");
    assertEquals(asRecord(action.schedule, "Actions schedule").interval, "weekly");
    assertEquals(action.ignore, [{
      "dependency-name": "veryfront/veryfront-code/.github/workflows/*",
    }]);
  });

  it("observes every merge and artifact gate prerequisite independently without privileged test jobs", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "workflow jobs");
    const artifactGate = asRecord(jobs["quality-gate-artifact"], "artifact quality gate");
    const ancestors = new Set<string>();
    const visit = (name: string) => {
      if (ancestors.has(name)) return;
      ancestors.add(name);
      for (const dependency of jobNeeds(asRecord(jobs[name], name), name)) visit(dependency);
    };
    for (const name of REQUIRED_DEPENDENCIES) visit(name);
    for (const name of jobNeeds(artifactGate, "quality-gate-artifact")) visit(name);
    for (const name of ["tests-npm-install-smoke", "tests-runtime-critical-flow"]) {
      assert(ancestors.has(name), `${name} must be observed`);
    }
    for (const name of ancestors) {
      if (name === "version-check") {
        assertEquals(
          asRecord(jobs[name], name).if,
          `\${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && (${MAIN_OR_MAINTENANCE}) }}`,
        );
        continue; // The merge queue ref is never refs/heads/main.
      }
      if (name === "sonar-main" || name === "sonar-coverage-main") {
        assertStringIncludes(
          String(asRecord(jobs[name], name).if),
          "needs.tested-run.outputs.reuse == 'true'",
        );
        continue; // These jobs cannot run on merge_group, where reuse is false.
      }
      const observer = asRecord(jobs[`cancel-after-${name}`], `${name} failure observer`);
      assertEquals(observer.needs, [name]);
      assertEquals(observer.if, "${{ failure() && github.event_name == 'merge_group' }}");
      assertEquals(observer.uses, TRUSTED_CANCELLATION_WORKFLOW);
      assertEquals(observer.permissions, { actions: "write" });
      assertEquals(observer.steps, undefined);
      assertEquals(observer.with, undefined);
      assertEquals(observer.secrets, undefined);
      const target = asRecord(jobs[name], name);
      const permissions = target.permissions === undefined
        ? {}
        : asRecord(target.permissions, `${name} permissions`);
      assertEquals(
        permissions.actions === "write",
        false,
        `${name} must not gain cancellation privileges`,
      );
      if (target.strategy !== undefined) {
        assertEquals(
          asRecord(target.strategy, `${name} matrix`)["fail-fast"],
          "${{ github.event_name == 'merge_group' }}",
        );
      }
    }
  });

  it("never runs a cancellation workflow from the queued revision", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "workflow jobs");
    for (const [name, job] of Object.entries(jobs)) {
      const uses = asRecord(job, name).uses;
      if (typeof uses !== "string" || !uses.includes("cancel-failed-merge-group")) continue;
      assertEquals(
        uses,
        TRUSTED_CANCELLATION_WORKFLOW,
        `${name} must use the pinned trusted workflow`,
      );
    }
  });

  it("cancels only merge-group runs while preserving always aggregators", async () => {
    const workflow = asRecord(
      parse(await readRepoFile(".github/workflows/cancel-failed-merge-group.yml")),
      "cancel workflow",
    );
    assertEquals(asRecord(workflow.on, "cancel triggers"), { workflow_call: null });
    assertEquals(workflow.permissions, { actions: "write" });
    const jobs = asRecord(workflow.jobs, "cancel jobs");
    assertEquals(Object.keys(jobs), ["cancel"]);
    const job = asRecord(jobs.cancel, "cancel job");
    assertEquals(job.if, "${{ github.event_name == 'merge_group' }}");
    assertEquals(job["timeout-minutes"], 2);
    assert(Array.isArray(job.steps));
    assertEquals(job.steps.length, 1);
    const step = asRecord(job.steps[0], "cancel step");
    assertEquals(step.uses, undefined);
    assertEquals(step.env, { GH_TOKEN: "${{ github.token }}" });
    assertEquals(
      String(step.run).trim(),
      'gh api --method POST "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/cancel"',
    );
  });

  it("passes the current run to the cancellation API and preserves API failures", async () => {
    const workflow = asRecord(
      parse(await readRepoFile(".github/workflows/cancel-failed-merge-group.yml")),
      "cancel workflow",
    );
    const job = asRecord(asRecord(workflow.jobs, "cancel jobs").cancel, "cancel job");
    assert(Array.isArray(job.steps));
    const step = asRecord(job.steps[0], "cancel step");
    const directory = await makeTempDir();
    try {
      await Deno.writeTextFile(
        `${directory}/gh`,
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$CANCEL_ARGS"\nexit "$CANCEL_EXIT"\n',
      );
      await Deno.chmod(`${directory}/gh`, 0o700);
      for (const exitCode of [0, 7]) {
        const output = await new Deno.Command("bash", {
          args: ["-e", "-c", 'PATH="$CANCEL_BIN"\n' + String(step.run)],
          env: {
            CANCEL_BIN: directory,
            GITHUB_REPOSITORY: "veryfront/veryfront-code",
            GITHUB_RUN_ID: "123456",
            CANCEL_ARGS: `${directory}/args`,
            CANCEL_EXIT: String(exitCode),
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, exitCode);
        assertEquals(
          await Deno.readTextFile(`${directory}/args`),
          "api\n--method\nPOST\nrepos/veryfront/veryfront-code/actions/runs/123456/cancel\n",
        );
      }
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  });
});

it("merge-group binary e2e owns its process group and preserves other event behavior", async () => {
  const workflow = asRecord(parse(await Deno.readTextFile(WORKFLOW_PATH)), "workflow");
  const job = asRecord(asRecord(workflow.jobs, "jobs")["tests-binary-e2e"], "binary e2e");
  const steps = (job.steps as unknown[]).map((step) => asRecord(step, "step"));
  const native = steps.find((step) => step.name === "Run cancellable binary e2e");
  assert(native, "merge-group binary e2e must use a native cancellable step");
  assertEquals(native.if, "${{ github.event_name == 'merge_group' }}");
  assertEquals(native["timeout-minutes"], 30);
  assertEquals(native.shell, "bash");
  const script = String(native.run);
  for (
    const requirement of [
      "start_new_session=True",
      "signal.SIGINT",
      "signal.SIGTERM",
      "os.killpg",
      "signal.SIGKILL",
      "VERYFRONT_BINARY_FRESH",
      "test:e2e:binary",
    ]
  ) {
    assertStringIncludes(script, requirement);
  }
  const retry = steps.find((step) => String(step.uses).startsWith("nick-fields/retry@"));
  assert(retry);
  assertEquals(retry.if, "${{ github.event_name != 'merge_group' }}");
  assertEquals(retry.with, {
    timeout_minutes: 30,
    max_attempts: 2,
    retry_wait_seconds: 30,
    command: "VERYFRONT_BINARY_FRESH=1 deno task test:e2e:binary\n",
  });
});

it("binary e2e cancellation stops signal-ignoring descendants and preserves exit codes", async () => {
  const workflow = asRecord(parse(await Deno.readTextFile(WORKFLOW_PATH)), "workflow");
  const job = asRecord(asRecord(workflow.jobs, "jobs")["tests-binary-e2e"], "binary e2e");
  const step = (job.steps as YamlRecord[]).find((step) =>
    step.name === "Run cancellable binary e2e"
  );
  assert(step, "cancellation supervisor must exist");
  const script = String(step.run);
  assert(script.startsWith("exec python3 -u - <<'PY'\n"));
  const harness = String.raw`
import os, pathlib, select, signal, subprocess, sys, tempfile, time

step_script = sys.argv[1]
temp_parent = "/private/tmp" if sys.platform == "darwin" and pathlib.Path("/private/tmp").is_dir() else None
with tempfile.TemporaryDirectory(dir=temp_parent) as directory:
    deno = pathlib.Path(directory) / "deno"
    env = dict(os.environ, PATH=directory + os.pathsep + os.environ["PATH"])
    def fixture(body):
        deno.write_text("#!" + sys.executable + "\n" + body)
        deno.chmod(0o755)
    for code in (0, 17):
        fixture("import os, sys\nassert os.environ['VERYFRONT_BINARY_FRESH'] == '1'\nassert sys.argv[1:] == ['task', 'test:e2e:binary']\nsys.exit(" + str(code) + ")\n")
        result = subprocess.run(["bash", "-c", step_script], env=env, timeout=10)
        assert result.returncode == code, result.returncode
    for signum in (signal.SIGINT, signal.SIGTERM):
        descendant = "import signal,time; signal.signal(signal.SIGINT,signal.SIG_IGN); signal.signal(signal.SIGTERM,signal.SIG_IGN); print('ready',flush=True); time.sleep(120)"
        fixture("import signal,subprocess,sys,time\nsignal.signal(signal.SIGINT,signal.SIG_IGN)\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\nsubprocess.Popen([sys.executable,'-u','-c'," + repr(descendant) + "])\ntime.sleep(120)\n")
        process = subprocess.Popen(["bash", "-c", step_script], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            assert select.select([process.stdout], [], [], 10)[0], "descendant not ready"
            assert process.stdout.readline().strip() == "ready"
            started = time.monotonic()
            process.send_signal(signum)
            # EOF requires both descendants to release their inherited pipes.
            output, errors = process.communicate(timeout=5)
            assert process.returncode == 128 + signum, (process.returncode, errors)
            assert time.monotonic() - started < 5
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
print("success, failure, SIGINT, SIGTERM: passed")
`;
  const result = await new Deno.Command("bash", {
    args: ["-c", 'exec python3 -c "$1" "$2"', "binary-e2e-fixture", harness, script],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  assertStringIncludes(new TextDecoder().decode(result.stdout), "SIGTERM: passed");
});
