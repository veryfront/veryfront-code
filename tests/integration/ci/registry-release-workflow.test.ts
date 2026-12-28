import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { fromFileUrl } from "#std/path";
import {
  PUBLICATION,
  PUBLISH_STEP,
  SUPERSEDED_STEP,
} from "../../../scripts/ci/rc-publication-queue.ts";
import { parse } from "#std/yaml/parse";
import {
  readPropagationBudget,
  REQUEST_TIMEOUT_MS,
} from "../../../scripts/ci/registry-release-integrity.ts";
import { DEFAULT_SMOKE_BUDGET_MS, ESM_SH_OUTAGE } from "../../../scripts/test/npm-install-smoke.ts";
import { inlinePublicPoolJobs } from "../../../scripts/ci/public-pool-jobs.ts";
import { evaluateWorkflowCondition, evaluateWorkflowExpression } from "./workflow-condition.ts";

const SELECTED_PUBLICATION_SUCCEEDED =
  "needs.publish-public-release.result == 'success' && ((needs.version-check.outputs.is_stable == 'true' && needs.release.result == 'success') || (needs.version-check.outputs.is_stable == 'false' && needs.prerelease.result == 'success' && needs.github-prerelease.result == 'success' && needs.registry-validation-rc.result == 'success'))";
// Release approval is requested only when the selected publication succeeded and dispatch can follow.
const REGISTRY_ENVIRONMENT = `\${{ ${SELECTED_PUBLICATION_SUCCEEDED} && 'production' || '' }}`;

type YamlRecord = Record<string, unknown>;
const MERGE_CORRECTNESS_DEPENDENCIES = [
  "ci",
  "coverage",
  "tests",
  "tests-node",
  "tests-bun",
  "tests-binary-e2e",
  "tests-e2e-rsc-browser",
] as const;

const WORKFLOW_PATH = new URL(
  "../../../.github/workflows/cicd.yml",
  import.meta.url,
);
const RELEASE_SCRIPT_PATH = fromFileUrl(
  new URL("../../../scripts/ci/publish-github-release.sh", import.meta.url),
);
const decoder = new TextDecoder();

/**
 * What `scripts/test/npm-install-smoke.ts` may spend after the poll returns.
 *
 * Its own step timeouts do not bound it -- a registry install retries
 * propagation skew five times at ten minutes each, and it runs two of them --
 * so the smoke enforces this budget on itself and caps every command at what
 * is left of it. That makes the number here the smoke's real ceiling rather
 * than a guess at its typical two to five minutes, which is what the job has
 * to hold: the poll only spends its own budget on the runs where npm is
 * slowest, and those are the runs where the smoke has least room.
 */
const SMOKE_ALLOWANCE_MS = DEFAULT_SMOKE_BUDGET_MS;

function asRecord(value: unknown, context: string): YamlRecord {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${context} must be an object`,
  );
  return value as YamlRecord;
}

function steps(job: YamlRecord, context: string): YamlRecord[] {
  assert(Array.isArray(job.steps), `${context} steps must be an array`);
  return job.steps.map((step) => asRecord(step, `${context} step`));
}

function namedStep(job: YamlRecord, name: string): YamlRecord {
  const step = steps(job, String(job.name)).find((step) => step.name === name);
  assert(step, `${String(job.name)} must include ${name}`);
  return step;
}

function tokenRepositories(job: YamlRecord): string[] {
  const tokenStep = namedStep(job, "Create release GitHub App token");
  const repositories = asRecord(tokenStep.with, "release token inputs").repositories;
  assert(
    typeof repositories === "string",
    "release token repositories must be a string",
  );
  return repositories.trim().split("\n");
}

// The public releases list, as the dispatch guard reads it, holding `tags`.
function releasesWith(...tags: string[]): string {
  return JSON.stringify(
    tags.map((tag) => ({ draft: false, prerelease: tag.includes("-"), tag_name: `v${tag}` })),
  );
}

const RELEASES_STUB = 'gh() { printf "%s\\n" "$RELEASES"; }\n';

async function runCurrentRcGuard(
  guard: YamlRecord,
  prelude: string,
  env: Record<string, string>,
): Promise<{ output: Deno.CommandOutput; githubOutput: string }> {
  return await withTempDir(async (stateDir) => {
    const outputFile = `${stateDir}/github-output`;
    const output = await new Deno.Command("bash", {
      args: ["-c", prelude + String(guard.run)],
      env: { ...env, GITHUB_OUTPUT: outputFile },
      stdout: "piped",
      stderr: "piped",
    }).output();
    let githubOutput = "";
    try {
      githubOutput = await Deno.readTextFile(outputFile);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return { output, githubOutput };
  });
}

async function runReleaseDependencyGate(
  overrides: Record<string, string> = {},
): Promise<Deno.CommandOutput> {
  const jobs = await readJobs();
  const gate = asRecord(
    jobs["quality-gate-registry"],
    "registry quality gate job",
  );
  const step = namedStep(gate, "Report selected release result");
  return await new Deno.Command("bash", {
    args: ["-c", String(step.run)],
    env: {
      IS_STABLE: "false",
      PRERELEASE_RESULT: "success",
      STABLE_RELEASE_RESULT: "skipped",
      PUBLIC_RELEASE_RESULT: "success",
      ...overrides,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

async function runDispatchVersionResolution(
  overrides: Record<string, string>,
): Promise<Deno.CommandOutput> {
  const jobs = await readJobs();
  const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
  const step = namedStep(dispatch, "Resolve published version");
  return await new Deno.Command("bash", {
    args: ["-c", String(step.run)],
    env: {
      GITHUB_OUTPUT: "/dev/null",
      IS_STABLE: "false",
      RC_VERSION: "0.1.2-rc.3",
      STABLE_VERSION: "0.1.2",
      ...overrides,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

async function readJobs(): Promise<YamlRecord> {
  const workflow = asRecord(
    parse(await Deno.readTextFile(WORKFLOW_PATH)),
    "CI workflow",
  );
  return await inlinePublicPoolJobs(workflow);
}

async function canonicalPublisherBody(): Promise<string> {
  const script = await Deno.readTextFile(RELEASE_SCRIPT_PATH);
  return script.replace(/^#!\/usr\/bin\/env bash\n\n/, "").trimEnd();
}

function splitEmbeddedPublisher(run: string): {
  body: string;
  suffix: string;
} {
  const embedded = run.match(
    /publish_github_release\(\) \{\n([\s\S]*?)\n\}\n([\s\S]*)$/,
  );
  assert(embedded, "public uploader must embed the canonical publisher");
  return {
    body: embedded[1].replace(/^ {2}/gm, "").trimEnd(),
    suffix: embedded[2],
  };
}

async function runVersionValidation(
  version: string,
): Promise<Deno.CommandOutput> {
  const jobs = await readJobs();
  const versionCheck = asRecord(jobs["version-check"], "version check job");
  const detect = namedStep(versionCheck, "Detect release type");
  const run = String(detect.run);
  const match = run.match(/if ! \[\[ "\$VERSION" =~ (.+) \]\]; then/);

  assert(match?.[1], "version-check must expose its validation regex");
  return await new Deno.Command("bash", {
    args: ["-c", `[[ "$VERSION" =~ ${match[1]} ]]`],
    env: { VERSION: version },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

async function runStablePublicReleasePreflight(
  publicReleaseStatus: string,
): Promise<Deno.CommandOutput> {
  const jobs = await readJobs();
  const release = asRecord(jobs.release, "stable release job");
  const preflight = namedStep(release, "Ensure stable version is unpublished");

  return await withTempDir(async (stateDir) => {
    await Deno.mkdir(`${stateDir}/bin`, { recursive: true });
    await Deno.mkdir(`${stateDir}/scripts/ci`, { recursive: true });
    await Deno.writeTextFile(
      `${stateDir}/scripts/ci/publish-npm-packages.sh`,
      "#!/usr/bin/env bash\nexit 0\n",
    );
    await Deno.writeTextFile(
      `${stateDir}/bin/git`,
      "#!/usr/bin/env bash\nexit 1\n",
    );
    await Deno.writeTextFile(
      `${stateDir}/bin/gh`,
      "#!/usr/bin/env bash\nexit 1\n",
    );
    await Deno.writeTextFile(
      `${stateDir}/bin/curl`,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s' "$PUBLIC_RELEASE_STATUS"
`,
    );
    for (
      const path of [
        `${stateDir}/scripts/ci/publish-npm-packages.sh`,
        `${stateDir}/bin/git`,
        `${stateDir}/bin/gh`,
        `${stateDir}/bin/curl`,
      ]
    ) {
      await Deno.chmod(path, 0o755);
    }

    return await new Deno.Command("bash", {
      args: ["-c", String(preflight.run)],
      cwd: stateDir,
      env: {
        PATH: `${stateDir}/bin:${Deno.env.get("PATH")}`,
        GH_TOKEN: "synthetic-job-token",
        SOURCE_REPO_TOKEN: "synthetic-source-token",
        VERSION: "1.2.3",
        PUBLIC_RELEASE_STATUS: publicReleaseStatus,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
  });
}

type ReleaseState = "missing" | "draft" | "published";
type CreateFailure = "none" | "after-creation";
type UploadFailureStatus = 1 | 64;

async function runReleaseScript({
  stateDir,
  asset,
  extraAssets = [],
  initialReleaseState = "missing",
  createFailure = "none",
  sleepOverrun = 0,
  failedCreateAttempts = 0,
  failedUploadAttempts = 0,
  failureMessage = "HTTP 500 (https://api.github.com/repos/veryfront/veryfront/releases)",
  uploadFailureStatus = 1,
  failedPublishAttempts = 0,
  publishedAssetsDir = "",
  publishedPrerelease = true,
  releaseMode = "--prerelease",
  latestReleaseTag = "",
}: {
  stateDir: string;
  asset: string;
  extraAssets?: string[];
  initialReleaseState?: ReleaseState;
  createFailure?: CreateFailure;
  sleepOverrun?: number;
  failedCreateAttempts?: number;
  failedUploadAttempts?: number;
  failureMessage?: string;
  uploadFailureStatus?: UploadFailureStatus;
  failedPublishAttempts?: number;
  publishedAssetsDir?: string;
  publishedPrerelease?: boolean;
  releaseMode?: "--prerelease" | "--latest";
  latestReleaseTag?: string;
}): Promise<Deno.CommandOutput> {
  const ghLog = `${stateDir}/gh.log`;
  const uploadCount = `${stateDir}/upload-count`;
  const publishCount = `${stateDir}/publish-count`;
  const releaseState = `${stateDir}/release-state`;
  await Deno.writeTextFile(ghLog, "");
  await Deno.writeTextFile(uploadCount, "0");
  await Deno.writeTextFile(publishCount, "0");
  await Deno.writeTextFile(releaseState, initialReleaseState);

  return await new Deno.Command("bash", {
    args: [
      "-c",
      [
        "set -euo pipefail",
        'release_script="$1"',
        "shift",
        "gh() {",
        '  printf "%s\\n" "$*" >> "$GH_LOG"',
        '  if [ "$1" = "api" ] && [ "$2" = "repos/veryfront/veryfront/releases/latest" ]; then',
        '    [ -n "$LATEST_RELEASE_TAG" ] || return 1',
        '    printf "%s\\n" "$LATEST_RELEASE_TAG"',
        "    return 0",
        "  fi",
        '  if [ "$1" = "release" ] && [ "$2" = "view" ]; then',
        '    if [[ "$*" == *"--json assets"* ]]; then',
        "      local remote_asset",
        '      for remote_asset in "$PUBLISHED_ASSETS_DIR"/*; do',
        '        [ -f "$remote_asset" ] || continue',
        '        printf "%s\\n" "${remote_asset##*/}"',
        "      done",
        "      return 0",
        "    fi",
        '    if [[ "$*" == *"--json isPrerelease"* ]]; then',
        '      printf "%s\\n" "$PUBLISHED_PRERELEASE"',
        "      return 0",
        "    fi",
        '    case "$(cat "$RELEASE_STATE")" in',
        "      missing) return 1 ;;",
        '      draft) printf "true\\n" ;;',
        '      published) printf "false\\n" ;;',
        "    esac",
        "    return 0",
        "  fi",
        '  if [ "$1" = "release" ] && [ "$2" = "download" ]; then',
        "    shift 3",
        '    local pattern="" output=""',
        '    while [ "$#" -gt 0 ]; do',
        '      case "$1" in',
        "        --repo) shift 2 ;;",
        '        --pattern) pattern="$2"; shift 2 ;;',
        '        --output) output="$2"; shift 2 ;;',
        "        *) return 1 ;;",
        "      esac",
        "    done",
        '    [ -f "$PUBLISHED_ASSETS_DIR/$pattern" ] || return 1',
        '    cp "$PUBLISHED_ASSETS_DIR/$pattern" "$output"',
        "    return 0",
        "  fi",
        '  if [ "$1" = "release" ] && [ "$2" = "create" ]; then',
        '    if [ "$(cat "$RELEASE_STATE")" != "missing" ]; then',
        "      return 1",
        "    fi",
        '    if [ "$(grep -c "^release create " "$GH_LOG")" -le "$FAILED_CREATE_ATTEMPTS" ]; then',
        '      echo "$FAILURE_MESSAGE" >&2',
        "      return 1",
        "    fi",
        '    printf "draft" > "$RELEASE_STATE"',
        '    if [ "$CREATE_FAILURE" = "after-creation" ]; then',
        "      return 1",
        "    fi",
        "  fi",
        '  if [ "$1" = "release" ] && [ "$2" = "upload" ]; then',
        "    shift 3",
        '    while [ "$1" != "--repo" ]; do',
        '      [ -f "$1" ] || return 1',
        "      shift",
        "    done",
        '    count="$(cat "$UPLOAD_COUNT")"',
        "    count=$((count + 1))",
        '    printf "%s" "$count" > "$UPLOAD_COUNT"',
        '    if [ "$count" -le "$FAILED_UPLOAD_ATTEMPTS" ]; then',
        '      echo "$FAILURE_MESSAGE" >&2',
        '      return "$UPLOAD_FAILURE_STATUS"',
        "    fi",
        "  fi",
        '  if [ "$1" = "release" ] && [ "$2" = "edit" ]; then',
        '    count="$(cat "$PUBLISH_COUNT")"',
        "    count=$((count + 1))",
        '    printf "%s" "$count" > "$PUBLISH_COUNT"',
        '    if [ "$count" -le "$FAILED_PUBLISH_ATTEMPTS" ]; then',
        "      return 1",
        "    fi",
        '    printf "published" > "$RELEASE_STATE"',
        "  fi",
        '  if [ "$1" = "release" ] && [ "$2" = "delete" ]; then',
        '    printf "missing" > "$RELEASE_STATE"',
        "  fi",
        "}",
        'sleep() { echo "sleep $1" >> "$GH_LOG"; SECONDS=$((SECONDS + $1 + SLEEP_OVERRUN)); }',
        "export -f gh sleep",
        'exec bash "$release_script" \\',
        '  --repo "veryfront/veryfront" \\',
        '  --tag "v1.2.3-rc.4" \\',
        '  --title "v1.2.3-rc.4" \\',
        '  --notes "Install notes" \\',
        '  "$RELEASE_MODE" \\',
        "  -- \\",
        '  "$@"',
      ].join("\n"),
      "release-script-test",
      RELEASE_SCRIPT_PATH,
      asset,
      ...extraAssets,
    ],
    env: {
      GH_LOG: ghLog,
      SLEEP_OVERRUN: String(sleepOverrun),
      UPLOAD_COUNT: uploadCount,
      PUBLISH_COUNT: publishCount,
      RELEASE_STATE: releaseState,
      CREATE_FAILURE: createFailure,
      FAILED_CREATE_ATTEMPTS: String(failedCreateAttempts),
      FAILED_UPLOAD_ATTEMPTS: String(failedUploadAttempts),
      FAILURE_MESSAGE: failureMessage,
      UPLOAD_FAILURE_STATUS: String(uploadFailureStatus),
      FAILED_PUBLISH_ATTEMPTS: String(failedPublishAttempts),
      PUBLISHED_ASSETS_DIR: publishedAssetsDir,
      PUBLISHED_PRERELEASE: String(publishedPrerelease),
      RELEASE_MODE: releaseMode,
      LATEST_RELEASE_TAG: latestReleaseTag,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

it("starts the largest assets first in the concurrent upload batch", async () => {
  await withTempDir(async (stateDir) => {
    const small = `${stateDir}/metadata.json`;
    const large = `${stateDir}/veryfront large binary`;
    const medium = `${stateDir}/veryfront-proxy`;
    await Deno.writeTextFile(small, "x");
    await Deno.writeTextFile(large, "x".repeat(1024));
    await Deno.writeTextFile(medium, "x".repeat(64));
    const output = await runReleaseScript({
      stateDir,
      asset: small,
      extraAssets: [large, medium],
    });
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    const ghLog = await Deno.readTextFile(`${stateDir}/gh.log`);
    const uploads = ghLog.trim().split("\n").filter((call) => call.startsWith("release upload "));
    assertEquals(uploads, [
      `release upload v1.2.3-rc.4 ${large} ${medium} ${small} --repo veryfront/veryfront --clobber`,
    ], ghLog);
  });
});

describe("registry release workflow", () => {
  it("publishes stable assets while preserving a previously published RC and its tag", async () => {
    const jobs = await readJobs();
    const step = namedStep(
      asRecord(jobs["publish-public-release"], "public release job"),
      "Create GitHub releases",
    );
    await withTempDir(async (stateDir) => {
      for (const path of ["bin", "releases", "public-release-assets"]) {
        await Deno.mkdir(`${stateDir}/${path}`, { recursive: true });
      }
      for (
        const asset of [
          "install.sh",
          "install.ps1",
          "veryfront-linux-x64",
          "sbom.json",
          "SHA256SUMS",
        ]
      ) {
        await Deno.writeTextFile(
          `${stateDir}/public-release-assets/${asset}`,
          "synthetic release asset",
        );
      }
      const retainedRelease = `${stateDir}/releases/v1.2.3-rc.4`;
      await Deno.writeTextFile(retainedRelease, "published RC assets and tag");
      await Deno.writeTextFile(
        `${stateDir}/bin/gh`,
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$STATE_DIR/gh.log"
case "$1:$2" in
  release:list) printf 'v1.2.3-rc.4\n' ;;
  release:view)
    [ -f "$STATE_DIR/releases/$3" ] || exit 1
    if [ "$(cat "$STATE_DIR/releases/$3")" = draft ]; then echo true; else echo false; fi ;;
  release:create) printf draft > "$STATE_DIR/releases/$3" ;;
  release:upload)
    shift 3
    while [ "$1" != --repo ]; do
      [ -f "$1" ] || exit 1
      shift
    done ;;
  release:edit) printf published > "$STATE_DIR/releases/$3" ;;
  release:delete) rm -f "$STATE_DIR/releases/$3" ;;
  *) exit 1 ;;
esac
`,
      );
      await Deno.writeTextFile(
        `${stateDir}/bin/sha256sum`,
        `#!/usr/bin/env bash
printf '%064d  %s\n' 0 "$1"
`,
      );
      await Deno.chmod(`${stateDir}/bin/gh`, 0o755);
      await Deno.chmod(`${stateDir}/bin/sha256sum`, 0o755);
      const output = await new Deno.Command("bash", {
        args: ["-eo", "pipefail", "-c", String(step.run)],
        cwd: stateDir,
        env: {
          PATH: `${stateDir}/bin:${Deno.env.get("PATH")}`,
          STATE_DIR: stateDir,
          VERSION: "1.2.3",
          IS_STABLE: "true",
          GH_TOKEN: "synthetic",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        await Deno.readTextFile(`${stateDir}/releases/v1.2.3`),
        "published",
      );
      assertEquals(
        await Deno.readTextFile(retainedRelease),
        "published RC assets and tag",
      );
      const calls = (await Deno.readTextFile(`${stateDir}/gh.log`)).trim()
        .split("\n");
      const uploads = calls.filter((call) => call.startsWith("release upload "));
      assertEquals(uploads.length, 1);
      for (
        const asset of [
          "install.sh",
          "install.ps1",
          "veryfront-linux-x64",
          "sbom.json",
          "SHA256SUMS",
        ]
      ) {
        assertStringIncludes(uploads[0], `public-release-assets/${asset}`);
      }
      assertStringIncludes(calls.join("\n"), "--prerelease=false --latest");
    });
  });

  for (const failedUploadAttempts of [0, 1, 3, 5]) {
    it(`uploads every asset in one batch with ${failedUploadAttempts} failed attempts`, async () => {
      await withTempDir(async (stateDir) => {
        const assets = [
          `${stateDir}/veryfront-linux-x64`,
          `${stateDir}/veryfront macos arm64`,
          `${stateDir}/SHA256SUMS`,
        ];
        for (const asset of assets) await Deno.writeTextFile(asset, "binary");
        const output = await runReleaseScript({
          stateDir,
          asset: assets[0],
          extraAssets: assets.slice(1),
          failedUploadAttempts,
        });
        const calls = (await Deno.readTextFile(`${stateDir}/gh.log`)).trim()
          .split("\n");
        const uploads = calls.filter((call) => call.startsWith("release upload "));
        if (failedUploadAttempts === 0) {
          assertEquals(calls.filter((call) => call.startsWith("sleep ")), []);
        }
        assertEquals(uploads.length, Math.min(failedUploadAttempts + 1, 5));
        for (const upload of uploads) {
          assertEquals(
            upload,
            `release upload v1.2.3-rc.4 ${assets.join(" ")} --repo veryfront/veryfront --clobber`,
          );
        }
        assertEquals(output.code, failedUploadAttempts === 5 ? 1 : 0);
        const publications = calls.filter((call) => call.startsWith("release edit "));
        assertEquals(publications.length, failedUploadAttempts === 5 ? 0 : 1);
        const deletions = calls.filter((call) => call.startsWith("release delete "));
        assertEquals(deletions.length, failedUploadAttempts === 5 ? 1 : 0);
        if (publications.length) {
          assert(
            calls.indexOf(publications[0]) > calls.lastIndexOf(uploads.at(-1)!),
          );
        }
      });
    });
  }

  for (const operation of ["create", "upload"]) {
    for (const failures of [1, 3, 4, 5]) {
      it(`handles ${failures} HTTP 503 responses during release ${operation}`, async () => {
        await withTempDir(async (stateDir) => {
          const asset = `${stateDir}/veryfront-linux-x64`;
          await Deno.writeTextFile(asset, "binary");
          const output = await runReleaseScript({
            stateDir,
            asset,
            failedCreateAttempts: operation === "create" ? failures : 0,
            failedUploadAttempts: operation === "upload" ? failures : 0,
            failureMessage: "HTTP 503 (https://api.github.com/repos/veryfront/veryfront/releases)",
          });
          const calls = (await Deno.readTextFile(`${stateDir}/gh.log`)).trim().split("\n");
          const stderr = decoder.decode(output.stderr);
          const exhausted = failures === 5;
          assertEquals(output.code, exhausted ? 1 : 0, stderr);
          assertEquals(stderr.match(/HTTP 503/g)?.length, failures);
          assertEquals(
            calls.filter((call) => call.startsWith(`release ${operation} `)).length,
            Math.min(failures + 1, 5),
          );
          const delays = [10, 20, 40, 80].slice(0, failures);
          assertEquals(
            calls.filter((call) => call.startsWith("sleep ")),
            delays.map((s) => `sleep ${s}`),
          );
          for (let i = 1; i <= delays.length; i++) assertStringIncludes(stderr, `attempt ${i}/5`);
          if (exhausted) assertStringIncludes(stderr, "failed after 5 attempts");
          assertEquals(
            calls.filter((call) => call.startsWith("release edit ")).length,
            exhausted ? 0 : 1,
          );
          assertEquals(
            await Deno.readTextFile(`${stateDir}/release-state`),
            exhausted ? "missing" : "published",
          );
        });
      });
    }

    it(`does not restart release ${operation} after the three-minute retry deadline`, async () => {
      await withTempDir(async (stateDir) => {
        const asset = `${stateDir}/veryfront-linux-x64`;
        await Deno.writeTextFile(asset, "binary");
        const output = await runReleaseScript({
          stateDir,
          asset,
          failedCreateAttempts: operation === "create" ? 1 : 0,
          failedUploadAttempts: operation === "upload" ? 1 : 0,
          sleepOverrun: 170,
        });
        const calls = (await Deno.readTextFile(`${stateDir}/gh.log`)).trim().split("\n");
        assertEquals(output.code, 1);
        assertStringIncludes(decoder.decode(output.stderr), "retry deadline");
        assertEquals(calls.filter((call) => call.startsWith(`release ${operation} `)).length, 1);
        assertEquals(calls.filter((call) => call.startsWith("sleep ")), ["sleep 10"]);
        assertEquals(await Deno.readTextFile(`${stateDir}/release-state`), "missing");
      });
    });

    for (
      const failureMessage of [
        "HTTP 403: Forbidden",
        "HTTP 502 followed by HTTP 403: Forbidden",
        "gh: HTTP 422 (Unprocessable Entity)",
        "connection closed",
      ]
    ) {
      it(`stops release ${operation} immediately on ${failureMessage}`, async () => {
        await withTempDir(async (stateDir) => {
          const asset = `${stateDir}/veryfront-linux-x64`;
          await Deno.writeTextFile(asset, "binary");
          const output = await runReleaseScript({
            stateDir,
            asset,
            failedCreateAttempts: operation === "create" ? 1 : 0,
            failedUploadAttempts: operation === "upload" ? 1 : 0,
            failureMessage,
          });
          const calls = (await Deno.readTextFile(`${stateDir}/gh.log`)).trim().split("\n");
          assertEquals(output.code, 1);
          assertStringIncludes(decoder.decode(output.stderr), failureMessage);
          assertEquals(calls.filter((call) => call.startsWith(`release ${operation} `)).length, 1);
          assertEquals(calls.filter((call) => /^(sleep |release edit )/.test(call)), []);
          assertEquals(
            calls.some((call) => call.startsWith("release delete ")),
            operation === "upload",
          );
          assertEquals(await Deno.readTextFile(`${stateDir}/release-state`), "missing");
        });
      });
    }
  }

  it("publishes after retrying a transient release asset upload failure", async () => {
    await withTempDir(async (stateDir) => {
      const asset = `${stateDir}/veryfront-macos-arm64`;
      await Deno.writeTextFile(asset, "binary");

      const output = await runReleaseScript({
        stateDir,
        asset,
        failedUploadAttempts: 1,
      });
      const ghCalls = (await Deno.readTextFile(`${stateDir}/gh.log`))
        .trim()
        .split("\n");

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release upload ")).length,
        2,
        "the failed asset must be retried",
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release edit ")).length,
        1,
        "the draft must be published once after every asset upload succeeds",
      );
    });
  });

  it("removes an incomplete release after upload retries are exhausted", async () => {
    await withTempDir(async (stateDir) => {
      const asset = `${stateDir}/veryfront-macos-arm64`;
      await Deno.writeTextFile(asset, "binary");

      const output = await runReleaseScript({
        stateDir,
        asset,
        failedUploadAttempts: 5,
      });
      const ghCalls = (await Deno.readTextFile(`${stateDir}/gh.log`))
        .trim()
        .split("\n");

      assertEquals(output.code, 1);
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release upload ")).length,
        5,
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release edit ")).length,
        0,
        "an incomplete draft must never be published",
      );
      assert(
        ghCalls.at(-1)?.startsWith("release delete v1.2.3-rc.4 "),
        "the incomplete release must be deleted after the final failed upload",
      );
    });
  });

  it("retries upload failures that match the internal fatal status", async () => {
    await withTempDir(async (stateDir) => {
      const asset = `${stateDir}/veryfront-macos-arm64`;
      await Deno.writeTextFile(asset, "binary");

      const output = await runReleaseScript({
        stateDir,
        asset,
        failedUploadAttempts: 1,
        uploadFailureStatus: 64,
      });
      const ghCalls = (await Deno.readTextFile(`${stateDir}/gh.log`))
        .trim()
        .split("\n");

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release upload ")).length,
        2,
        "external upload statuses must not use the create-only fatal sentinel",
      );
    });
  });

  it("preserves an existing published release", async () => {
    await withTempDir(async (stateDir) => {
      const asset = `${stateDir}/veryfront-macos-arm64`;
      await Deno.writeTextFile(asset, "binary");

      const output = await runReleaseScript({
        stateDir,
        asset,
        initialReleaseState: "published",
      });
      const ghCalls = (await Deno.readTextFile(`${stateDir}/gh.log`))
        .trim()
        .split("\n");

      assertEquals(output.code, 1);
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release view ")),
        [
          "release view v1.2.3-rc.4 --repo veryfront/veryfront --json isDraft --jq .isDraft",
          "release view v1.2.3-rc.4 --repo veryfront/veryfront --json assets --jq .assets[].name",
        ],
        "a published-release conflict must perform only identity reads without retries",
      );
      assertEquals(
        decoder.decode(output.stderr).includes("Retrying"),
        false,
        "a published-release conflict must not report a transient retry",
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release create ")).length,
        0,
        "an existing published release must not be recreated",
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release upload ")).length,
        0,
        "an existing published release must not accept new assets",
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release delete ")).length,
        0,
        "draft creation failure must not delete a release that predates this run",
      );
    });
  });

  it("recovers when draft creation succeeds remotely but reports failure", async () => {
    await withTempDir(async (stateDir) => {
      const asset = `${stateDir}/veryfront-macos-arm64`;
      await Deno.writeTextFile(asset, "binary");

      const output = await runReleaseScript({
        stateDir,
        asset,
        createFailure: "after-creation",
      });
      const ghCalls = (await Deno.readTextFile(`${stateDir}/gh.log`))
        .trim()
        .split("\n");

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release create ")).length,
        1,
        "the remotely created draft must be adopted instead of recreated",
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release upload ")).length,
        1,
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release edit ")).length,
        1,
        "the adopted draft must be published after its assets upload",
      );
    });
  });

  it("preserves a fully uploaded draft when publication retries are exhausted", async () => {
    await withTempDir(async (stateDir) => {
      const asset = `${stateDir}/veryfront-macos-arm64`;
      await Deno.writeTextFile(asset, "binary");

      const output = await runReleaseScript({
        stateDir,
        asset,
        failedPublishAttempts: 3,
      });
      const ghCalls = (await Deno.readTextFile(`${stateDir}/gh.log`))
        .trim()
        .split("\n");

      assertEquals(output.code, 1);
      assertEquals(ghCalls.filter((call) => call.startsWith("sleep ")), ["sleep 10", "sleep 20"]);
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release upload ")).length,
        1,
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release edit ")).length,
        3,
      );
      assertEquals(
        ghCalls.filter((call) => call.startsWith("release delete ")).length,
        0,
        "publication failure must retain the uploaded draft for recovery",
      );
    });
  });

  it("embeds the canonical retrying publisher in the isolated public release job", async () => {
    const jobs = await readJobs();
    const uploader = asRecord(
      jobs["publish-public-release"],
      "public release job",
    );
    const run = String(namedStep(uploader, "Create GitHub releases").run);
    const embedded = splitEmbeddedPublisher(run);
    assertEquals(
      embedded.body,
      await canonicalPublisherBody(),
      "the checkout-free publisher must retain the complete tested helper",
    );
    assertStringIncludes(embedded.suffix, "assets=(public-release-assets/*)");
    assertStringIncludes(embedded.suffix, "mode=--latest");
    assertStringIncludes(embedded.suffix, "mode=--prerelease");
    assert(
      /publish_github_release --repo veryfront\/veryfront \\\n[ ]{2}--tag "v\$\{VERSION\}" --title "v\$\{VERSION\}" --notes "\$notes" \\\n[ ]{2}"\$mode" -- "\$\{assets\[@\]\}"\s*$/
        .test(
          embedded.suffix,
        ),
      "the fixed uploader must pass only the selected mode and inert artifact files",
    );
  });

  it("validates the deno.json version before exposing release outputs", async () => {
    const jobs = await readJobs();
    const versionCheck = asRecord(jobs["version-check"], "version check job");
    const detect = namedStep(versionCheck, "Detect release type");
    const run = String(detect.run);
    const validationIndex = run.indexOf('if ! [[ "$VERSION" =~');
    const outputIndex = run.indexOf('echo "version=${VERSION}"');

    assert(
      validationIndex >= 0,
      "version-check must validate a safe npm version",
    );
    assertStringIncludes(
      run,
      "(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)",
      "version-check must reject leading zeroes in numeric semver components",
    );
    assertStringIncludes(
      run,
      "(-((0|[1-9][0-9]*)|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(\\.((0|[1-9][0-9]*)|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?",
      "version-check must reject leading zeroes only in numeric prerelease identifiers",
    );
    assert(
      validationIndex < outputIndex,
      "version-check must validate the version before writing GITHUB_OUTPUT",
    );
  });

  it("rejects a main push at the published stable version even without release intent", async () => {
    const jobs = await readJobs();
    const detect = namedStep(
      asRecord(jobs["version-check"], "version check"),
      "Detect release type",
    );
    const run = async (version: string, latest: string, event = "push", requested = false) => {
      return await withTempDir(async (cwd) => {
        await Deno.writeTextFile(`${cwd}/deno.json`, JSON.stringify({ version }));
        const script = String(detect.run)
          .replaceAll("${{ github.event_name }}", event)
          .replaceAll("${{ github.event.before }}", "previous");
        const output = await new Deno.Command("bash", {
          cwd,
          args: [
            "-ec",
            `bash() { echo "$REQUESTED"; }
             curl() {
               [[ "$*" == *https://registry.npmjs.org/veryfront/latest* ]] || return 1
               echo "$REGISTRY_RESPONSE"
             }
             ${script}`,
          ],
          env: {
            GITHUB_EVENT_NAME: event,
            GITHUB_OUTPUT: `${cwd}/outputs`,
            MAINTENANCE_RELEASE_NUMBER: "",
            REQUESTED: String(requested),
            REGISTRY_RESPONSE: latest,
          },
        }).output();
        return { code: output.code, stderr: decoder.decode(output.stderr) };
      });
    };

    const published = JSON.stringify({ version: "0.1.1294" });
    const stale = await run("0.1.1294", published);
    assertEquals(stale.code, 1);
    assertStringIncludes(
      stale.stderr,
      "stable 0.1.1294 already published; open the 0.1.1295-rc line",
    );
    assertEquals((await run("0.1.1294", published, "push", true)).code, 1);
    assertEquals((await run("0.1.1295", published, "push", true)).code, 0);
    assertEquals((await run("0.1.1295", published)).code, 0);
    const invalid = await run("0.1.1294", "{}");
    assertEquals(invalid.code, 1);
    assertStringIncludes(invalid.stderr, "Cannot determine the stable version");
    assertEquals((await run("0.1.1294", '{"version":"invalid"}')).code, 1);
    assertEquals((await run("0.1.1295-rc", "{}")).code, 0);
    assertEquals((await run("0.1.1294", "{}", "workflow_dispatch", true)).code, 0);
  });

  it("enforces numeric prerelease identifiers without rejecting alphanumeric identifiers", async () => {
    for (
      const version of [
        "1.2.3",
        "1.2.3-rc.0",
        "1.2.3-rc.1",
        "1.2.3-0rc",
        "1.2.3-01rc",
        "1.2.3-rc-01",
      ]
    ) {
      const output = await runVersionValidation(version);
      assertEquals(output.code, 0, `${version} must be accepted`);
    }

    for (const version of ["1.2.3-01", "1.2.3-rc.01"]) {
      const output = await runVersionValidation(version);
      assertEquals(output.code, 1, `${version} must be rejected`);
    }
  });

  for (const jobName of ["prerelease", "release"] as const) {
    it(`exposes the published version without dispatching inside ${jobName}`, async () => {
      const jobs = await readJobs();
      const job = asRecord(jobs[jobName], `${jobName} job`);
      const jobSteps = steps(job, `${jobName} job`);

      assertEquals(
        asRecord(job.outputs, `${jobName} outputs`).version,
        "${{ steps.version.outputs.version }}",
      );
      // RCs publish to npm in their own job, which the release path never
      // waits for; the stable release publishes to npm itself.
      const npmJob = jobName === "prerelease"
        ? asRecord(jobs["npm-rc-publication"], "npm RC publication job")
        : job;
      const npmJobSteps = steps(npmJob, `${jobName} npm job`);
      if (jobName === "prerelease") {
        assertEquals(asRecord(npmJob, "npm RC publication job").needs, [
          "prerelease",
          "tested-run",
        ]);
        assertEquals(
          jobSteps.some((step) => String(step.run ?? "").includes("publish-npm-packages.sh")),
          false,
          "prerelease must not touch npm",
        );
      }
      assert(
        npmJobSteps.some((step) =>
          step.name ===
            (jobName === "prerelease"
              ? "Publish tested RC npm artifact"
              : "Publish tested stable npm artifact")
        ),
        `${jobName} must publish npm packages`,
      );
      const publishStep = namedStep(
        npmJob,
        jobName === "prerelease"
          ? "Publish tested RC npm artifact"
          : "Publish tested stable npm artifact",
      );
      const npmPinStep = namedStep(npmJob, "Pin npm CLI for publication");
      assertEquals(
        asRecord(npmPinStep.env, `${jobName} npm pin environment`),
        { NPM_CLI_VERSION: "11.12.1" },
      );
      assertEquals(
        npmPinStep.run,
        'npm install --global --ignore-scripts "npm@${NPM_CLI_VERSION}"',
      );
      assert(
        npmJobSteps.indexOf(npmPinStep) < npmJobSteps.indexOf(publishStep),
        `${jobName} must pin npm before publication`,
      );
      assertEquals(
        asRecord(publishStep.env, `${jobName} publish environment`).VERSION,
        jobName === "prerelease"
          ? "${{ needs.prerelease.outputs.version }}"
          : "${{ steps.version.outputs.version }}",
        `${jobName} must pass the computed version to the publish script`,
      );
      assertEquals(
        jobSteps.filter((step) => String(step.uses).startsWith("peter-evans/repository-dispatch@"))
          .length,
        0,
      );
      if (jobName === "prerelease") {
        const versionStep = namedStep(job, "Compute RC version");
        assertEquals(
          asRecord(versionStep.env, "prerelease version environment"),
          {
            BASE_VERSION: "${{ needs.version-check.outputs.version }}",
            RUN_NUMBER: "${{ needs.tested-run.outputs.release_number }}",
          },
        );
        assertStringIncludes(
          String(versionStep.run),
          'RC_VERSION="${BASE_VERSION}.${RUN_NUMBER}"',
          "prerelease must compute the version from environment variables",
        );
        assertEquals(
          String(versionStep.run).includes(
            "${{ needs.version-check.outputs.version }}",
          ),
          false,
          "prerelease shell must not interpolate the version-check output directly",
        );
      } else {
        const versionStep = namedStep(job, "Read version");
        assertEquals(
          asRecord(versionStep.env, "stable version environment"),
          { VERSION: "${{ needs.version-check.outputs.version }}" },
        );
        assertEquals(
          String(versionStep.run).includes(
            "${{ needs.version-check.outputs.version }}",
          ),
          false,
          "stable shell must not interpolate the version-check output directly",
        );
      }
      assertEquals(
        jobSteps.filter((step) => String(step.uses).startsWith("actions/create-github-app-token@"))
          .length,
        0,
        `${jobName} must not receive a release App token`,
      );
      const assetJob = jobName === "prerelease"
        ? asRecord(jobs["github-prerelease"], "GitHub prerelease job")
        : job;
      const assetSteps = steps(assetJob, `${jobName} asset job`);
      assertEquals(
        assetSteps.filter((step) =>
          String(step.uses).startsWith("actions/create-github-app-token@")
        )
          .length,
        0,
        `${jobName} asset preparation must not receive a release App token`,
      );
      const artifact = assetSteps.find((step) =>
        String(step.uses).startsWith("actions/upload-artifact@") &&
        asRecord(step.with, `${jobName} artifact inputs`).name ===
          "public-release-${{ github.sha }}"
      );
      assert(artifact, `${jobName} must prepare the public release artifact`);
      assertEquals(
        asRecord(artifact.with, `${jobName} artifact inputs`).path,
        "dist/public-release/",
      );
      assert(
        Array.isArray(job.needs) &&
          job.needs.includes("quality-gate-artifact"),
        `${jobName} must require the canonical artifact quality gate`,
      );
      assert(
        job.needs.includes("merged-coverage") &&
          namedStep(job, "Require merge correctness dependencies") !== undefined,
        `${jobName} must evaluate the complete merge correctness gate after the merged coverage report`,
      );
      for (const dependency of MERGE_CORRECTNESS_DEPENDENCIES) {
        assertEquals(
          job.needs.includes(dependency),
          true,
          `${jobName} must read ${dependency} in its folded correctness gate`,
        );
      }
    });
  }

  it("witnesses the platform component from release assets without waiting for npm", async () => {
    const jobs = await readJobs();
    const witness = asRecord(jobs["publish-platform-component"], "platform component job");
    assert(Array.isArray(witness.needs));
    assertEquals(witness.needs.includes("npm-rc-publication"), false);
    const step = namedStep(witness, "Witness immutable package and compiled release materials");
    assertEquals(
      Object.keys(asRecord(step.env, "witness environment")).includes("NPM_CORE_PUBLISH_SUSPENDED"),
      false,
    );
  });

  it("publishes GitHub RC assets in parallel with npm publication without weakening dispatch", async () => {
    const jobs = await readJobs();
    const npm = asRecord(jobs["npm-rc-publication"], "npm RC publication job");
    const npmSteps = steps(npm, "npm RC publication job");
    const admission = asRecord(jobs.prerelease, "prerelease job");
    // The intent is recorded before the first npm write and cleared only
    // after npm shows this run's rc tags (issue-inbox#4564).
    assertEquals(
      npmSteps.slice(-5).map((step) => step.name),
      [
        "Check earlier RC publications",
        "Record deferred RC publication",
        "Record RC publication intent",
        "Publish tested RC npm artifact",
        "Record settled RC publication",
      ],
    );
    const deferred = asRecord(npmSteps.at(-4)?.with, "deferral upload");
    assertEquals(
      deferred.name,
      "rc-publication-deferred-${{ steps.rc-check.outputs.deferred-intent }}",
    );
    assertEquals(deferred.path, "${{ runner.temp }}/rc-publication.deferred");
    assertEquals(npmSteps.at(-4)?.if, "${{ steps.rc-check.outputs.deferred-intent != '' }}");
    assertEquals(
      asRecord(npmSteps.at(-3)?.with, "intent upload").name,
      "rc-publication-intent",
    );
    // A re-run keeps its earlier attempt's intent: replacing it would delete
    // it before the new upload is durable.
    assertEquals(
      asRecord(npmSteps.at(-3)?.with, "intent upload").overwrite,
      undefined,
    );
    assertStringIncludes(
      String(npmSteps.at(-3)?.if),
      "steps.rc-check.outputs.record-intent != 'false'",
    );
    assertEquals(
      asRecord(npmSteps.at(-1)?.with, "settled upload").name,
      "rc-publication-settled",
    );
    assertStringIncludes(String(npmSteps.at(-1)?.if), "success()");
    // Only a publication npm shows clears the intent; a held one keeps later
    // RCs off npm.
    assertStringIncludes(String(npmSteps.at(-1)?.if), "steps.publish.outputs.settled == 'true'");
    assertEquals(npmSteps.some((step) => step.id === "release-app-token"), false);

    const github = asRecord(jobs["github-prerelease"], "GitHub prerelease job");
    assertEquals(github.needs, ["prerelease", "build-binaries", "tested-run"]);
    assertEquals(
      github.if,
      "${{ !cancelled() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && needs.prerelease.result == 'success' && needs.build-binaries.result == 'success' }}",
    );
    assertEquals(github.environment, npm.environment);
    assertEquals(github["runs-on"], npm["runs-on"]);
    // id-token and attestations sign the build provenance of the assets.
    assertEquals(github.permissions, {
      actions: "read",
      contents: "read",
      "id-token": "write",
      attestations: "write",
    });
    assertEquals(npm.permissions, { actions: "read", contents: "read", "id-token": "write" });
    assertEquals(admission.permissions, { contents: "read" });
    assertEquals(
      JSON.stringify(github).includes("VERYFRONT_RELEASE_APP_"),
      false,
      "GitHub prerelease asset preparation must never receive the release App identity",
    );
    const githubSteps = steps(github, "GitHub prerelease job");
    const checkout = githubSteps.find((step) => String(step.uses).startsWith("actions/checkout@"));
    assert(checkout);
    assertEquals(asRecord(checkout.with, "checkout inputs")["persist-credentials"], false);
    const setup = githubSteps.find((step) => step.uses === "./.github/actions/setup-deno");
    assert(setup);
    const download = githubSteps.find((step) =>
      String(step.uses).startsWith("actions/download-artifact@")
    );
    assert(download);
    assertEquals(asRecord(download.with, "binary download inputs"), { path: "binaries" });
    const prepare = namedStep(github, "Prepare RC checkout for SBOM");
    assert(githubSteps.indexOf(checkout) < githubSteps.indexOf(setup));
    assert(githubSteps.indexOf(setup) < githubSteps.indexOf(prepare));
    assert(githubSteps.indexOf(download) < githubSteps.indexOf(prepare));
    for (
      const name of [
        "Prepare RC checkout for SBOM",
        "Generate SBOM",
        "Prepare public release assets",
      ]
    ) {
      assertEquals(
        asRecord(namedStep(github, name).env, `${name} environment`).VERSION,
        "${{ needs.prerelease.outputs.version }}",
      );
    }
    const prepareAssets = String(namedStep(github, "Prepare public release assets").run);
    for (
      const asset of [
        "binaries/veryfront-*/veryfront-*",
        "dist/sbom-${VERSION}/*.json",
        "scripts/install.sh",
      ]
    ) {
      assertStringIncludes(prepareAssets, asset);
    }
    // The gating validation installs from the published release assets; npm
    // validation follows npm publication and gates nothing.
    const registry = asRecord(jobs["registry-validation-rc"], "release asset validation job");
    assertEquals(registry.needs, [
      "prerelease",
      "publish-public-release",
      "version-check",
      "tested-run",
    ]);
    const npmRegistry = asRecord(jobs["npm-registry-validation-rc"], "npm registry validation job");
    assertEquals(npmRegistry.needs, [
      "prerelease",
      "npm-rc-publication",
      "version-check",
      "tested-run",
    ]);
    for (
      const name of [
        "github-prerelease",
        "publish-public-release",
        "registry-validation-rc",
        "quality-gate-registry",
        "publish-current-release",
        "dispatch-framework-pins",
      ]
    ) {
      const needs = asRecord(jobs[name], name).needs;
      assert(Array.isArray(needs));
      for (const npmJob of ["npm-rc-publication", "npm-registry-validation-rc"]) {
        assertEquals(needs.includes(npmJob), false, `${name} must not wait for ${npmJob}`);
      }
    }
  });

  it("lets a waiting main RC give way on npm before its first write, and nothing else", async () => {
    const jobs = await readJobs();
    const npm = asRecord(jobs["npm-rc-publication"], "npm RC publication job");
    const npmSteps = steps(npm, "npm RC publication job");
    const check = namedStep(npm, "Check for a newer waiting RC");
    assertEquals(
      check.if,
      "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.REGISTRY_WATCHDOG_DISABLED != 'true' }}",
    );
    assertEquals(check["continue-on-error"], true);
    assertStringIncludes(String(check.run), "rc-publication-queue.ts superseded");
    const record = namedStep(npm, SUPERSEDED_STEP);
    assertEquals(record.if, "${{ steps.superseded.outputs.by != '' }}");
    assertStringIncludes(String(record.run), "superseded by ${SUPERSEDED_BY}");
    assertEquals(npm.name, PUBLICATION);
    assertEquals(namedStep(npm, PUBLISH_STEP).id, "publish");
    // Every later step that can run without an earlier one's output is skipped.
    for (const step of npmSteps.slice(npmSteps.indexOf(record) + 1)) {
      if (
        step.name === "Record deferred RC publication" ||
        step.name === "Record settled RC publication"
      ) continue;
      assertStringIncludes(
        String(step.if),
        "steps.superseded.outputs.by == ''",
        `${String(step.name ?? step.uses)} must not run for a superseded RC`,
      );
    }
    assertStringIncludes(
      String(asRecord(npm.outputs, "npm outputs").npm_state),
      "steps.superseded.outputs.by != '' && 'superseded' ||",
    );
    // A stable release never enters this queue.
    assertStringIncludes(String(npm.if), "needs.prerelease.result == 'success'");
    assertStringIncludes(
      String(asRecord(jobs.prerelease, "prerelease job").if),
      "needs.version-check.outputs.is_stable == 'false'",
    );
    assertEquals(
      JSON.stringify(asRecord(jobs.release, "stable release job")).includes("rc-publication-queue"),
      false,
    );
  });

  it("attaches every package tarball and provenance, attested, to every RC release", async () => {
    const jobs = await readJobs();
    const github = asRecord(jobs["github-prerelease"], "GitHub prerelease job");
    const githubSteps = steps(github, "GitHub prerelease job");
    const download = namedStep(
      github,
      "Download tested npm compatibility artifact for release assets",
    );
    const packageAssets = namedStep(github, "Prepare package release assets");
    const attest = namedStep(github, "Attest release assets");
    const upload = namedStep(github, "Upload public release assets");
    // Framework pins in other repositories install first-party packages from
    // the release, so these steps must not depend on what npm does.
    for (const step of [download, packageAssets, attest, upload]) {
      assertEquals(step.if, undefined, `${String(step.name)} must run for every RC`);
    }
    assertEquals(asRecord(download.with, "package artifact download inputs"), {
      name: "npm-compatibility-${{ github.sha }}",
      path: "dist/npm-compatibility",
      "run-id": "${{ needs.tested-run.outputs.run_id || github.run_id }}",
      "github-token": "${{ github.token }}",
    });
    assertEquals(asRecord(packageAssets.env, "package release asset environment"), {
      VERSION: "${{ needs.prerelease.outputs.version }}",
      NPM_PACK_DIR: "${{ github.workspace }}/dist/npm-compatibility",
      NPM_CORE_PUBLISH_SUSPENDED: "${{ needs.prerelease.outputs.npm_core_suspended }}",
    });
    assertEquals(
      packageAssets.run,
      "scripts/ci/publish-npm-packages.sh release-assets dist/public-release",
    );
    assertStringIncludes(String(attest.uses), "actions/attest-build-provenance@");
    assertEquals(asRecord(attest.with, "attestation inputs"), {
      "subject-path": "dist/public-release/*",
    });
    assert(
      githubSteps.indexOf(namedStep(github, "Prepare public release assets")) <
        githubSteps.indexOf(download),
    );
    assert(githubSteps.indexOf(download) < githubSteps.indexOf(packageAssets));
    assert(githubSteps.indexOf(packageAssets) < githubSteps.indexOf(attest));
    assert(githubSteps.indexOf(attest) < githubSteps.indexOf(upload));
    assertEquals(
      asRecord(upload.with, "public release upload inputs").path,
      "dist/public-release/",
    );
  });

  it("publishes the prepared section after a later fix or a new pending note", async () => {
    const jobs = await readJobs();
    const check = namedStep(asRecord(jobs.release, "release"), "Check stable changelog");
    await withTempDir(async (cwd) => {
      await Deno.mkdir(cwd + "/scripts");
      await Deno.copyFile(
        new URL("../../../scripts/release-changelog.ts", import.meta.url),
        cwd + "/scripts/release-changelog.ts",
      );
      const run = (script: string) =>
        new Deno.Command("bash", {
          args: ["-eu", "-c", script],
          cwd,
          clearEnv: true,
          env: { PATH: Deno.env.get("PATH")!, VERSION: "2.0.0" },
        }).output();
      const setup = await run(`
        git init -q
        git config user.name Tester
        git config user.email test@example.com
        echo '{"version":"2.0.0-rc"}' > deno.json
        printf '## Unreleased\\n\\n### Fixed: Retry once\\n' > CHANGELOG.md
        git add deno.json CHANGELOG.md
        git commit -qm pending
        echo '{"version":"2.0.0"}' > deno.json
        deno run --no-config --allow-read --allow-write scripts/release-changelog.ts prepare > expected.md
        git commit -qam release
        echo '{"version":"2.0.0","tasks":{}}' > deno.json
        git commit -qam fix
      `);
      assertEquals(setup.code, 0, decoder.decode(setup.stderr));
      const expected = await Deno.readTextFile(cwd + "/expected.md");
      const verify = async () => {
        const result = await run(String(check.run));
        assertEquals(result.code, 0, decoder.decode(result.stderr));
        assertEquals(await Deno.readTextFile(cwd + "/veryfront-2.0.0.md"), expected);
      };
      await verify();
      const file = cwd + "/CHANGELOG.md";
      const pending = (await Deno.readTextFile(file)).replace(
        "## Unreleased",
        "## Unreleased\n\n### Added: Next version",
      );
      await Deno.writeTextFile(file, pending);
      const next = await run("git commit -qam next");
      assertEquals(next.code, 0, decoder.decode(next.stderr));
      await verify();
      await Deno.writeTextFile(file, pending.replace("Retry once", "Altered"));
      const altered = await run("git commit -qam altered");
      assertEquals(altered.code, 0, decoder.decode(altered.stderr));
      assertEquals((await run(String(check.run))).code, 1);
    });
  });

  it("checks the release section before npm and prepends it to generated source notes", async () => {
    const jobs = await readJobs();
    const release = asRecord(jobs.release, "stable release job");
    const sequence = steps(release, "stable release job");
    const check = namedStep(release, "Check stable changelog");
    const npm = namedStep(release, "Publish tested stable npm artifact");
    assert(sequence.indexOf(check) < sequence.indexOf(npm));
    assertStringIncludes(String(check.run), "release-changelog.ts check");
    assertStringIncludes(String(check.run), "veryfront-${VERSION}.md");
    const publisher = asRecord(jobs["publish-public-release"], "GitHub release");
    const publish = namedStep(publisher, "Create source repo release");
    assertStringIncludes(
      String(namedStep(release, "Prepare public release assets").run),
      'cp "veryfront-${VERSION}.md" dist/public-release/',
    );
    await withTempDir(async (cwd) => {
      const section = "## 2.0.0 - 2026-12-01\n\n### Fixed\n\nKeep `$VERSION` literal.\n";
      await Deno.mkdir(cwd + "/public-release-assets");
      await Deno.writeTextFile(cwd + "/public-release-assets/veryfront-2.0.0.md", section);
      const result = await new Deno.Command("bash", {
        args: [
          "-eu",
          "-c",
          `gh() {
            printf '%s\\n' "$@"
            while [ "$1" != --notes-file ]; do shift; done
            cat "$2"
          }
          ${publish.run}`,
        ],
        env: { VERSION: "2.0.0" },
        cwd,
      }).output();
      assertEquals(result.code, 0, decoder.decode(result.stderr));
      const output = decoder.decode(result.stdout);
      assertStringIncludes(output, "release\ncreate\nv2.0.0\n");
      assertStringIncludes(output, "--generate-notes\n");
      assertStringIncludes(
        output,
        section +
          "\nBinaries available at: https://github.com/veryfront/veryfront/releases/tag/v2.0.0",
      );
    });
  });

  it("attaches every package tarball and provenance, attested, to every stable release", async () => {
    const jobs = await readJobs();
    const release = asRecord(jobs.release, "stable release job");
    const releaseSteps = steps(release, "stable release job");
    const download = namedStep(release, "Download tested npm compatibility artifact");
    const prepare = namedStep(release, "Prepare public release assets");
    const attest = namedStep(release, "Attest release assets");
    assertEquals(prepare.if, undefined);
    const run = String(prepare.run);
    const packageAssets = run.indexOf(
      "scripts/ci/publish-npm-packages.sh release-assets dist/public-release",
    );
    assert(packageAssets > 0, "stable release must prepare the package release assets");
    assertStringIncludes(run, 'NPM_PACK_DIR="${GITHUB_WORKSPACE}/dist/npm-compatibility"');
    // The checksum list covers the package tarballs as well.
    assert(packageAssets < run.indexOf("> SHA256SUMS"));
    assert(releaseSteps.indexOf(download) < releaseSteps.indexOf(prepare));
    assert(releaseSteps.indexOf(prepare) < releaseSteps.indexOf(attest));
    assertEquals(asRecord(attest.with, "attestation inputs"), {
      "subject-path": "dist/public-release/*",
    });
    assertEquals(asRecord(release.permissions, "stable permissions").attestations, "write");
    assertEquals(
      asRecord(prepare.env, "stable public release asset environment").VERSION,
      "${{ steps.version.outputs.version }}",
    );
  });

  describe("release asset guard", () => {
    const version = "1.2.3-rc.4";
    const gitHead = "0123456789abcdef0123456789abcdef01234567";
    const PACKAGES = [
      { name: "veryfront", file: `veryfront-${version}` },
      { name: "@veryfront/ext-yaml", file: `veryfront-ext-yaml-${version}` },
    ];

    interface Overrides {
      missing?: string;
      integrityOf?: Uint8Array<ArrayBuffer>;
      testedBytes?: Uint8Array<ArrayBuffer>;
      indexPackages?: readonly string[];
      rootExtensionNames?: readonly string[];
      noIndex?: boolean;
      npmCoreSuspended?: unknown;
    }

    async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
      return Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
    }

    async function runGuard(overrides: Overrides = {}): Promise<Deno.CommandOutput> {
      const jobs = await readJobs();
      const publish = asRecord(jobs["publish-public-release"], "public release job");
      const guard = namedStep(publish, "Require release assets");
      const verify = namedStep(publish, "Verify release asset attestations");
      const publishSteps = steps(publish, "public release job");
      assertEquals(guard.if, undefined);
      assertEquals(verify.if, undefined);
      const create = publishSteps.indexOf(namedStep(publish, "Create GitHub releases"));
      assert(
        publishSteps.indexOf(guard) < create,
        "the guard must run before anything is published",
      );
      assert(publishSteps.indexOf(verify) < create, "attestations must verify before publishing");
      return await withTempDir(async (dir) => {
        const assets = `${dir}/public-release-assets`;
        await Deno.mkdir(assets);
        await Deno.mkdir(`${dir}/tested-npm-artifact`);
        const tested = [];
        for (const { name, file } of PACKAGES) {
          const bytes = new TextEncoder().encode(`${name} package bytes`);
          tested.push({
            name,
            version,
            file: `${file}.tgz`,
            sha256: await sha256(overrides.testedBytes ?? bytes),
          });
          if (overrides.missing !== `${file}.tgz`) {
            await Deno.writeFile(`${assets}/${file}.tgz`, bytes);
          }
          if (overrides.missing === `${file}.npm-provenance.json`) continue;
          const digest = new Uint8Array(
            await crypto.subtle.digest("SHA-512", overrides.integrityOf ?? bytes),
          );
          await Deno.writeTextFile(
            `${assets}/${file}.npm-provenance.json`,
            JSON.stringify({
              schema_version: 1,
              package: {
                name,
                version,
                integrity: `sha512-${btoa(String.fromCharCode(...digest))}`,
              },
              git_head: gitHead,
              repository: "https://github.com/veryfront/veryfront-code",
            }),
          );
        }
        await Deno.writeTextFile(
          `${dir}/tested-npm-artifact/manifest.json`,
          JSON.stringify({
            schemaVersion: 1,
            rootPackage: "veryfront",
            rootExtensionNames: overrides.rootExtensionNames ?? ["@veryfront/ext-yaml"],
            packages: tested,
          }),
        );
        if (!overrides.noIndex) {
          await Deno.writeTextFile(
            `${assets}/veryfront-${version}.release-packages.json`,
            JSON.stringify({
              schema_version: 1,
              version,
              git_head: gitHead,
              repository: "https://github.com/veryfront/veryfront-code",
              npm_core_suspended: overrides.npmCoreSuspended ?? false,
              packages: overrides.indexPackages ?? PACKAGES.map(({ name }) => name),
            }),
          );
        }
        return await new Deno.Command("bash", {
          args: ["-c", String(guard.run)],
          cwd: dir,
          env: { VERSION: version, GIT_HEAD: gitHead, PATH: Deno.env.get("PATH") ?? "" },
          stdout: "piped",
          stderr: "piped",
        }).output();
      });
    }

    it("accepts a release that carries every package tarball and its provenance", async () => {
      const output = await runGuard();
      assertEquals(output.code, 0, decoder.decode(output.stdout) + decoder.decode(output.stderr));
    });

    for (
      const [label, overrides, message] of [
        [
          "the core tarball",
          { missing: `veryfront-${version}.tgz` },
          "is missing; refusing to publish",
        ],
        [
          "an extension provenance",
          { missing: `veryfront-ext-yaml-${version}.npm-provenance.json` },
          "is missing; refusing to publish",
        ],
        ["the package index", { noIndex: true }, "is missing; refusing to publish"],
        [
          "an extension the core depends on",
          { indexPackages: ["veryfront"], rootExtensionNames: ["@veryfront/ext-yaml"] },
          "does not list this release's packages",
        ],
        ["the core in the index", { indexPackages: ["@veryfront/ext-yaml"] }, "does not list"],
        ["a suspension flag that is not a boolean", { npmCoreSuspended: "true" }, "does not list"],
        [
          "a package outside the scope",
          {
            indexPackages: ["veryfront", "@veryfront/ext-yaml", "left-pad"],
            rootExtensionNames: [],
          },
          "cannot name a release asset",
        ],
      ] as const
    ) {
      it(`refuses a release without ${label}`, async () => {
        const output = await runGuard(overrides);
        assertEquals(output.code, 1);
        assertStringIncludes(decoder.decode(output.stdout), message);
      });
    }

    it("refuses provenance that does not describe the attached tarball", async () => {
      const output = await runGuard({ integrityOf: new TextEncoder().encode("other bytes") });
      assertEquals(output.code, 1);
      assertStringIncludes(decoder.decode(output.stdout), "does not describe");
    });

    it("refuses an asset that differs from the tested artifact", async () => {
      const output = await runGuard({ testedBytes: new TextEncoder().encode("tested bytes") });
      assertEquals(output.code, 1);
      assertStringIncludes(decoder.decode(output.stdout), "differs from the tested artifact");
    });

    it("verifies every asset's attestation against this repository, workflow and commit", async () => {
      const jobs = await readJobs();
      const publish = asRecord(jobs["publish-public-release"], "public release job");
      const verify = namedStep(publish, "Verify release asset attestations");
      const run = String(verify.run);
      for (
        const fragment of [
          "assets=(public-release-assets/*)",
          "printf '%s\\0' \"${assets[@]}\" | xargs -0 -n 1 -P 8 bash -c",
          'gh attestation verify "$1"',
          '--repo "$GITHUB_REPOSITORY"',
          '--signer-workflow "${GITHUB_REPOSITORY}/.github/workflows/cicd.yml"',
          '--source-digest "$SOURCE_DIGEST"',
          "--deny-self-hosted-runners",
        ]
      ) assertStringIncludes(run, fragment);
      assertEquals(asRecord(verify.env, "attestation env").SOURCE_DIGEST, "${{ github.sha }}");
      assertEquals(
        asRecord(publish.permissions, "public release permissions").attestations,
        "read",
      );
    });
  });

  it("keeps publisher repository execution off release-App runners", async () => {
    const jobs = await readJobs();
    for (const jobName of ["prerelease", "github-prerelease", "release"]) {
      const job = asRecord(jobs[jobName], `${jobName} job`);
      assertEquals(
        JSON.stringify(job).includes("VERYFRONT_RELEASE_APP_"),
        false,
        `${jobName} must never receive the downstream-capable App identity or key`,
      );
      assertEquals(
        steps(job, jobName).filter((step) =>
          String(step.uses).startsWith("actions/create-github-app-token@")
        ).length,
        0,
      );
    }
    const allowedActions = {
      "publish-public-release": [
        "actions/download-artifact@",
        "actions/create-github-app-token@",
      ],
      "quality-gate-registry": [
        "actions/create-github-app-token@",
        "peter-evans/repository-dispatch@",
      ],
    } as const;
    for (
      const jobName of ["publish-public-release", "quality-gate-registry"] as const
    ) {
      const job = asRecord(jobs[jobName], jobName);
      const allSteps = steps(job, jobName);
      const validationIndex = allSteps.findIndex((step) =>
        step.name === "Validate exact registry release"
      );
      if (jobName === "quality-gate-registry") {
        assert(validationIndex >= 0);
        const workflow = asRecord(parse(await Deno.readTextFile(WORKFLOW_PATH)), "workflow");
        assertEquals(
          asRecord(job.permissions ?? workflow.permissions, "registry permissions").contents,
          "read",
          "registry code must run with a read-only default repository token",
        );
        for (const step of allSteps.slice(0, validationIndex + 1)) {
          assertEquals(
            String(step.uses ?? "").startsWith("actions/create-github-app-token@"),
            false,
            "registry validation must finish before any release App token is created",
          );
        }
        assertEquals(
          JSON.stringify(allSteps.slice(0, validationIndex + 1)).includes("VERYFRONT_RELEASE_APP_"),
          false,
          "registry code must not receive the downstream identity before container termination",
        );
      }
      const privilegedSteps = jobName === "quality-gate-registry"
        ? allSteps.slice(validationIndex + 1)
        : allSteps;
      for (const step of privilegedSteps) {
        const action = String(step.uses ?? "");
        assert(
          action === "" ||
            allowedActions[jobName].some((prefix) => action.startsWith(prefix)),
          `${jobName} must not run unapproved action ${action}`,
        );
        let executableRun = String(step.run ?? "").replace(
          /notes='[\s\S]*?'\n/g,
          "",
        );
        if (
          jobName === "publish-public-release" &&
          step.name === "Create GitHub releases"
        ) {
          executableRun = splitEmbeddedPublisher(executableRun).suffix;
        }
        assertEquals(
          /^(?:\s*)(?:bash|sh|source|eval|exec|python3?|deno|node|npm|npx|bun)(?:\s|$)/m
            .test(
              executableRun,
            ),
          false,
          `${jobName} must never invoke a general interpreter or package command`,
        );
        assertEquals(
          /(?:^|\s)(?:\.\/public-release-assets\/|(?:bash|sh|source|eval|exec|python3?)\s+[^\n]*public-release-assets)/m
            .test(
              executableRun,
            ),
          false,
          `${jobName} must never execute a downloaded release artifact`,
        );
      }
    }
    assertEquals(
      tokenRepositories(
        asRecord(jobs["publish-public-release"], "public uploader"),
      ),
      [
        "veryfront",
      ],
    );
    assertEquals(
      tokenRepositories(asRecord(jobs["quality-gate-registry"], "dispatch")),
      [
        "veryfront-server",
        "veryfront-job-runner",
        "veryfront-sandbox",
      ],
    );
  });

  it("replaces the inert release artifact when the same workflow run is rerun", async () => {
    const jobs = await readJobs();
    for (const jobName of ["github-prerelease", "release"]) {
      const upload = namedStep(
        asRecord(jobs[jobName], jobName),
        "Upload public release assets",
      );
      assertEquals(asRecord(upload.with, `${jobName} artifact inputs`), {
        name: "public-release-${{ github.sha }}",
        path: "dist/public-release/",
        "if-no-files-found": "error",
        overwrite: true,
      });
    }
  });

  it("publishes the selected release from an inert artifact in one isolated job", async () => {
    const jobs = await readJobs();
    const uploader = asRecord(
      jobs["publish-public-release"],
      "public release job",
    );
    const uploaderSteps = steps(uploader, "public release job");
    const download = uploaderSteps.find((step) =>
      String(step.uses).startsWith("actions/download-artifact@")
    );
    const token = namedStep(uploader, "Create release GitHub App token");
    const publish = namedStep(uploader, "Create GitHub releases");

    assertEquals(uploader.needs, [
      "prerelease",
      "github-prerelease",
      "release",
      "version-check",
      "tested-run",
    ]);
    assertEquals(
      uploader.if,
      "${{ always() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && ((needs.version-check.outputs.is_stable == 'false' && needs.prerelease.result == 'success' && needs.github-prerelease.result == 'success') || (needs.version-check.outputs.is_stable == 'true' && needs.release.result == 'success')) }}",
    );
    assert(download, "public release job must download the inert artifact");
    assertEquals(
      asRecord(download.with, "public release artifact inputs"),
      {
        name: "public-release-${{ github.sha }}",
        path: "public-release-assets",
      },
    );
    assertEquals(token.id, "release-app-token");
    assertEquals(tokenRepositories(uploader), ["veryfront"]);
    assertEquals(
      asRecord(publish.env, "public release environment"),
      {
        GH_TOKEN: "${{ steps.release-app-token.outputs.token }}",
        VERSION: "${{ steps.version.outputs.version }}",
        IS_STABLE: "${{ needs.version-check.outputs.is_stable }}",
        MAINTENANCE_RELEASE:
          "${{ github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != '' }}",
        NPM_CORE_SUSPENDED: "${{ needs.prerelease.outputs.npm_core_suspended == 'true' }}",
      },
    );
    const { suffix } = splitEmbeddedPublisher(String(publish.run));
    for (
      const [suspended, maintenance, expected] of [
        ["false", "false", "npx veryfront@rc"],
        ["false", "true", "npx veryfront@0.1.2-rc.7"],
        [
          "true",
          "false",
          "npx https://github.com/veryfront/veryfront/releases/download/v0.1.2-rc.7/veryfront-0.1.2-rc.7.tgz",
        ],
        [
          "true",
          "true",
          "npx https://github.com/veryfront/veryfront/releases/download/v0.1.2-rc.7/veryfront-0.1.2-rc.7.tgz",
        ],
      ]
    ) {
      await withTempDir(async (stateDir) => {
        const output = await new Deno.Command("bash", {
          args: ["-c", 'publish_github_release() { printf "%s\\n" "$@"; }\n' + suffix],
          cwd: stateDir,
          env: {
            IS_STABLE: "false",
            VERSION: "0.1.2-rc.7",
            MAINTENANCE_RELEASE: maintenance,
            NPM_CORE_SUSPENDED: suspended,
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, 0, decoder.decode(output.stderr));
        const notes = decoder.decode(output.stdout);
        assertStringIncludes(notes, expected);
        if (suspended === "true") assertEquals(notes.includes("veryfront@"), false);
      });
    }
    assert(
      uploaderSteps.indexOf(download) < uploaderSteps.indexOf(token) &&
        uploaderSteps.indexOf(token) < uploaderSteps.indexOf(publish),
      "the inert artifact must be downloaded before the scoped token is minted",
    );
  });

  it("prepares the computed RC version before prerelease SBOM generation", async () => {
    const jobs = await readJobs();
    const prerelease = asRecord(jobs["github-prerelease"], "GitHub prerelease job");
    const prereleaseSteps = steps(prerelease, "prerelease job");
    const prepare = namedStep(prerelease, "Prepare RC checkout for SBOM");
    const generate = namedStep(prerelease, "Generate SBOM");

    assertEquals(
      asRecord(prepare.env, "RC SBOM preparation environment"),
      { VERSION: "${{ needs.prerelease.outputs.version }}" },
      "RC SBOM preparation must use the computed numbered version",
    );
    assertEquals(
      prepare.run,
      "deno run -A scripts/ci/prepare-rc-build.ts",
    );
    assert(
      prereleaseSteps.indexOf(prepare) < prereleaseSteps.indexOf(generate),
      "RC checkout preparation must precede SBOM generation",
    );
    assertEquals(
      String(generate.run).includes("prepare-rc-build.ts"),
      false,
      "SBOM generation must not hide version preparation inside the same step",
    );
  });

  it("stamps release SBOMs with the commit time so a rerun reproduces the published assets", async () => {
    const jobs = await readJobs();
    for (const jobName of ["github-prerelease", "release"]) {
      const run = String(namedStep(asRecord(jobs[jobName], `${jobName} job`), "Generate SBOM").run);
      const lines = run.trim().split("\n");
      assertEquals(lines[0], 'source_date_epoch="$(git log -1 --format=%ct)"', jobName);
      const generators = lines.slice(1);
      assertEquals(generators.length, 2, jobName);
      for (const line of generators) {
        assert(
          line.includes(' --source-date-epoch "$source_date_epoch" '),
          `${jobName}: every SBOM must carry the commit time: ${line}`,
        );
      }
    }
  });

  it("fails closed when checking whether a stable public release already exists", async () => {
    for (
      const [status, expectedCode] of [
        ["200", 1],
        ["404", 0],
        ["403", 1],
        ["500", 1],
      ] as const
    ) {
      const output = await runStablePublicReleasePreflight(status);
      assertEquals(
        output.code,
        expectedCode,
        `public release lookup status ${status} must produce exit ${expectedCode}: ${
          decoder.decode(output.stderr)
        }`,
      );
    }

    const jobs = await readJobs();
    const release = asRecord(jobs.release, "stable release job");
    const run = String(
      namedStep(release, "Ensure stable version is unpublished").run,
    );
    assertStringIncludes(
      run,
      "https://api.github.com/repos/veryfront/veryfront/releases/tags/${TAG}",
    );
    assertStringIncludes(run, "--output /dev/null");
    assertStringIncludes(run, "--write-out '%{http_code}'");
  });

  it("mirrors every registry validation builder and loads its image locally", async () => {
    const jobs = await readJobs();
    for (
      const name of [
        "quality-gate-registry",
        "npm-registry-validation-rc",
        "registry-validation-rc",
      ]
    ) {
      const job = asRecord(jobs[name], name);
      const jobSteps = steps(job, name);
      const builders = jobSteps.filter((step) =>
        String(step.uses).startsWith("docker/setup-buildx-action@")
      );
      assertEquals(builders.length, 1, `${name} must configure one builder`);
      const builder = builders[0]!;
      assertEquals(
        builder.uses,
        "docker/setup-buildx-action@37fe631027851001ddb9b187196cc803df7f5f0e",
      );
      assertEquals(asRecord(builder.with, `${name} builder inputs`), {
        "driver-opts":
          "image=mirror.gcr.io/moby/buildkit@sha256:cec9f139f45e93c5c69c60f8b07cfad9f43f4ef6b6a6cd917527fea5ff2e3dea",
        "buildkitd-config-inline": '[registry."docker.io"]\n  mirrors = ["mirror.gcr.io"]\n',
      });
      const build = namedStep(job, "Build registry validation image");
      const validate = namedStep(job, "Validate exact registry release");
      assertEquals(builder.if, build.if, `${name} setup must follow the build condition`);
      assert(jobSteps.indexOf(builder) < jobSteps.indexOf(build));
      assert(jobSteps.indexOf(build) < jobSteps.indexOf(validate));
      assertStringIncludes(
        String(build.run),
        'docker buildx build --load --platform linux/amd64 --tag "$REGISTRY_IMAGE" "$build_context"',
      );
    }
  });

  it("runs the exact-version registry smoke after the selected release", async () => {
    const jobs = await readJobs();
    const gate = asRecord(
      jobs["quality-gate-registry"],
      "registry quality gate job",
    );
    const gateSteps = steps(gate, "registry quality gate job");
    const buildStep = namedStep(gate, "Build registry validation image");
    const registryStep = namedStep(gate, "Validate exact registry release");

    assertEquals(
      gate.needs,
      [
        "merged-coverage-gate",
        "prerelease",
        "github-prerelease",
        "registry-validation-rc",
        "release",
        "publish-public-release",
        "version-check",
      ],
      "final dispatch must join RC validation and public release publication",
    );
    assertEquals(
      gateSteps[0]?.name,
      "Require fresh merged coverage gate",
      "the merged coverage gate must pass before registry or dispatch code runs",
    );
    assert(
      gateSteps.findIndex((step) => String(step.uses).startsWith("actions/checkout@")) > 0,
      "registry checkout must follow the selected release dependency gate",
    );
    assertEquals(
      gate.if,
      "${{ always() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && needs.version-check.result == 'success' && (needs.version-check.outputs.is_stable == 'false' || needs.version-check.outputs.stable_release_requested == 'true') }}",
      "registry gate must run only when prerelease or stable publication is requested",
    );
    assertEquals(
      asRecord(
        namedStep(gate, "Report selected release result").env,
        "selected release dependency environment",
      ),
      {
        IS_STABLE: "${{ needs.version-check.outputs.is_stable }}",
        PRERELEASE_RESULT: "${{ needs.prerelease.result }}",
        STABLE_RELEASE_RESULT: "${{ needs.release.result }}",
        PUBLIC_RELEASE_RESULT: "${{ needs.publish-public-release.result }}",
      },
    );
    assertEquals(buildStep["timeout-minutes"], 5);
    assertStringIncludes(
      String(buildStep.run),
      "FROM node:24-bookworm-slim@sha256:5cbc7caba8c2c0f0bca675d1b61b9f2857e1cf1853c6164ee9dd409501a936e7",
    );
    assertStringIncludes(String(buildStep.run), "COPY install-deno.sh /tmp/install-deno.sh");
    assertStringIncludes(
      String(buildStep.run),
      "GITHUB_PATH=/tmp/deno-path bash /tmp/install-deno.sh",
    );
    const denoInstaller = await Deno.readTextFile(
      new URL("../../../.github/actions/setup-deno/action.yml", import.meta.url),
    );
    assertStringIncludes(denoInstaller, 'version="2.9.7"');
    assertStringIncludes(
      denoInstaller,
      "c6527f24f4b16031d3ae4fa9f658d5f11534c8d84ce7dc8502420280919c3490",
    );
    assertStringIncludes(
      denoInstaller,
      "https://api.github.com/repos/denoland/deno/releases/assets/568461950",
    );
    assertStringIncludes(String(buildStep.run), 'build_context="$(mktemp -d)"');
    assertStringIncludes(String(buildStep.run), "RUN mkdir /registry && chown 1000:1000 /registry");
    assertStringIncludes(
      String(buildStep.run),
      'docker buildx build --load --platform linux/amd64 --tag "$REGISTRY_IMAGE" "$build_context"',
    );
    assertEquals(
      asRecord(buildStep.env, "registry image build environment"),
      {
        REGISTRY_IMAGE:
          "veryfront-registry-validation:${{ github.run_id }}-${{ github.run_attempt }}",
      },
    );
    assertEquals(
      String(buildStep.run).includes("GITHUB_WORKSPACE"),
      false,
      "the image build context must not contain repository content",
    );
    assert(
      gateSteps.indexOf(buildStep) < gateSteps.indexOf(registryStep),
      "registry image must be built before validation",
    );
    assertEquals(
      gateSteps.some((step) => String(step.uses) === "./.github/actions/setup-deno"),
      false,
    );
    assertEquals(
      gateSteps.some((step) => String(step.uses).startsWith("actions/setup-node@")),
      false,
    );
    assertEquals(
      asRecord(registryStep.env, "registry quality gate environment"),
      {
        REGISTRY_IMAGE:
          "veryfront-registry-validation:${{ github.run_id }}-${{ github.run_attempt }}",
        RC_VERSION: "${{ needs.prerelease.outputs.version }}",
        STABLE_VERSION: "${{ needs.release.outputs.version }}",
        GITHUB_SHA: "${{ github.sha }}",
        IS_STABLE: "${{ needs.version-check.outputs.is_stable }}",
        NPM_CORE_PUBLISH_SUSPENDED: "${{ vars.NPM_CORE_PUBLISH_SUSPENDED }}",
        NPM_PACK_DIR: "",
      },
    );
    for (
      const required of [
        "docker run --rm --init",
        "--platform linux/amd64",
        "--user 1000:1000",
        "--read-only",
        "--cap-drop ALL",
        "--security-opt no-new-privileges=true",
        "--network=bridge",
        "--volume /registry",
        "--tmpfs /tmp:rw,nosuid,nodev,size=64m",
        "type=bind,source=${GITHUB_WORKSPACE},target=/source,readonly",
        "tar -C /source --exclude=.git --exclude=node_modules --no-same-owner",
        "bash scripts/ci/registry-release-smoke.sh",
      ]
    ) {
      assertStringIncludes(String(registryStep.run), required);
    }
    assertEquals(String(registryStep.run).includes("--pid"), false);
    assertEquals(String(registryStep.run).includes("--network=host"), false);
    assertEquals(String(registryStep.run).includes("--network=container"), false);
  });

  it("gives the registry gate room for the poll and the smoke that follows", async () => {
    // The job runs three things in series, and the poll is only the middle
    // one. Sizing its budget against the whole job left the runner able to be
    // killed while the smoke was still installing -- an unclassified failure
    // in place of the classified one the poll exists to produce.
    const jobs = await readJobs();
    const gate = asRecord(jobs["quality-gate-registry"], "registry quality gate job");
    const setupStep = namedStep(gate, "Build registry validation image");
    const setupMs = Number(setupStep["timeout-minutes"]) * 60_000;
    assert(Number.isFinite(setupMs) && setupMs > 0, "image build must retain the setup budget");

    const { maxAttempts, retryDelayMs } = readPropagationBudget({});
    // The last lookup may begin at the deadline and still spend its request
    // timeout, so the poll ends within budget plus one request.
    const pollMs = (maxAttempts - 1) * retryDelayMs + REQUEST_TIMEOUT_MS;
    const jobMs = Number(gate["timeout-minutes"]) * 60_000;

    assert(
      setupMs + pollMs + SMOKE_ALLOWANCE_MS <= jobMs,
      `setup ${setupMs}ms + poll ${pollMs}ms + smoke ${SMOKE_ALLOWANCE_MS}ms exceeds the ` +
        `${jobMs}ms job`,
    );
  });

  it("may skip when no stable release is requested", async () => {
    const jobs = await readJobs();
    const gate = asRecord(
      jobs["quality-gate-registry"],
      "registry quality gate job",
    );
    const condition = String(gate.if);

    assert(
      condition.includes(
        "needs.version-check.outputs.is_stable == 'false' || needs.version-check.outputs.stable_release_requested == 'true'",
      ),
      condition,
    );
    assertEquals(
      condition.includes("needs.release.result == 'success'"),
      false,
    );
    assertEquals(
      condition.includes("needs.prerelease.result == 'success'"),
      false,
    );
  });

  it("reports every non-success selected release result without skipping registry validation", async () => {
    for (const selectedResult of ["failure", "skipped", "cancelled"]) {
      for (const isStable of [false, true]) {
        const selectedName = isStable ? "STABLE_RELEASE_RESULT" : "PRERELEASE_RESULT";
        const output = await runReleaseDependencyGate({
          IS_STABLE: String(isStable),
          PRERELEASE_RESULT: isStable ? "skipped" : selectedResult,
          STABLE_RELEASE_RESULT: isStable ? selectedResult : "skipped",
        });
        const stderr = new TextDecoder().decode(output.stderr);

        assertEquals(
          output.code,
          0,
          `${selectedName}=${selectedResult} must allow registry validation to continue`,
        );
        assert(
          stderr.includes(`${selectedName} finished with ${selectedResult}`),
          stderr,
        );
      }
    }
  });

  it("isolates registry and installed-package code from the credential-bearing host", async () => {
    const jobs = await readJobs();
    const registry = asRecord(jobs["quality-gate-registry"], "registry quality gate job");
    const registrySteps = steps(registry, "registry quality gate job");
    const registryStep = namedStep(registry, "Validate exact registry release");

    // The registry job runs the public package it validates. Only fixed
    // workflow code and pinned third-party actions may run on its host;
    // repository scripts run inside the hardened container command only.
    assertEquals(
      registrySteps.map((step) => String(step.name ?? step.uses).split(" #")[0]),
      [
        "Require fresh merged coverage gate",
        "Report selected release result",
        "Require RC release dependencies",
        "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        "docker/setup-buildx-action@37fe631027851001ddb9b187196cc803df7f5f0e",
        "Build registry validation image",
        "Validate exact registry release",
        "Resolve published version",
        "Check current RC tag",
        "Build dispatch payload",
        "Create release GitHub App token",
        "Trigger server deploy",
        "Trigger job-runner deploy",
        "Trigger sandbox deploy",
      ],
      "registry gate must not add host execution around the container",
    );
    for (const step of registrySteps) {
      assertEquals(
        String(step.uses).startsWith("./"),
        false,
        "registry gate must not use local actions",
      );
    }
    assertEquals(
      registrySteps.filter((step) => String(step.run).includes("scripts/")),
      [registryStep],
      "repository scripts may appear only inside the fixed container command",
    );
    assertEquals(
      registrySteps.some((step) =>
        String(step.uses).startsWith("actions/create-github-app-token@")
      ),
      true,
      "registry gate creates the downstream token only after isolated validation",
    );
    assertEquals(registry.environment, REGISTRY_ENVIRONMENT);

    // The downstream App token is created only after the container terminates.
    // Every subsequent step is fixed workflow code or a pinned remote action.
    for (const [name, value] of Object.entries(jobs)) {
      const job = asRecord(value, name);
      if (job.uses !== undefined) {
        assert(
          /^veryfront\/veryfront-code\/\.github\/workflows\/cancel-failed-merge-group\.yml@[0-9a-f]{40}$/
            .test(String(job.uses)),
          `${name} must run the cancellation workflow pinned to a trusted commit`,
        );
        assertEquals(
          job.if,
          "${{ failure() && (github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)) }}",
        );
        assertEquals(job.permissions, { actions: "write" });
        assertEquals(job.steps, undefined);
        continue;
      }
      const jobSteps = steps(job, name);
      if (
        name !== "dispatch-framework-pins" &&
        !jobSteps.some((step) => String(step.uses).startsWith("peter-evans/repository-dispatch@"))
      ) {
        continue;
      }
      if (name === "dispatch-framework-pins") {
        // Runs no repository code at all: no checkout, no scripts, no local actions.
        assertEquals(
          jobSteps.map((step) => String(step.name ?? step.uses)),
          ["Build dispatch payload", "Create release GitHub App token", "Trigger framework pin"],
          `${name} must hold only its fixed dispatch steps`,
        );
        for (const step of jobSteps) {
          const uses = String(step.uses ?? "");
          assertEquals(uses.startsWith("./"), false, `${name} must not use local actions`);
          assertEquals(uses.startsWith("actions/checkout@"), false, `${name} must not check out`);
          if (uses !== "") {
            assert(/@[0-9a-f]{40}$/.test(uses), `${name} must pin ${uses} to a commit`);
          }
          assertEquals(String(step.run ?? "").includes("scripts/"), false);
        }
        continue;
      }
      assertEquals(name, "quality-gate-registry");
      assert(
        jobSteps.indexOf(registryStep) <
          jobSteps.findIndex((step) => step.name === "Create release GitHub App token"),
        `${name} must create credentials only after the registry container has finished`,
      );
      const tokenIndex = jobSteps.findIndex((step) =>
        step.name === "Create release GitHub App token"
      );
      assert(tokenIndex >= 0, `${name} must create its release token after validation`);
      assertEquals(
        jobSteps.slice(jobSteps.indexOf(registryStep) + 1, tokenIndex + 1).map((step) =>
          String(step.name ?? step.uses).split(" #")[0]
        ),
        [
          "Resolve published version",
          "Check current RC tag",
          "Build dispatch payload",
          "Create release GitHub App token",
        ],
        `${name} must not add arbitrary host execution before token creation`,
      );
      for (const step of jobSteps.slice(jobSteps.indexOf(registryStep) + 1)) {
        assertEquals(
          String(step.uses).startsWith("./"),
          false,
          `${name} must not use local actions`,
        );
        assertEquals(
          String(step.uses).startsWith("actions/checkout@"),
          false,
          `${name} must not check out repository code`,
        );
        assertEquals(
          String(step.run).includes("scripts/"),
          false,
          `${name} must not execute repository scripts`,
        );
      }
    }
  });

  it("runs registry validation through the hardened container and always cleans it up", async () => {
    const jobs = await readJobs();
    const gate = asRecord(jobs["quality-gate-registry"], "registry quality gate job");
    const registryStep = namedStep(gate, "Validate exact registry release");

    await withTempDir(async (tempDir) => {
      const binDir = `${tempDir}/bin`;
      const dockerLog = `${tempDir}/docker.log`;
      await Deno.mkdir(binDir);
      await Deno.writeTextFile(
        `${binDir}/docker`,
        `#!/usr/bin/env bash
set -euo pipefail
printf 'CALL' >> "$DOCKER_LOG"
for arg in "$@"; do
  encoded="$(printf '%s' "$arg" | base64 | tr -d '\n')"
  printf '\t%s' "$encoded" >> "$DOCKER_LOG"
done
printf '\n' >> "$DOCKER_LOG"
if [ "\${1:-}" = run ]; then
  exit "$DOCKER_RUN_STATUS"
fi
`,
      );
      await Deno.chmod(`${binDir}/docker`, 0o755);

      for (const runStatus of [0, 23]) {
        await Deno.writeTextFile(dockerLog, "");
        const output = await new Deno.Command("bash", {
          args: ["-c", String(registryStep.run)],
          env: {
            PATH: `${binDir}:${Deno.env.get("PATH")}`,
            DOCKER_LOG: dockerLog,
            DOCKER_RUN_STATUS: String(runStatus),
            REGISTRY_IMAGE: "veryfront-registry-validation:123-4",
            RC_VERSION: "1.2.3-rc.4",
            STABLE_VERSION: "",
            GITHUB_SHA: "0123456789abcdef",
            IS_STABLE: "false",
            GITHUB_WORKSPACE: "/synthetic/workspace",
            GITHUB_RUN_ID: "123",
            GITHUB_RUN_ATTEMPT: "4",
            GITHUB_ACTIONS: "true",
            RUNNER_OS: "Linux",
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, runStatus);

        const calls = (await Deno.readTextFile(dockerLog)).trim().split("\n").map((record) =>
          record.split("\t").slice(1).map((arg) => atob(arg))
        );
        assertEquals(calls.length, 2);
        assertEquals(calls[0], [
          "run",
          "--rm",
          "--init",
          "--platform",
          "linux/amd64",
          "--name",
          "veryfront-registry-validation-123-4",
          "--user",
          "1000:1000",
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges=true",
          "--network=bridge",
          "--volume",
          "/registry",
          "--tmpfs",
          "/tmp:rw,nosuid,nodev,size=64m",
          "--mount",
          "type=bind,source=/synthetic/workspace,target=/source,readonly",
          "--env",
          "RC_VERSION",
          "--env",
          "STABLE_VERSION",
          "--env",
          "GITHUB_SHA",
          "--env",
          "IS_STABLE",
          "--env",
          "NPM_CORE_PUBLISH_SUSPENDED",
          "--env",
          "NPM_PACK_DIR",
          "--env",
          "RELEASE_ASSET_URL",
          "--env",
          "HOME=/registry/home",
          "--env",
          "DENO_DIR=/registry/deno-cache",
          "--env",
          "TMPDIR=/registry/tmp",
          "--env",
          "npm_config_cache=/registry/npm-cache",
          "--env",
          "GITHUB_ACTIONS",
          "--env",
          "RUNNER_OS",
          "--env",
          "CI=true",
          "veryfront-registry-validation:123-4",
          "bash",
          "-euo",
          "pipefail",
          "-c",
          "mkdir -p /registry/home /registry/deno-cache /registry/tmp /registry/npm-cache /registry/workspace\ntar -C /source --exclude=.git --exclude=node_modules --no-same-owner -cf - . | tar -C /registry/workspace --no-same-owner -xf -\ncd /registry/workspace\nbash scripts/ci/registry-release-smoke.sh",
        ]);
        assertEquals(calls[1], ["rm", "-f", "veryfront-registry-validation-123-4"]);
      }
    });
  });
  it("executes only fixed workflow logic on the downstream App-key runner", async () => {
    const jobs = await readJobs();
    const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
    const allowedActions = [
      "actions/create-github-app-token@",
      "peter-evans/repository-dispatch@",
    ];
    const jobSteps = steps(dispatch, "dispatch release job");
    const validation = namedStep(dispatch, "Validate exact registry release");
    for (const step of jobSteps.slice(jobSteps.indexOf(validation) + 1)) {
      const action = String(step.uses ?? "");
      assert(
        action === "" || allowedActions.some((prefix) => action.startsWith(prefix)),
        `dispatch must not run unapproved action ${action}`,
      );
      const run = String(step.run ?? "");
      assertEquals(
        /^(?:\s*)(?:bash|sh|source|eval|exec|python3?|deno|node|npm|npx|bun)(?:\s|$)/m.test(run),
        false,
        "dispatch must not invoke repository code or a package command",
      );
      assertEquals(/(?:scripts\/|\.\/|GITHUB_WORKSPACE)/.test(run), false);
    }
  });

  it("serializes RC tag writes and dispatch independently without replacing pending jobs", async () => {
    const jobs = await readJobs();
    for (
      const [name, group] of [
        ["npm-rc-publication", "veryfront-rc-publication"],
        ["quality-gate-registry", "veryfront-rc-dispatch"],
      ] as const
    ) {
      const job = asRecord(jobs[name], name);
      assertEquals(job.concurrency, { group, queue: "max" });
    }
    const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
    const guard = namedStep(dispatch, "Check current RC tag");
    // The newest RC release, never npm's rc tag, identifies superseded RCs.
    assertStringIncludes(
      String(guard.run),
      "gh api 'repos/veryfront/veryfront/releases?per_page=100'",
    );
    // No npm lookup of any kind.
    assertEquals(String(guard.run).includes("npmjs"), false);
    assertEquals(asRecord(guard.env, "current RC environment").GH_TOKEN, "${{ github.token }}");
    const dispatchSteps = steps(dispatch, "dispatch release job");
    const token = namedStep(dispatch, "Create release GitHub App token");
    assertEquals(
      token.if,
      "${{ success() && needs.publish-public-release.result == 'success' && ((needs.version-check.outputs.is_stable == 'true' && needs.release.result == 'success') || (needs.version-check.outputs.is_stable == 'false' && needs.prerelease.result == 'success' && needs.github-prerelease.result == 'success' && needs.registry-validation-rc.result == 'success')) && steps.current.outputs.dispatch == 'true' && !(github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != '') }}",
    );
    assert(dispatchSteps.indexOf(guard) < dispatchSteps.indexOf(token));
    for (
      const step of dispatchSteps.filter((step) =>
        String(step.uses).startsWith("peter-evans/repository-dispatch@")
      )
    ) {
      assertEquals(
        step.if,
        "${{ success() && needs.publish-public-release.result == 'success' && ((needs.version-check.outputs.is_stable == 'true' && needs.release.result == 'success') || (needs.version-check.outputs.is_stable == 'false' && needs.prerelease.result == 'success' && needs.github-prerelease.result == 'success' && needs.registry-validation-rc.result == 'success')) && steps.current.outputs.dispatch == 'true' && !(github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != '') }}",
      );
      assert(dispatchSteps.indexOf(guard) < dispatchSteps.indexOf(step));
    }
  });

  for (
    const [current, candidate, stable, expectedCode, expectedOutput] of [
      ["0.1.2-rc.201", "0.1.2-rc.200", "false", 0, "dispatch=false"],
      ["0.1.2-rc.201", "0.1.2-rc.201", "false", 0, "dispatch=true"],
      ["0.1.2-rc.200", "0.1.2-rc.201", "false", 5, ""],
      ["", "0.1.2", "true", 0, "dispatch=true"],
    ] as const
  ) {
    it(`guards ${candidate} dispatch against ${current || "no release"}`, async () => {
      const jobs = await readJobs();
      const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
      const guard = namedStep(dispatch, "Check current RC tag");
      const { output, githubOutput } = await runCurrentRcGuard(
        guard,
        RELEASES_STUB,
        {
          IS_STABLE: stable,
          VERSION: candidate,
          RELEASES: current ? releasesWith(current, "0.1.1", "0.1.2-rc.3") : "[]",
        },
      );
      assertEquals(output.code, expectedCode, decoder.decode(output.stderr));
      if (expectedOutput) assertStringIncludes(githubOutput, expectedOutput);
    });
  }

  it("keeps the inline dispatch comparator identical to the publisher", async () => {
    const jobs = await readJobs();
    const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
    const guard = String(namedStep(dispatch, "Check current RC tag").run);
    const publisher = await Deno.readTextFile(
      new URL("../../../scripts/ci/publish-npm-packages.sh", import.meta.url),
    );
    const expression = /jq -ner --arg candidate[^\n]*'\n([\s\S]*?)\n\s*'/;
    const normalize = (value: string | undefined) =>
      value?.split("\n").map((line) => line.trim()).join("\n");
    const inline = guard.match(expression)?.[1];
    const shared = publisher.match(expression)?.[1];
    assert(inline && shared, "both guards must include the reviewed jq comparator");
    assertEquals(normalize(inline), normalize(shared));
    assertStringIncludes(guard, "--arg mode dispatch");
  });

  for (
    const [current, candidate, expectedCode, expectedOutput] of [
      ["0.1.2-beta.201", "0.1.2-beta.200", 0, "dispatch=false"],
      ["0.1.2-rc.preview.201", "0.1.2-rc.preview.200", 0, "dispatch=false"],
      ["0.1.2-alpha.10.200", "0.1.2-alpha.9.999", 0, "dispatch=false"],
      ["0.1.2-rc.1", "0.1.2-beta.200", 0, "dispatch=false"],
      ["0.1.2-rc.preview.200", "0.1.2-rc.999", 0, "dispatch=false"],
      ["0.1.2-rc.1.preview.1", "0.1.2-rc.1.200", 0, "dispatch=false"],
      ["0.1.10-rc.1", "0.1.9-rc.999", 0, "dispatch=false"],
      ["0.1.2-rc.9007199254740993", "0.1.2-rc.9007199254740992", 0, "dispatch=false"],
      ["0.1.2-rc.1.preview.1", "0.1.2-rc.1.preview.1", 0, "dispatch=true"],
      // Only RC releases count; with none the guard fails closed.
      ["0.1.2", "0.1.2-rc.200", 5, ""],
      ["0.1.2-rc..200", "0.1.2-rc.200", 5, ""],
      ["0.1.2-rc.0201", "0.1.2-rc.200", 5, ""],
      ["0.1.2-rc.200", "0.1.2-rc.0200", 5, ""],
    ] as const
  ) {
    it(`preserves dispatch precedence for ${candidate} against ${current}`, async () => {
      const jobs = await readJobs();
      const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
      const guard = namedStep(dispatch, "Check current RC tag");
      const { output, githubOutput } = await runCurrentRcGuard(
        guard,
        RELEASES_STUB,
        {
          IS_STABLE: "false",
          VERSION: candidate,
          RELEASES: releasesWith(current),
        },
      );
      assertEquals(output.code, expectedCode, decoder.decode(output.stderr));
      if (expectedOutput) assertStringIncludes(githubOutput, expectedOutput);
      else assertEquals(githubOutput, "");
    });
  }

  for (
    const [label, releases] of [
      ["no releases", "[]"],
      [
        "only drafts",
        JSON.stringify([{ draft: true, prerelease: true, tag_name: "v0.1.2-rc.200" }]),
      ],
      ["only stable releases", releasesWith("0.1.2")],
      ["not JSON", "not-json"],
      ["an invalid RC tag", releasesWith("0.1.2-rc.200", "0.1.2-rc.0201")],
    ] as const
  ) {
    it(`fails closed on releases with ${label}`, async () => {
      const jobs = await readJobs();
      const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
      const guard = namedStep(dispatch, "Check current RC tag");
      const { output, githubOutput } = await runCurrentRcGuard(guard, RELEASES_STUB, {
        IS_STABLE: "false",
        VERSION: "0.1.2-rc.200",
        RELEASES: releases,
      });
      assert(output.code !== 0);
      assertEquals(githubOutput, "");
    });
  }

  it("compares the candidate with the newest published RC release, ignoring drafts", async () => {
    const jobs = await readJobs();
    const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
    const guard = namedStep(dispatch, "Check current RC tag");
    const releases = JSON.stringify([
      { draft: false, prerelease: true, tag_name: "v0.1.2-rc.9" },
      { draft: true, prerelease: true, tag_name: "v0.1.2-rc.11" },
      { draft: false, prerelease: true, tag_name: "v0.1.2-rc.10" },
      { draft: false, prerelease: false, tag_name: "v0.1.1" },
    ]);
    for (
      const [candidate, expected] of [["0.1.2-rc.10", "dispatch=true"], [
        "0.1.2-rc.9",
        "dispatch=false",
      ]]
    ) {
      const { output, githubOutput } = await runCurrentRcGuard(
        guard,
        'gh() { printf "%s\\n" "$*" >&2; printf "%s\\n" "$RELEASES"; }\n',
        { IS_STABLE: "false", VERSION: candidate, RELEASES: releases },
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        decoder.decode(output.stderr),
        "api repos/veryfront/veryfront/releases?per_page=100\n",
      );
      assertStringIncludes(githubOutput, expected);
    }
  });

  it("orders releases with the dispatch comparator", async () => {
    const jobs = await readJobs();
    const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
    const guard = String(namedStep(dispatch, "Check current RC tag").run);
    const definitions = [...guard.matchAll(/def rc_key:\n([\s\S]*?\];)/g)].map((match) =>
      match[1].split("\n").map((line) => line.trim()).join("\n")
    );
    assertEquals(definitions.length, 2);
    assertEquals(definitions[0], definitions[1]);
  });

  it("fails closed when the releases cannot be read and skips the lookup for stable dispatch", async () => {
    const jobs = await readJobs();
    const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
    const guard = namedStep(dispatch, "Check current RC tag");
    for (const stable of ["false", "true"]) {
      const { output, githubOutput } = await runCurrentRcGuard(
        guard,
        "gh() { echo lookup >&2; return 22; }\n",
        {
          IS_STABLE: stable,
          VERSION: stable === "true" ? "0.1.2" : "0.1.2-rc.200",
        },
      );
      assertEquals(output.code, stable === "true" ? 0 : 22);
      assertEquals(githubOutput, stable === "true" ? "dispatch=true\n" : "");
      assertEquals(decoder.decode(output.stderr), stable === "true" ? "" : "lookup\n");
    }
  });

  it("dispatches exactly three downstream releases only after the registry gate", async () => {
    const jobs = await readJobs();
    const dispatch = asRecord(jobs["quality-gate-registry"], "dispatch release job");
    const dispatchSteps = steps(dispatch, "dispatch release job");
    const dispatchActions = dispatchSteps.filter((step) =>
      String(step.uses).startsWith("peter-evans/repository-dispatch@")
    );
    const versionStep = namedStep(dispatch, "Resolve published version");
    const payloadStep = namedStep(dispatch, "Build dispatch payload");
    const tokenStep = namedStep(dispatch, "Create release GitHub App token");

    assertEquals(dispatch.needs, [
      "merged-coverage-gate",
      "prerelease",
      "github-prerelease",
      "registry-validation-rc",
      "release",
      "publish-public-release",
      "version-check",
    ]);
    assertEquals(
      dispatch.if,
      "${{ always() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && needs.version-check.result == 'success' && (needs.version-check.outputs.is_stable == 'false' || needs.version-check.outputs.stable_release_requested == 'true') }}",
      "registry diagnostics must retain admission after selected publication failure",
    );
    assertEquals(
      tokenStep["timeout-minutes"],
      5,
      "release token creation must time out if it hangs",
    );
    assertEquals(
      dispatch.environment,
      REGISTRY_ENVIRONMENT,
      "release dispatch must remain inside the production approval boundary",
    );
    assertEquals(versionStep.id, "version");
    assertEquals(payloadStep.id, "payload");
    assertEquals(
      asRecord(versionStep.env, "dispatch version environment"),
      {
        IS_STABLE: "${{ needs.version-check.outputs.is_stable }}",
        RC_VERSION: "${{ needs.prerelease.outputs.version }}",
        STABLE_VERSION: "${{ needs.release.outputs.version }}",
      },
    );
    assert(
      dispatchSteps.indexOf(versionStep) < dispatchSteps.indexOf(tokenStep),
      "published version must be resolved before the release token is created",
    );
    assertEquals(
      asRecord(payloadStep.env, "dispatch payload environment"),
      {
        VERSION: "${{ steps.version.outputs.version }}",
      },
    );
    // Whether or not npm core publication is suspended, receivers take the
    // core from the GitHub release, never from npm.
    const expected = '{"version":"0.1.2-rc.200","npm_core_available":false}';
    for (const suspended of ["false", "true"]) {
      await withTempDir(async (stateDir) => {
        const outputFile = `${stateDir}/github-output`;
        const output = await new Deno.Command("bash", {
          args: ["-c", String(payloadStep.run)],
          env: {
            VERSION: "0.1.2-rc.200",
            NPM_CORE_PUBLISH_SUSPENDED: suspended,
            GITHUB_OUTPUT: outputFile,
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, 0, decoder.decode(output.stderr));
        assertEquals(await Deno.readTextFile(outputFile), `payload=${expected}\n`);
      });
    }
    assertStringIncludes(
      String(payloadStep.run),
      'jq -cn --arg version "$VERSION"',
      "dispatch payload must pass the version to jq as an argument",
    );
    assertStringIncludes(
      String(payloadStep.run),
      "'{version: $version, npm_core_available: false}'",
      "dispatch payload must be constructed as JSON by jq",
    );
    assert(
      dispatchSteps.indexOf(versionStep) < dispatchSteps.indexOf(payloadStep) &&
        dispatchSteps.indexOf(payloadStep) < dispatchSteps.indexOf(tokenStep),
      "dispatch payload must be built after version resolution and before token creation",
    );
    assertEquals(dispatchActions.length, 3);
    assertEquals(
      tokenRepositories(dispatch),
      [
        "veryfront-server",
        "veryfront-job-runner",
        "veryfront-sandbox",
      ],
      "dispatch release token must only access downstream release repositories",
    );
    assertEquals(
      dispatchActions.map((step) => asRecord(step.with, "repository dispatch inputs").repository),
      [
        "veryfront/veryfront-server",
        "veryfront/veryfront-job-runner",
        "veryfront/veryfront-sandbox",
      ],
    );
    for (const action of dispatchActions) {
      assertEquals(
        asRecord(action.with, "repository dispatch inputs")["client-payload"],
        "${{ steps.payload.outputs.payload }}",
      );
    }

    for (
      const [isStable, expected] of [
        ["false", "version=0.1.2-rc.3"],
        ["true", "version=0.1.2"],
      ] as const
    ) {
      const outputFile = await Deno.makeTempFile({
        prefix: "vf-release-version-",
      });
      try {
        const output = await runDispatchVersionResolution({
          GITHUB_OUTPUT: outputFile,
          IS_STABLE: isStable,
        });
        assertEquals(output.code, 0);
        assertStringIncludes(await Deno.readTextFile(outputFile), expected);
      } finally {
        await Deno.remove(outputFile);
      }
    }

    const missingSelectedVersions = [
      {
        IS_STABLE: "false",
        RC_VERSION: "",
        STABLE_VERSION: "0.1.2",
      },
      {
        IS_STABLE: "true",
        RC_VERSION: "0.1.2-rc.3",
        STABLE_VERSION: "",
      },
    ];
    for (const missingSelectedVersion of missingSelectedVersions) {
      const missingVersion = await runDispatchVersionResolution(
        missingSelectedVersion,
      );
      assertEquals(missingVersion.code, 1);
      const missingVersionOutput = new TextDecoder().decode(
        new Uint8Array([
          ...missingVersion.stdout,
          ...missingVersion.stderr,
        ]),
      );
      assertStringIncludes(
        missingVersionOutput,
        "Selected published version is empty",
      );
    }
  });

  it("keeps stable production approval and publishing in the release job", async () => {
    const jobs = await readJobs();
    const release = asRecord(jobs.release, "stable release job");

    assertEquals(release.environment, "production");
    assert(
      steps(release, "stable release job").some((step) =>
        String(step.run).includes("release-publish")
      ),
      "stable release job must still publish npm packages",
    );
  });

  it("updates Homebrew only after the stable public release upload succeeds", async () => {
    const jobs = await readJobs();
    const homebrew = asRecord(jobs["update-homebrew"], "Homebrew job");

    assertEquals(homebrew.needs, [
      "release",
      "publish-public-release",
      "version-check",
    ]);
    assertEquals(
      String(homebrew.if).includes("always()"),
      false,
      "Homebrew must retain the default success requirement for every dependency",
    );
  });
});

describe("folded registry dispatch", () => {
  it("dispatches after isolated validation without another runner", async () => {
    const jobs = await readJobs();
    assertEquals(jobs["dispatch-release"], undefined);
    const gate = asRecord(jobs["quality-gate-registry"], "registry");
    const jobSteps = steps(gate, "registry");
    const validate = namedStep(gate, "Validate exact registry release");
    const token = namedStep(gate, "Create release GitHub App token");
    assert(jobSteps.indexOf(validate) < jobSteps.indexOf(token));
    assertEquals(gate.environment, REGISTRY_ENVIRONMENT);
    const dispatchSteps = jobSteps.slice(jobSteps.indexOf(validate) + 1);
    for (const step of dispatchSteps) {
      assertEquals(
        step.if,
        "${{ success() && needs.publish-public-release.result == 'success' && ((needs.version-check.outputs.is_stable == 'true' && needs.release.result == 'success') || (needs.version-check.outputs.is_stable == 'false' && needs.prerelease.result == 'success' && needs.github-prerelease.result == 'success' && needs.registry-validation-rc.result == 'success'))" +
          (step.uses
            ? " && steps.current.outputs.dispatch == 'true' && !(github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != '')"
            : "") +
          " }}",
      );
      assertEquals(step["timeout-minutes"], 5);
      assertEquals(String(step.run).includes("scripts/"), false);
      assertEquals(String(step.uses).startsWith("./"), false);
    }
    assertEquals(dispatchSteps.length, 7);
  });
});

describe("parallel RC registry validation with folded stable dispatch", () => {
  it("validates RCs from published release assets without release credentials", async () => {
    const jobs = await readJobs();
    const registry = asRecord(jobs["registry-validation-rc"], "RC asset validator");
    assertEquals(registry.name, "release asset validation (RC)");
    assertEquals(registry.needs, [
      "prerelease",
      "publish-public-release",
      "version-check",
      "tested-run",
    ]);
    assertEquals(registry.environment, undefined);
    assertEquals(registry.concurrency, undefined);
    assertEquals(registry.permissions, { contents: "read" });
    assertEquals(
      registry.if,
      "${{ !cancelled() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && needs.version-check.result == 'success' && needs.version-check.outputs.is_stable == 'false' && needs.prerelease.result == 'success' && needs.publish-public-release.result == 'success' }}",
    );
    assertEquals(JSON.stringify(registry).includes("VERYFRONT_RELEASE_APP_"), false);
    assertEquals(JSON.stringify(registry).includes("npm-rc-publication"), false);
    const validate = namedStep(registry, "Validate exact registry release");
    assertEquals(
      asRecord(validate.env, "asset validation env").RELEASE_ASSET_URL,
      "https://github.com/veryfront/veryfront/releases/download/v${{ needs.prerelease.outputs.version }}",
    );
    assertStringIncludes(String(validate.run), "--read-only");
    assertStringIncludes(String(validate.run), "--cap-drop ALL");
    assertStringIncludes(String(validate.run), "bash scripts/ci/registry-release-smoke.sh");
    for (const job of [registry, asRecord(jobs["npm-registry-validation-rc"], "npm validator")]) {
      assertEquals(
        steps(job, "RC registry").filter((step) =>
          String(step.uses).startsWith("actions/create-github-app-token@")
        ).length,
        0,
      );
    }
  });

  it("validates npm RCs without gating release dispatch", async () => {
    const jobs = await readJobs();
    const npmValidator = asRecord(jobs["npm-registry-validation-rc"], "npm RC validator");
    assertEquals(npmValidator.needs, [
      "prerelease",
      "npm-rc-publication",
      "version-check",
      "tested-run",
    ]);
    assertEquals(npmValidator.permissions, { actions: "read", contents: "read" });
    for (const [name, job] of Object.entries(jobs)) {
      const needs = asRecord(job, name).needs;
      if (!Array.isArray(needs)) continue;
      assertEquals(
        needs.includes("npm-registry-validation-rc"),
        false,
        `${name} must not wait for npm validation`,
      );
    }
  });

  it("joins registry and public assets before RC dispatch while keeping stable validation inline", async () => {
    const jobs = await readJobs();
    const join = asRecord(jobs["quality-gate-registry"], "registry and publication join");
    assertEquals(join.needs, [
      "merged-coverage-gate",
      "prerelease",
      "github-prerelease",
      "registry-validation-rc",
      "release",
      "publish-public-release",
      "version-check",
    ]);
    assertEquals(join.name, "quality gate (registry)");
    assertEquals(
      namedStep(join, "Validate exact registry release").if,
      "${{ needs.version-check.outputs.is_stable == 'true' }}",
    );
    for (
      const name of [
        "Resolve published version",
        "Check current RC tag",
        "Build dispatch payload",
        "Create release GitHub App token",
        "Trigger server deploy",
        "Trigger job-runner deploy",
        "Trigger sandbox deploy",
      ]
    ) {
      const step = namedStep(join, name);
      assertStringIncludes(String(step.if), "success()");
      assertStringIncludes(String(step.if), "needs.publish-public-release.result == 'success'");
      assertStringIncludes(String(step.if), "needs.registry-validation-rc.result == 'success'");
      assertStringIncludes(String(step.if), "needs.github-prerelease.result == 'success'");
      assertStringIncludes(String(step.if), "needs.prerelease.result == 'success'");
      assertStringIncludes(
        String(step.if),
        "needs.version-check.outputs.is_stable == 'true' && needs.release.result == 'success'",
      );
    }
  });
});

describe("RC dispatch join failure handling", () => {
  it("fails the canonical gate for every unsuccessful RC dependency", async () => {
    const jobs = await readJobs();
    const join = asRecord(jobs["quality-gate-registry"], "join");
    const step = namedStep(join, "Require RC release dependencies");
    assertEquals(step.if, "${{ needs.version-check.outputs.is_stable == 'false' }}");
    const bindings = {
      PRERELEASE_RESULT: "${{ needs.prerelease.result }}",
      ASSETS_RESULT: "${{ needs.github-prerelease.result }}",
      PUBLIC_RELEASE_RESULT: "${{ needs.publish-public-release.result }}",
      REGISTRY_RESULT: "${{ needs.registry-validation-rc.result }}",
    };
    assertEquals(step.env, bindings);
    const success = Object.fromEntries(Object.keys(bindings).map((name) => [name, "success"]));
    for (const name of Object.keys(bindings)) {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        const output = await new Deno.Command("bash", {
          args: ["-c", String(step.run)],
          env: { ...success, [name]: result },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, 1, `${name}=${result} must fail the join`);
      }
    }
    const output = await new Deno.Command("bash", {
      args: ["-c", String(step.run)],
      env: success,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(output.code, 0);
    for (const name of ["registry-validation-rc", "npm-registry-validation-rc"]) {
      const validator = asRecord(jobs[name], "RC validator");
      assertEquals(
        namedStep(validator, "Validate exact registry release").run,
        namedStep(join, "Validate exact registry release").run,
      );
    }
    assertEquals(
      Object.values(jobs).filter((job) => asRecord(job, "job").name === "quality gate (registry)")
        .length,
      1,
    );
  });
});

describe("bounded RC publication and deferred metadata verification", () => {
  it("keeps tag verification after immutable validation in the read-only registry job", async () => {
    const script = await Deno.readTextFile(
      new URL("../../../scripts/ci/registry-release-smoke.sh", import.meta.url),
    );
    assertStringIncludes(script, 'rc_tag_arg="--require-rc-tag"');
    assertStringIncludes(script, "${rc_tag_arg:+$rc_tag_arg}");
    assertStringIncludes(script, 'if [[ "${IS_STABLE:-}" != "true" ]]');
    assert(
      script.indexOf('rc_tag_arg="--require-rc-tag"') <
        script.indexOf('scripts/ci/registry-release-integrity.ts"'),
    );
    const jobs = await readJobs();
    const registry = asRecord(
      jobs["npm-registry-validation-rc"],
      "RC npm registry validator",
    );
    assertEquals(registry.permissions, { actions: "read", contents: "read" });
    assertEquals(registry.environment, undefined);
    const assets = asRecord(jobs["registry-validation-rc"], "RC release asset validator");
    assertEquals(assets.permissions, { contents: "read" });
    assertEquals(assets.environment, undefined);
    assertEquals(
      asRecord(namedStep(assets, "Validate exact registry release").env, "asset validation env")
        .RELEASE_ASSET_URL,
      "https://github.com/veryfront/veryfront/releases/download/v${{ needs.prerelease.outputs.version }}",
    );
    const setupMs = Number(
      namedStep(
        registry,
        "Build registry validation image",
      )["timeout-minutes"],
    ) * 60_000;
    const { maxAttempts, retryDelayMs } = readPropagationBudget({});
    const pollMs = (maxAttempts - 1) * retryDelayMs + REQUEST_TIMEOUT_MS;
    assert(
      setupMs + pollMs + SMOKE_ALLOWANCE_MS <=
        Number(registry["timeout-minutes"]) * 60_000,
    );
    assertEquals(
      asRecord(jobs["quality-gate-registry"], "required registry join").needs,
      [
        "merged-coverage-gate",
        "prerelease",
        "github-prerelease",
        "registry-validation-rc",
        "release",
        "publish-public-release",
        "version-check",
      ],
    );
  });
});

type ParallelJob = { needs: string[]; if: string; steps: Record<string, unknown>[] };
async function parallelJobs(): Promise<Record<string, ParallelJob>> {
  const workflow = parse(
    await Deno.readTextFile(
      new URL("../../../.github/workflows/cicd.yml", import.meta.url),
    ),
  ) as { jobs: Record<string, ParallelJob> };
  return workflow.jobs;
}

describe("RC publication alongside the reused main merged coverage report", () => {
  it("keeps the reused coverage report out of publication ancestors and retains the fallback report", async () => {
    const graph = await parallelJobs();
    assert(graph["merged-coverage-main"], "reuse must have its own parallel coverage report");
    assertEquals(graph["merged-coverage-main"].needs, [
      "tested-run",
      "version-check",
      "source-coverage-context-ownership",
      "source-coverage-connected-local",
    ]);
    assertStringIncludes(
      graph["merged-coverage-main"].if,
      "needs.tested-run.outputs.reuse == 'true'",
    );
    const visit = (name: string): string[] => [name, ...(graph[name].needs ?? []).flatMap(visit)];
    for (
      const name of [
        "prerelease",
        "registry-validation-rc",
        "github-prerelease",
        "publish-public-release",
      ]
    ) {
      assertEquals(visit(name).includes("merged-coverage-main"), false);
    }
    assert(graph.prerelease.needs.includes("merged-coverage"));
    assertEquals(graph.prerelease.needs.includes("build-binaries"), false);
    assert(graph["github-prerelease"].needs.includes("build-binaries"));
    assertStringIncludes(graph["github-prerelease"].if, "needs.build-binaries.result == 'success'");
    assert(graph.release.needs.includes("merged-coverage"));
    assertEquals(graph["merged-coverage-main"].steps, graph["merged-coverage"].steps);
  });

  it("selects the parallel report only for RC reuse and preserves stable reused coverage", async () => {
    const graph = await parallelJobs();
    const parallel =
      "needs.tested-run.outputs.reuse == 'true' && needs.version-check.outputs.is_stable == 'false'";
    const original =
      "(needs.tested-run.outputs.reuse != 'true' || needs.version-check.outputs.is_stable != 'false')";
    assertStringIncludes(graph["merged-coverage-main"].if, parallel);
    assert(graph["merged-coverage-main"].needs.includes("version-check"));
    assertStringIncludes(graph["merged-coverage"].if, original);
    assert(graph["merged-coverage"].needs.includes("version-check"));
    assertStringIncludes(
      graph["merged-coverage"].if,
      "needs.tested-run.outputs.reuse == 'true' ||",
    );
    const gate = graph["merged-coverage-gate"].steps[0];
    assertEquals(gate.env, {
      MERGED_COVERAGE_RESULT: "${{ " + parallel +
        " && needs.merged-coverage-main.result || needs.merged-coverage.result }}",
    });
  });

  it("blocks dispatch for every unsuccessful fresh merged coverage result", async () => {
    const graph = await parallelJobs();
    const dispatch = graph["quality-gate-registry"];
    assert(dispatch.needs.includes("merged-coverage-gate"));
    const guard = dispatch.steps[0];
    assertEquals(guard.name, "Require fresh merged coverage gate");
    assertEquals(guard.env, {
      MERGED_COVERAGE_RESULT: "${{ needs.merged-coverage-gate.result }}",
    });
    for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
      const output = await new Deno.Command("bash", {
        args: ["-c", String(guard.run)],
        env: { MERGED_COVERAGE_RESULT: result },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(output.code, result === "success" ? 0 : 1);
    }
  });
});

describe("canonical public RC material verification", () => {
  const assets = [
    "veryfront-linux-x64",
    "veryfront-linux-arm64",
    "veryfront-proxy-linux-x64",
    "veryfront-proxy-linux-arm64",
    "veryfront-0.1.0-rc.1.tgz",
    "veryfront-0.1.0-rc.1.npm-provenance.json",
    "veryfront-ext-yaml-0.1.0-rc.1.tgz",
    "veryfront-ext-yaml-0.1.0-rc.1.npm-provenance.json",
    "veryfront-0.1.0-rc.1.release-packages.json",
  ];
  for (const failure of ["", ...assets, "mismatched-bytes"]) {
    it(`blocks RC consumption for ${failure || "no missing or mismatched assets"}`, async () => {
      const jobs = await readJobs();
      const uploader = asRecord(jobs["publish-public-release"], "public release job");
      const verify = namedStep(uploader, "Verify canonical public Linux assets");
      const allSteps = steps(uploader, "public release job");
      assert(
        allSteps.indexOf(verify) > allSteps.indexOf(namedStep(uploader, "Create GitHub releases")),
      );
      assertEquals(asRecord(verify.env, "asset verification environment").GH_TOKEN, undefined);
      await withTempDir(async (directory) => {
        await Deno.mkdir(`${directory}/public-release-assets`);
        for (const asset of assets) {
          await Deno.writeTextFile(`${directory}/public-release-assets/${asset}`, asset);
        }
        const result = await new Deno.Command("bash", {
          cwd: directory,
          args: [
            "-euo",
            "pipefail",
            "-c",
            [
              "curl() {",
              "  local destination='' url='' ",
              '  while [ "$#" -gt 0 ]; do case "$1" in --output) destination="$2"; shift 2;; https://*) url="$1"; shift;; *) shift;; esac; done',
              '  local asset="${url##*/}"',
              '  [ "$FAILURE" != "$asset" ] || return 22',
              '  cp "public-release-assets/$asset" "$destination"',
              '  if [ "$FAILURE" = mismatched-bytes ]; then printf bad > "$destination"; fi',
              "}",
              String(verify.run),
            ].join("\n"),
          ],
          env: { VERSION: "0.1.0-rc.1", FAILURE: failure, RUNNER_TEMP: directory },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(result.success, failure === "", decoder.decode(result.stderr));
      });
    });
  }

  it("downloads the canonical assets concurrently, at most eight at a time", async () => {
    const jobs = await readJobs();
    const uploader = asRecord(jobs["publish-public-release"], "public release job");
    const verify = namedStep(uploader, "Verify canonical public Linux assets");
    await withTempDir(async (directory) => {
      await Deno.mkdir(`${directory}/public-release-assets`);
      await Deno.mkdir(`${directory}/started`);
      await Deno.mkdir(`${directory}/running`);
      for (const asset of assets) {
        await Deno.writeTextFile(`${directory}/public-release-assets/${asset}`, asset);
      }
      const result = await new Deno.Command("bash", {
        cwd: directory,
        args: [
          "-euo",
          "pipefail",
          "-c",
          [
            'count() { local entries=("$1"/*); echo "${#entries[@]}"; }',
            "curl() {",
            "  local destination='' url='' waited=0",
            '  while [ "$#" -gt 0 ]; do case "$1" in --output) destination="$2"; shift 2;; https://*) url="$1"; shift;; *) shift;; esac; done',
            '  local asset="${url##*/}"',
            '  touch "started/$asset" "running/$asset"',
            "  count running >> concurrency.log",
            // A serial loop never has eight downloads in flight, so it times out here.
            '  while [ "$(count started)" -lt 8 ]; do',
            "    sleep 0.05; waited=$((waited + 1))",
            '    if [ "$waited" -gt 200 ]; then rm "running/$asset"; return 28; fi',
            "  done",
            '  cp "public-release-assets/$asset" "$destination"',
            '  rm "running/$asset"',
            "}",
            String(verify.run),
          ].join("\n"),
        ],
        env: { VERSION: "0.1.0-rc.1", RUNNER_TEMP: directory },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.success, true, decoder.decode(result.stderr));
      const inFlight = (await Deno.readTextFile(`${directory}/concurrency.log`))
        .trim().split("\n").map(Number);
      assertEquals(inFlight.length, assets.length);
      assertEquals(Math.max(...inFlight) <= 8, true, `in flight: ${inFlight.join(",")}`);
    });
  });
});

describe("immutable public release recovery", () => {
  for (const state of ["matching", "missing", "mismatched", "wrong-mode", "extra"] as const) {
    it(`reverifies ${state} existing publication without mutation`, async () => {
      await withTempDir(async (stateDir) => {
        const asset = `${stateDir}/veryfront-linux-x64`;
        const metadata = `${stateDir}/release-metadata.json`;
        const publishedAssetsDir = `${stateDir}/published`;
        await Deno.mkdir(publishedAssetsDir);
        await Deno.writeTextFile(asset, "qualified binary");
        await Deno.writeTextFile(metadata, '{"sourceCommit":"qualified-source"}');
        await Deno.copyFile(asset, `${publishedAssetsDir}/veryfront-linux-x64`);
        if (state !== "missing") {
          await Deno.writeTextFile(
            `${publishedAssetsDir}/release-metadata.json`,
            state === "mismatched"
              ? '{"sourceCommit":"other-source"}'
              : '{"sourceCommit":"qualified-source"}',
          );
        }
        if (state === "extra") {
          await Deno.writeTextFile(
            `${publishedAssetsDir}/unexpected-executable`,
            "unqualified binary",
          );
        }
        const output = await runReleaseScript({
          stateDir,
          asset,
          extraAssets: [metadata],
          initialReleaseState: "published",
          publishedAssetsDir,
          publishedPrerelease: state !== "wrong-mode",
        });
        assertEquals(output.code, state === "matching" ? 0 : 1, decoder.decode(output.stderr));
        const calls = (await Deno.readTextFile(`${stateDir}/gh.log`)).trim().split("\n");
        assertEquals(
          calls.filter((call) => /^release (create|upload|edit|delete) /.test(call)),
          [],
        );
        assertEquals(decoder.decode(output.stderr).includes("Retrying"), false);
        assertEquals(await Deno.readTextFile(`${stateDir}/release-state`), "published");
      });
    });
  }
});

describe("immutable latest release recovery", () => {
  for (
    const [latestReleaseTag, expectedCode] of [
      ["v1.2.3-rc.4", 0],
      ["v1.2.2", 1],
      ["", 1],
    ] as const
  ) {
    it(`adopts an identical stable release only when latest is ${latestReleaseTag || "unreadable"}`, async () => {
      await withTempDir(async (stateDir) => {
        const asset = `${stateDir}/veryfront-linux-x64`;
        const publishedAssetsDir = `${stateDir}/published`;
        await Deno.mkdir(publishedAssetsDir);
        await Deno.writeTextFile(asset, "qualified binary");
        await Deno.copyFile(asset, `${publishedAssetsDir}/veryfront-linux-x64`);
        const output = await runReleaseScript({
          stateDir,
          asset,
          initialReleaseState: "published",
          publishedAssetsDir,
          publishedPrerelease: false,
          releaseMode: "--latest",
          latestReleaseTag,
        });
        assertEquals(output.code, expectedCode, decoder.decode(output.stderr));
        const calls = (await Deno.readTextFile(`${stateDir}/gh.log`)).trim().split("\n");
        assert(
          calls.includes("api repos/veryfront/veryfront/releases/latest --jq .tag_name"),
          "a stable rerun must read the repository's latest release before adopting",
        );
        assertEquals(
          calls.filter((call) => /^release (create|upload|edit|delete) /.test(call)),
          [],
        );
        assertEquals(decoder.decode(output.stderr).includes("Retrying"), false);
      });
    });
  }
});

it("diagnoses failed RC publishing without building or executing installed packages", async () => {
  const jobs = await readJobs();
  const registry = asRecord(jobs["npm-registry-validation-rc"], "npm RC registry job");
  const diagnostic = namedStep(registry, "Diagnose failed RC publish");
  assertEquals(diagnostic.if, "${{ needs.npm-rc-publication.result == 'failure' }}");
  for (const name of ["Build registry validation image", "Validate exact registry release"]) {
    assertEquals(
      namedStep(registry, name).if,
      "${{ needs.npm-rc-publication.outputs.npm_state == 'published' }}",
    );
  }
  for (
    const required of [
      "diagnoseRegistryPackages",
      "mirror.gcr.io/library/node:24-bookworm-slim@sha256:5cbc7caba8c2c0f0bca675d1b61b9f2857e1cf1853c6164ee9dd409501a936e7",
      "--user 1000:1000",
      "--read-only",
      "--cap-drop ALL",
      "--security-opt no-new-privileges=true",
      "--network=bridge",
      "target=/source,readonly",
      "runtimePackages",
      "npm?.publish === false",
    ]
  ) {
    assertStringIncludes(String(diagnostic.run), required);
  }
  assertEquals(String(diagnostic.run).includes("docker build"), false);
  assertEquals(String(diagnostic.run).includes("npm install"), false);
  assertEquals(
    asRecord(diagnostic.env, "diagnostic env").RC_VERSION,
    "${{ needs.prerelease.outputs.version }}",
  );
});

it("uses the original pinned Node only on an RC diagnostic mirror miss", async () => {
  const jobs = await readJobs();
  const registry = asRecord(jobs["npm-registry-validation-rc"], "npm RC registry job");
  const run = String(namedStep(registry, "Diagnose failed RC publish").run);
  const pin =
    "node:24-bookworm-slim@sha256:5cbc7caba8c2c0f0bca675d1b61b9f2857e1cf1853c6164ee9dd409501a936e7";
  const mirror = `mirror.gcr.io/library/${pin}`;
  const fixture = `
    docker() {
      case "$1" in
        pull)
          [[ "$2" == "${mirror}" ]] || return 2
          if [[ -n "$PULL_ERROR" ]]; then echo "$PULL_ERROR" >&2; return 1; fi ;;
        run)
          for arg in "$@"; do
            if [[ "$arg" == *node:*@sha256:* ]]; then echo "RUN $arg"; fi
          done
          return 23 ;;
        rm) return 0 ;;
      esac
    }
  `;
  for (
    const [failure, expected] of [
      ["", mirror],
      ["manifest unknown: Failed to fetch", pin],
      [`failed to resolve reference "${mirror}": not found`, pin],
      ["unauthorized: authentication required", null],
      ["digest mismatch", null],
      ["connection refused", null],
    ] as const
  ) {
    const result = await new Deno.Command("bash", {
      args: ["-c", fixture + run],
      env: {
        PULL_ERROR: failure,
        GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_WORKSPACE: "/source",
      },
    }).output();
    assertEquals(result.code, expected ? 23 : 1);
    const calls = decoder.decode(result.stdout).split("\n").filter((line) =>
      line.startsWith("RUN ")
    );
    assertEquals(calls, expected ? [`RUN ${expected}`] : []);
  }
});

it("reports failed RC diagnostics as a formatted failure without a stack trace", async () => {
  const jobs = await readJobs();
  const registry = asRecord(jobs["npm-registry-validation-rc"], "npm RC registry job");
  const run = String(namedStep(registry, "Diagnose failed RC publish").run);
  const start = run.indexOf("-e '") + "-e '".length;
  const script = run.slice(start, run.lastIndexOf("'"));
  // Without RC_VERSION the inline entrypoint fails before any registry lookup.
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "eval",
      `--config=${fromFileUrl(new URL("../../../scripts/test.deno.json", import.meta.url))}`,
      script,
    ],
    cwd: fromFileUrl(new URL("../../../", import.meta.url)),
    env: { RC_VERSION: "" },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stderr = decoder.decode(output.stderr);
  assertEquals(output.code, 1, stderr);
  assertStringIncludes(stderr, "REGISTRY RELEASE FAIL [configuration].");
  assertEquals(/^\s+at /m.test(stderr), false, stderr);
  assertEquals(stderr.includes("registry-release-integrity.ts"), false, stderr);
});

describe("npm core publication mode", () => {
  it("validates the repository switch once and pins it for the whole RC release", async () => {
    const jobs = await readJobs();
    const prerelease = asRecord(jobs.prerelease, "npm prerelease job");
    const mode = namedStep(prerelease, "Resolve npm core publication mode");
    assertEquals(mode.id, "core-mode");
    assertEquals(
      asRecord(prerelease.outputs, "prerelease outputs").npm_core_suspended,
      "${{ steps.core-mode.outputs.suspended }}",
    );
    const publication = asRecord(jobs["npm-rc-publication"], "npm RC publication job");
    assertStringIncludes(String(publication.needs), "prerelease");
    const publish = namedStep(publication, "Publish tested RC npm artifact");
    assertEquals(
      asRecord(publish.env, "publish environment").NPM_CORE_PUBLISH_SUSPENDED,
      "${{ needs.prerelease.outputs.npm_core_suspended }}",
    );
    for (
      const [raw, code, expected] of [
        ["", 0, "suspended=false\n"],
        ["false", 0, "suspended=false\n"],
        ["true", 0, "suspended=true\n"],
        ["TRUE", 1, ""],
        [" true", 1, ""],
        ["1", 1, ""],
      ] as const
    ) {
      await withTempDir(async (stateDir) => {
        const outputFile = `${stateDir}/github-output`;
        await Deno.writeTextFile(outputFile, "");
        const output = await new Deno.Command("bash", {
          args: ["-c", String(mode.run)],
          env: { NPM_CORE_PUBLISH_SUSPENDED: raw, GITHUB_OUTPUT: outputFile },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, code, `switch ${JSON.stringify(raw)}`);
        assertEquals(await Deno.readTextFile(outputFile), expected);
      });
    }
    // Only the mode step and the stable path (validated strictly by the
    // publisher and the smoke) may read the mutable repository variable.
    const workflow = await Deno.readTextFile(
      new URL("../../../.github/workflows/cicd.yml", import.meta.url),
    );
    assertEquals(
      workflow.match(/vars\.NPM_CORE_PUBLISH_SUSPENDED/g)?.length,
      3,
    );
  });

  it("reads the dispatch rc tag from public releases whatever the core mode", async () => {
    const jobs = await readJobs();
    const guard = namedStep(
      asRecord(jobs["quality-gate-registry"], "dispatch release job"),
      "Check current RC tag",
    );
    const env = asRecord(guard.env, "guard environment");
    assertEquals(env.RC_TAG_PACKAGE, undefined);
    assertStringIncludes(String(guard.run), "repos/veryfront/veryfront/releases");
    // No npm lookup of any kind.
    assertEquals(String(guard.run).includes("npmjs"), false);
    assertEquals(JSON.stringify(env).includes("npm_core_suspended"), false);
  });

  it("treats every status esm.sh fetches retry as an outage once retries run out", () => {
    // Mirrors shouldRetryHttpModuleFetch in src/transforms/esm/http-cache.ts.
    for (const status of ["408", "425", "429", "500", "503"]) {
      assert(
        ESM_SH_OUTAGE.test(
          `Failed to fetch https://esm.sh/react-markdown@9: ${status}`,
        ),
        `${status} must count as an esm.sh outage`,
      );
    }
    for (const status of ["404", "403"]) {
      assertEquals(
        ESM_SH_OUTAGE.test(
          `Failed to fetch https://esm.sh/react-markdown@9: ${status}`,
        ),
        false,
        `${status} must fail the smoke`,
      );
    }
  });
});

describe("registry gate approval boundary", () => {
  const publication = [
    "prerelease",
    "github-prerelease",
    "registry-validation-rc",
    "release",
    "publish-public-release",
  ];
  const context = (stable: boolean, results: Record<string, string>) => ({
    "github.event_name": "push",
    "inputs.maintenance_release_number": "",
    "needs.version-check.outputs.is_stable": stable ? "true" : "false",
    "steps.current.outputs.dispatch": "true",
    "steps.payload.outputs.payload": "payload",
    ...Object.fromEntries(
      publication.map((
        need,
      ) => [
        `needs.${need}.result`,
        stable && need !== "release" && need !== "publish-public-release" ? "skipped" : "success",
      ]),
    ),
    ...results,
  });

  it("reaches failed-publication diagnostics without requesting the production environment", async () => {
    const gate = asRecord(
      (await readJobs())["quality-gate-registry"],
      "registry",
    );
    const environment = String(gate.environment);
    for (const stable of [false, true]) {
      assertEquals(
        evaluateWorkflowExpression(environment, context(stable, {})),
        "production",
      );
      const selected = stable
        ? ["release", "publish-public-release"]
        : publication.filter((need) => need !== "release");
      for (const need of selected) {
        for (const result of ["failure", "cancelled", "skipped"]) {
          assertEquals(
            evaluateWorkflowExpression(
              environment,
              context(stable, { [`needs.${need}.result`]: result }),
            ),
            "",
            `stable=${stable} ${need}=${result} must not wait for release approval`,
          );
        }
      }
    }
    assertEquals(
      String(namedStep(gate, "Report selected release result").if ?? ""),
      "",
    );
  });

  it("keeps every privileged step behind the production environment", async () => {
    const gate = asRecord(
      (await readJobs())["quality-gate-registry"],
      "registry",
    );
    const environment = String(gate.environment);
    const privileged = steps(gate, "registry").filter((step) =>
      typeof step.if === "string" &&
      step.if.includes("needs.publish-public-release.result")
    );
    assert(
      privileged.length > 0,
      "the dispatch steps must name the selected publication",
    );
    const outcomes = ["success", "failure", "cancelled", "skipped"];
    for (const stable of [false, true]) {
      for (const need of publication) {
        for (const result of outcomes) {
          const values = context(stable, { [`needs.${need}.result`]: result });
          const approved = evaluateWorkflowExpression(environment, values) === "production";
          for (const step of privileged) {
            if (evaluateWorkflowCondition(String(step.if), values)) {
              assert(
                approved,
                `${
                  String(step.name)
                } can run for stable=${stable} ${need}=${result} without approval`,
              );
            }
          }
        }
      }
    }
  });
});

describe("RC validation third-party npm cache", () => {
  const CACHE_PATH = "${{ runner.temp }}/registry-npm-cache";
  const MAIN_MISS =
    "github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.registry-npm-cache.outputs.cache-hit != 'true'";

  for (const name of ["registry-validation-rc", "npm-registry-validation-rc"]) {
    it(`${name} restores the cache on every run and saves it pruned, only from main`, async () => {
      const jobs = await readJobs();
      const job = asRecord(jobs[name], name);
      const jobSteps = steps(job, name);
      const validate = namedStep(job, "Validate exact registry release");
      const restore = namedStep(job, "Restore third-party npm cache");
      const prune = namedStep(job, "Prune npm cache to third-party tarballs");
      const save = namedStep(job, "Save third-party npm cache");

      assertEquals(
        restore.uses,
        "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
      );
      assertEquals(restore.id, "registry-npm-cache");
      assertEquals(restore.if, validate.if, `${name} restores only when it validates`);
      // An exact key: a prefix fallback would carry older contents forward.
      assertEquals(asRecord(restore.with, `${name} restore inputs`), {
        path: CACHE_PATH,
        key: "registry-npm-v1-${{ runner.os }}-${{ hashFiles('deno.lock') }}",
      });

      assertEquals(asRecord(validate.env, `${name} validation env`).REGISTRY_NPM_CACHE, CACHE_PATH);
      assertStringIncludes(String(validate.run), '"${npm_cache_args[@]}"');
      assertStringIncludes(String(validate.run), "--env npm_config_cache=/registry/npm-cache");

      // The cache version includes the path, so save must use the restore path.
      assertEquals(save.uses, "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9");
      assertEquals(asRecord(save.with, `${name} save inputs`), {
        path: CACHE_PATH,
        key: "${{ steps.registry-npm-cache.outputs.cache-primary-key }}",
      });
      const condition = String(save.if);
      assertStringIncludes(condition, MAIN_MISS);
      if (validate.if) assertStringIncludes(condition, String(validate.if).slice(4, -3));
      assertEquals(prune.if, save.if, `${name} saves only a pruned cache`);
      assertEquals(asRecord(prune.env, `${name} prune env`).REGISTRY_NPM_CACHE, CACHE_PATH);
      for (
        const required of [
          "--user 1000:1000",
          "--read-only",
          "--cap-drop ALL",
          "--network=none",
          "type=bind,source=${GITHUB_WORKSPACE},target=/source,readonly",
          "type=bind,source=${REGISTRY_NPM_CACHE},target=/npm-cache",
          "deno run --no-config --no-lock --allow-read=/npm-cache --allow-write=/npm-cache",
          "/source/scripts/ci/prune-npm-cache.ts /npm-cache",
        ]
      ) {
        assertStringIncludes(String(prune.run), required);
      }

      assert(jobSteps.indexOf(restore) < jobSteps.indexOf(validate));
      assert(jobSteps.indexOf(validate) < jobSteps.indexOf(prune));
      assert(jobSteps.indexOf(prune) < jobSteps.indexOf(save));
    });
  }

  it("binds a restored cache the container user can write", async () => {
    const jobs = await readJobs();
    const job = asRecord(jobs["registry-validation-rc"], "release asset validation job");
    const validate = namedStep(job, "Validate exact registry release");

    await withTempDir(async (tempDir) => {
      const binDir = `${tempDir}/bin`;
      const cacheDir = `${tempDir}/registry-npm-cache`;
      const dockerLog = `${tempDir}/docker.log`;
      await Deno.mkdir(binDir);
      await Deno.mkdir(`${cacheDir}/_cacache`, { recursive: true, mode: 0o755 });
      await Deno.writeTextFile(`${cacheDir}/_cacache/entry`, "x", { mode: 0o644 });
      await Deno.writeTextFile(
        `${binDir}/docker`,
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$DOCKER_LOG"\n',
      );
      await Deno.chmod(`${binDir}/docker`, 0o755);

      const output = await new Deno.Command("bash", {
        args: ["-c", String(validate.run)],
        env: {
          PATH: `${binDir}:${Deno.env.get("PATH")}`,
          DOCKER_LOG: dockerLog,
          REGISTRY_IMAGE: "veryfront-registry-validation:123-4",
          REGISTRY_NPM_CACHE: cacheDir,
          GITHUB_WORKSPACE: "/synthetic/workspace",
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "4",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
      // The container runs as 1000:1000, the runner as another user.
      assertEquals((await Deno.stat(`${cacheDir}/_cacache`)).mode! & 0o777, 0o777);
      assertEquals((await Deno.stat(`${cacheDir}/_cacache/entry`)).mode! & 0o777, 0o666);
      assertStringIncludes(
        await Deno.readTextFile(dockerLog),
        `--volume /registry --mount type=bind,source=${cacheDir},target=/registry/npm-cache --tmpfs`,
      );
    });
  });

  it("leaves stable validation without a cache", async () => {
    const jobs = await readJobs();
    const stable = asRecord(jobs["quality-gate-registry"], "registry quality gate job");
    assertEquals(JSON.stringify(stable.steps).includes("registry-npm-cache"), false);
    assertEquals(
      asRecord(namedStep(stable, "Validate exact registry release").env, "stable env")
        .REGISTRY_NPM_CACHE,
      undefined,
    );
  });
});
