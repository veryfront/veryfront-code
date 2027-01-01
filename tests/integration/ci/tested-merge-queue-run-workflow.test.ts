import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";

// A main run publishes the build its merge-queue run already tested when that
// run succeeded on the same SHA and its artifacts still exist; otherwise it
// runs the full pipeline. See scripts/ci/tested-merge-queue-run.ts.

type YamlRecord = Record<string, unknown>;

const TRUSTED =
  "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)";
const MAIN = "github.ref == 'refs/heads/main'";
const MAIN_WITHOUT_MAINTENANCE = `${MAIN} && inputs.maintenance_release_number == ''`;
const MAINTENANCE =
  "(github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != '' && startsWith(github.ref, 'refs/heads/maintenance/rc.'))";
const MAIN_OR_MAINTENANCE = `(${MAIN_WITHOUT_MAINTENANCE}) || ${MAINTENANCE}`;
const SKIP_ON_REUSE = "!cancelled() && needs.tested-run.outputs.reuse != 'true'";
const REUSED_RUN_ID_EXPRESSION =
  "${{ needs.tested-run.outputs.reuse == 'true' && needs.tested-run.outputs.run_id || '' }}";

// Jobs the merge-queue run already ran on this commit.
const SKIPPED_ON_REUSE = [
  "ci",
  "tests-integration",
  "npm-compatibility-artifact",
  "tests-windows-localhost",
  "coverage-shards",
  "coverage-node-executor",
  "coverage-integration-client",
  "tests-e2e-rsc-browser",
  "tests-binary-e2e",
  "npm-smoke-node-versions",
  "tests-sentry-runtime-packages",
  "tests-split-mode",
] as const;
// Jobs that skip because a job they need skipped.
const SKIPPED_WITH_DEPENDENCY: Record<string, string> = {
  "tests-node": "npm-compatibility-artifact",
  "tests-node-sandbox": "npm-compatibility-artifact",
  "tests-bun": "npm-compatibility-artifact",
  "tests-runtime-critical-flow": "npm-compatibility-artifact",
  "tests-npm-install-smoke": "npm-compatibility-artifact",
  "codecov-upload": "coverage-shards",
};
// The coverage gate skips itself on a reused run; it already has a status
// function and more than one dependency.
const COVERAGE_GATE = "coverage";
// Jobs that still run on a reused main run, or never run on main.
const KEPT = [
  "component-contracts",
  "publish-platform-component",
  "tested-run",
  // Required integration check; it accepts skipped shards on a reused run.
  "tests",
  "merged-coverage",
  "merged-coverage-main",
  "source-coverage-context-ownership",
  "source-coverage-connected-local",
  "merged-coverage-gate",
  // Runs only on pull requests and merge-group runs, never on main.
  "qlty-check",
  // Runs only on fork pull requests, never on main.
  "ci-fork-pull-request",
  "quality-gate-merge",
  "quality-gate-artifact",
  "quality-gate-release",
  "version-check",
  "tests-proxy-binary",
  "build-binaries",
  "prerelease",
  "npm-rc-publication",
  "github-prerelease",
  "release",
  "publish-public-release",
  "prepare-next-rc",
  "enable-next-rc",
  "registry-validation-rc",
  "npm-registry-validation-rc",
  "quality-gate-registry",
  "publish-current-release",
  "dispatch-framework-pins",
  "update-homebrew",
  // Runs only on pull requests and the merge queue.
  "queue-tree-observation",
] as const;

function asRecord(value: unknown, context: string): YamlRecord {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${context} must be an object`,
  );
  return value as YamlRecord;
}

async function readJobs(): Promise<YamlRecord> {
  const workflow = asRecord(
    parse(
      await Deno.readTextFile(new URL("../../../.github/workflows/cicd.yml", import.meta.url)),
    ),
    "cicd workflow",
  );
  return asRecord(workflow.jobs, "cicd workflow jobs");
}

function job(jobs: YamlRecord, name: string): YamlRecord {
  return asRecord(jobs[name], `${name} job`);
}

function needs(value: YamlRecord): string[] {
  if (value.needs === undefined) return [];
  return typeof value.needs === "string" ? [value.needs] : value.needs as string[];
}

const STATUS_FUNCTION = /always\(\)|!cancelled\(\)|failure\(\)|cancelled\(\)/;

function ancestors(jobs: YamlRecord, name: string, found = new Set<string>()): Set<string> {
  for (const dependency of needs(job(jobs, name))) {
    if (found.has(dependency)) continue;
    found.add(dependency);
    ancestors(jobs, dependency, found);
  }
  return found;
}

// GitHub skips a job whose `if` has no status function when any job upstream
// of it skipped, not only a direct dependency.
function assertRunsDespiteSkippedAncestors(
  jobs: YamlRecord,
  skipped: ReadonlySet<string>,
  scenario: string,
): void {
  for (const name of Object.keys(jobs)) {
    if (skipped.has(name)) continue;
    const skippedAncestors = [...ancestors(jobs, name)].filter((ancestor) => skipped.has(ancestor));
    if (skippedAncestors.length === 0) continue;
    assert(
      STATUS_FUNCTION.test(String(job(jobs, name).if)),
      `${name} must use a status function: ${skippedAncestors.join(", ")} skip on ${scenario}`,
    );
  }
}

function steps(value: YamlRecord, context: string): YamlRecord[] {
  assert(Array.isArray(value.steps), `${context} steps must be an array`);
  return value.steps.map((step) => asRecord(step, `${context} step`));
}

function namedStep(value: YamlRecord, name: string): YamlRecord {
  const step = steps(value, name).find((candidate) => candidate.name === name);
  assert(step, `missing step ${name}`);
  return step;
}

async function runReleaseGate(env: Record<string, string>): Promise<Deno.CommandOutput> {
  const gate = job(await readJobs(), "quality-gate-release");
  return await new Deno.Command("bash", {
    args: ["-c", String(namedStep(gate, "Require release test results").run)],
    env: {
      TESTED_RUN_RESULT: "success",
      REUSED_RUN_ID: "",
      ARTIFACT_BUILD_RESULT: "success",
      SENTRY_RUNTIME_PACKAGES_RESULT: "success",
      WINDOWS_LOCALHOST_RESULT: "success",
      ...env,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

describe("tested merge-queue run workflow", () => {
  it("measures PR tree reuse in an observer that no gate depends on", async () => {
    const jobs = await readJobs();
    const observer = job(jobs, "queue-tree-observation");
    assertEquals(
      observer.if,
      "${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}",
    );
    assertEquals(observer.needs, undefined, "the observer waits for no gate");
    assertEquals(observer["continue-on-error"], true, "a broken observer cannot fail the run");
    assertEquals(observer["timeout-minutes"], 10);
    assertEquals(observer.permissions, {
      actions: "read",
      contents: "read",
      "pull-requests": "read",
    });
    for (const [name, other] of Object.entries(jobs)) {
      const needs = asRecord(other, name).needs;
      assertEquals(
        [needs].flat().includes("queue-tree-observation"),
        false,
        `${name} must not depend on the observer`,
      );
    }
    const record = namedStep(observer, "Record the tested PR tree");
    assertEquals(record.if, "github.event_name == 'pull_request'");
    assertStringIncludes(String(record.run), "git rev-parse HEAD^{tree}");
    const artifact = namedStep(observer, "Upload the tested PR tree");
    assertEquals(artifact.if, "github.event_name == 'pull_request'");
    assertEquals(
      asRecord(artifact.with, "tree artifact").name,
      "tested-tree-${{ steps.pr-tree.outputs.tree }}",
    );
    assertEquals(asRecord(artifact.with, "tree artifact")["retention-days"], 14);
    const dryRun = namedStep(observer, "Measure identical queue tree (dry run)");
    assertEquals(dryRun.if, "github.event_name == 'merge_group'");
    assertEquals(dryRun["timeout-minutes"], 3, "a hung lookup must not hold the queue entry");
    assertStringIncludes(String(dryRun.run), "scripts/ci/queue-tree-dry-run.ts");
    assertEquals(asRecord(dryRun.env, "queue env").QUEUE_HEAD_REF, "${{ github.ref_name }}");
    assertEquals(dryRun.id, undefined, "dry-run decisions cannot drive gate conditions");

    const tested = job(jobs, "tested-run");
    const names = steps(tested, "tested-run").map((step) => step.name);
    assertEquals(names.includes("Measure identical queue tree (dry run)"), false);
    assertEquals(
      asRecord(tested.outputs, "tested outputs").reuse,
      "${{ steps.decide.outputs.reuse || 'false' }}",
    );
  });

  it("decides tested runs on main while accepting explicit maintenance RC numbers", async () => {
    const tested = job(await readJobs(), "tested-run");

    assertEquals(tested.if, `\${{ ${TRUSTED} }}`);
    assertEquals(
      namedStep(tested, "Validate maintenance release number").if,
      "github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != ''",
    );
    assertEquals(
      namedStep(tested, "Find the tested merge-queue run").if,
      MAIN_WITHOUT_MAINTENANCE,
      "tested-run lookup works on main only for normal releases",
    );
    assertEquals(
      namedStep(tested, "Record release number").if,
      MAIN_OR_MAINTENANCE,
    );
    assertEquals(
      namedStep(tested, "Upload release number").if,
      MAIN_OR_MAINTENANCE,
    );
    assertEquals(tested.permissions, { actions: "read", contents: "read" });
    assertEquals(tested.outputs, {
      reuse: "${{ steps.decide.outputs.reuse || 'false' }}",
      run_id: "${{ steps.decide.outputs.run_id }}",
      release_number:
        "${{ steps.maintenance.outputs.release_number || steps.decide.outputs.release_number || github.run_number }}",
    });
    assertStringIncludes(
      String(namedStep(tested, "Find the tested merge-queue run").run),
      "scripts/ci/tested-merge-queue-run.ts",
    );
  });

  it("rejects maintenance RC publication from untrusted refs before recording a release number", async () => {
    // Match the default Actions Bash shell, which exits on failed commands.
    const tested = job(await readJobs(), "tested-run");
    const validation = String(namedStep(tested, "Validate maintenance release number").run);
    for (
      const [githubRef, message] of [
        [
          "refs/heads/main",
          "Maintenance RC publication must be dispatched from a protected maintenance/rc.<number> branch.",
        ],
        [
          "refs/heads/fix/maintenance-rc-publication",
          "Maintenance RC publication must be dispatched from a protected maintenance/rc.<number> branch.",
        ],
        [
          "refs/heads/maintenance/rc.21995",
          "maintenance_release_number must match the maintenance branch suffix.",
        ],
      ] as const
    ) {
      const output = await new Deno.Command("bash", {
        args: ["-e", "-c", validation],
        env: {
          GITHUB_OUTPUT: "/dev/null",
          GITHUB_REF: githubRef,
          RELEASE_NUMBER: "21996",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();

      assertEquals(output.code, 1, githubRef);
      assertStringIncludes(new TextDecoder().decode(output.stderr), message);
    }
  });

  it("rejects unprotected, moved or unreadable maintenance branches before recording a release", async () => {
    const tested = job(await readJobs(), "tested-run");
    const validation = String(namedStep(tested, "Validate maintenance release number").run);
    for (
      const [protectedRef, identity, failRead] of [
        ["false", '{"sha":"expected-head","protected":true}', "false"],
        ["true", '{"sha":"expected-head","protected":false}', "false"],
        ["true", '{"sha":"different-head","protected":true}', "false"],
        ["true", '{"sha":"expected-head","protected":true}', "true"],
      ]
    ) {
      const output = await new Deno.Command("bash", {
        args: [
          "-e",
          "-c",
          'gh() { if [ "$FAIL_READ" = true ]; then return 1; fi; echo "$BRANCH_IDENTITY"; }\n' +
          validation,
        ],
        env: {
          GITHUB_OUTPUT: "/dev/null",
          GITHUB_REF: "refs/heads/maintenance/rc.21996",
          RELEASE_NUMBER: "21996",
          GITHUB_REF_PROTECTED: protectedRef,
          GITHUB_REPOSITORY: "veryfront/test",
          GITHUB_SHA: "expected-head",
          BRANCH_IDENTITY: identity,
          FAIL_READ: failRead,
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(output.code === 0, false);
      assertEquals(new TextDecoder().decode(output.stdout).includes("release_number="), false);
    }
  });

  it("accepts maintenance RC publication only from the matching maintenance branch", async () => {
    const tested = job(await readJobs(), "tested-run");
    const validation = String(namedStep(tested, "Validate maintenance release number").run);
    const outputPath = await Deno.makeTempFile();
    try {
      const output = await new Deno.Command("bash", {
        args: [
          "-e",
          "-c",
          'gh() { echo "{\\"sha\\":\\"expected-head\\",\\"protected\\":true}"; }\n' + validation,
        ],
        env: {
          GITHUB_REF_PROTECTED: "true",
          GITHUB_REPOSITORY: "veryfront/test",
          GITHUB_SHA: "expected-head",
          GITHUB_OUTPUT: outputPath,
          GITHUB_REF: "refs/heads/maintenance/rc.21996",
          RELEASE_NUMBER: "21996",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();

      assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
      assertEquals(await Deno.readTextFile(outputPath), "release_number=21996\n");
    } finally {
      await Deno.remove(outputPath);
    }
  });

  it("requires every artifact a reused run consumes", async () => {
    const jobs = await readJobs();
    const command = String(
      namedStep(job(jobs, "tested-run"), "Find the tested merge-queue run").run,
    );
    const shards = asRecord(
      asRecord(job(jobs, "coverage-shards").strategy, "coverage shard strategy").matrix,
      "coverage shard matrix",
    ).shard as number[];

    for (
      const artifact of [
        '"npm-compatibility-${GITHUB_SHA}"',
        ...shards.map((shard) => `coverage-shard-${shard}`),
        "coverage-native-executor",
        "coverage-integration-client",
      ]
    ) {
      assertStringIncludes(command, artifact);
    }
  });

  it("records the release number before any release job can start", async () => {
    const jobs = await readJobs();
    const upload = namedStep(job(jobs, "tested-run"), "Upload release number");

    assertEquals(
      asRecord(upload.with, "release number upload").name,
      "release-number-${{ steps.maintenance.outputs.release_number || steps.decide.outputs.release_number }}",
    );
    for (const name of ["build-binaries", "prerelease", "release"]) {
      assert(needs(job(jobs, name)).includes("tested-run"), `${name} must wait for tested-run`);
    }
  });

  it("numbers RC builds by the tested run", async () => {
    const jobs = await readJobs();

    assertEquals(
      asRecord(namedStep(job(jobs, "build-binaries"), "Prepare RC build version").env, "env")
        .VERSION,
      "${{ needs.version-check.outputs.version }}.${{ needs.tested-run.outputs.release_number }}",
    );
    assertEquals(
      asRecord(namedStep(job(jobs, "prerelease"), "Compute RC version").env, "env").RUN_NUMBER,
      "${{ needs.tested-run.outputs.release_number }}",
    );
  });

  it("skips every test job when main reuses the merge-queue run", async () => {
    const jobs = await readJobs();

    for (const name of SKIPPED_ON_REUSE) {
      const value = job(jobs, name);
      assertEquals(needs(value), ["tested-run"], `${name} must wait for tested-run`);
      assertStringIncludes(String(value.if), `\${{ ${SKIP_ON_REUSE} && ${TRUSTED}`);
    }
    for (const [name, dependency] of Object.entries(SKIPPED_WITH_DEPENDENCY)) {
      const value = job(jobs, name);
      assert(needs(value).includes(dependency), `${name} must need ${dependency}`);
      assert(
        !/always\(\)|!cancelled\(\)|failure\(\)/.test(String(value.if)),
        `${name} must skip when ${dependency} skips`,
      );
    }
  });

  it("runs every pull request and merge-queue job despite main-only jobs skipping", async () => {
    const jobs = await readJobs();
    const offMain = new Set(
      Object.keys(jobs).filter((name) =>
        /github\.ref == 'refs\/heads\/main'|vars\.|&& github\.event_name == 'pull_request'/.test(
          String(job(jobs, name).if),
        )
      ),
    );

    assert(offMain.has("version-check") && offMain.has("quality-gate-release"));
    assert(!offMain.has("tested-run"), "tested-run must run on every ref");
    assertRunsDespiteSkippedAncestors(jobs, offMain, "pull request and merge-queue runs");
  });

  it("runs the gates and release jobs despite reused test jobs skipping", async () => {
    const jobs = await readJobs();
    const skipped = new Set<string>([
      ...SKIPPED_ON_REUSE,
      ...Object.keys(SKIPPED_WITH_DEPENDENCY),
      COVERAGE_GATE,
      "tests-proxy-binary",
    ]);

    assertStringIncludes(
      String(job(jobs, COVERAGE_GATE).if),
      "needs.tested-run.outputs.reuse != 'true'",
    );
    assertRunsDespiteSkippedAncestors(jobs, skipped, "a reused main run");
    for (const name of ["prerelease", "release"]) {
      const condition = String(job(jobs, name).if);
      const publisher = job(jobs, name);
      const aggregate = namedStep(publisher, "Require merge correctness dependencies");
      const env = asRecord(aggregate.env, "publisher correctness environment");
      for (const dependency of needs(publisher)) {
        if (
          [
            "tested-run",
            "version-check",
            "quality-gate-artifact",
            "quality-gate-release",
            "build-binaries",
          ].includes(dependency)
        ) {
          assertStringIncludes(
            condition,
            `needs.${dependency}.result == 'success'`,
            `${name} must require ${dependency} explicitly`,
          );
        } else {
          const entry = Object.entries(env).find(([, value]) =>
            value === `\${{ needs.${dependency}.result }}`
          );
          assert(entry, `${name} must read ${dependency} in the folded gate`);
          assertStringIncludes(
            String(aggregate.run),
            entry[0],
            `${name} must evaluate ${dependency}`,
          );
        }
      }
    }
  });

  it("classifies every job's behaviour on a reused main run", async () => {
    const observers = [
      "cancel-after-ci",
      "cancel-after-coverage",
      "cancel-after-tests",
      "cancel-after-tests-node",
      "cancel-after-tests-node-sandbox",
      "cancel-after-tests-bun",
      "cancel-after-tests-binary-e2e",
      "cancel-after-tests-e2e-rsc-browser",
      "cancel-after-merged-coverage-gate",
      "cancel-after-tested-run",
      "cancel-after-coverage-shards",
      "cancel-after-tests-integration",
      "cancel-after-npm-compatibility-artifact",
      "cancel-after-npm-smoke-node-versions",
      "cancel-after-tests-npm-install-smoke",
      "cancel-after-tests-runtime-critical-flow",
      "cancel-after-qlty-check",
      "cancel-after-merged-coverage",
      "cancel-after-source-coverage-context-ownership",
      "cancel-after-source-coverage-connected-local",
      "cancel-after-coverage-node-executor",
      "cancel-after-coverage-integration-client",
      "cancel-after-quality-gate-merge",
      "cancel-after-quality-gate-artifact",
    ];
    const jobs = await readJobs();
    for (const name of observers) {
      assertEquals(
        job(jobs, name).if,
        "${{ failure() && (github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)) }}",
      );
    }
    const classified = [
      ...observers,
      ...SKIPPED_ON_REUSE,
      ...Object.keys(SKIPPED_WITH_DEPENDENCY),
      COVERAGE_GATE,
      ...KEPT,
    ].sort();

    assertEquals(Object.keys(await readJobs()).sort(), classified);
  });

  it("gates releases on the release-only tests or the reused run", async () => {
    const gate = job(await readJobs(), "quality-gate-release");
    assertEquals(gate.name, "quality gate (release)");
    assertEquals(
      gate.if,
      `\${{ always() && ${TRUSTED} && (${MAIN_OR_MAINTENANCE}) }}`,
    );
    assertEquals(
      asRecord(namedStep(gate, "Require release test results").env, "env").REUSED_RUN_ID,
      REUSED_RUN_ID_EXPRESSION,
    );

    assertEquals((await runReleaseGate({})).code, 0);
    const skipped = {
      ARTIFACT_BUILD_RESULT: "skipped",
      SENTRY_RUNTIME_PACKAGES_RESULT: "skipped",
      WINDOWS_LOCALHOST_RESULT: "skipped",
    };
    const reused = await runReleaseGate({ ...skipped, REUSED_RUN_ID: "36825693208" });
    assertEquals(reused.code, 0);
    assertStringIncludes(
      new TextDecoder().decode(reused.stdout),
      "WINDOWS_LOCALHOST_RESULT passed in merge-queue run 36825693208",
    );
    assertEquals((await runReleaseGate(skipped)).code, 1);
    assertEquals(
      (await runReleaseGate({ SENTRY_RUNTIME_PACKAGES_RESULT: "failure", REUSED_RUN_ID: "1" }))
        .code,
      1,
    );
    assertEquals((await runReleaseGate({ TESTED_RUN_RESULT: "failure" })).code, 1);
  });
});
