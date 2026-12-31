import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";
import { inlinePublicPoolJobs } from "../../../scripts/ci/public-pool-jobs.ts";
import { normalizeLcovSourcePaths } from "../../../scripts/test/coverage-ci.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { evaluateWorkflowCondition } from "./workflow-condition.ts";
import { expandTaskChain } from "../../../scripts/lint/run-parallel-tasks.ts";

type YamlRecord = Record<string, unknown>;

const WORKFLOW_PATH = new URL(
  "../../../.github/workflows/cicd.yml",
  import.meta.url,
);
// Cancellation runs from an immutable main commit, never the queued revision.
const TRUSTED_CANCELLATION_WORKFLOW =
  "veryfront/veryfront-code/.github/workflows/cancel-failed-merge-group.yml@db96c16f856d51967392250f378d60369b6f7cac";
const REQUIRED_DEPENDENCIES = [
  "ci",
  "coverage",
  "tests",
  "tests-node",
  "tests-node-sandbox",
  "tests-bun",
  "tests-binary-e2e",
  "tests-e2e-rsc-browser",
  "merged-coverage-gate",
  "qlty-check",
  "tested-run",
] as const;
const RESULT_ENV = {
  SOURCE_CHECKS_RESULT: "${{ needs.ci.result }}",
  COVERAGE_RESULT: "${{ needs.coverage.result }}",
  MERGED_COVERAGE_RESULT: "${{ needs.merged-coverage-gate.result }}",
  QLTY_RESULT: "${{ needs.qlty-check.result }}",
  INTEGRATION_TESTS_RESULT: "${{ needs.tests.result }}",
  NODE_RUNTIME_TESTS_RESULT: "${{ needs.tests-node.result }}",
  NODE_SANDBOX_TESTS_RESULT: "${{ needs.tests-node-sandbox.result }}",
  BUN_RUNTIME_TESTS_RESULT: "${{ needs.tests-bun.result }}",
  BINARY_E2E_RESULT: "${{ needs.tests-binary-e2e.result }}",
  RSC_BROWSER_E2E_RESULT: "${{ needs.tests-e2e-rsc-browser.result }}",
} as const;
const MERGED_COVERAGE_REQUIRED_CONDITION =
  "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && (github.event_name != 'pull_request' || github.event.pull_request.user.login != 'dependabot[bot]')";
const MERGED_COVERAGE_REQUIRED_EXPRESSION = `\${{ ${MERGED_COVERAGE_REQUIRED_CONDITION} }}`;
const MERGED_COVERAGE_JOB_EXPRESSION =
  `\${{ !cancelled() && (needs.tested-run.outputs.reuse != 'true' || needs.version-check.outputs.is_stable != 'false') && (needs.tested-run.outputs.reuse == 'true' || (needs.coverage-shards.result == 'success' && needs.coverage-node-executor.result == 'success' && needs.coverage-integration-client.result == 'success')) && needs.source-coverage-context-ownership.result == 'success' && needs.source-coverage-connected-local.result == 'success' && (${MERGED_COVERAGE_REQUIRED_CONDITION}) }}`;
const QLTY_REQUIRED_EXPRESSION =
  "${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}";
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
const MERGED_COVERAGE_GATE_JOB_EXPRESSION =
  `\${{ always() && ${MERGED_COVERAGE_REQUIRED_CONDITION} }}`;
const MERGED_COVERAGE_GATE_CHECK_NAME = "merged coverage gate";
const QLTY_CHECK_NAME = "qlty check";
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
  const configuredTimeout = Number(job["timeout-minutes"]);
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

async function readMergedCoverageGate(): Promise<YamlRecord> {
  const workflow = await readWorkflow();
  const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
  return asRecord(jobs["merged-coverage-gate"], "merged coverage gate job");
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

function mergedCoverageGateStep(job: YamlRecord): YamlRecord {
  assert(Array.isArray(job.steps), "merged coverage gate steps must be an array");
  const step = job.steps.find((value) =>
    asRecord(value, "merged coverage gate step").name === "Require the merged coverage report"
  );
  assert(step, "merged coverage gate must require the merged coverage report");
  return asRecord(step, "merged coverage gate result step");
}

async function runGate(
  overrides: Partial<Record<keyof typeof RESULT_ENV, string>> = {},
  options: { mergedCoverageRequired?: boolean; qltyRequired?: boolean; reusedRunId?: string } = {},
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
      MERGED_COVERAGE_REQUIRED: String(options.mergedCoverageRequired ?? true),
      QLTY_REQUIRED: String(options.qltyRequired ?? true),
      REUSED_RUN_ID: options.reusedRunId ?? "",
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

async function runMergedCoverageGate(result: string): Promise<Deno.CommandOutput> {
  const step = mergedCoverageGateStep(await readMergedCoverageGate());
  return await new Deno.Command("bash", {
    args: ["-c", String(step.run)],
    env: { MERGED_COVERAGE_RESULT: result },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

// Publishers run the merge gate's correctness check without qlty, which only
// runs on pull requests and merge-group runs.
function withoutQlty(run: string): string {
  const stripped = run
    .replace(/^ *QLTY_RESULT \\\n/m, "")
    .replace(
      /^ *if \[ "\$result_name" = "QLTY_RESULT" \] && \[ "\$QLTY_REQUIRED" != "true" \]; then\n *continue\n *fi\n/m,
      "",
    );
  assert(!stripped.includes("QLTY"), "publisher comparison must remove every qlty line");
  return stripped;
}

describe("merge quality gate workflow", () => {
  it("runs the script test task in the required source checks", async () => {
    const config = JSON.parse(await readRepoFile("deno.json"));
    assertStringIncludes(
      config.tasks["test:scripts"],
      " scripts/generate-runs-fixtures.test.ts",
    );
    const jobs = asRecord((await readWorkflow()).jobs, "workflow jobs");
    const sourceChecks = asRecord(jobs.ci, "source checks");
    const strategy = asRecord(sourceChecks.strategy, "source check strategy");
    const matrix = asRecord(strategy.matrix, "source check matrix");
    assert((matrix.check as string[]).includes("scripts"));
    const steps = sourceChecks.steps as YamlRecord[];
    const checkStep = steps.find((step) => step.name === "Run ${{ matrix.check }}");
    assert(checkStep, "source checks must run the selected check");
    assertStringIncludes(String(checkStep.run), "scripts) deno task test:scripts ;;");
    const gate = asRecord(jobs["quality-gate-merge"], "merge quality gate");
    assert((gate.needs as string[]).includes("ci"));
  });

  it("runs all integration and CLI files across six duration-balanced shards", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "jobs");
    const integration = asRecord(jobs["tests-integration"], "integration");
    const strategy = asRecord(integration.strategy, "strategy");
    const matrix = asRecord(strategy.matrix, "matrix");
    assertEquals(matrix.shard, [1, 2, 3, 4, 5, 6]);
    assertEquals(integration.name, "tests (integration shard ${{ matrix.shard }}/6)");
    const steps = integration.steps as YamlRecord[];
    const run = steps.find((step) => step.name === "Run integration shard")!;
    assertEquals(run.if, undefined);
    assertStringIncludes(String(run.run), "planIntegrationShard({ index, total: 6 })");
    assertStringIncludes(String(run.run), "DENO_SUITE_PROFILES[suite]");
    assertStringIncludes(String(run.run), "buildDenoSuiteCommandArgs(suite, files");
    // The shard must execute the reviewed dependency graph, not resolve new
    // transitive versions that can conflict with the dependency-age policy.
    assertStringIncludes(String(run.run), 'passthroughArgs: ["--frozen"]');
    assertEquals(String(run.run).includes("--no-lock"), false);
    assertStringIncludes(String(run.run), "buildTestProcessEnv(Deno.env.toObject(), profile.env)");
    assertStringIncludes(String(run.run), 'stdout: "piped"');
    assertStringIncludes(String(run.run), "const status = await waitForIntegrationBatch(child)");
    assertStringIncludes(String(run.run), "if (!status.success) Deno.exit(status.code)");
    const aggregate = asRecord(jobs.tests, "integration aggregate");
    assertEquals(aggregate.name, "tests (integration)");
    assertEquals(aggregate.needs, ["tested-run", "tests-integration"]);
  });

  it("checks only changed lines against the pull request or queue base with pinned qlty", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "jobs");
    const qlty = asRecord(jobs["qlty-check"], "qlty check job");
    assertEquals(qlty.name, QLTY_CHECK_NAME);
    assertEquals(
      qlty.if,
      "${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}",
    );
    assertEquals(qlty.permissions, { contents: "read" });
    assertEquals(JSON.stringify(qlty).includes("secrets."), false);
    const [checkout, install, check] = (qlty.steps as unknown[]).map((step) =>
      asRecord(step, "qlty step")
    );
    assert(checkout && install && check, "qlty check must checkout, install and check");
    assertEquals(asRecord(checkout.with, "qlty checkout"), {
      "persist-credentials": false,
      "fetch-depth": 0,
    });
    assertEquals(install.run, "scripts/ci/install-qlty.sh");
    const installer = await readRepoFile("scripts/ci/install-qlty.sh");
    assert(/^QLTY_VERSION=\d+\.\d+\.\d+$/m.test(installer), "qlty version must be pinned");
    for (
      const asset of [
        "aarch64-apple-darwin",
        "x86_64-unknown-linux-gnu",
        "aarch64-unknown-linux-gnu",
      ]
    ) {
      assert(
        new RegExp(`^ +asset=qlty-${asset}\\n +QLTY_SHA256=[0-9a-f]{64}$`, "m").test(installer),
        `qlty archive digest must be pinned for ${asset}`,
      );
    }
    assertStringIncludes(installer, "sha256sum --check --strict -");
    assertEquals(
      asRecord(check.env, "qlty check env").UPSTREAM,
      "${{ github.event.merge_group.base_sha }}",
    );

    const dir = await makeTempDir();
    try {
      await Deno.writeTextFile(`${dir}/qlty`, '#!/bin/sh\nprintf "%s " "$@"\n');
      await Deno.chmod(`${dir}/qlty`, 0o755);
      const git = async (...args: string[]): Promise<string> => {
        // The CI test task may only run bash, so git runs through it.
        const output = await new Deno.Command("bash", {
          args: [
            "-c",
            'git -c user.name=ci -c user.email=ci@example.com "$@"',
            "git",
            ...args,
          ],
          cwd: dir,
        }).output();
        assert(output.success, new TextDecoder().decode(output.stderr));
        return new TextDecoder().decode(output.stdout).trim();
      };
      const runCheck = (upstream: string): Promise<Deno.CommandOutput> =>
        new Deno.Command("bash", {
          args: ["-c", 'PATH="$FIXTURE_BIN_DIR:$PATH"\n' + String(check.run)],
          cwd: dir,
          env: { FIXTURE_BIN_DIR: dir, UPSTREAM: upstream },
          stdout: "piped",
          stderr: "piped",
        }).output();
      const sha = "0123456789abcdef0123456789abcdef01234567";
      await git("init", "--quiet", "--initial-branch=main");
      await git("commit", "--quiet", "--allow-empty", "-m", "stale base");
      for (
        const [upstream, code, expected] of [
          [sha, 0, `check --upstream ${sha} --no-progress --no-upgrade-check `],
          ["", 1, "::error::No base commit to compare against\n"],
          ["main", 1, "::error::No base commit to compare against\n"],
          [`${sha};echo unsafe`, 1, "::error::No base commit to compare against\n"],
        ] as const
      ) {
        const output = await runCheck(upstream);
        assertEquals(output.code, code, upstream);
        assertEquals(new TextDecoder().decode(output.stdout), expected);
      }

      // A pull request merge commit can sit on a newer main than the event's
      // base.sha. Its first parent is the main commit the change was merged into.
      await git("switch", "--quiet", "-c", "change");
      await git("commit", "--quiet", "--allow-empty", "-m", "change");
      await git("switch", "--quiet", "main");
      await git("commit", "--quiet", "--allow-empty", "-m", "newer main");
      const mergedInto = await git("rev-parse", "HEAD");
      await git("merge", "--quiet", "--no-ff", "-m", "pull request merge", "change");
      const merged = await runCheck("");
      assertEquals(merged.code, 0, new TextDecoder().decode(merged.stderr));
      assertEquals(
        new TextDecoder().decode(merged.stdout),
        `check --upstream ${mergedInto} --no-progress --no-upgrade-check `,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }

    const config = await readRepoFile(".qlty/qlty.toml");
    for (
      const plugin of ["oxc", "radarlint-js", "actionlint", "zizmor", "shellcheck", "gitleaks"]
    ) {
      assert(
        new RegExp(`\\[\\[plugin\\]\\]\\nname = "${plugin}"\\nversion = "[^"]+"`).test(config),
        `${plugin} must be enabled with a pinned version`,
      );
    }
  });

  it("runs the local qlty task on committed changes and propagates findings", async () => {
    const { tasks } = JSON.parse(await readRepoFile("deno.json"));
    assertEquals(tasks["lint:qlty"], "bash scripts/ci/install-qlty.sh --check");
    const installer = await readRepoFile("scripts/ci/install-qlty.sh");
    const version = /^QLTY_VERSION=(.+)$/m.exec(installer)?.[1];
    assert(version);
    const dir = await makeTempDir();
    try {
      const run = (script: string) =>
        new Deno.Command("bash", {
          args: ["-ec", script],
          cwd: dir,
          env: { XDG_CACHE_HOME: dir, GITHUB_PATH: "", RUNNER_TEMP: "" },
        }).output();
      const setup = await run(`
        git init -q
        git -c user.name=ci -c user.email=ci@example.com commit -qm base --allow-empty
        git update-ref refs/remotes/origin/main HEAD
        git -c user.name=ci -c user.email=ci@example.com commit -qm change --allow-empty
        git rev-parse HEAD^
      `);
      const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
      assert(setup.success, decode(setup.stderr));
      const base = decode(setup.stdout);
      await Deno.mkdir(`${dir}/scripts/ci`, { recursive: true });
      await Deno.writeTextFile(`${dir}/scripts/ci/install-qlty.sh`, installer);
      await Deno.writeTextFile(`${dir}/.git/info/exclude`, "*\n");
      const check = () =>
        run(`
        uname() { echo "Darwin arm64"; }
        curl() { echo "$@" >&2; exit 22; }
        export -f uname curl
        ${tasks["lint:qlty"]}
      `);
      const missing = await check();
      assert(!missing.success);
      assertStringIncludes(decode(missing.stderr), "scripts/ci/install-qlty.sh --local");
      assertStringIncludes(decode(missing.stderr), `v${version}/qlty-aarch64-apple-darwin.tar.xz`);

      const bin = `${dir}/veryfront/qlty/${version}/qlty-aarch64-apple-darwin`;
      await Deno.mkdir(bin, { recursive: true });
      await Deno.writeTextFile(
        `${bin}/qlty`,
        `#!/bin/sh
if [ "$1" = --version ]; then echo "qlty ${version} macos-arm64"; exit 0; fi
mkdir -p .qlty
echo config > .qlty/qlty.toml
for name in logs out plugin_cachedir results; do ln -s "$XDG_CACHE_HOME" ".qlty/$name"; done
echo "$@"
exit 7
`,
        { mode: 0o755 },
      );
      const result = await check();
      assertEquals(result.code, 7, decode(result.stderr));
      assertEquals(
        decode(result.stdout),
        `check --upstream ${base} --no-progress --no-upgrade-check`,
      );
      // Sandbox tests refuse a repository root that holds links leaving it.
      assertEquals(
        (await Array.fromAsync(Deno.readDir(`${dir}/.qlty`))).map(({ name }) => name),
        ["qlty.toml"],
      );

      await run("git add -f scripts/ci/install-qlty.sh");
      const dirty = await check();
      assertEquals(dirty.code, 1);
      assertStringIncludes(decode(dirty.stderr), "Commit your changes");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("retries a dropped qlty download and never caches a bad archive", async () => {
    const installer = await readRepoFile("scripts/ci/install-qlty.sh");
    const version = /^QLTY_VERSION=(.+)$/m.exec(installer)?.[1];
    assert(version);
    const dir = await makeTempDir();
    const asset = "qlty-aarch64-apple-darwin";
    try {
      await Deno.writeTextFile(`${dir}/install-qlty.sh`, installer);
      const run = (curlExit: number, args: string[]) =>
        new Deno.Command("bash", {
          args: [
            "-ec",
            `
              uname() { echo "Darwin arm64"; }
              curl() {
                echo "download" >&2
                if [[ ! -e "$XDG_CACHE_HOME/attempted" ]]; then
                  touch "$XDG_CACHE_HOME/attempted"
                  return "$CURL_EXIT"
                fi
                echo "invalid archive" > "${asset}.tar.xz"
              }
              export -f uname curl
              exec bash install-qlty.sh "$@"
            `,
            "bash",
            ...args,
          ],
          cwd: dir,
          env: { XDG_CACHE_HOME: dir, CURL_EXIT: String(curlExit) },
        }).output();
      const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
      const refused = await run(22, ["--local"]);
      assertEquals(refused.code, 22);
      assertEquals(decode(refused.stderr), "download");
      await Deno.remove(`${dir}/attempted`);

      const reset = await run(56, ["--local"]);
      assertEquals(reset.code, 1);
      assertEquals(
        decode(reset.stderr).split("\n").filter((line) => line === "download").length,
        2,
      );
      assertStringIncludes(decode(reset.stdout), `${asset}.tar.xz: FAILED`);
      const bin = `${dir}/veryfront/qlty/${version}/${asset}`;
      assertEquals(Array.from(Deno.readDirSync(bin)), []);

      const extra = await run(22, ["--local", "unexpected"]);
      assertEquals(extra.code, 2);
      assertStringIncludes(decode(extra.stderr), "Usage:");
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
    assertEquals(
      gate.if,
      "${{ always() && github.event_name != 'push' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}",
    );
    assertEquals(
      asRecord(step.env, "merge quality gate result env"),
      {
        REUSED_RUN_ID: REUSED_RUN_ID_EXPRESSION,
        MERGED_COVERAGE_REQUIRED: MERGED_COVERAGE_REQUIRED_EXPRESSION,
        QLTY_REQUIRED: QLTY_REQUIRED_EXPRESSION,
        ...RESULT_ENV,
      },
    );
  });

  it("keeps merged coverage production and merge-gate enforcement on the same trust condition", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
    const mergedGate = asRecord(jobs["merged-coverage-gate"], "merged coverage gate job");
    const mergedGateEnv = asRecord(
      mergedCoverageGateStep(mergedGate).env,
      "merged coverage gate env",
    );
    const gateEnv = asRecord(
      gateStep(asRecord(jobs["quality-gate-merge"], "merge quality gate job")).env,
      "merge quality gate result env",
    );

    assertEquals(
      asRecord(jobs["merged-coverage"], "merged coverage job").if,
      MERGED_COVERAGE_JOB_EXPRESSION,
    );
    assertEquals(mergedGate.name, MERGED_COVERAGE_GATE_CHECK_NAME);
    assertEquals(mergedGate.if, MERGED_COVERAGE_GATE_JOB_EXPRESSION);
    assertEquals(mergedGate.needs, [
      "merged-coverage",
      "merged-coverage-main",
      "tested-run",
      "version-check",
    ]);
    assertEquals(
      mergedGateEnv.MERGED_COVERAGE_RESULT,
      "${{ needs.tested-run.outputs.reuse == 'true' && needs.version-check.outputs.is_stable == 'false' && needs.merged-coverage-main.result || needs.merged-coverage.result }}",
    );
    assertEquals(gateEnv.MERGED_COVERAGE_REQUIRED, MERGED_COVERAGE_REQUIRED_EXPRESSION);
    assertEquals(gateEnv.QLTY_REQUIRED, QLTY_REQUIRED_EXPRESSION);
  });

  it("makes the merged coverage gate fail closed", async () => {
    assertEquals((await runMergedCoverageGate("success")).code, 0);
    for (const result of ["failure", "skipped", "cancelled"]) {
      assertEquals(
        (await runMergedCoverageGate(result)).code,
        1,
        `merged coverage result ${result} must fail the gate`,
      );
    }
  });

  it("imports one normalized merged coverage report with pinned actions and no private-measures API", async () => {
    const workflow = await readWorkflow();
    const jobs = asRecord(workflow.jobs, "cicd workflow jobs");
    const producer = asRecord(jobs["merged-coverage"], "merged coverage job");
    assert(
      Array.isArray(producer.steps),
      "merged coverage steps must be an array",
    );
    const producerSteps = producer.steps.map((step) => asRecord(step, "merged coverage step"));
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
      step.name === "Merge every coverage report"
    );
    const coverageScript = await readRepoFile("scripts/test/coverage-ci.ts");

    assertEquals(asRecord(producer.permissions, "merged coverage permissions"), {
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
      "merged coverage must download the coverage artifacts",
    );
    assert(
      nativeDownloadIndex > downloadIndex,
      "merged coverage must download native coverage",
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
      "merged coverage must install pinned Deno after downloading coverage",
    );
    assert(
      mergeIndex > setupIndex,
      "merged coverage must merge and normalize every report",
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
      "merged coverage path normalization must stay inside the merge task",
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
    assertEquals(
      JSON.stringify(producer).includes("secrets."),
      false,
      "the job that runs repository code must not receive secrets",
    );

    for (const step of producerSteps) {
      if (typeof step.uses !== "string" || step.uses.startsWith("./")) continue;
      assert(
        /^[^@]+@[0-9a-f]{40}$/.test(step.uses),
        `third-party action must be pinned to a commit SHA: ${step.uses}`,
      );
    }

    const runCommands = producerSteps.map((step) => String(step.run ?? "")).join("\n");
    assertEquals(runCommands.includes("api/measures"), false);
    assertEquals(runCommands.includes("api/qualitygates"), false);
    assertEquals(runCommands.includes("curl"), false);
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

  it("collects context ownership coverage in the head-owned merged coverage job while keeping the pool trusted", async () => {
    const jobs = asRecord(
      asRecord(parse(await Deno.readTextFile(WORKFLOW_PATH)), "workflow").jobs,
      "jobs",
    );
    const shards = asRecord(jobs["coverage-shards"], "coverage shards");
    assertEquals(shards.uses, "veryfront/veryfront-code/.github/workflows/ci-public-pool.yml@main");
    const merged = asRecord(jobs["merged-coverage"], "merged coverage");
    assert(Array.isArray(merged.steps));
    const steps = merged.steps.map((step) => asRecord(step, "merged coverage step"));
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
    const mergeIndex = steps.findIndex((step) => step.name === "Merge every coverage report");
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
    assert(onboarding, "Relocated onboarding tests must contribute to the merged coverage report");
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
    for (const name of ["merged-coverage", "merged-coverage-main"]) {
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

  it("does not upload or require LCOV after a failed coverage shard", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "jobs");
    const steps = asRecord(jobs["coverage-shards"], "coverage shards").steps as YamlRecord[];
    const failed = { success: false, failure: true, cancelled: false };
    const skipped = { "steps.transfer.outcome": "skipped", "steps.retry.outcome": "skipped" };
    const upload = steps.find((step) => step.id === "transfer");
    const gate = steps.find((step) => step.name === "Require coverage upload");
    assert(upload && gate);
    assert(evaluateWorkflowCondition(String(upload.if), {}));
    assertEquals(evaluateWorkflowCondition(String(upload.if), {}, failed), false);
    assertEquals(evaluateWorkflowCondition(String(gate.if), skipped, failed), false);
  });

  it("retries the coverage transfer once only for a pre-send connection timeout", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "jobs");
    for (
      const [job, action] of [["coverage-shards", "upload"], ["coverage", "download"]] as const
    ) {
      const steps = asRecord(jobs[job], job).steps as YamlRecord[];
      const transfers = steps.filter((step) =>
        String(step.uses).startsWith(`actions/${action}-artifact@`)
      );
      assertEquals(transfers.length, 2, job);
      const [first, retry] = transfers;
      assert(first && retry);
      assertEquals(first.id, "transfer");
      assertEquals(first["continue-on-error"], true);
      assertStringIncludes(
        String(asRecord(first.env, "env").NODE_OPTIONS),
        "--import=./scripts/ci/coverage-connection.mjs",
      );
      assertEquals(retry.id, "retry");
      assertEquals(retry.uses, first.uses);
      assertEquals(retry.with, first.with);
      assertEquals(retry["continue-on-error"], undefined);
      for (const step of transfers) assertEquals(step["timeout-minutes"], 4);
      if (action === "upload") {
        assertEquals(asRecord(first.with, "upload")["if-no-files-found"], "error");
      }
      const gate = steps[steps.indexOf(retry) + 1];
      assert(gate);
      assertEquals(gate.run, "exit 1");
      assertEquals(gate["continue-on-error"], undefined);
      for (
        const [outcome, timeout, second, shouldRetry, shouldFail] of [
          ["success", "", "skipped", false, false],
          ["failure", "", "skipped", false, true],
          ["failure", "true", "success", true, false],
          ["failure", "true", "failure", true, true],
          ["failure", "true", "skipped", true, true],
        ] as const
      ) {
        const context = {
          "steps.transfer.outcome": outcome,
          "steps.transfer.outputs.connect_timeout": timeout,
          "steps.retry.outcome": second,
        };
        assertEquals(evaluateWorkflowCondition(String(retry.if), context), shouldRetry);
        assertEquals(evaluateWorkflowCondition(String(gate.if), context), shouldFail);
        assertEquals(
          evaluateWorkflowCondition(String(retry.if), context, {
            success: false,
            failure: true,
            cancelled: false,
          }),
          false,
        );
      }
    }
  });

  it("distinguishes a failed connection from an ambiguous artifact write", async () => {
    const directory = await makeTempDir();
    try {
      const output = `${directory}/outputs`;
      for (
        const [method, code, syscall, expected, repeat = "once"] of [
          ["CreateArtifact", "ETIMEDOUT", "connect", true],
          ["ListArtifacts", "ETIMEDOUT", "connect", true],
          ["FinalizeArtifact", "ETIMEDOUT", "connect", false],
          ["CreateArtifact", "ETIMEDOUT", "read", false],
          ["CreateArtifact", "ECONNREFUSED", "connect", false],
          ["CreateArtifact", "ETIMEDOUT", "", false],
          ["CreateArtifact", "aggregate", "connect", true],
          ["ListArtifacts", "aggregate", "connect", true],
          ["CreateArtifact", "aggregate-mixed", "connect", false],
          ["CreateArtifact", "aggregate-read", "connect", false],
          ["CreateArtifact", "aggregate-empty", "connect", false],
          ["CreateArtifact", "ETIMEDOUT", "connect", false, "twice"],
        ] as const
      ) {
        await Deno.writeTextFile(output, "");
        // Fail lookup locally before any packets leave the process.
        const result = await new Deno.Command("node", {
          args: [
            "-e",
            `
            const [method, code, syscall, repeat] = process.argv.slice(1);
            for (let i = 0; i < (repeat === "twice" ? 2 : 1); i++) {
              const request = require("node:https").request({
                host: "fixture.invalid",
                method: "POST",
                path: "/twirp/github.actions.results.api.v1.ArtifactService/" + method,
                lookup: (_, options, done) => {
                  let error = Object.assign(new Error(), {code, syscall});
                  if (code.startsWith("aggregate")) {
                    const errors = code === "aggregate-empty" ? [] : [
                      Object.assign(new Error(), {code: "ETIMEDOUT", syscall: "connect"}),
                      Object.assign(new Error(), {
                        code: code === "aggregate-mixed" ? "ECONNREFUSED" : "ETIMEDOUT",
                        syscall: code === "aggregate-read" ? "read" : "connect",
                      }),
                    ];
                    error = Object.assign(new AggregateError(errors), {code: "ETIMEDOUT"});
                  }
                  process.nextTick(done, error);
                },
              });
              request.on("error", () => { process.exitCode = 1; });
              request.end();
            }
          `,
            method,
            code,
            syscall,
            repeat,
          ],
          env: {
            GITHUB_OUTPUT: output,
            NODE_OPTIONS: "--import=./scripts/ci/coverage-connection.mjs",
          },
          signal: AbortSignal.timeout(10_000),
        }).output();
        assertEquals(result.code, 1);
        assertEquals(new TextDecoder().decode(result.stderr), "");
        assertEquals(await Deno.readTextFile(output), expected ? "connect_timeout=true\n" : "");
      }
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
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
    const mergedCoveragePathMinutes = longestJobPathMinutes(jobs, "merged-coverage-gate") +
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
    assertStringIncludes(qualityGates, `${mergedCoveragePathMinutes}-minute maximum`);
  });

  it("documents merged coverage enforcement for manually dispatched runs", async () => {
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
        job.needs.includes("merged-coverage"),
        `${jobName} must wait for the merged coverage report and evaluate the complete merge correctness gate`,
      );
    }
  });

  it("stops the heavy coverage collector for cancelled PR and merge-group runs", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "cicd workflow jobs");
    const coverage = asRecord(jobs.coverage, "coverage gate job");
    assertEquals(
      coverage.if,
      "${{ always() && ((github.event_name != 'merge_group' && github.event_name != 'pull_request') || !cancelled()) && needs.tested-run.outputs.reuse != 'true' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}",
    );
    for (const name of ["tests", "merged-coverage-gate", "quality-gate-merge"]) {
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
    assertEquals(
      strategy["fail-fast"],
      "${{ github.event_name == 'merge_group' || github.event_name == 'pull_request' }}",
    );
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
      assert(
        expandTaskChain(entrypointTask).includes("deno task lint:ci-typescript"),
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
        .filter((name) => name !== "MERGED_COVERAGE_RESULT")
        .map((name) => [name, "skipped"]),
    );
    const result = await runGate(skipped, { reusedRunId: "36825693208" });

    assertEquals(result.code, 0);
    assertStringIncludes(
      new TextDecoder().decode(result.stdout),
      "COVERAGE_RESULT passed in merge-queue run 36825693208",
    );
  });

  it("still requires the merged coverage report and real failures when main reuses the merge-queue run", async () => {
    for (
      const [resultName, dependencyResult] of [
        ["MERGED_COVERAGE_RESULT", "skipped"],
        ["MERGED_COVERAGE_RESULT", "failure"],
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

  it("allows intentional merged coverage skips for fork and Dependabot pull requests", async () => {
    for (const dependencyResult of ["skipped", "success"]) {
      const result = await runGate(
        { MERGED_COVERAGE_RESULT: dependencyResult },
        { mergedCoverageRequired: false },
      );

      assertEquals(
        result.code,
        0,
        `MERGED_COVERAGE_RESULT=${dependencyResult} must not fail the merge gate when it is intentionally skipped`,
      );
    }
  });

  it("requires qlty check on pull requests and merge-group runs only", async () => {
    for (const dependencyResult of ["failure", "skipped", "cancelled"]) {
      assertEquals((await runGate({ QLTY_RESULT: dependencyResult })).code, 1);
    }
    assertEquals(
      (await runGate({ QLTY_RESULT: "skipped" }, { qltyRequired: false })).code,
      0,
      "manually dispatched runs have no base commit for qlty check",
    );
  });
});

// Publishers fold every merge-gate result except qlty check.
const PUBLISHER_RESULTS = Object.keys(RESULT_ENV).filter((key) => key !== "QLTY_RESULT");

describe("main release gate folding", () => {
  it("runs the merged coverage report before dispatch and preserves publisher correctness", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "jobs");
    for (const name of ["quality-gate-merge"]) {
      assertStringIncludes(String(asRecord(jobs[name], name).if), "github.event_name != 'push'");
    }
    for (const name of ["prerelease", "release"]) {
      const publisher = asRecord(jobs[name], name);
      assertEquals(jobNeeds(publisher, name).includes("quality-gate-merge"), false);
      const aggregate = gateStep(publisher);
      const original = gateStep(await readMergeGate());
      const originalRun = withoutQlty(String(original.run));
      if (name === "release") {
        assertEquals(aggregate.run, originalRun);
      } else {
        assertEquals(
          aggregate.run,
          originalRun.replace('[ "$result_name" != "MERGED_COVERAGE_RESULT" ] && ', ""),
        );
      }
      const {
        QLTY_REQUIRED: _qltyRequired,
        QLTY_RESULT: _qltyResult,
        ...originalEnv
      } = asRecord(original.env, "original env");
      assertEquals(asRecord(aggregate.env, "publisher env"), {
        ...originalEnv,
        MERGED_COVERAGE_RESULT: "${{ needs.merged-coverage.result }}",
      });
      for (const dependency of REQUIRED_DEPENDENCIES) {
        if (dependency === "qlty-check") continue;
        assert(
          jobNeeds(publisher, name).includes(
            dependency === "merged-coverage-gate" ? "merged-coverage" : dependency,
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
        const env = Object.fromEntries(PUBLISHER_RESULTS.map((key) => [key, "success"]));
        return await new Deno.Command("bash", {
          args: ["-c", String(aggregate.run)],
          env: {
            ...env,
            MERGED_COVERAGE_REQUIRED: "true",
            REUSED_RUN_ID: reusedRunId,
            ...overrides,
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
      };
      assertEquals((await run({})).code, 0);
      for (const key of PUBLISHER_RESULTS) {
        for (const result of ["failure", "cancelled", "skipped"]) {
          assertEquals((await run({ [key]: result })).code, 1, `${name} ${key}=${result}`);
          if (result !== "skipped" || (key === "MERGED_COVERAGE_RESULT" && name === "release")) {
            assertEquals((await run({ [key]: result }, "12345")).code, 1);
          }
        }
      }
      const reused = Object.fromEntries(
        PUBLISHER_RESULTS.filter((key) => key !== "MERGED_COVERAGE_RESULT").map((
          key,
        ) => [key, "skipped"]),
      );
      assertEquals((await run(reused, "12345")).code, 0);
      assertEquals(
        (await run({ ...reused, MERGED_COVERAGE_RESULT: "skipped" }, "12345")).code,
        name === "prerelease" ? 0 : 1,
      );
      assertEquals((await run(reused)).code, 1);
    }
  });

  it("rejects a failed correctness job before the publisher requests the production environment", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "jobs");
    const correctness = [
      "ci",
      "coverage",
      "tests",
      "tests-node",
      "tests-node-sandbox",
      "tests-bun",
      "tests-binary-e2e",
      "tests-e2e-rsc-browser",
      "merged-coverage",
    ];
    for (const name of ["prerelease", "release"]) {
      const job = asRecord(jobs[name], name);
      assertEquals(job.environment, "production");
      const admitted = (results: Record<string, string>, reuse = false) =>
        evaluateWorkflowCondition(String(job.if), {
          "github.event_name": "push",
          "github.repository": "veryfront/veryfront-code",
          "github.event.pull_request.head.repo.full_name": "",
          "github.event.pull_request.user.login": "",
          "needs.tested-run.result": "success",
          "needs.tested-run.outputs.reuse": reuse ? "true" : "false",
          "needs.version-check.result": "success",
          "needs.version-check.outputs.is_stable": name === "release" ? "true" : "false",
          "needs.version-check.outputs.stable_release_requested": "true",
          "needs.quality-gate-artifact.result": "success",
          "needs.quality-gate-release.result": "success",
          "needs.build-binaries.result": "success",
          ...Object.fromEntries(
            correctness.map((need) => [`needs.${need}.result`, "success"]),
          ),
          ...results,
        });
      assertEquals(admitted({}), true, `${name} admits a green run`);
      for (const need of correctness) {
        for (const result of ["failure", "cancelled", "skipped"]) {
          assertEquals(
            admitted({ [`needs.${need}.result`]: result }),
            false,
            `${name} ${need}=${result}`,
          );
        }
        assertEquals(
          admitted({ [`needs.${need}.result`]: "failure" }, true),
          false,
          `${name} reused ${need} failure`,
        );
      }
      // A reused run skips the tests; the stable release still needs fresh merged coverage.
      const reusedSkips = Object.fromEntries(
        correctness.filter((need) => need !== "merged-coverage").map((
          need,
        ) => [`needs.${need}.result`, "skipped"]),
      );
      assertEquals(
        admitted(reusedSkips, true),
        true,
        `${name} admits reused skips`,
      );
      assertEquals(
        admitted({ ...reusedSkips, "needs.merged-coverage.result": "skipped" }, true),
        name === "prerelease",
      );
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

  it("observes both aggregate gates and every prerequisite independently without privileged test jobs", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "workflow jobs");
    const ancestors = new Set<string>();
    const visit = (name: string) => {
      if (ancestors.has(name)) return;
      ancestors.add(name);
      for (const dependency of jobNeeds(asRecord(jobs[name], name), name)) {
        visit(dependency);
      }
    };
    for (const name of REQUIRED_DEPENDENCIES) visit(name);
    // An aggregate gate can fail on its own after its prerequisites passed, so it is observed too.
    for (const name of ["quality-gate-merge", "quality-gate-artifact"]) {
      visit(name);
    }
    for (
      const name of [
        "quality-gate-merge",
        "quality-gate-artifact",
        "tests-npm-install-smoke",
        "tests-runtime-critical-flow",
      ]
    ) {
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
      if (name === "merged-coverage-main") {
        assertStringIncludes(
          String(asRecord(jobs[name], name).if),
          "needs.tested-run.outputs.reuse == 'true'",
        );
        continue; // These jobs cannot run on merge_group, where reuse is false.
      }
      const observer = asRecord(
        jobs[`cancel-after-${name}`],
        `${name} failure observer`,
      );
      assertEquals(observer.needs, [name]);
      assertEquals(
        observer.if,
        "${{ failure() && (github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)) }}",
      );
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
          "${{ github.event_name == 'merge_group' || github.event_name == 'pull_request' }}",
        );
      }
    }
  });

  it("cancels failed trusted PR and queue jobs without admitting forks or other events", async () => {
    const jobs = asRecord((await readWorkflow()).jobs, "workflow jobs");
    for (const [name, value] of Object.entries(jobs)) {
      if (!name.startsWith("cancel-after-")) continue;
      const observer = asRecord(value, name);
      for (
        const event of [
          "pull_request",
          "merge_group",
          "push",
          "workflow_dispatch",
          "pull_request_target",
        ]
      ) {
        for (const headRepo of ["veryfront/veryfront-code", "contributor/veryfront-code", ""]) {
          for (const failed of [false, true]) {
            assertEquals(
              evaluateWorkflowCondition(String(observer.if), {
                "github.event_name": event,
                "github.repository": "veryfront/veryfront-code",
                "github.event.pull_request.head.repo.full_name": headRepo,
              }, { success: !failed, failure: failed, cancelled: false }),
              failed &&
                (event === "merge_group" ||
                  (event === "pull_request" && headRepo === "veryfront/veryfront-code")),
              `${name}: ${event} from ${headRepo}, failed=${failed}`,
            );
          }
        }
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

  it("admits trusted PR and merge-group cancellation while preserving always aggregators", async () => {
    const workflow = asRecord(
      parse(await readRepoFile(".github/workflows/cancel-failed-merge-group.yml")),
      "cancel workflow",
    );
    assertEquals(asRecord(workflow.on, "cancel triggers"), { workflow_call: null });
    assertEquals(workflow.permissions, { actions: "write" });
    const jobs = asRecord(workflow.jobs, "cancel jobs");
    assertEquals(Object.keys(jobs), ["cancel"]);
    const job = asRecord(jobs.cancel, "cancel job");
    for (
      const event of [
        "pull_request",
        "merge_group",
        "push",
        "workflow_dispatch",
        "pull_request_target",
      ]
    ) {
      for (
        const headRepo of [
          "veryfront/veryfront-code",
          "contributor/veryfront-code",
          "",
        ]
      ) {
        assertEquals(
          evaluateWorkflowCondition(String(job.if), {
            "github.event_name": event,
            "github.repository": "veryfront/veryfront-code",
            "github.event.pull_request.head.repo.full_name": headRepo,
          }),
          event === "merge_group" ||
            (event === "pull_request" &&
              headRepo === "veryfront/veryfront-code"),
          `${event} from ${headRepo || "no PR"}`,
        );
      }
    }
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

it("PR and merge-group binary e2e own their process group and preserve other event behavior", async () => {
  const workflow = asRecord(parse(await Deno.readTextFile(WORKFLOW_PATH)), "workflow");
  const job = asRecord(asRecord(workflow.jobs, "jobs")["tests-binary-e2e"], "binary e2e");
  const steps = (job.steps as unknown[]).map((step) => asRecord(step, "step"));
  const native = steps.find((step) => step.name === "Run cancellable binary e2e");
  assert(native, "merge-group binary e2e must use a native cancellable step");
  assertEquals(
    native.if,
    "${{ github.event_name == 'merge_group' || github.event_name == 'pull_request' }}",
  );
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
  assertEquals(
    retry.if,
    "${{ github.event_name != 'merge_group' && github.event_name != 'pull_request' }}",
  );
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
