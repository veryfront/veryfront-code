import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";
import { checkMinimumStarterPage } from "../../../scripts/test/npm-install-smoke.ts";
import { inlinePublicPoolJobs } from "../../../scripts/ci/public-pool-jobs.ts";
import {
  type InstalledCredentialProbe,
  installedCredentialProbeProfile,
  runInstalledCredentialProbes,
  withInstalledProbeCleanup,
} from "../../../scripts/test/installed-credential-probes.ts";
import {
  type CredentialProbeRuntime,
  installedCredentialProcessFailure,
  installedRuntimeCredentialProbeProfile,
  runInstalledRuntimeCredentialProbes,
} from "../../../scripts/test/installed-runtime-credential-probes.ts";

type YamlRecord = Record<string, unknown>;

const WORKFLOW_PATH = new URL(
  "../../../.github/workflows/cicd.yml",
  import.meta.url,
);

const RESTORE_ACTION = "./.github/actions/restore-npm-workspace";

const RESTORE_ACTION_PATH = new URL(
  "../../../.github/actions/restore-npm-workspace/action.yml",
  import.meta.url,
);

function asRecord(value: unknown, context: string): YamlRecord {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${context} must be an object`,
  );
  return value as YamlRecord;
}

function jobSteps(job: YamlRecord, context: string): YamlRecord[] {
  assert(Array.isArray(job.steps), `${context} steps must be an array`);
  return job.steps.map((step) => asRecord(step, `${context} step`));
}

async function readJobs(): Promise<YamlRecord> {
  const workflow = asRecord(
    parse(await Deno.readTextFile(WORKFLOW_PATH)),
    "CI workflow",
  );
  return await inlinePublicPoolJobs(workflow);
}

function namedStep(job: YamlRecord, name: string): YamlRecord {
  const step = jobSteps(job, String(job.name)).find((step) => step.name === name);
  assert(step, `${String(job.name)} must include ${name}`);
  return step;
}

async function runArtifactGate(
  overrides: Record<string, string> = {},
): Promise<Deno.CommandOutput> {
  const jobs = await readJobs();
  const gate = asRecord(jobs["quality-gate-artifact"], "artifact gate");
  const step = namedStep(gate, "Require canonical artifact compatibility");
  return await new Deno.Command("bash", {
    args: ["-c", String(step.run)],
    env: {
      ARTIFACT_BUILD_RESULT: "success",
      NPM_SMOKE_RESULT: "success",
      RUNTIME_CRITICAL_FLOW_RESULT: "success",
      ...overrides,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

describe("canonical npm artifact workflow", () => {
  it("reports a clean server exit before the starter answered", async () => {
    const server = {
      exitCode: () => 0,
      log: () => "Veryfront",
    };
    const error = await assertRejects(
      () => checkMinimumStarterPage(server, "http://localhost/", "bun 1.3.3 dev"),
      Error,
      "bun 1.3.3 dev",
    );
    assert(error instanceof Error && "devLog" in error);
    assertStringIncludes(error.message, "HTTP unavailable");
    assertStringIncludes(error.message, "exit code 0");
    assertEquals(error.devLog, "Veryfront");
  });

  it("reports the runtime, mode and server log when a starter request times out", async () => {
    const server = { exitCode: () => undefined, log: () => "render started" };
    const error = await assertRejects(
      () =>
        checkMinimumStarterPage(
          server,
          "http://localhost/",
          "deno dev",
          () =>
            Promise.reject(
              new DOMException("render timed out", "TimeoutError"),
            ),
        ),
      Error,
      "deno dev",
    );
    assert(error instanceof Error && "devLog" in error);
    assertStringIncludes(error.message, "render timed out");
    assertEquals(error.devLog, "render started");
  });

  it("builds once and uploads SHA-addressed package and runtime artifacts", async () => {
    const jobs = await readJobs();
    const producer = asRecord(
      jobs["npm-compatibility-artifact"],
      "npm compatibility artifact producer",
    );
    const steps = jobSteps(producer, "npm compatibility artifact producer");

    assertEquals(producer.name, "npm compatibility artifact");
    assertEquals(
      steps.filter((step) => String(step.run).includes("deno task build:npm"))
        .length,
      1,
      "The canonical producer must build npm output exactly once",
    );
    assert(
      steps.some((step) =>
        String(step.run).includes(
          "scripts/ci/npm-compatibility-artifact.ts pack",
        )
      ),
      "The producer must create the package-version and SHA-256 manifest",
    );
    const publicApi = steps.find((step) => step.run === "deno task public-api:check");
    assert(publicApi, "The producer must refuse unapproved breaks to stable exports");
    assertStringIncludes(String(publicApi.if), "github.event_name == 'pull_request'");
    assertStringIncludes(String(publicApi.if), "github.event_name == 'merge_group'");
    assertEquals(publicApi["continue-on-error"], undefined);
    const upload = steps.find((step) =>
      String(step.uses).startsWith("actions/upload-artifact@") &&
      asRecord(step.with, "artifact upload inputs").name ===
        "npm-compatibility-${{ github.sha }}"
    );
    assert(upload, "The producer must upload the canonical package set");
    assertEquals(
      asRecord(upload.with, "artifact upload inputs").name,
      "npm-compatibility-${{ github.sha }}",
    );
    assertEquals(
      asRecord(upload.with, "artifact upload inputs").path,
      "dist/npm-compatibility",
    );
    assertEquals(
      asRecord(upload.with, "artifact upload inputs").overwrite,
      true,
      "Reruns must replace the SHA-addressed canonical artifact",
    );
    assertEquals(
      asRecord(upload.with, "artifact upload inputs")["retention-days"],
      30,
      "The tested npm artifact must remain available through production approval",
    );
    const runtimeDependencies = namedStep(
      producer,
      "Install runtime resolver fixture",
    );
    assertStringIncludes(
      String(runtimeDependencies.run),
      "npm ci --ignore-scripts --prefix tests/node/resolver-dependencies",
    );
    assertStringIncludes(
      String(runtimeDependencies.run),
      "cp -R tests/node/resolver-dependencies/node_modules/. npm/node_modules/",
    );
    assert(
      steps.indexOf(runtimeDependencies) >
        steps.indexOf(namedStep(producer, "Build and pack tested npm output")),
      "test fixtures must not affect the published package manifest",
    );
    const archive = namedStep(producer, "Archive npm runtime workspace");
    assert(
      steps.indexOf(runtimeDependencies) < steps.indexOf(archive),
      "runtime dependencies must be archived for all consumers",
    );
    assertStringIncludes(
      String(archive.run),
      "tar -cf - npm | gzip -1 > dist/npm-runtime-workspace.tar.gz",
    );
    const runtimeUpload = steps.find((step) =>
      String(step.uses).startsWith("actions/upload-artifact@") &&
      asRecord(step.with, "runtime artifact upload inputs").name ===
        "npm-runtime-workspace-${{ github.sha }}"
    );
    assert(
      runtimeUpload,
      "The producer must upload the built runtime workspace",
    );
    assertEquals(
      asRecord(runtimeUpload.with, "runtime artifact upload inputs"),
      {
        name: "npm-runtime-workspace-${{ github.sha }}",
        path: "dist/npm-runtime-workspace.tar.gz",
        "retention-days": 1,
        "compression-level": 0,
        overwrite: true,
      },
    );
    assert(
      steps.indexOf(namedStep(producer, "Build and pack tested npm output")) <
          steps.indexOf(archive) &&
        steps.indexOf(archive) < steps.indexOf(runtimeUpload),
      "The producer must archive and upload the already-built runtime workspace",
    );
    const buildStep = namedStep(producer, "Build and pack tested npm output");
    const buildScript = String(buildStep.run);
    assertStringIncludes(
      buildScript,
      "--allow-run=npm,tar",
      "The producer must allow tar inspection when validating packed metadata",
    );
    assertStringIncludes(
      buildScript,
      'VERSION="${BASE_VERSION}.${RELEASE_NUMBER}"',
    );
    assertStringIncludes(
      buildScript,
      '[ "${GITHUB_EVENT_NAME}" = "merge_group" ]',
      "Merge-queue builds must carry the RC number main publishes them under",
    );
    assertEquals(
      asRecord(buildStep.env, "npm build environment").RELEASE_NUMBER,
      "${{ needs.tested-run.outputs.release_number || github.run_number }}",
    );
    assert(
      buildScript.indexOf("scripts/ci/prepare-rc-build.ts") <
        buildScript.indexOf("deno task build:npm"),
      "The producer must prepare the numbered RC version before it builds npm output",
    );
  });

  it("feeds the same downloaded artifact to existing smoke and runtime flows", async () => {
    const jobs = await readJobs();
    const smoke = asRecord(
      jobs["tests-npm-install-smoke"],
      "npm install smoke",
    );
    const runtime = asRecord(
      jobs["tests-runtime-critical-flow"],
      "runtime critical flow",
    );

    assertEquals(smoke.needs, [
      "npm-smoke-node-versions",
      "npm-compatibility-artifact",
    ]);
    assertEquals(runtime.needs, ["npm-compatibility-artifact"]);
    for (
      const [job, label] of [
        [smoke, "npm smoke"],
        [runtime, "runtime critical flow"],
      ] as const
    ) {
      const download = jobSteps(job, label).find((step) =>
        String(step.uses).startsWith("actions/download-artifact@")
      );
      assert(download, `${label} must download the canonical artifact`);
      assertEquals(
        asRecord(download.with, `${label} download inputs`).name,
        "npm-compatibility-${{ github.sha }}",
      );
    }

    const smokeStep = namedStep(smoke, "Clean-room install/import smoke");
    assertEquals(
      smokeStep.run,
      "deno run -A scripts/test/npm-install-smoke.ts",
    );
    assertEquals(
      asRecord(smokeStep.env, "npm smoke environment").VF_NPM_PACK_DIR,
      "${{ github.workspace }}/dist/npm-compatibility",
    );
    assertStringIncludes(
      String(namedStep(smoke, "Materialize canonical npm output").run),
      "npm-compatibility-artifact.ts materialize dist/npm-compatibility npm",
    );
    assertEquals(
      namedStep(smoke, "Check published package types").run,
      "deno task typecheck:consumer --skip-build",
    );
    const runtimeFlow = namedStep(runtime, "Run runtime critical flow");
    assertEquals(
      asRecord(runtimeFlow.env, "runtime flow environment").RUNTIME,
      "${{ matrix.runtime }}",
    );
    assertStringIncludes(
      String(runtimeFlow.run),
      'scripts/test/runtime-inference-critical-flow.ts --runtime="${RUNTIME}" --packed-dir=dist/npm-compatibility',
    );
    for (
      const [job, label] of [
        [smoke, "npm smoke"],
        [runtime, "runtime critical flow"],
      ] as const
    ) {
      assertEquals(
        jobSteps(job, label).filter((step) => String(step.run).includes("deno task build:npm"))
          .length,
        0,
        `${label} must not rebuild the canonical npm output`,
      );
    }
  });

  it("feeds the built runtime workspace to Node and Bun without rebuilding it", async () => {
    const jobs = await readJobs();

    // The download/extract/install sequence lives in the shared composite
    // action, so its contract is asserted once against the action itself.
    const action = asRecord(
      parse(await Deno.readTextFile(RESTORE_ACTION_PATH)),
      "restore-npm-workspace action",
    );
    const actionSteps = jobSteps(
      asRecord(action.runs, "restore-npm-workspace runs"),
      "restore-npm-workspace",
    );
    const download = actionSteps.find((step) =>
      String(step.uses).startsWith("actions/download-artifact@")
    );
    assert(download, "the action must download the built runtime workspace");
    assertEquals(
      asRecord(download.with, "action artifact download").name,
      "npm-runtime-workspace-${{ github.sha }}",
    );
    assertEquals(
      asRecord(download.with, "action artifact download").path,
      "dist/npm-runtime-workspace",
    );
    const restore = actionSteps.find((step) => step.name === "Restore npm runtime workspace");
    const install = actionSteps.find((step) =>
      step.name === "Materialize locked test dependencies"
    );
    assert(restore && install, "the action must restore and install");
    assertStringIncludes(
      String(restore.run),
      "tar -xzf dist/npm-runtime-workspace/npm-runtime-workspace.tar.gz",
    );
    assertEquals(install.run, "deno install --frozen");
    assert(
      actionSteps.indexOf(download) < actionSteps.indexOf(restore) &&
        actionSteps.indexOf(restore) < actionSteps.indexOf(install),
      "the action must download, restore, then materialize dependencies",
    );

    for (
      const [jobName, stepName, directCommand] of [
        [
          "tests-node",
          "Run Node runtime shard",
          "node ./tests/node/run-tests.mjs --suite=runtime:node",
        ],
        [
          "tests-bun",
          "Run Bun runtime suite",
          "node --test tests/bun/runner-args.test.mjs tests/bun/workspace-packages.test.mjs && node ./tests/bun/run-tests.mjs --suite=runtime:bun",
        ],
      ] as const
    ) {
      const job = asRecord(jobs[jobName], `${jobName} job`);
      assertEquals(job.needs, ["npm-compatibility-artifact"]);
      const steps = jobSteps(job, `${jobName} job`);
      const restoreUse = steps.find((step) => step.uses === RESTORE_ACTION);
      assert(
        restoreUse,
        `${jobName} must restore the runtime workspace via the shared action`,
      );
      const run = namedStep(job, stepName);
      assert(
        steps.indexOf(restoreUse) < steps.indexOf(run),
        `${jobName} must restore the runtime workspace before tests`,
      );
      assertEquals(run.run, directCommand);
      assertEquals(
        steps.filter((step) =>
          String(step.run).includes("deno task build:npm") ||
          String(step.run).includes("npm --prefix npm install")
        ).length,
        0,
        `${jobName} must not rebuild or reinstall the runtime workspace`,
      );
    }
  });

  it("runs four required Node shards without duplicating test files", async () => {
    const jobs = await readJobs();
    const node = asRecord(jobs["tests-node"], "Node sharding job");
    const strategy = asRecord(node.strategy, "Node sharding strategy");
    const matrix = asRecord(strategy.matrix, "Node sharding matrix");

    assertEquals(jobs["tests-node-sharded-shadow"], undefined);
    assertEquals(node["continue-on-error"], undefined);
    assertEquals(node.needs, ["npm-compatibility-artifact"]);
    assertEquals(node.name, "tests (node shard ${{ matrix.shard }}/4)");
    assertEquals(
      strategy["fail-fast"],
      "${{ github.event_name == 'merge_group' || github.event_name == 'pull_request' }}",
    );
    assertEquals(matrix.shard, [1, 2, 3, 4]);
    assert(
      jobSteps(node, "Node sharding job").some((step) => step.uses === RESTORE_ACTION),
      "Node shards must restore the runtime workspace via the shared action",
    );
    const run = namedStep(node, "Run Node runtime shard");
    assertEquals(
      asRecord(run.env, "Node sharding environment").VF_TEST_SHARD,
      "${{ matrix.shard }}/4",
    );
    assertEquals(
      run.run,
      "node ./tests/node/run-tests.mjs --suite=runtime:node",
    );
  });

  it("publishes the tested artifact for both prerelease and stable releases", async () => {
    const jobs = await readJobs();
    // npm-rc-publication follows prerelease, which waits for the release gate.
    const admission = asRecord(jobs.prerelease, "prerelease job");
    assert(
      Array.isArray(admission.needs) && admission.needs.includes("quality-gate-release"),
      "prerelease must wait for the canonical npm artifact through the release gate",
    );
    for (const jobName of ["npm-rc-publication", "release"] as const) {
      const job = asRecord(jobs[jobName], `${jobName} job`);
      assert(
        Array.isArray(job.needs) &&
          job.needs.includes(jobName === "release" ? "quality-gate-release" : "prerelease") &&
          job.needs.includes("tested-run"),
        `${jobName} must wait for the canonical npm artifact through the release gate`,
      );
      assertEquals(
        asRecord(jobs["quality-gate-release"], "release gate").needs,
        [
          "tested-run",
          "npm-compatibility-artifact",
          "tests-sentry-runtime-packages",
          "tests-windows-localhost",
        ],
      );
      const download = jobSteps(job, `${jobName} job`).find((step) =>
        String(step.uses).startsWith("actions/download-artifact@") &&
        asRecord(step.with, `${jobName} artifact download`).name ===
          "npm-compatibility-${{ github.sha }}"
      );
      assert(download, `${jobName} must download the tested npm artifact`);
      assertEquals(
        asRecord(download.with, `${jobName} artifact download`)["run-id"],
        "${{ needs.tested-run.outputs.run_id || github.run_id }}",
        `${jobName} must publish the merge-queue run's artifact when main reuses it`,
      );
      const publish = namedStep(
        job,
        jobName === "npm-rc-publication"
          ? "Check earlier RC publications"
          : "Publish tested stable npm artifact",
      );
      assertStringIncludes(
        String(publish.run),
        "npm-compatibility-artifact.ts materialize dist/npm-compatibility npm",
      );
      assertEquals(
        asRecord(publish.env, `${jobName} publish environment`).NPM_PACK_DIR,
        "${{ github.workspace }}/dist/npm-compatibility",
        `${jobName} must publish the verified canonical tarballs`,
      );
      assertEquals(
        jobSteps(job, `${jobName} job`).filter((step) =>
          String(step.run).includes("deno task build:npm")
        ).length,
        0,
        `${jobName} must not rebuild the tested npm artifact`,
      );
    }
  });

  it("prepares the numbered RC version before prerelease SBOM generation", async () => {
    const jobs = await readJobs();
    const prerelease = asRecord(
      jobs["github-prerelease"],
      "GitHub prerelease job",
    );
    const prereleaseSteps = jobSteps(prerelease, "prerelease job");
    const prepareSbom = namedStep(prerelease, "Prepare RC checkout for SBOM");
    const generateSbom = namedStep(prerelease, "Generate SBOM");

    assertEquals(
      asRecord(prepareSbom.env, "RC SBOM preparation environment").VERSION,
      "${{ needs.prerelease.outputs.version }}",
    );
    assert(
      prereleaseSteps.indexOf(prepareSbom) <
        prereleaseSteps.indexOf(generateSbom),
      "The prerelease checkout must use the numbered RC version before SBOM generation",
    );
  });

  it("publishes a stable aggregate that fails for every non-success result", async () => {
    const jobs = await readJobs();
    const gate = asRecord(jobs["quality-gate-artifact"], "artifact gate");
    assertEquals(gate.name, "quality gate (artifact)");
    assertEquals(gate.needs, [
      "npm-compatibility-artifact",
      "tests-npm-install-smoke",
      "tests-runtime-critical-flow",
      "tested-run",
    ]);
    assertEquals(
      gate.if,
      "${{ always() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}",
    );

    assertEquals((await runArtifactGate()).code, 0);
    for (const result of ["failure", "skipped", "cancelled"]) {
      for (
        const variable of [
          "ARTIFACT_BUILD_RESULT",
          "NPM_SMOKE_RESULT",
          "RUNTIME_CRITICAL_FLOW_RESULT",
        ]
      ) {
        const output = await runArtifactGate({ [variable]: result });
        assertEquals(
          output.code,
          1,
          `${variable}=${result} must fail the aggregate`,
        );
      }
    }
  });

  it("inherits skipped artifact checks only from a reused merge-queue run", async () => {
    const skipped = {
      ARTIFACT_BUILD_RESULT: "skipped",
      NPM_SMOKE_RESULT: "skipped",
      RUNTIME_CRITICAL_FLOW_RESULT: "skipped",
    };
    const reused = await runArtifactGate({
      ...skipped,
      REUSED_RUN_ID: "36825693208",
    });
    assertEquals(reused.code, 0);
    assertStringIncludes(
      new TextDecoder().decode(reused.stdout),
      "NPM_SMOKE_RESULT passed in merge-queue run 36825693208",
    );
    assertEquals(
      (await runArtifactGate({
        NPM_SMOKE_RESULT: "failure",
        REUSED_RUN_ID: "36825693208",
      })).code,
      1,
    );
    assertEquals((await runArtifactGate(skipped)).code, 1);
  });
});

function credentialProbeOutput(rejected = 3, changes: Record<string, unknown> = {}) {
  return {
    code: 0,
    stderr: "",
    stdout: JSON.stringify({
      node: "24.14.0",
      undici: "7.21.0",
      observations: 0,
      fetches: 0,
      rejected,
      cleanRequests: 1,
      ...changes,
    }),
  };
}

describe("installed credential probe orchestration", () => {
  it("retires the process directory before returning a successful result", async () => {
    const order: string[] = [];
    const value = {};
    const observed = await withInstalledProbeCleanup(
      () => {
        order.push("execute");
        return Promise.resolve(value);
      },
      () => {
        order.push("cleanup");
        return Promise.resolve();
      },
    );
    assertStrictEquals(observed, value);
    assertEquals(order, ["execute", "cleanup"]);
  });

  it("retains single and concurrent process/cleanup failures without a success fallback", async () => {
    const primary = new Error("synthetic process failure");
    const cleanup = new Error("synthetic cleanup failure");
    for (const processFailed of [false, true]) {
      for (const cleanupFailed of [false, true]) {
        if (!processFailed && !cleanupFailed) continue;
        let cleanupCalls = 0;
        let caught: unknown;
        try {
          await withInstalledProbeCleanup(
            () => processFailed ? Promise.reject(primary) : Promise.resolve({}),
            () => {
              cleanupCalls++;
              return cleanupFailed ? Promise.reject(cleanup) : Promise.resolve();
            },
          );
        } catch (error) {
          caught = error;
        }
        assertEquals(cleanupCalls, 1);
        if (processFailed && cleanupFailed) {
          assert(caught instanceof AggregateError);
          assertStrictEquals(caught.errors[0], primary);
          assertStrictEquals(caught.errors[1], cleanup);
        } else {
          assertStrictEquals(caught, processFailed ? primary : cleanup);
        }
      }
    }
  });
  it("requires the canonical remote install job and preserves local smoke behavior", () => {
    assertEquals(
      installedCredentialProbeProfile({
        args: [],
        githubActions: "true",
        githubJob: "tests-npm-install-smoke",
      }),
      true,
    );
    for (const githubJob of [undefined, "tests", "registry-release"]) {
      assertEquals(
        installedCredentialProbeProfile({
          args: [],
          githubActions: "true",
          githubJob,
        }),
        false,
      );
    }
    assertEquals(
      installedCredentialProbeProfile({
        args: [],
        githubActions: undefined,
        githubJob: "tests-npm-install-smoke",
      }),
      false,
    );
    assertEquals(
      installedCredentialProbeProfile({
        args: ["--credential-boundary-probes"],
        githubActions: undefined,
        githubJob: undefined,
      }),
      true,
    ); // Execution still refuses outside Linux Actions.
  });
  it("runs both retained fixtures in order without claiming deployment acceptance", async () => {
    const calls: InstalledCredentialProbe[] = [];
    const report = await runInstalledCredentialProbes({
      githubActions: "true",
      runnerOs: "Linux",
      execute: (fixture) => {
        calls.push(fixture);
        return Promise.resolve(credentialProbeOutput(fixture.includes("header") ? 3 : 2));
      },
    });
    assertEquals(calls, [
      "native-header-package-probe.mjs",
      "native-body-package-probe.mjs",
    ]);
    assertEquals(report.probes.length, 2);
    assertEquals(report.probes[0].observed.observations, 0);
    assertEquals(report.probes[1].observed.rejected, 2);
    assertEquals(report.deployedBoundaryAccepted, false);
  });

  it("refuses a local or non-Linux profile before invoking a process callback", async () => {
    for (
      const [githubActions, runnerOs] of [
        [undefined, "Linux"],
        ["false", "Linux"],
        ["true", "Darwin"],
        ["true", "Windows"],
      ]
    ) {
      let calls = 0;
      await assertRejects(
        () =>
          runInstalledCredentialProbes({
            githubActions,
            runnerOs,
            execute: () => {
              calls++;
              return Promise.resolve(credentialProbeOutput());
            },
          }),
        Error,
        "require Linux Actions",
      );
      assertEquals(calls, 0);
    }
  });

  it("rejects a leaking, fetching, skipped or miscounted probe without retry", async () => {
    for (
      const changes of [
        { observations: 1 },
        { fetches: 1 },
        { cleanRequests: 0 },
        { rejected: 0 },
        { rejected: "3" },
        { extra: "unexpected" },
        { node: "unknown" },
      ]
    ) {
      let calls = 0;
      await assertRejects(
        () =>
          runInstalledCredentialProbes({
            githubActions: "true",
            runnerOs: "Linux",
            execute: () => {
              calls++;
              return Promise.resolve(credentialProbeOutput(3, changes));
            },
          }),
        Error,
        "assertions are unconfirmed",
      );
      assertEquals(calls, 1);
    }
  });

  it("does not accept successful exit with malformed or noisy output", async () => {
    for (
      const result of [
        { ...credentialProbeOutput(), code: 1 },
        { ...credentialProbeOutput(), stderr: "unexpected warning" },
        { ...credentialProbeOutput(), stdout: "x".repeat(4097) },
        { ...credentialProbeOutput(), stdout: "not json" },
        { ...credentialProbeOutput(), stdout: "null" },
        { ...credentialProbeOutput(), stdout: "[]" },
      ]
    ) {
      await assertRejects(() =>
        runInstalledCredentialProbes({
          githubActions: "true",
          runnerOs: "Linux",
          execute: () => Promise.resolve(result),
        })
      );
    }
  });

  it("requires the body fixture after a successful header fixture", async () => {
    let calls = 0;
    await assertRejects(
      () =>
        runInstalledCredentialProbes({
          githubActions: "true",
          runnerOs: "Linux",
          execute: () => {
            calls++;
            return Promise.resolve(credentialProbeOutput()); // Header rejection count is invalid for the body fixture.
          },
        }),
      Error,
      "assertions are unconfirmed",
    );
    assertEquals(calls, 2);
  });

  it("preserves the process error instead of swallowing it or starting another probe", async () => {
    const failure = new Error("synthetic execution failure");
    let caught: unknown;
    let calls = 0;
    try {
      await runInstalledCredentialProbes({
        githubActions: "true",
        runnerOs: "Linux",
        execute: () => {
          calls++;
          return Promise.reject(failure);
        },
      });
    } catch (error) {
      caught = error;
    }
    assertEquals(caught, failure);
    assertEquals(calls, 1);
  });
});

function runtimeCredentialOutput(
  runtime: CredentialProbeRuntime,
  rejected: number,
  version?: string,
) {
  const identity = {
    profile: "installed-runtime-credential-boundary-v2",
    runtime,
    version: version ?? (runtime === "node" ? "24.14.0" : runtime === "bun" ? "1.3.6" : "2.7.7"),
  };
  const output = credentialProbeOutput(
    runtime === "node" ? rejected : rejected === 3 ? 0 : 1,
    runtime === "node" ? {} : { safeRequests: rejected === 3 ? 3 : 1 },
  );
  return { ...output, stdout: JSON.stringify(identity) + "\n" + output.stdout + "\n" };
}

describe("installed runtime credential evidence", () => {
  it("retains bounded process hints and fixture locations without raw child output", () => {
    const output = runtimeCredentialOutput("deno", 3);
    const failure = installedCredentialProcessFailure("deno", "native-header-package-probe.mjs", {
      ...output,
      code: 1,
      stderr:
        "AssertionError ERR_MODULE_NOT_FOUND private-secret /private/customer/path\n at file:///private/customer/native-header-package-probe.mjs:27:4",
    });
    assertStringIncludes(failure.message, '"runtimeVersion":"2.7.7"');
    assertStringIncludes(failure.message, '"fixtureLine":27');
    assertStringIncludes(failure.message, "module-resolution");
    assert(!failure.message.includes("private-secret"));
    assert(!failure.message.includes("/private/customer"));
    const unknown = installedCredentialProcessFailure("node", "native-body-package-probe.mjs", {
      code: 125,
      stdout: "x".repeat(8193),
      stderr: "at other-file.mjs:9:2",
      outputTruncated: true,
    });
    assertStringIncludes(unknown.message, '"fixtureLine":null');
    assertStringIncludes(unknown.message, "output-limit");
    assert(!unknown.message.includes("other-file"));
    const config = installedCredentialProcessFailure("bun", "native-header-package-probe.mjs", {
      code: 1,
      stdout: "",
      stderr: "Expected preload to be an array /private/config-secret\nInvalid Bunfig",
    });
    assertStringIncludes(config.message, "runtime-config");
    assert(!config.message.includes("config-secret"));
  });

  it("does not reflect unknown process scope or coerce malformed output", () => {
    const scope = installedCredentialProcessFailure(
      "private-secret" as CredentialProbeRuntime,
      "native-header-package-probe.mjs",
      { code: 1 },
    );
    assert(!scope.message.includes("private-secret"));
    let hooks = 0;
    const malformed = {
      toString: () => {
        hooks++;
        return "private-secret";
      },
    };
    const failure = installedCredentialProcessFailure("bun", "native-body-package-probe.mjs", {
      code: 124,
      stderr: malformed as unknown as string,
    });
    assertEquals(hooks, 0);
    assertStringIncludes(failure.message, "deadline");
    assert(!failure.message.includes("private-secret"));
  });
  it("selects only the existing Linux Actions runtime critical-flow lane", () => {
    assert(
      installedRuntimeCredentialProbeProfile({
        githubActions: "true",
        githubJob: "tests-runtime-critical-flow",
      }),
    );
    for (const githubActions of [undefined, "false"]) {
      assert(
        !installedRuntimeCredentialProbeProfile({
          githubActions,
          githubJob: "tests-runtime-critical-flow",
        }),
      );
    }
    for (const githubJob of [undefined, "tests-npm-install-smoke", "tests"]) {
      assert(!installedRuntimeCredentialProbeProfile({ githubActions: "true", githubJob }));
    }
  });

  it("retains actual engine versions separately from Node compatibility versions", async () => {
    for (const runtime of ["node", "deno", "bun"] as const) {
      const calls: InstalledCredentialProbe[] = [];
      const report = await runInstalledRuntimeCredentialProbes({
        runtime,
        githubActions: "true",
        runnerOs: "Linux",
        execute: (fixture) => {
          calls.push(fixture);
          return Promise.resolve(
            runtimeCredentialOutput(runtime, fixture.includes("header") ? 3 : 2),
          );
        },
      });
      assertEquals(calls, ["native-header-package-probe.mjs", "native-body-package-probe.mjs"]);
      assertEquals(report.runtime, runtime);
      assertEquals(
        report.version,
        runtime === "node" ? "24.14.0" : runtime === "bun" ? "1.3.6" : "2.7.7",
      );
      assertEquals(report.probes[0].observed.nodeCompatibilityVersion, "24.14.0");
      assertEquals(report.probes[1].observed.observations, 0);
      assertEquals(report.probes[1].observed.fetches, 0);
      assertEquals(report.probes[0].observed.rejected, runtime === "node" ? 3 : 0);
      assertEquals(report.probes[0].observed.safeRequests, runtime === "node" ? 0 : 3);
      assertEquals(report.probes[1].observed.rejected, runtime === "node" ? 2 : 1);
      assertEquals(report.probes[1].observed.safeRequests, runtime === "node" ? 0 : 1);
      assertEquals(report.deployedBoundaryAccepted, false);
    }
  });

  it("refuses local, non-Linux and unsupported runtimes before any process callback", async () => {
    for (
      const [githubActions, runnerOs, runtime] of [
        [undefined, "Linux", "node"],
        ["true", "Darwin", "deno"],
        ["true", "Linux", "python"],
      ]
    ) {
      let calls = 0;
      await assertRejects(() =>
        runInstalledRuntimeCredentialProbes({
          runtime: runtime as CredentialProbeRuntime,
          githubActions,
          runnerOs,
          execute: () => {
            calls++;
            return Promise.resolve(runtimeCredentialOutput("node", 3));
          },
        })
      );
      assertEquals(calls, 0);
    }
  });

  it("refuses wrong engines, version drift, malformed framing and legacy Node-only output", async () => {
    const valid = runtimeCredentialOutput("bun", 3);
    const variants = [
      valid.stdout.replace('"runtime":"bun"', '"runtime":"node"'),
      valid.stdout.replace('"version":"1.3.6"', '"version":"unknown-secret"'),
      valid.stdout.replace('"runtime":"bun"', '"runtime":"bun","runtime":"bun"'),
      "extra\n" + valid.stdout,
      credentialProbeOutput().stdout,
      valid.stdout.replace('"observations":0', '"observations":1'),
      valid.stdout.replace('"fetches":0', '"fetches":1'),
      valid.stdout.replace('"cleanRequests":1', '"cleanRequests":0'),
      valid.stdout.replace('"rejected":0', '"rejected":3'),
      valid.stdout.replace('"safeRequests":3', '"safeRequests":2'),
      valid.stdout.replace('"observations":0', '"observations":1,"observations":0'),
    ];
    for (const stdout of variants) {
      let calls = 0;
      await assertRejects(() =>
        runInstalledRuntimeCredentialProbes({
          runtime: "bun",
          githubActions: "true",
          runnerOs: "Linux",
          execute: () => {
            calls++;
            return Promise.resolve({ ...valid, stdout });
          },
        })
      );
      assertEquals(calls, 1);
    }
    let calls = 0;
    await assertRejects(
      () =>
        runInstalledRuntimeCredentialProbes({
          runtime: "bun",
          githubActions: "true",
          runnerOs: "Linux",
          execute: (fixture) =>
            Promise.resolve(
              runtimeCredentialOutput(
                "bun",
                fixture.includes("header") ? 3 : 2,
                ++calls === 1 ? "1.3.6" : "1.3.7",
              ),
            ),
        }),
      Error,
      "changed between probes",
    );
    assertEquals(calls, 2);
  });

  it("refuses Node compatibility-version substitution and bounded process failures", async () => {
    const valid = runtimeCredentialOutput("node", 3);
    for (
      const output of [
        { ...valid, stdout: valid.stdout.replace('"node":"24.14.0"', '"node":"22.3.0"') },
        { ...valid, code: 1 },
        { ...valid, stderr: "synthetic-sensitive-error" },
        { ...valid, stdout: "x".repeat(8193) },
      ]
    ) {
      let calls = 0;
      await assertRejects(() =>
        runInstalledRuntimeCredentialProbes({
          runtime: "node",
          githubActions: "true",
          runnerOs: "Linux",
          execute: () => {
            calls++;
            return Promise.resolve(output);
          },
        })
      );
      assertEquals(calls, 1);
    }
  });

  it("wires canonical-artifact checks to the existing lane with cleared bounded processes", async () => {
    const source = await Deno.readTextFile(
      new URL("../../../scripts/test/runtime-inference-critical-flow.ts", import.meta.url),
    );
    assertStringIncludes(source, "credentialProbes && !packedDirectory");
    assertStringIncludes(
      source,
      "await checkInstalledRuntimeCredentialBoundary(projectDir, runtime)",
    );
    for (
      const expected of [
        "clearEnv: true",
        "maxOutputBytes: 8192",
        "timeoutMs: 45_000",
        "terminateProcessTreeOnExit: true",
        "--deny-net",
        "--no-env-file",
        "--no-install",
        "env = false",
        "withInstalledProbeCleanup",
      ]
    ) {
      assertStringIncludes(source, expected);
    }
    assert(!source.includes('"preload = []'));
    const wrapper = await Deno.readTextFile(
      new URL("../agent/fixtures/native-credential-runtime-probe.mjs", import.meta.url),
    );
    assertStringIncludes(wrapper, "Bun.version");
    assertStringIncludes(wrapper, "Deno.version.deno");
    assertStringIncludes(wrapper, 'import process from "node:process"');
  });
});
