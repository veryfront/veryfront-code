import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parse } from "#std/yaml/parse";
import {
  CURRENT_NPM_SMOKE_NODE_RELEASE_LINE,
  MINIMUM_BUN_VERSION,
  MINIMUM_DENO_VERSION,
  MINIMUM_NODE_RELEASE_LINE,
  MINIMUM_NODE_VERSION,
  NPM_SMOKE_NODE_VERSIONS,
  REACT_PEER_RANGE,
  SUPPORTED_OPERATING_SYSTEMS,
} from "./runtime-support.ts";
import { npmDependencyRange } from "./npm-dependency-sources.ts";
import { inlinePublicPoolJobs } from "../ci/public-pool-jobs.ts";

const WORKFLOW_PATH = new URL(
  "../../.github/workflows/cicd.yml",
  import.meta.url,
);

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a record`);
  }
  return value as Record<string, unknown>;
}

function steps(
  job: Record<string, unknown>,
  label: string,
): Array<Record<string, unknown>> {
  if (!Array.isArray(job.steps)) {
    throw new TypeError(`${label} steps must be an array`);
  }
  return job.steps.map((step, index) => record(step, `${label} step ${index}`));
}

describe("npm smoke runtime support contract", () => {
  it("keeps installation requirements aligned with the packed runtime and peer contract", async () => {
    const guide = await Deno.readTextFile(
      new URL("../../docs/getting-started/installation.md", import.meta.url),
    );
    const requirements = guide.split("## Requirements")[1]?.split("## ")[0]
      ?.replace(/\s+/g, " ");
    const version = (value: string) => value.replace(/\.0$/, "");
    assert(requirements);
    assert(requirements.includes(
      `Node.js ${version(MINIMUM_NODE_VERSION)} or later, Deno ${
        version(MINIMUM_DENO_VERSION)
      } or later, or Bun ${version(MINIMUM_BUN_VERSION)} or later.`,
    ));
    assert(requirements.includes(`- ${SUPPORTED_OPERATING_SYSTEMS}.`));
    assert(
      requirements.includes(`React and React DOM \`${REACT_PEER_RANGE}\``),
    );
    const react = JSON.parse(
      await Deno.readTextFile(
        new URL("../../react/deno.json", import.meta.url),
      ),
    );
    for (const name of ["react", "react-dom"]) {
      assertEquals(
        REACT_PEER_RANGE,
        npmDependencyRange([react], `@veryfront/${name}-upstream`, "^"),
      );
    }
  });

  it("pins the smoke binaries to the documented minimums", async () => {
    const { optionalDependencies } = JSON.parse(
      await Deno.readTextFile(
        new URL(
          "../../tests/node/minimum-runtimes/package.json",
          import.meta.url,
        ),
      ),
    );
    assertEquals(optionalDependencies, {
      "@deno/darwin-arm64": MINIMUM_DENO_VERSION,
      "@deno/linux-x64-glibc": MINIMUM_DENO_VERSION,
      "@oven/bun-darwin-aarch64": MINIMUM_BUN_VERSION,
      "@oven/bun-linux-x64": MINIMUM_BUN_VERSION,
    });
  });

  it("runs this contract in the required lint CI suite", async () => {
    const config = JSON.parse(
      await Deno.readTextFile(
        new URL("../../deno.json", import.meta.url),
      ),
    );
    assert(
      config.tasks["lint:ci"].split(" && ").some((command: string) =>
        command.startsWith("deno test ") &&
        command.split(" ").includes("scripts/build/runtime-support.test.ts")
      ),
      "Required lint CI must execute the runtime support contract",
    );
    const workflow = record(
      parse(await Deno.readTextFile(WORKFLOW_PATH)),
      "CI workflow",
    );
    const checks = record(
      record(workflow.jobs, "CI workflow jobs").ci,
      "CI checks job",
    );
    assert(
      steps(checks, "checks job").some((step) =>
        String(step.run).includes('.tasks["lint:ci"]')
      ),
      "The workflow checks job must execute lint:ci",
    );
  });

  it("runs the packed npm smoke on the exact minimum and current release line", async () => {
    const workflow = record(
      parse(await Deno.readTextFile(WORKFLOW_PATH)),
      "CI workflow",
    );
    const jobs = await inlinePublicPoolJobs(workflow);
    const versionsJob = record(
      jobs["npm-smoke-node-versions"],
      "npm smoke Node versions job",
    );
    const versionsStep = steps(versionsJob, "npm smoke Node versions job").find(
      (step) => step.id === "versions",
    );
    assert(
      versionsStep,
      "The version contract job must publish its Node matrix",
    );
    assertEquals(
      record(versionsJob.outputs, "npm smoke Node versions outputs")
        .node_versions,
      "${{ steps.versions.outputs.node_versions }}",
    );
    assertEquals(
      typeof versionsStep.run === "string" &&
        versionsStep.run.includes("NPM_SMOKE_NODE_VERSIONS"),
      true,
      "The workflow must derive the matrix from the runtime support module",
    );

    const smokeJob = record(
      jobs["tests-npm-install-smoke"],
      "npm install smoke job",
    );
    assertEquals(smokeJob.needs, [
      "npm-smoke-node-versions",
      "npm-compatibility-artifact",
    ]);
    assertEquals(
      record(
        record(smokeJob.strategy, "npm smoke strategy").matrix,
        "npm smoke matrix",
      )[
        "node-version"
      ],
      "${{ fromJSON(needs.npm-smoke-node-versions.outputs.node_versions) }}",
    );
    assertEquals(
      smokeJob.name,
      "tests (npm install smoke: Node ${{ matrix.node-version }})",
    );

    const smokeSteps = steps(smokeJob, "npm install smoke job");
    const setupNode = smokeSteps.find((step) =>
      step.uses ===
        "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"
    );
    assert(setupNode, "The npm smoke job must install its matrix Node release");
    assertEquals(
      record(setupNode.with, "npm smoke setup-node inputs")["node-version"],
      "${{ matrix.node-version }}",
    );
    assert(
      smokeSteps.some((step) =>
        step.name === "Clean-room install/import smoke" &&
        step.run === "deno run -A scripts/test/npm-install-smoke.ts"
      ),
      "Every matrix leg must run the existing packed clean-room smoke",
    );

    for (const jobName of ["prerelease", "release"]) {
      const releaseJob = record(jobs[jobName], `${jobName} job`);
      assert(
        Array.isArray(releaseJob.needs) &&
          releaseJob.needs.includes("quality-gate-artifact"),
        `${jobName} must wait for the npm artifact quality gate`,
      );
    }

    assertEquals(
      NPM_SMOKE_NODE_VERSIONS,
      [MINIMUM_NODE_VERSION, CURRENT_NPM_SMOKE_NODE_RELEASE_LINE],
    );
    assertEquals(MINIMUM_NODE_RELEASE_LINE, "22");
    assertEquals(MINIMUM_NODE_VERSION, "22.3.0");
    assertEquals(CURRENT_NPM_SMOKE_NODE_RELEASE_LINE, "24");
  });

  it("publishes the same numbered RC npm artifact that compatibility jobs test", async () => {
    const workflow = record(
      parse(await Deno.readTextFile(WORKFLOW_PATH)),
      "CI workflow",
    );
    const jobs = record(workflow.jobs, "CI workflow jobs");

    const artifactJob = record(
      jobs["npm-compatibility-artifact"],
      "npm compatibility artifact job",
    );
    const artifactBuild = steps(
      artifactJob,
      "npm compatibility artifact job",
    ).find((step) => step.name === "Build and pack tested npm output");
    assert(artifactBuild, "The npm artifact job must build the test artifact");
    const artifactBuildScript = String(artifactBuild.run);
    assert(
      artifactBuildScript.includes("scripts/ci/prepare-rc-build.ts"),
      "The tested npm artifact must inject the numbered RC version on main before packing",
    );
    assert(
      artifactBuildScript.includes(
        'VERSION="${BASE_VERSION}.${RELEASE_NUMBER}"',
      ),
      "The tested npm artifact must use the same numbered RC version as prerelease publish",
    );
    assert(
      artifactBuildScript.indexOf("scripts/ci/prepare-rc-build.ts") <
        artifactBuildScript.indexOf("deno task build:npm"),
      "The numbered RC version must be prepared before the npm artifact is built",
    );

    assertEquals(
      record(artifactBuild.env, "npm artifact build environment")
        .RELEASE_NUMBER,
      "${{ needs.tested-run.outputs.release_number || github.run_number }}",
      "The artifact must retain the tested merge-queue release number",
    );
    const prereleaseJob = record(jobs.prerelease, "prerelease job");
    assert(
      Array.isArray(prereleaseJob.needs) &&
        prereleaseJob.needs.includes("quality-gate-artifact"),
      "Prerelease publish must depend on the tested npm artifact quality gate",
    );
    const artifactGate = record(
      jobs["quality-gate-artifact"],
      "artifact quality gate",
    );
    assert(
      Array.isArray(artifactGate.needs) &&
        artifactGate.needs.includes("npm-compatibility-artifact"),
      "The artifact quality gate must depend on the tested npm artifact",
    );
    const versionStep = steps(prereleaseJob, "prerelease job").find((step) =>
      step.id === "version"
    );
    assert(versionStep, "Prerelease publish must compute its RC version");
    assertEquals(
      record(versionStep.env, "prerelease version environment").RUN_NUMBER,
      "${{ needs.tested-run.outputs.release_number }}",
      "Prerelease publish must use the tested artifact's release number",
    );
    // npm publication runs in its own job after admission.
    const prereleaseSteps = steps(
      record(jobs["npm-rc-publication"], "npm RC publication job"),
      "npm RC publication job",
    );
    assert(
      prereleaseSteps.some((step) =>
        step.uses ===
          "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333" &&
        record(step.with, "prerelease artifact download inputs").name ===
          "npm-compatibility-${{ github.sha }}" &&
        record(step.with, "prerelease artifact download inputs").path ===
          "dist/npm-compatibility"
      ),
      "Prerelease publish must download the npm artifact already tested by compatibility jobs",
    );
    const publishStep = prereleaseSteps.find((step) =>
      step.name === "Publish tested RC npm artifact"
    );
    assert(publishStep, "Prerelease publish must publish the tested artifact");
    assertEquals(publishStep["timeout-minutes"], 10);
    const checkStep = prereleaseSteps.find((step) =>
      step.name === "Check earlier RC publications"
    );
    assert(checkStep, "RC publishing must check earlier publications first");
    assertEquals(checkStep["timeout-minutes"], 20);
    for (
      const command of [
        "scripts/ci/publish-npm-packages.sh rc-tag-settle prior",
        "scripts/ci/publish-npm-packages.sh rc-unsettled-check",
        "scripts/ci/publish-npm-packages.sh rc-publication-marker",
      ]
    ) {
      assert(
        String(checkStep.run).includes(command),
        `RC publishing must run ${command} before any npm write`,
      );
    }
    assert(
      prereleaseSteps.indexOf(checkStep) < prereleaseSteps.indexOf(publishStep),
      "RC publishing must refuse to publish while an earlier rc write is still landing",
    );
    assertEquals(
      String(checkStep.run).match(/NPM_RC_TAG_SETTLE_ROUNDS=3 timeout/g)
        ?.length,
      2,
    );
    const validator = record(
      jobs["npm-registry-validation-rc"],
      "npm validator",
    );
    const confirmStep = steps(validator, "npm validator").find((step) =>
      step.name === "Confirm RC publication"
    );
    assert(confirmStep, "The npm validator must confirm the acknowledged RC");
    assertEquals(confirmStep["timeout-minutes"], 65);
    assert(
      String(confirmStep.run).includes(
        "scripts/ci/publish-npm-packages.sh rc-tag-settle own",
      ),
      "RC confirmation must wait for npm to show the tags outside the publisher lock",
    );
    assertEquals(
      record(publishStep.env, "RC publish environment")
        .NPM_GIT_HEAD_WAIT_TOTAL_SECONDS,
      "180",
      "RC metadata propagation must share a three-minute budget across packages",
    );
    assert(
      String(publishStep.run).includes(
        "timeout --signal=TERM --kill-after=10s 8m scripts/ci/publish-npm-packages.sh rc-publish",
      ),
      "RC publishing must terminate stalled subprocesses within eight minutes",
    );
    const publishScript = `${checkStep.run}\n${publishStep.run}`;
    assert(
      String(checkStep.run).includes(
        "scripts/ci/npm-compatibility-artifact.ts materialize dist/npm-compatibility npm",
      ),
      "Prerelease publish must materialize the tested artifact before publishing",
    );
    assertEquals(
      publishScript.includes("deno task build:npm"),
      false,
      "Prerelease publish must not rebuild npm packages after compatibility testing",
    );
    assertEquals(
      publishScript.includes("scripts/ci/prepare-rc-build.ts"),
      false,
      "Prerelease publish must not mutate the RC version after compatibility testing",
    );
  });
});
