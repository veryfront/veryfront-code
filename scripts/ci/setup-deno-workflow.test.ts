import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#std/assert";
import { checkPrime, checkPrimeSync } from "node:crypto";
import { Buffer } from "node:buffer";
import { describe, it } from "#std/testing/bdd";
import { parse } from "#std/yaml/parse";
import { planIntegrationShard, planSuiteFiles } from "../test/run-suite.ts";
import { inlinePublicPoolJobs } from "./public-pool-jobs.ts";
import { expandTaskChain } from "../lint/run-parallel-tasks.ts";

const ACTION_PATH = ".github/actions/setup-deno/action.yml";
const WORKFLOWS_DIR = ".github/workflows";
const LOCAL_ACTION = "./.github/actions/setup-deno";
const CACHE_RESTORE_ACTION =
  "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const CACHE_SAVE_ACTION =
  "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const MAX_SETUP_MINUTES = 5;
const MAX_CACHE_SETUP_MINUTES = 10;
const CACHE_PRODUCER_JOB = "tests-integration";
const CHROMIUM_STEP_MINUTES = 20;
const CHROMIUM_OVERHEAD_MARGIN_SECONDS = 120;
/**
 * How long an upstream outage on the REQUIRED Deno archive download must be
 * survivable. It has no fallback, so the retry budget is the only thing
 * between a blip and a red job — and setup-deno runs in ~30 jobs per
 * merge_group, so a per-job failure chance compounds into an ejected batch.
 */
const SURVIVABLE_OUTAGE_SECONDS = 120;
/**
 * The shortest timeout-minutes of any job that runs setup-deno. The worst-case
 * retry budget has to fail *inside* that, so an unreachable upstream reports
 * "Failed to download ..." instead of an opaque job timeout.
 */
const TIGHTEST_SETUP_JOB_MINUTES = 10;
const DOWNLOAD_FAILURE_MARGIN_SECONDS = 120;

type YamlRecord = Record<string, unknown>;

function asRecord(value: unknown, context: string): YamlRecord {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${context} must be an object`,
  );
  return value as YamlRecord;
}

function asSteps(value: unknown, context: string): YamlRecord[] {
  assert(Array.isArray(value), `${context} must be an array`);
  return value.map((step, index) => asRecord(step, `${context}[${index}]`));
}

function isReusableWorkflowCall(value: unknown): value is string {
  return typeof value === "string" &&
    (/^\.\/\.github\/workflows\/[^/]+\.ya?ml$/.test(value) ||
      /^[^/\s]+\/[^/\s]+\/\.github\/workflows\/[^/@\s]+\.ya?ml@[^@\s]+$/.test(
        value,
      ));
}

function stepsForSetupScan(job: YamlRecord, context: string): YamlRecord[] {
  if (job.steps === undefined && isReusableWorkflowCall(job.uses)) return [];
  return asSteps(job.steps, `${context}.steps`);
}

function shellInteger(script: string, name: string): number {
  const match = script.match(new RegExp(`^\\s*readonly ${name}=(\\d+)$`, "m"));
  assert(match, `Chromium installer must declare ${name}`);
  return Number(match[1]);
}

/** The argv of the single `curl` in the installer that fetches `urlSuffix`. */
function curlInvocation(install: string, urlSuffix: string): string {
  const invocations = install.split(/\bcurl\b/).slice(1)
    .map((body) => body.slice(0, body.indexOf("--output")))
    .filter((body) => body.includes(urlSuffix));
  assertEquals(
    invocations.length,
    1,
    `the installer must fetch ${urlSuffix} with exactly one curl`,
  );
  return invocations[0];
}

function curlNumber(invocation: string, flag: string): number {
  const match = invocation.match(new RegExp(`${flag}\\s+(\\d+)`));
  assert(match, `curl invocation must pass ${flag}: ${invocation}`);
  return Number(match[1]);
}

async function parseYamlFile(path: string): Promise<YamlRecord> {
  return asRecord(parse(await Deno.readTextFile(path)), path);
}

async function withWorkflowFile(
  name: string,
  content: string,
  fn: (path: string) => Promise<void>,
): Promise<void> {
  const path = `${WORKFLOWS_DIR}/${name}`;
  await Deno.writeTextFile(path, content);
  try {
    await fn(path);
  } finally {
    await Deno.remove(path);
  }
}

async function workflowPathsUsingSetupDeno(): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of Deno.readDir(WORKFLOWS_DIR)) {
    if (!entry.isFile || !/\.ya?ml$/.test(entry.name)) continue;
    const path = `${WORKFLOWS_DIR}/${entry.name}`;
    const workflow = await parseYamlFile(path);
    const jobs = asRecord(workflow.jobs, `${path}.jobs`);
    const usesSetupDeno = Object.entries(jobs).some(([jobName, value]) => {
      const job = asRecord(value, `${path}.jobs.${jobName}`);
      return stepsForSetupScan(job, `${path}.jobs.${jobName}`).some((step) =>
        step.uses === LOCAL_ACTION
      );
    });
    if (usesSetupDeno) {
      paths.push(path);
    }
  }
  return paths.sort();
}

/**
 * Runs the real "Install pinned Deno" script from the action with `curl` and
 * `unzip` replaced by stubs on PATH, and with one surgical substitution: the
 * in-repo pinned archive digests are rewritten to the digest of the stub
 * payload, because no stub can produce a preimage of the real pins. Everything
 * else — the single-download contract, the retry flags, the fail-closed
 * comparison — runs exactly as committed. Nothing touches the network, so
 * every upstream response — including the transport failures that redden CI —
 * is reproducible locally.
 */
type ArchiveMode = "ok" | "corrupt";
/** How an upstream fails while it is degraded. */
type FaultKind = "http-503" | "transport";
/**
 * An upstream outage on the REQUIRED archive download: it fails with
 * `kind` until `seconds` of retry backoff have elapsed, then serves normally.
 * `seconds: "forever"` is a resource that is genuinely unavailable — the case
 * that must still fail the job.
 */
interface Outage {
  kind: FaultKind;
  seconds: number | "forever";
}

interface InstallerResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function installerScript(): Promise<string> {
  const action = await parseYamlFile(ACTION_PATH);
  const runs = asRecord(action.runs, `${ACTION_PATH}.runs`);
  const step = asSteps(runs.steps, `${ACTION_PATH}.runs.steps`).find((entry) =>
    entry.name === "Install pinned Deno"
  );
  assert(step, "setup-deno must install Deno explicitly");
  return String(step.run);
}

/**
 * Stands in for curl and reproduces the subset of its retry semantics the
 * installer depends on, so a test can ask "does this exact argv survive that
 * upstream failure sequence?" without a network. The two rules that decide
 * every case here are curl's own:
 *
 *   - a 5xx under `--fail` is a *transient* error, so plain `--retry` retries it;
 *   - a dead connection (exit 56) is not, so it is only retried when
 *     `--retry-all-errors` is passed. This is exactly why merge-queue run
 *     31625521721 gave up on a required download after 2.0s with four
 *     fifths of its `--retry 5` budget unspent.
 *
 * Backoff is simulated, never slept: the clock advances by `--retry-delay` per
 * retry and `--retry-max-time` closes the window, which is what makes the
 * retry budget itself the thing under test.
 */
const CURL_STUB = `#!/usr/bin/env bash
set -uo pipefail

url=""
output=""
retries=0
retry_delay=0
retry_max_time=0
retry_all_errors=0
authorization=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --retry) retries="$2"; shift 2 ;;
    --retry-delay) retry_delay="$2"; shift 2 ;;
    --retry-max-time) retry_max_time="$2"; shift 2 ;;
    --retry-all-errors) retry_all_errors=1; shift ;;
    --output) output="$2"; shift 2 ;;
    --write-out) shift 2 ;;
    "Authorization: Bearer fixture-not-a-credential") authorization=1; shift ;;
    Authorization:*) exit 98 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done

case "\${url}" in
  https://api.github.com/repos/denoland/deno/releases/assets/568461950)
    [ "\${VF_TEST_LINUX_FALLBACK}" = "enabled" ] || exit 22
    [ "\${authorization}" = "\${VF_TEST_EXPECT_AUTH}" ] || exit 97
    fault="none"; fault_seconds=0 ;;
  *.zip) [ "\${authorization}" = 0 ] || exit 96
    fault="\${VF_TEST_ZIP_FAULT}"; fault_seconds="\${VF_TEST_ZIP_FAULT_SECONDS}" ;;
  *)
    # The pinned digests live in the repository, so the installer has exactly
    # one legitimate download: the archive. Any other fetch — the unpublished
    # checksums.txt manifest, the unpinned same-origin .sha256sum — is a
    # regression to trusting the release origin, and fails the run here.
    echo "curl stub: unexpected download of \${url}" >&2
    exit 1
    ;;
esac

serve() {
  if [ "\${VF_TEST_ARCHIVE_MODE}" = "corrupt" ]; then
    printf 'tampered-archive-bytes' > "\${output}"
  else
    printf '%s' "\${VF_TEST_ARCHIVE_BODY}" > "\${output}"
  fi
}

elapsed=0
attempt=0
while :; do
  attempt=\$((attempt + 1))
  if [ "\${fault}" = "none" ] ||
    { [ "\${fault_seconds}" != "forever" ] && [ "\${elapsed}" -ge "\${fault_seconds}" ]; }; then
    serve
    exit 0
  fi

  # curl only spends a retry when it considers the failure retryable.
  if [ "\${fault}" = "transport" ] && [ "\${retry_all_errors}" != "1" ]; then
    echo "curl: (56) Connection died, tried 5 times before giving up" >&2
    exit 56
  fi
  if [ "\${attempt}" -gt "\${retries}" ]; then break; fi
  elapsed=\$((elapsed + retry_delay))
  # curl declines to start a further retry once the window has closed.
  if [ "\${retry_max_time}" -gt 0 ] && [ "\${elapsed}" -ge "\${retry_max_time}" ]; then break; fi
done

if [ "\${fault}" = "transport" ]; then
  echo "curl: (56) Connection died, tried 5 times before giving up" >&2
  rm -f "\${output}"
  exit 56
fi
echo "curl: (22) The requested URL returned error: 503" >&2
rm -f "\${output}"
exit 22
`;

const UNZIP_STUB = `#!/usr/bin/env bash
set -euo pipefail
dest=""
prev=""
for arg in "$@"; do
  if [ "\${prev}" = "-d" ]; then dest="\${arg}"; fi
  prev="\${arg}"
done
mkdir -p "\${dest}"
printf '#!/usr/bin/env bash\\necho "deno 2.9.7 (stub)"\\n' > "\${dest}/deno"
printf '#!/usr/bin/env bash\\necho "deno 2.9.7 (stub)"\\n' > "\${dest}/deno.exe"
`;

const STUB_ARCHIVE_BODY = "stub-deno-archive-payload";

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The committed installer with exactly one substitution: every pinned archive
 * digest is rewritten to the digest of the stub payload. The pins are the one
 * part of the script a stubbed upstream cannot satisfy — serving bytes that
 * hash to a real pin would require a SHA-256 preimage — and rewriting them
 * (rather than the comparison) keeps the fail-closed comparison itself, and
 * everything around it, exactly as committed.
 */
async function stubPinnedInstallerScript(install = ""): Promise<string> {
  install ||= await installerScript();
  const pins = install.match(/archive_sha256="[0-9a-f]{64}"/g) ?? [];
  assert(
    pins.length > 0,
    "the installer must pin archive digests in the repository",
  );
  return install.replaceAll(
    /archive_sha256="[0-9a-f]{64}"/g,
    `archive_sha256="${await sha256Hex(STUB_ARCHIVE_BODY)}"`,
  );
}

async function runInstaller(
  {
    archive = "ok",
    archiveOutage,
    linuxFallback = false,
    expiredBudget = false,
    apiAuth = false,
    install,
  }: {
    archive?: ArchiveMode;
    archiveOutage?: Outage;
    linuxFallback?: boolean;
    expiredBudget?: boolean;
    apiAuth?: boolean;
    install?: string;
  } = {},
): Promise<InstallerResult> {
  const root = await Deno.makeTempDir({ prefix: "setup-deno-installer-" });
  try {
    const bin = `${root}/bin`;
    await Deno.mkdir(bin);
    await Deno.mkdir(`${root}/runner-temp`);
    await Deno.writeTextFile(`${bin}/curl`, CURL_STUB, { mode: 0o755 });
    await Deno.writeTextFile(`${bin}/unzip`, UNZIP_STUB, { mode: 0o755 });
    if (linuxFallback) {
      await Deno.writeTextFile(
        `${bin}/uname`,
        '#!/usr/bin/env bash\nif [ "$1" = "-s" ]; then echo Linux; else echo x86_64; fi\n',
        { mode: 0o755 },
      );
    }
    await Deno.writeTextFile(
      `${root}/install.sh`,
      await stubPinnedInstallerScript(install),
    );
    await Deno.writeTextFile(`${root}/github-path`, "");
    // Exporting inside the wrapper keeps the test free of --allow-env.
    await Deno.writeTextFile(
      `${root}/wrapper.sh`,
      [
        "#!/usr/bin/env bash",
        `export PATH="${bin}:\${PATH}"`,
        `export RUNNER_TEMP="${root}/runner-temp"`,
        `export GITHUB_PATH="${root}/github-path"`,
        `export GH_TOKEN="${apiAuth ? "fixture-not-a-credential" : ""}"`,
        `export VF_TEST_EXPECT_AUTH="${apiAuth ? "1" : "0"}"`,
        `export VF_TEST_ARCHIVE_MODE="${archive}"`,
        `export VF_TEST_LINUX_FALLBACK="${
          linuxFallback ? "enabled" : "disabled"
        }"`,
        `export VF_TEST_ARCHIVE_BODY="${STUB_ARCHIVE_BODY}"`,
        `export VF_TEST_ZIP_FAULT="${archiveOutage?.kind ?? "none"}"`,
        `export VF_TEST_ZIP_FAULT_SECONDS="${archiveOutage?.seconds ?? 0}"`,
        ...(expiredBudget
          ? [
            'curl() { local status=0; command curl "$@" || status=$?; if [ "$status" -ne 0 ]; then SECONDS=$((SECONDS + 300)); fi; return "$status"; }',
            "export -f curl",
          ]
          : []),
        `exec bash "${root}/install.sh"`,
        "",
      ].join("\n"),
    );

    const { code, stdout, stderr } = await new Deno.Command("bash", {
      args: [`${root}/wrapper.sh`],
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      code,
      stdout: new TextDecoder().decode(stdout),
      stderr: new TextDecoder().decode(stderr),
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

describe("setup-deno installer resilience", () => {
  it("authenticates only the official API fallback and never logs the token", async () => {
    const result = await runInstaller({
      apiAuth: true,
      linuxFallback: true,
      archiveOutage: { kind: "http-503", seconds: "forever" },
    });
    assertEquals(result.code, 0, result.stderr);
    assertEquals(
      (result.stdout + result.stderr).includes("fixture-not-a-credential"),
      false,
    );
    const install = await installerScript();
    assertEquals(install.includes("--location-trusted"), false);
    const action = await parseYamlFile(ACTION_PATH);
    const steps = asSteps(asRecord(action.runs, "action runs").steps, "steps");
    const step = steps.find((step) => step.name === "Install pinned Deno");
    assert(step);
    assertEquals(
      asRecord(step.env, "installer env").GH_TOKEN,
      "${{ github.token }}",
    );
  });

  it("refuses even an available official fallback after the shared deadline expires", async () => {
    const result = await runInstaller({
      linuxFallback: true,
      expiredBudget: true,
      archiveOutage: { kind: "http-503", seconds: "forever" },
    });
    assert(
      result.code !== 0,
      "expired primary budget must not grant another download window",
    );
    assertStringIncludes(result.stderr, "Failed to download Deno archive");
    assertEquals(result.stdout.includes("deno 2.9.7 (stub)"), false);
  });

  it("bounds the Linux fallback inside the original total deadline without a second retry window", async () => {
    const install = await installerScript();
    const fallback = curlInvocation(
      install,
      "https://api.github.com/repos/denoland/deno/releases/assets/568461950",
    );
    assertStringIncludes(install, "download_deadline=$((SECONDS + 270))");
    assertStringIncludes(
      install,
      "remaining_seconds=$((download_deadline - SECONDS))",
    );
    assertStringIncludes(install, '[ "${version}" != "2.9.7" ]');
    assertStringIncludes(
      install,
      '[ "${archive}" != "deno-x86_64-unknown-linux-gnu.zip" ]',
    );
    assertStringIncludes(install, '[ "${remaining_seconds}" -le 0 ]');
    assertEquals(curlNumber(fallback, "--retry"), 0);
    assertStringIncludes(fallback, '--max-time "${remaining_seconds}"');
    assertStringIncludes(fallback, '--proto "=https"');
    assertStringIncludes(fallback, '--proto-redir "=https"');
    assertStringIncludes(
      install,
      'api_headers=(--header "Accept: application/octet-stream")',
    );
    assertStringIncludes(fallback, '"${api_headers[@]}"');
    assert(
      install.indexOf("actual_sha256=") >
        install.indexOf("releases/assets/568461950"),
    );
  });

  it("recovers a failed canonical Linux download using only the pinned official API asset", async () => {
    const result = await runInstaller({
      linuxFallback: true,
      archiveOutage: { kind: "http-503", seconds: "forever" },
    });
    assertEquals(result.code, 0, result.stderr);
    assertStringIncludes(result.stdout, "deno 2.9.7 (stub)");
    assertStringIncludes(
      result.stderr,
      "Primary Deno download failed; trying the pinned official API asset",
    );
  });

  it("rejects corrupt bytes from the official API fallback before executing Deno", async () => {
    const result = await runInstaller({
      linuxFallback: true,
      archive: "corrupt",
      archiveOutage: { kind: "http-503", seconds: "forever" },
    });
    assert(result.code !== 0);
    assertStringIncludes(result.stderr, "Deno archive checksum mismatch");
    assertEquals(result.stdout.includes("deno 2.9.7 (stub)"), false);
  });

  // The happy path doubles as the single-download contract: the curl stub
  // hard-fails any URL other than the archive, so this passing proves the
  // installer no longer fetches the unpublished checksums.txt manifest or the
  // unpinned same-origin .sha256sum file.
  it("installs a Deno whose archive matches its pinned checksum", async () => {
    const result = await runInstaller();

    assertEquals(
      result.code,
      0,
      `installer must succeed with only the archive download\n${result.stderr}`,
    );
    assertStringIncludes(result.stdout, "deno 2.9.7 (stub)");
  });

  // The point of pinning in-repo: a tampered archive fails no matter what the
  // release origin says about it, because nothing downloaded from that origin
  // can vouch for it.
  it("fails closed when the archive does not match its pinned checksum", async () => {
    const result = await runInstaller({ archive: "corrupt" });

    assert(result.code !== 0, "a tampered archive must fail the job");
    assertStringIncludes(result.stderr, "Deno archive checksum mismatch");
    assertEquals(
      result.stdout.includes("deno 2.9.7 (stub)"),
      false,
      "no Deno may be installed from an unverified archive",
    );
  });

  // The one REQUIRED download. It has no fallback, so the only lever is the
  // retry budget -- and it has to cover what upstream actually does.
  // Merge-queue run 31625521721 died on a required download that got one 503,
  // waited its 2s, then hit a dead connection and quit, 2.0s in.
  it("retries the required archive download through a died connection", async () => {
    const result = await runInstaller({
      archiveOutage: { kind: "transport", seconds: 1 },
    });

    assertEquals(
      result.code,
      0,
      `a dead connection on the archive must be retried, not fatal\n${result.stderr}`,
    );
    assertStringIncludes(result.stdout, "deno 2.9.7 (stub)");
  });

  it(`retries the required archive download across a ${SURVIVABLE_OUTAGE_SECONDS}s upstream outage`, async () => {
    const result = await runInstaller({
      archiveOutage: { kind: "http-503", seconds: SURVIVABLE_OUTAGE_SECONDS },
    });

    assertEquals(
      result.code,
      0,
      `the archive retry window must outlast a ${SURVIVABLE_OUTAGE_SECONDS}s outage\n${result.stderr}`,
    );
    assertStringIncludes(result.stdout, "deno 2.9.7 (stub)");
  });

  // The guard that keeps this from becoming "make CI never fail". The
  // required download has no fallback, so an archive that truly cannot be
  // obtained must still stop the job rather than install an unverified Deno.
  for (const kind of ["http-503", "transport"] as const) {
    it(`still fails when the required archive is never obtainable (${kind})`, async () => {
      const result = await runInstaller({
        archiveOutage: { kind, seconds: "forever" },
      });

      assert(
        result.code !== 0,
        "an unobtainable archive must fail the job",
      );
      assertStringIncludes(
        result.stderr,
        "Failed to download Deno archive for",
      );
      assertEquals(
        result.stdout.includes("deno 2.9.7 (stub)"),
        false,
        "no Deno may be installed when verification inputs are missing",
      );
    });
  }
});

const CHROMIUM_ACTION_PATH = ".github/actions/install-chromium/action.yml";

async function chromiumInstallScript(): Promise<string> {
  const action = await parseYamlFile(CHROMIUM_ACTION_PATH);
  const runs = asRecord(action.runs, `${CHROMIUM_ACTION_PATH}.runs`);
  const step = asSteps(runs.steps, `${CHROMIUM_ACTION_PATH}.runs.steps`).find(
    (entry) => entry.name === "Install Chromium",
  );
  assert(step, "the shared action must install Chromium");
  return String(step.run).replace("${{ inputs.install-command }}", "true");
}

/**
 * Runs the action's install shell with apt locks clear and `timeout` replaced
 * by a function that exits with `status` after `elapsedSeconds` of simulated
 * time, so a test can tell an early SIGKILL from a deadline kill without
 * sleeping.
 */
async function runChromiumInstall(
  { status, elapsedSeconds }: { status: number; elapsedSeconds: number },
): Promise<InstallerResult> {
  const root = await Deno.makeTempDir({ prefix: "install-chromium-" });
  try {
    await Deno.writeTextFile(
      `${root}/install.sh`,
      [
        'sudo() { if [ "$1" = fuser ]; then return 1; fi; cat >/dev/null; }',
        "sleep() { :; }",
        `timeout() { SECONDS=$((SECONDS + ${elapsedSeconds})); return ${status}; }`,
        await chromiumInstallScript(),
      ].join("\n"),
    );
    const { code, stdout, stderr } = await new Deno.Command("bash", {
      args: [`${root}/install.sh`],
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      code,
      stdout: new TextDecoder().decode(stdout),
      stderr: new TextDecoder().decode(stderr),
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

describe("install-chromium failure diagnosis", () => {
  it("names the install deadline when timeout reports exit 124", async () => {
    const result = await runChromiumInstall({
      status: 124,
      elapsedSeconds: 240,
    });
    assertEquals(result.code, 124);
    assertStringIncludes(result.stdout, "exceeded 4m (stalled download");
  });

  it("names the install deadline when the deadline kill escalates to exit 137", async () => {
    const result = await runChromiumInstall({
      status: 137,
      elapsedSeconds: 255,
    });
    assertEquals(result.code, 137);
    assertStringIncludes(result.stdout, "exceeded 4m (stalled download");
  });

  it("reports an early SIGKILL as forced termination, not a deadline expiry", async () => {
    const result = await runChromiumInstall({ status: 137, elapsedSeconds: 0 });
    assertEquals(result.code, 137);
    assertEquals(result.stdout.includes("exceeded"), false, result.stdout);
    assertStringIncludes(result.stdout, "was killed (exit 137) after 0s");
    assertStringIncludes(result.stdout, "possibly the OOM killer");
  });
});

describe("setup-deno CI contract", () => {
  it("skips only valid reusable-workflow jobs without steps", () => {
    assertEquals(
      stepsForSetupScan(
        { uses: "./.github/workflows/reusable.yml" },
        "local reusable job",
      ),
      [],
    );
    assertEquals(
      stepsForSetupScan(
        {
          uses: "veryfront/veryfront-code/.github/workflows/reusable.yml@main",
        },
        "owner reusable job",
      ),
      [],
    );
    assertThrows(
      () => stepsForSetupScan({ "runs-on": "ubuntu-latest" }, "ordinary job"),
      Error,
      "ordinary job.steps must be an array",
    );
    assertThrows(
      () =>
        stepsForSetupScan(
          { uses: "actions/checkout@v7" },
          "invalid job-level action",
        ),
      Error,
      "invalid job-level action.steps must be an array",
    );
    assertThrows(
      () =>
        stepsForSetupScan(
          { uses: "./.github/workflows/nested/reusable.yml" },
          "invalid local reusable job",
        ),
      Error,
      "invalid local reusable job.steps must be an array",
    );
    assertThrows(
      () =>
        stepsForSetupScan(
          { uses: "./.github/workflows/reusable.yml", steps: "invalid" },
          "malformed reusable job",
        ),
      Error,
      "malformed reusable job.steps must be an array",
    );
  });

  it("uses a pinned cache and bounded, frozen dependency warming", async () => {
    const action = await parseYamlFile(ACTION_PATH);
    const runs = asRecord(action.runs, `${ACTION_PATH}.runs`);
    const steps = asSteps(runs.steps, `${ACTION_PATH}.runs.steps`);

    const cacheStep = steps.find((step) => step.uses === CACHE_RESTORE_ACTION);
    assert(
      cacheStep,
      "setup-deno must use the pinned restore-only cache action",
    );
    const cacheEnv = asRecord(cacheStep.env, "cache step env");
    assertEquals(cacheEnv.SEGMENT_DOWNLOAD_TIMEOUT_MINS, "2");
    const cacheInputs = asRecord(cacheStep.with, "cache step inputs");
    const cacheKey = String(cacheInputs.key);
    assertStringIncludes(cacheKey, "${{ runner.os }}");
    assertStringIncludes(cacheKey, "${{ runner.arch }}");
    assertStringIncludes(cacheKey, "2.9.7");
    assertStringIncludes(cacheKey, "veryfront-deno-v2-");
    for (
      const dependencyInput of [
        "'deno.lock'",
        "'scripts/deno.lock'",
        "'deno.json'",
        "'**/deno.json'",
      ]
    ) {
      assertStringIncludes(cacheKey, dependencyInput);
    }
    assertStringIncludes(String(cacheInputs.path), "runner.temp");

    const saveStep = steps.find((step) => step.uses === CACHE_SAVE_ACTION);
    assert(saveStep, "setup-deno must use the pinned save-only cache action");
    assertEquals(
      String(saveStep.if),
      "inputs.warm-cache == 'true' && inputs.warm-redis-cache == 'true' && steps.deno-cache.outputs.cache-hit != 'true'",
    );
    const saveInputs = asRecord(saveStep.with, "cache save inputs");
    assertEquals(
      saveInputs.key,
      "${{ steps.deno-cache.outputs.cache-primary-key }}",
    );

    const installStep = steps.find((step) =>
      step.name === "Install pinned Deno"
    );
    assert(installStep, "setup-deno must install Deno explicitly");
    const install = String(installStep.run);
    assertStringIncludes(install, 'version="2.9.7"');
    assertStringIncludes(install, "--remove-on-error");
    assertStringIncludes(
      install,
      "https://github.com/denoland/deno/releases/download/v${version}/${archive}",
    );
    // Fail closed: the expected archive digests are pinned in the repository,
    // so the release origin is never trusted to vouch for its own bytes. No
    // checksum may be downloaded at all — Deno publishes no checksums.txt
    // manifest (the URL 404s on every real release), and the per-archive
    // .sha256sum assets ship from the same origin as the archives themselves,
    // so fetching either would add no integrity. Both allowed URLs serve the
    // same pinned archive; neither can replace its local checksum anchor.
    assertEquals(
      install.match(/https:\/\/[^\s"']+/g),
      [
        "https://github.com/denoland/deno/releases/download/v${version}/${archive}",
        "https://api.github.com/repos/denoland/deno/releases/assets/568461950",
      ],
      "only the pinned archive and its pinned official API asset may be downloaded",
    );
    assertEquals(
      install.includes("falling back"),
      false,
      "checksum verification must have no fallback path",
    );
    for (
      const target of [
        "x86_64-unknown-linux-gnu",
        "aarch64-unknown-linux-gnu",
        "x86_64-apple-darwin",
        "aarch64-apple-darwin",
        "x86_64-pc-windows-msvc",
        "aarch64-pc-windows-msvc",
      ]
    ) {
      assertMatch(
        install,
        new RegExp(
          `deno-${target}\\.zip\\)\\s*\\n\\s*archive_sha256="[0-9a-f]{64}"`,
        ),
        `the installer must pin a digest for deno-${target}.zip`,
      );
    }
    assertStringIncludes(
      install,
      "No pinned checksum for ${archive}",
      "an archive without a pinned digest must fail closed",
    );
    // Every checksum backend must read the file on stdin. Passing the path as an
    // argument makes GNU sha256sum/shasum escape filenames containing a backslash
    // by prefixing the output line with a literal "\", which corrupts the parsed
    // digest on Windows runners, where RUNNER_TEMP is always a backslash-separated
    // path and so always triggers the escaping.
    assertStringIncludes(install, 'sha256sum < "$1" | awk');
    assertStringIncludes(install, 'shasum -a 256 < "$1" | awk');
    assertStringIncludes(install, 'openssl dgst -sha256 < "$1" | awk');
    assertStringIncludes(
      install,
      'update(fs.readFileSync(0)).digest(\'hex\'))" < "$1"',
    );
    for (
      const argvForm of [
        'sha256sum "${',
        'shasum -a 256 "${',
        'openssl dgst -sha256 "${',
        "fs.readFileSync(process.argv[1])",
      ]
    ) {
      assertEquals(
        install.includes(argvForm),
        false,
        `checksums must be computed from stdin, not "${argvForm}" (breaks on Windows paths)`,
      );
    }
    assertStringIncludes(
      install,
      'actual_sha256="$(compute_sha256 "${zip_path}")"',
    );
    assertStringIncludes(
      install,
      'if [ "${actual_sha256}" != "${archive_sha256}" ]',
    );
    assertStringIncludes(
      install,
      "Failed to download Deno archive for ${archive}",
    );
    assertEquals(
      /\bnpm\b/.test(install),
      false,
      "the installer must not fall back to npm",
    );

    const redisWarm = steps.find((step) =>
      step.name === "Warm Redis module cache"
    );
    const dependencyWarm = steps.find((step) =>
      step.name === "Warm esm.sh cache"
    );
    assert(redisWarm && dependencyWarm, "both warm-cache steps must exist");

    const templateManifestGenerator = steps.find((step) => {
      const command = String(step.run ?? "");
      return command.includes("generate-templates-manifest.ts") ||
        /\bdeno task generate(?::manifests)?\b/.test(command);
    });
    assertEquals(
      templateManifestGenerator,
      undefined,
      "setup-deno must not regenerate committed template manifests before CI checks drift",
    );

    for (
      const [name, step, deadline, expectedCondition] of [
        [
          "Redis",
          redisWarm,
          "2m",
          "inputs.warm-redis-cache == 'true' && steps.deno-cache.outputs.cache-hit != 'true'",
        ],
        [
          "dependency",
          dependencyWarm,
          "3m",
          "inputs.warm-cache == 'true' && steps.deno-cache.outputs.cache-hit != 'true'",
        ],
      ] as const
    ) {
      const condition = String(step.if);
      const command = String(step.run);
      assertEquals(condition, expectedCondition);
      assertMatch(
        command,
        new RegExp(`timeout[^\\n]+${deadline}`),
        `${name} warming must have a process deadline`,
      );
      assertStringIncludes(command, "deno cache --frozen");
      assertEquals(command.includes("--reload"), false);
      assertEquals(command.includes("|| true"), false);
    }
  });

  it("budgets the required Deno download for a real upstream outage", async () => {
    const install = await installerScript();
    const invocation = curlInvocation(install, '${archive}"');

    // curl only treats 5xx and timeouts as transient. A dead connection is
    // exit 56 and a rate-limited 403 is exit 22, and plain --retry abandons
    // both immediately -- which is how run 31625521721 gave up on a required
    // download after 2.0s with 4 of its 5 retries unspent.
    assertStringIncludes(
      invocation,
      "--retry-all-errors",
      "the archive download must retry transport failures, not only 5xx",
    );
    // Without this a failed transfer leaves a partial file that the next
    // step would happily read as an archive.
    assertStringIncludes(
      invocation,
      "--remove-on-error",
      "the archive download must not leave a partial file behind",
    );
    // The release URL redirects; --location must never be allowed to follow
    // that redirect onto an insecure protocol.
    assertStringIncludes(
      invocation,
      '--proto "=https"',
      "the archive download must be pinned to HTTPS",
    );
    assertStringIncludes(
      invocation,
      '--proto-redir "=https"',
      "the archive download must only follow HTTPS redirects",
    );

    const retries = curlNumber(invocation, "--retry");
    const retryDelay = curlNumber(invocation, "--retry-delay");
    const retryWindow = curlNumber(invocation, "--retry-max-time");
    const maxTime = curlNumber(invocation, "--max-time");

    assert(
      retryWindow > SURVIVABLE_OUTAGE_SECONDS,
      `the archive retry window (${retryWindow}s) must outlast a ${SURVIVABLE_OUTAGE_SECONDS}s outage`,
    );
    // The window is only real if the retry count can reach the end of it;
    // otherwise the count silently becomes the binding constraint again.
    assert(
      retries * retryDelay >= retryWindow,
      `the archive retry count (${retries} x ${retryDelay}s) must be able to fill its ${retryWindow}s window`,
    );
    // A new retry may start at the very end of the window and then run for a
    // full per-transfer deadline.
    const worstCaseSeconds = retryWindow + maxTime;

    assert(
      worstCaseSeconds <=
        TIGHTEST_SETUP_JOB_MINUTES * 60 - DOWNLOAD_FAILURE_MARGIN_SECONDS,
      `an unreachable upstream must fail inside the tightest setup-deno job with ${DOWNLOAD_FAILURE_MARGIN_SECONDS}s to spare; budget is ${worstCaseSeconds}s`,
    );
  });

  it("discovers setup-deno callers through parsed workflow YAML", async () => {
    await withWorkflowFile(
      "zz-setup-deno-quoted.test.yml",
      `
name: quoted setup-deno contract
jobs:
  quoted:
    if: \${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}
    runs-on: ubuntu-latest
    steps:
      - uses: "./.github/actions/setup-deno"
        timeout-minutes: 5
`,
      async (path) => {
        const workflowPaths = await workflowPathsUsingSetupDeno();
        assert(
          workflowPaths.includes(path),
          "quoted setup-deno callers must be discovered from parsed YAML",
        );
      },
    );
  });

  it("uses one complete cache producer, caps setup, and excludes fork PRs", async () => {
    const workflowPaths = await workflowPathsUsingSetupDeno();
    assert(
      workflowPaths.length > 0,
      "at least one workflow must use setup-deno",
    );

    let setupCalls = 0;
    let cacheProducerCalls = 0;
    let tightestSetupJobMinutes = Number.POSITIVE_INFINITY;
    for (const path of workflowPaths) {
      const workflow = await parseYamlFile(path);
      const jobs = asRecord(workflow.jobs, `${path}.jobs`);
      for (const [jobName, value] of Object.entries(jobs)) {
        const job = asRecord(value, `${path}.jobs.${jobName}`);
        const steps = stepsForSetupScan(job, `${path}.jobs.${jobName}`);
        const setupSteps = steps.filter((step) => step.uses === LOCAL_ACTION);
        for (const step of setupSteps) {
          setupCalls++;
          const inputs = asRecord(step.with ?? {}, "setup inputs");
          // Only the job that warms BOTH the dependency graph and the Redis
          // cache is the complete cache producer; other jobs may warm the
          // dependency cache alone as consumers.
          const matrixCacheProducer = inputs["warm-redis-cache"] ===
            "${{ matrix.shard == 1 }}";
          if (matrixCacheProducer) {
            assertEquals(jobName, CACHE_PRODUCER_JOB);
            assertEquals(
              asRecord(
                asRecord(job.strategy, "producer strategy").matrix,
                "producer matrix",
              ).shard,
              [1, 2, 3, 4, 5, 6],
              "only shard 1 may warm the complete cache",
            );
          }
          const isCompleteCacheProducer = inputs["warm-cache"] === "true" &&
            (inputs["warm-redis-cache"] === "true" || matrixCacheProducer);

          if (isCompleteCacheProducer) {
            cacheProducerCalls++;
            assertEquals(path, `${WORKFLOWS_DIR}/cicd.yml`);
            assertEquals(jobName, CACHE_PRODUCER_JOB);
          }

          assertEquals(
            step["timeout-minutes"],
            isCompleteCacheProducer
              ? MAX_CACHE_SETUP_MINUTES
              : MAX_SETUP_MINUTES,
            `${path} ${jobName} setup-deno must leave time for job work`,
          );
          if (isCompleteCacheProducer) {
            const runners = String(job["runs-on"]).match(
              /\b(ubuntu|windows|macos)-[\w.-]+/g,
            ) ?? [];
            assert(
              runners.length > 0 &&
                runners.every((runner) => runner.startsWith("ubuntu-")),
              `${path} ${jobName} uses the Linux timeout command while warming`,
            );
          }
        }

        if (setupSteps.length > 0) {
          assertStringIncludes(
            String(job.if),
            "github.event.pull_request.head.repo.full_name == github.repository",
            `${path} ${jobName} must not run repository code or save caches for fork PRs`,
          );
          tightestSetupJobMinutes = Math.min(
            tightestSetupJobMinutes,
            // GitHub's default job timeout when a job declares none.
            Number(job["timeout-minutes"] ?? 360),
          );
        }
      }
    }

    assert(setupCalls > 0, "setup-deno workflow calls must be inspected");
    assertEquals(
      cacheProducerCalls,
      1,
      "exactly one job may pre-warm and save the complete dependency graph",
    );
    // Keeps the download retry budget honest: it is sized against the shortest
    // job that has to absorb it, so shortening a job here must be a deliberate
    // change there too.
    assertEquals(
      tightestSetupJobMinutes,
      TIGHTEST_SETUP_JOB_MINUTES,
      "the Deno download retry budget is sized against the tightest setup-deno job",
    );

    const cicd = await parseYamlFile(`${WORKFLOWS_DIR}/cicd.yml`);
    const ci = { ...cicd, jobs: await inlinePublicPoolJobs(cicd) };
    const ciJob = asRecord(asRecord(ci.jobs, "cicd jobs").ci, "ci job");
    const ciRunStep = asSteps(ciJob.steps, "ci steps").find((step) =>
      step.name === "Run ${{ matrix.check }}"
    );
    assert(ciRunStep, "ci matrix job must run the requested check");
    assertStringIncludes(
      String(ciRunStep.run),
      '.tasks["lint:ci"].split(" && ")',
      "the lint shard must derive its checks from the local lint:ci task",
    );
    assertStringIncludes(
      String(ciRunStep.run),
      'chain.filter((command) => command !== check).join(" && ")',
      "only the parallel test typecheck may move out of lint",
    );
    assertStringIncludes(
      String(ciRunStep.run),
      "chain.filter((command) => command === check).length !== 1",
      "the split must fail closed when the local task shape changes",
    );
    assertStringIncludes(
      String(ciRunStep.run),
      'const check = "deno task lint:test-typecheck";',
    );
    assertMatch(
      String(ciRunStep.run),
      /^\s*test-typecheck\) deno task lint:test-typecheck ;;$/m,
      "the parallel leg must run the unchanged test typecheck ratchet",
    );
    const matrix = asRecord(
      asRecord(ciJob.strategy, "ci strategy").matrix,
      "ci matrix",
    );
    assertEquals(matrix.check, [
      "test-layout",
      "format",
      "lint",
      "typecheck",
      "test-typecheck",
      "scripts",
    ]);
    assertEquals(
      ciJob.needs,
      ["tested-run"],
      "source checks must start in parallel after the tested-run decision",
    );
    assertMatch(
      String(ciRunStep.run),
      /^\s*format\) deno task fmt:check ;;$/m,
      "the format shard must delegate to the fmt:check task",
    );

    const tasks = asRecord(
      asRecord(JSON.parse(await Deno.readTextFile("deno.json")), "deno.json")
        .tasks,
      "deno.json tasks",
    );
    const lintChain = expandTaskChain(String(tasks["lint:ci"]));
    const workflowTests = lintChain.find((command) =>
      command.includes("scripts/ci/setup-deno-workflow.test.ts")
    );
    assert(workflowTests, "the lint shard must run the setup workflow tests");
    assertStringIncludes(
      workflowTests,
      "--allow-read --allow-write --allow-run=bash,node scripts/ci/setup-deno-workflow.test.ts",
      "workflow fixtures need temporary files, Bash for the installer and Node for the coverage observer",
    );
    assertEquals(
      workflowTests.split(" ").includes(
        "tests/integration/ci/merge-quality-gate-workflow.test.ts",
      ),
      true,
      "the coverage observer fixture must run with the workflow test permissions",
    );
    assertStringIncludes(
      String(tasks["lint:ci"]),
      "--allow-run=bash,/bin/bash,node,npm,tar,deno",
      "required lint shard must allow the artifact test to launch pinned Deno from PATH",
    );
    assertStringIncludes(
      String(tasks["lint:ci"]),
      "scripts/ci/publish-npm-packages.test.ts",
      "the lint shard must execute the npm publish script regression tests",
    );
    assertStringIncludes(
      String(tasks["lint:ci"]),
      "deno task build:proxy-lock",
      "the lint shard must regenerate the committed proxy dependency lock",
    );
    assertStringIncludes(
      String(tasks["lint:ci"]),
      "git diff --exit-code -- scripts/build/proxy-deno.lock",
      "the lint shard must fail when the committed proxy dependency lock is stale",
    );
    assertStringIncludes(
      String(tasks["test:ci:npm-compatibility-artifact"]),
      "--allow-run=npm,tar,bash,deno",
      "the dedicated artifact task must allow the artifact test to launch pinned Deno from PATH",
    );
    assertStringIncludes(
      String(tasks["lint:ci"]),
      "deno task docs:api-reference:check",
      "the lint shard owns the generated API reference staleness check",
    );
    // `docs:validate` is a local task. These two of its checks once failed on
    // main for weeks because no CI job ran them.
    for (
      const command of [
        "deno run --allow-read scripts/docs/validate-api-reference.ts",
        "deno task docs:check-links",
      ]
    ) {
      assertEquals(
        lintChain.filter((entry) => entry === command).length,
        1,
        `the lint shard must run "${command}" once`,
      );
      assertStringIncludes(
        String(tasks["docs:validate"]),
        command === "deno task docs:check-links"
          ? String(tasks["docs:check-links"])
          : command,
        `docs:validate must keep running "${command}"`,
      );
    }
    // These lints are part of `verify:quick`, which no CI job runs. Without
    // them in the lint shard, new violations merge unnoticed.
    for (
      const command of [
        "deno task lint:cli-boundary",
        "deno task lint:style",
        "deno task lint:wildcard-exports",
        "deno task lint:barrel-jsdoc",
        "deno task lint:ban-zod",
      ]
    ) {
      assertEquals(
        lintChain.filter((entry) => entry === command).length,
        1,
        `the lint shard must run "${command}" once`,
      );
      assertEquals(
        expandTaskChain(String(tasks["verify:quick"])).includes(command),
        true,
        `verify:quick must keep running "${command}"`,
      );
    }

    const coverageShards = asRecord(
      asRecord(ci.jobs, "cicd jobs")["coverage-shards"],
      "coverage-shards job",
    );
    assertEquals(coverageShards["timeout-minutes"], 20);
    const coverageSetup = asSteps(
      coverageShards.steps,
      "coverage-shards steps",
    ).find((step) => step.uses === LOCAL_ACTION);
    assert(coverageSetup, "coverage shards must use setup-deno");
    assertEquals(coverageSetup["timeout-minutes"], MAX_SETUP_MINUTES);
    const coverageSteps = asSteps(
      coverageShards.steps,
      "coverage-shards steps",
    );
    const setupIndex = coverageSteps.findIndex((step) =>
      step.uses === LOCAL_ACTION
    );
    const coverageRunIndex = coverageSteps.findIndex((step) =>
      step.name === "Run unit coverage shard"
    );
    assert(
      setupIndex >= 0 && setupIndex < coverageRunIndex,
      "checked-out setup-deno must provide coverage runtime prerequisites before tests",
    );
    assert(
      !coverageSteps.some((step) =>
        String(step.uses).startsWith("actions/setup-node@")
      ),
      "coverage npm bootstrap belongs in the checked-out composite, not the main-pinned workflow",
    );
    const setupAction = await parseYamlFile(ACTION_PATH);
    const setupActionSteps = asSteps(
      asRecord(setupAction.runs, "setup-deno runs").steps,
      "setup-deno steps",
    );
    const nodeSetup = setupActionSteps.find((step) =>
      String(step.uses).startsWith("actions/setup-node@")
    );
    assert(
      nodeSetup,
      "checked-out setup-deno must provide Node and npm for coverage shards",
    );
    assertEquals(
      nodeSetup.if,
      "${{ github.job == 'coverage-shards' }}",
      "only coverage jobs receive the extra runtime; main-pinned runner routing stays unchanged",
    );
    assertEquals(
      nodeSetup.uses,
      "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
    );
    const nodeOptions = asRecord(nodeSetup.with, "coverage Node setup options");
    assertEquals(nodeOptions["node-version"], "24");
    assertEquals(nodeOptions["package-manager-cache"], false);

    const chromiumAction = await parseYamlFile(
      ".github/actions/install-chromium/action.yml",
    );
    const chromiumRuns = asRecord(
      chromiumAction.runs,
      "install-chromium runs",
    );
    const chromiumInstall = asSteps(
      chromiumRuns.steps,
      "install-chromium steps",
    ).find((step) => step.name === "Install Chromium");
    assert(chromiumInstall, "the shared action must install Chromium");
    const install = String(chromiumInstall.run);
    const chromiumAptSetup = asSteps(
      chromiumRuns.steps,
      "install-chromium steps",
    ).find((step) =>
      step.name === "Configure apt sources, retries, and mirrors"
    );
    assert(chromiumAptSetup, "the shared action must configure apt sources");
    const aptSetup = String(chromiumAptSetup.run);
    assertStringIncludes(
      aptSetup,
      "-e 's|[[:alpha:]]*://azure.archive.ubuntu.com/ubuntu|https://archive.ubuntu.com/ubuntu|g'",
    );
    assertStringIncludes(
      aptSetup,
      "-e 's|[[:alpha:]]*://security.ubuntu.com/ubuntu|https://archive.ubuntu.com/ubuntu|g'",
    );
    assertEquals(
      aptSetup.includes("http://"),
      false,
      "APT mirror rewrites must not contain clear-text HTTP URLs",
    );
    // Runner images route the archive through `mirror+file:` lists whose
    // first entry is the azure mirror; rewriting only the sources files left
    // that mirror in charge when it throttled .deb downloads.
    assertStringIncludes(aptSetup, "mirror\\+file:");
    assertStringIncludes(
      aptSetup,
      "for apt_file in ${apt_source_files} ${mirror_lists}; do",
    );
    for (
      const expected of [
        'for attempt in $(seq 1 "${install_attempts}")',
        '--kill-after="${install_kill_grace_seconds}s" "${install_timeout_minutes}m"',
        'for _ in $(seq 1 "${apt_lock_attempts}")',
        'sleep "${apt_lock_sleep_seconds}"',
        'sleep "${retry_backoff_seconds}"',
      ]
    ) {
      assertStringIncludes(install, expected);
    }
    assertStringIncludes(install, "::error title=Chromium install::");
    assert(
      shellInteger(install, "install_attempts") >= 3,
      "a single throttled mirror must not consume the whole step budget",
    );
    assertEquals(install.includes("apt-get clean"), false);
    assertEquals(install.includes("rm -rf /var/lib/apt/lists"), false);

    const attempts = shellInteger(install, "install_attempts");
    const installSeconds = shellInteger(
      install,
      "install_timeout_minutes",
    ) * 60;
    const installKillGrace = shellInteger(
      install,
      "install_kill_grace_seconds",
    );
    const aptLockSeconds = shellInteger(install, "apt_lock_attempts") *
      shellInteger(install, "apt_lock_sleep_seconds");
    const backoffSeconds = shellInteger(install, "retry_backoff_seconds");
    const worstCaseSeconds = attempts *
        (aptLockSeconds + installSeconds + installKillGrace) +
      (attempts - 1) * backoffSeconds;
    assert(
      worstCaseSeconds <=
        CHROMIUM_STEP_MINUTES * 60 - CHROMIUM_OVERHEAD_MARGIN_SECONDS,
      `Chromium retries need at least ${CHROMIUM_OVERHEAD_MARGIN_SECONDS}s of outer-step overhead margin; budget is ${worstCaseSeconds}s`,
    );

    for (const jobName of ["tests-e2e-rsc-browser", "tests-binary-e2e"]) {
      const job = asRecord(
        asRecord(ci.jobs, "cicd jobs")[jobName],
        jobName,
      );
      const chromiumStep = asSteps(job.steps, `${jobName} steps`).find(
        (step) => step.uses === "./.github/actions/install-chromium",
      );
      assert(
        chromiumStep,
        `${jobName} must install Chromium via the shared action`,
      );
      assertEquals(
        chromiumStep["timeout-minutes"],
        CHROMIUM_STEP_MINUTES,
        `${jobName} Chromium provisioning needs a total step deadline`,
      );
    }
  });
});

it("public release upload uses an isolated token after publisher artifacts are ready", async () => {
  const workflow = await parseYamlFile(`${WORKFLOWS_DIR}/cicd.yml`);
  const jobs = asRecord(workflow.jobs, "jobs");
  const release = asRecord(jobs.release, "release");
  assertEquals(
    JSON.stringify(release).includes("actions/create-github-app-token@"),
    false,
    "the stable package publisher must not receive the public release token",
  );
  const uploader = asRecord(
    jobs["publish-public-release"],
    "publish-public-release",
  );
  const steps = asSteps(uploader.steps, "public release steps");
  const download = steps.findIndex((step) =>
    String(step.uses).startsWith("actions/download-artifact@")
  );
  const upload = steps.findIndex((step) =>
    step.name === "Create GitHub releases"
  );
  assert(download >= 0 && upload > download);
  const uploadEnv = asRecord(steps[upload].env, "release upload env");
  const tokenReference = String(uploadEnv.GH_TOKEN);
  const freshToken = steps.findIndex((step, index) =>
    index > download && index < upload &&
    String(step.uses).startsWith("actions/create-github-app-token@") &&
    tokenReference === `\${{ steps.${step.id}.outputs.token }}`
  );
  assert(
    freshToken > download,
    "the App token must be minted only on the isolated public uploader",
  );
  const tokenInputs = asRecord(
    steps[freshToken].with,
    "release upload token inputs",
  );
  assertEquals(tokenInputs["permission-contents"], "write");
  assertEquals(tokenInputs.owner, "veryfront");
  assertEquals(String(tokenInputs.repositories).trim(), "veryfront");
});

describe("parallel integration workflow contract", () => {
  it("keeps the six-shard root and CLI inventories complete and disjoint", async () => {
    const suites = [
      "integration:legacy-tests-root",
      "integration:cli",
    ] as const;
    const full = await Promise.all(
      suites.map((suite) => planSuiteFiles({ suite })),
    );
    const shards = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((index) => planIntegrationShard({ index, total: 6 })),
    );
    const files = shards.flatMap((plans) =>
      plans.flatMap((plan) => plan.files)
    );
    assertEquals(
      files.length,
      new Set(files).size,
      "shards must never overlap",
    );
    assertEquals(
      files.toSorted(),
      full.flatMap((plan) => plan.files).toSorted(),
      "shards must run every original root and CLI test",
    );
    for (const suite of suites) {
      assertEquals(
        shards.flatMap((plans) =>
          plans.filter((plan) => plan.suite === suite).flatMap((plan) =>
            plan.files
          )
        ).toSorted(),
        full.find((plan) => plan.suite === suite)!.files.toSorted(),
        `${suite} must retain its original execution profile`,
      );
    }
    assert(
      shards.every((plans) => plans.some((plan) => plan.files.length > 0)),
    );
  });

  it("runs six complete shards through the existing suite profiles without retries", async () => {
    const workflow = await parseYamlFile(`${WORKFLOWS_DIR}/cicd.yml`);
    const jobs = asRecord(workflow.jobs, "jobs");
    const job = asRecord(jobs["tests-integration"], "integration shards");
    const strategy = asRecord(job.strategy, "integration strategy");
    assertEquals(
      strategy["fail-fast"],
      "${{ github.event_name == 'merge_group' || github.event_name == 'pull_request' }}",
    );
    assertEquals(asRecord(strategy.matrix, "integration matrix").shard, [
      1,
      2,
      3,
      4,
      5,
      6,
    ]);
    assertEquals(job.name, "tests (integration shard ${{ matrix.shard }}/6)");
    assertEquals(job.needs, ["tested-run"]);
    const steps = asSteps(job.steps, "integration steps");
    assert(!steps.some((step) => String(step.uses).includes("retry")));
    const runner = steps.find((step) => step.name === "Run integration shard");
    assert(runner);
    assertEquals(
      asRecord(runner.env, "shard env").INTEGRATION_SHARD,
      "${{ matrix.shard }}",
    );
    for (
      const required of [
        "planIntegrationShard({ index, total: 6 })",
        "for (const { suite, files: selected } of plans)",
        "DENO_SUITE_PROFILES[suite]",
        "if (selected.length === 0) continue;",
        "partitionDenoSuiteFiles(selected, profile.maxFilesPerProcess)",
        "buildDenoSuiteCommandArgs(suite, files",
        "shouldRunDenoBatchInParallel(profile.parallel, files)",
        "buildTestProcessEnv(Deno.env.toObject(), profile.env)",
        "clearEnv: true",
        "if (!status.success) Deno.exit(status.code)",
      ]
    ) assertStringIncludes(String(runner.run), required);
    assert(
      String(runner.run).indexOf("if (selected.length === 0) continue;") <
        String(runner.run).indexOf("partitionDenoSuiteFiles(selected"),
      "empty profiles must not spawn Deno without positional test files",
    );
    assert(steps.some((step) => step.run === "deno task generate"));
    const nodeDependencies = steps.find((step) =>
      step.name === "Install Node resolver test dependencies"
    );
    assert(
      nodeDependencies,
      "all shards need dependencies for nested Node executor tests",
    );
    assertEquals(nodeDependencies.if, undefined);
    for (
      const name of [
        "Run Node cache-link compatibility tests",
        "Run Node egress transport tests",
      ]
    ) {
      const step = steps.find((step) => step.name === name);
      assert(step, `must preserve ${name}`);
      assertEquals(
        step.if,
        "${{ matrix.shard == 2 }}",
        `${name} must execute once`,
      );
    }
    const setup = steps.find((step) => step.uses === LOCAL_ACTION);
    assert(setup);
    assertEquals(
      asRecord(setup.with, "setup inputs")["warm-redis-cache"],
      "${{ matrix.shard == 1 }}",
    );
  });

  it("keeps the required integration check fail closed for every non-success shard result", async () => {
    const workflow = await parseYamlFile(`${WORKFLOWS_DIR}/cicd.yml`);
    const jobs = asRecord(workflow.jobs, "jobs");
    const gate = asRecord(jobs.tests, "required integration gate");
    assertEquals(gate.name, "tests (integration)");
    assertEquals(gate.needs, ["tested-run", "tests-integration"]);
    assertEquals(
      gate.if,
      "${{ always() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) }}",
    );
    const step = asSteps(gate.steps, "gate steps")[0];
    assertEquals(
      asRecord(step.env, "gate env").INTEGRATION_RESULT,
      "${{ needs.tests-integration.result }}",
    );
    for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
      const output = await new Deno.Command("bash", {
        args: ["-c", String(step.run)],
        env: { INTEGRATION_RESULT: result },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(output.success, result === "success", result);
    }
    assertEquals(
      asRecord(step.env, "gate env").REUSED_RUN_ID,
      "${{ needs.tested-run.outputs.reuse == 'true' && needs.tested-run.outputs.run_id || '' }}",
    );
    for (const result of ["success", "skipped", "failure", "cancelled"]) {
      const output = await new Deno.Command("bash", {
        args: ["-c", String(step.run)],
        env: { INTEGRATION_RESULT: result, REUSED_RUN_ID: "36825693208" },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(
        output.success,
        result === "success" || result === "skipped",
        `reused ${result}`,
      );
    }
    const mergeGate = asRecord(jobs["quality-gate-merge"], "merge gate");
    assert(Array.isArray(mergeGate.needs));
    assert(mergeGate.needs.includes("ci") && mergeGate.needs.includes("tests"));
  });
});

// GHSA-9xg4-qhm4-g43w: default/zero checks must still run Miller-Rabin rounds.
// These synthetic composites exercise the compiler runtime without network or credentials.
describe("compiler runtime security", () => {
  const composite = 17881n * 17891n;
  function checkPrimeAsync(checks?: number): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const callback = (error: Error | null, result: boolean) => {
        if (error) reject(error);
        else resolve(result);
      };
      if (checks === undefined) checkPrime(composite, callback);
      else checkPrime(composite, { checks }, callback);
    });
  }

  it("rejects a composite with the synchronous default", () => {
    assertEquals(checkPrimeSync(composite), false);
  });
  it("rejects a composite with synchronous zero checks", () => {
    assertEquals(checkPrimeSync(composite, { checks: 0 }), false);
  });
  it("rejects a composite with the asynchronous default", async () => {
    assertEquals(await checkPrimeAsync(), false);
  });
  it("rejects a composite with asynchronous zero checks", async () => {
    assertEquals(await checkPrimeAsync(0), false);
  });
  it("still accepts a known prime", () => {
    assertEquals(checkPrimeSync(17881n), true);
  });
});

async function bunInstallerScript(): Promise<string> {
  const workflow = await parseYamlFile(".github/workflows/ci-public-pool.yml");
  const jobs = asRecord(workflow.jobs, "public jobs");
  const scripts = ["tests-bun", "tests-runtime-critical-flow"].map((name) => {
    const steps = asSteps(asRecord(jobs[name], name).steps, name);
    const step = steps.find((step) => step.name === "Install pinned Bun");
    assert(
      step,
      `${name} must embed its pinned installer for older caller checkouts`,
    );
    return String(step.run);
  });
  assertEquals(scripts[0], scripts[1]);
  return scripts[0];
}

async function runBunInstaller(
  mode: "ok" | "corrupt" | "transport" | "version",
) {
  const root = await Deno.makeTempDir({ prefix: "setup-bun-proof-" });
  try {
    const bin = `${root}/bin`;
    await Deno.mkdir(`${root}/package/bin`, { recursive: true });
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      `${root}/package/bin/bun`,
      `#!/usr/bin/env bash\necho '${mode === "version" ? "9.9.9" : "1.4.0"}'\n`,
      { mode: 0o755 },
    );
    const packed = await new Deno.Command("bash", {
      args: [
        "-c",
        'tar -czf "$1" -C "$2" package/bin/bun',
        "fixture",
        `${root}/fixture.tgz`,
        root,
      ],
    }).output();
    assertEquals(packed.code, 0);
    const bytes = await Deno.readFile(`${root}/fixture.tgz`);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const digest = Array.from(hash).map((v) => v.toString(16).padStart(2, "0"))
      .join("");
    const script = (await bunInstallerScript()).replace(
      "1e812bd440362ae0a7f99f340a4d1202a1ed6c8e97553c820ffbb6445e576a65",
      digest,
    );
    await Deno.writeTextFile(`${root}/install.sh`, script);
    await Deno.writeTextFile(
      `${bin}/uname`,
      '#!/usr/bin/env bash\nif [ "$1" = -s ]; then echo Linux; else echo x86_64; fi\n',
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${bin}/curl`,
      `#!/usr/bin/env bash
set -eu
case "$*" in *https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-1.4.0.tgz*) ;; *) exit 99 ;; esac
${mode === "transport" ? "exit 22" : ""}
while [ "$1" != --output ]; do shift; done
${
        mode === "corrupt"
          ? 'printf tampered > "$2"'
          : `cp '${root}/fixture.tgz' "$2"`
      }
`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${root}/wrapper.sh`,
      `#!/usr/bin/env bash
export PATH="${bin}:$PATH"
export RUNNER_TEMP="${root}"
export GITHUB_PATH="${root}/github-path"
exec bash '${root}/install.sh'
`,
    );
    const result = await new Deno.Command("bash", {
      args: [`${root}/wrapper.sh`],
      stdout: "piped",
      stderr: "piped",
    }).output();
    let exposed = false;
    try {
      exposed = (await Deno.readTextFile(`${root}/github-path`)).includes(
        "veryfront-bun-1.4.0",
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return {
      code: result.code,
      stderr: new TextDecoder().decode(result.stderr),
      exposed,
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

describe("official Bun npm bootstrap", () => {
  it("routes both Bun jobs through the same pinned installer after Node setup", async () => {
    const workflow = await parseYamlFile(
      ".github/workflows/ci-public-pool.yml",
    );
    const jobs = asRecord(workflow.jobs, "public jobs");
    for (const name of ["tests-bun", "tests-runtime-critical-flow"]) {
      const steps = asSteps(asRecord(jobs[name], name).steps, name);
      const index = steps.findIndex((step) =>
        step.name === "Install pinned Bun"
      );
      assert(index > 0);
      assertStringIncludes(
        String(steps[index - 1].uses),
        "actions/setup-node@",
      );
      assertEquals(steps[index]["timeout-minutes"], 5);
    }
    const action = await bunInstallerScript();
    assertEquals(action.includes("GITHUB_WORKSPACE"), false);
    assertStringIncludes(action, '--proto "=https" --proto-redir "=https"');
    assertStringIncludes(action, "--max-time 60");
    assertStringIncludes(action, "--retry-max-time 120");
    assertStringIncludes(action, "--retry 2");
    assertStringIncludes(
      action,
      "1e812bd440362ae0a7f99f340a4d1202a1ed6c8e97553c820ffbb6445e576a65",
    );
    assertEquals(action.includes("npm install"), false);
  });

  it("installs a verified npm archive with real hashing and extraction", async () => {
    const result = await runBunInstaller("ok");
    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.exposed, true);
  });

  it("never exposes Bun after transport, checksum or version failure", async () => {
    for (const mode of ["transport", "corrupt", "version"] as const) {
      const result = await runBunInstaller(mode);
      assert(result.code !== 0, mode);
      assertEquals(result.exposed, false, mode);
      if (mode === "corrupt") {
        assertStringIncludes(result.stderr, "checksum mismatch");
      }
      if (mode === "version") {
        assertStringIncludes(result.stderr, "version mismatch");
      }
    }
  });
});

describe("registry Docker Deno bootstrap", () => {
  it("copies the authoritative installer into every actual generated Dockerfile", async () => {
    const workflow = await parseYamlFile(".github/workflows/cicd.yml");
    const jobs = asRecord(workflow.jobs, "CI jobs");
    let count = 0;
    for (const value of Object.values(jobs)) {
      const job = asRecord(value, "job");
      if (!Array.isArray(job.steps)) continue;
      for (const step of asSteps(job.steps, "steps")) {
        if (step.name !== "Build registry validation image") continue;
        count++;
        const source = String(step.run);
        const beforeDocker = source.split("          FROM")[0];
        // Execute the actual shell context generator, stopping before Docker.
        const root = await Deno.makeTempDir({ prefix: "registry-deno-proof-" });
        try {
          const prefix = source.slice(
            0,
            source.indexOf('cat > "$build_context/Dockerfile"'),
          );
          const code =
            `${prefix}\ncp "$build_context/install-deno.sh" '${root}/generated.sh'\n`;
          const result = await new Deno.Command("bash", {
            args: ["-c", code],
            stdout: "piped",
            stderr: "piped",
          }).output();
          assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
          assertEquals(
            (await Deno.readTextFile(`${root}/generated.sh`)).trimEnd(),
            (await installerScript()).trimEnd(),
          );
          const generated = await Deno.readTextFile(`${root}/generated.sh`);
          const recovered = await runInstaller({
            install: generated,
            linuxFallback: true,
            archiveOutage: { kind: "http-503", seconds: "forever" },
          });
          assertEquals(recovered.code, 0, recovered.stderr);
          const corrupt = await runInstaller({
            install: generated,
            linuxFallback: true,
            archive: "corrupt",
            archiveOutage: { kind: "http-503", seconds: "forever" },
          });
          assert(corrupt.code !== 0);
          assertStringIncludes(corrupt.stderr, "checksum mismatch");
          assertStringIncludes(
            source,
            "COPY install-deno.sh /tmp/install-deno.sh",
          );
          assertStringIncludes(
            source,
            "GITHUB_PATH=/tmp/deno-path bash /tmp/install-deno.sh",
          );
          assertEquals(beforeDocker.includes("releases/download"), false);
        } finally {
          await Deno.remove(root, { recursive: true });
        }
      }
    }
    // RC release-asset validation, RC npm validation and stable validation.
    assertEquals(count, 3);
    // The exact same generated shell is exercised against canonical failure,
    // official fallback success and corrupt fallback rejection above.
  });
});

async function nextRcJob() {
  const workflow = await parseYamlFile(`${WORKFLOWS_DIR}/cicd.yml`);
  return asRecord(
    asRecord(workflow.jobs, "jobs")["prepare-next-rc"],
    "prepare-next-rc",
  );
}

it("prepares the next RC alongside the stable publisher and releases it only after publication", async () => {
  const workflow = await parseYamlFile(`${WORKFLOWS_DIR}/cicd.yml`);
  const jobs = asRecord(workflow.jobs, "jobs");
  const job = await nextRcJob();
  const release = asRecord(jobs.release, "release");
  assertEquals(job.needs, release.needs);
  assertEquals(job.if, release.if);
  const enable = asRecord(jobs["enable-next-rc"], "enable-next-rc");
  assertEquals(enable.needs, [
    "prepare-next-rc",
    "release",
    "publish-public-release",
  ]);
  assertEquals(
    enable.if,
    "${{ !cancelled() && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && needs.prepare-next-rc.result == 'success' && needs.release.result == 'success' && needs.publish-public-release.result == 'success' && needs.prepare-next-rc.outputs.pr_number != '' }}",
  );
  assertEquals(job.outputs, {
    pr_number: "${{ steps.prepare.outputs.pr_number }}",
  });
  for (const [phase, count] of [[job, 2], [enable, 3]] as const) {
    assertEquals(phase.permissions, {});
    assertEquals(phase.environment, "pull-request-auto-merge");
    assertEquals(phase.concurrency, {
      group: "prepare-next-rc",
      "cancel-in-progress": false,
    });
    assertEquals(phase["timeout-minutes"], 5);
    const steps = asSteps(phase.steps, "RC preparation steps");
    assertEquals(
      steps.length,
      count,
      "no checked-out or downloaded code may run with the App key",
    );
    assertStringIncludes(
      String(steps[0].uses),
      "actions/create-github-app-token@",
    );
    assertEquals(steps[0].with, {
      "client-id": "${{ vars.VERYFRONT_AUTO_MERGE_APP_CLIENT_ID }}",
      "private-key": "${{ secrets.VERYFRONT_AUTO_MERGE_APP_PRIVATE_KEY }}",
      owner: "veryfront",
      repositories: "veryfront-code",
      "permission-contents": "write",
      "permission-pull-requests": "write",
    });
    assertStringIncludes(String(steps[1].uses), "actions/github-script@");
    const inputs = asRecord(steps[1].with, "script inputs");
    assertEquals(inputs.retries, 0);
    assertEquals(
      inputs["github-token"],
      "${{ steps.app-token.outputs.token }}",
    );
  }
  assertEquals(asSteps(job.steps, "prepare steps")[1].env, {
    STABLE_VERSION: "${{ needs.version-check.outputs.version }}",
  });
  const steps = asSteps(enable.steps, "enable steps");
  assertEquals(steps[1].env, {
    STABLE_VERSION: "${{ needs.release.outputs.version }}",
    PR_NUMBER: "${{ needs.prepare-next-rc.outputs.pr_number }}",
  });
  assertEquals(steps[2].env, {
    GH_TOKEN: "${{ steps.app-token.outputs.token }}",
    PR_URL: "${{ steps.unblock.outputs.pr_url }}",
  });
  assertEquals(steps[2].if, "${{ steps.unblock.outputs.pr_url != '' }}");
  assertStringIncludes(
    String(steps[2].run),
    'gh pr merge "$PR_URL" --repo "$GITHUB_REPOSITORY" --auto',
  );
  assertEquals(String(steps[2].run).includes("--admin"), false);
});

type NextRcFixtureOptions = {
  stable?: string;
  mainVersion?: string;
  open?: Array<Record<string, unknown>>;
  openVersions?: Record<string, string>;
  merged?: Array<Record<string, unknown>>;
  corrupt?: string;
  orphan?: string;
  movedMain?: boolean;
  readError?: number;
  createError?: number;
  missingLabel?: boolean;
  effects?: string[];
};

async function runNextRcFixture(options: NextRcFixtureOptions = {}) {
  const job = await nextRcJob();
  const step = asSteps(job.steps, "RC steps")[1];
  const script = String(asRecord(step.with, "RC script").script);
  const version = options.mainVersion ?? "0.1.1295";
  const files: Record<string, string> = {
    "deno.json":
      `{\n  "name": "veryfront",\n  "version": "${version}",\n  "tasks": {"build": ["generate"]}\n}\n`,
    "scripts/deno.lock": JSON.stringify(
      {
        version: "5",
        workspace: {
          links: {
            [`jsr:veryfront@${version}`]: {
              dependencies: ["npm:example@1.2.3"],
            },
            "jsr:@veryfront/react@0.1.0": {},
          },
        },
      },
      null,
      2,
    ) + "\n",
    "src/utils/version-constant.ts":
      `// Version\nexport const VERSION = "${version}";\n`,
    "src/html/hydration-script-builder/hydration-runtime.generated.ts":
      `export const HYDRATION_RUNTIME_BUNDLE: string =\n  '// shared version\\nvar VERSION = "${version}";\\nvar unrelated = "1.2.3";';\n`,
  };
  if (options.corrupt) files[options.corrupt] = "unexpected source";
  const writes: Array<{ name: string; args: Record<string, unknown> }> = [];
  const reads: Array<{ name: string; args: Record<string, unknown> }> = [];
  const outputs: Record<string, unknown> = {};
  const recordWrite =
    (name: string, data: unknown) => (args: Record<string, unknown>) => {
      writes.push({ name, args });
      options.effects?.push(name);
      if (name === "createRef" && options.createError) {
        throw Object.assign(new Error("branch creation failed"), {
          status: options.createError,
        });
      }
      return Promise.resolve({ data });
    };
  const parentTrees = new Map<unknown, string>([
    ["main-sha", "main-tree"],
    ["old-main-sha", "old-main-tree"],
  ]);
  const github = {
    rest: {
      pulls: {
        list: "open-pulls",
        create: recordWrite("createPull", {
          number: 42,
          html_url: "https://github.com/example/code/pull/42",
        }),
      },
      issues: {
        addLabels: recordWrite(
          "addLabels",
          options.missingLabel ? [] : [{ name: "blocked" }],
        ),
      },
      search: { issuesAndPullRequests: "merged-pulls" },
      repos: {
        getContent: (args: Record<string, unknown>) => {
          reads.push({ name: "getContent", args });
          if (args.ref !== "main-sha" && args.ref !== "old-main-sha") {
            assertEquals(args.path, "deno.json");
            const version = options.openVersions?.[String(args.ref)];
            if (!version) throw new Error("open PR head is unreadable");
            return Promise.resolve({
              data: {
                type: "file",
                encoding: "base64",
                content: Buffer.from(
                  JSON.stringify({ name: "veryfront", version }),
                ).toString("base64"),
              },
            });
          }
          assert(args.ref === "main-sha" || args.ref === "old-main-sha");
          return Promise.resolve({
            data: {
              type: "file",
              encoding: "base64",
              content: Buffer.from(files[String(args.path)]).toString("base64"),
            },
          });
        },
      },
      git: {
        getRef: (args: Record<string, unknown>) => {
          reads.push({ name: "getRef", args });
          if (options.readError) {
            throw Object.assign(new Error("ref lookup failed"), {
              status: options.readError,
            });
          }
          if (args.ref === "heads/main") {
            return Promise.resolve({ data: { object: { sha: "main-sha" } } });
          }
          if (options.orphan) {
            return Promise.resolve({ data: { object: { sha: "orphan-sha" } } });
          }
          throw Object.assign(new Error("not found"), { status: 404 });
        },
        getCommit: (args: Record<string, unknown>) =>
          Promise.resolve({
            data: {
              parents: [{
                sha: options.movedMain ? "old-main-sha" : "main-sha",
              }],
              tree: {
                sha: parentTrees.get(args.commit_sha) ?? options.orphan,
              },
            },
          }),
        createTree: (args: Record<string, unknown>) =>
          recordWrite("createTree", {
            sha: options.movedMain && args.base_tree === "main-tree"
              ? "moved-tree"
              : "next-tree",
          })(args),
        createCommit: recordWrite("createCommit", { sha: "next-sha" }),
        createRef: recordWrite("createRef", {}),
      },
    },
    paginate: (method: string, args: Record<string, unknown>) => {
      reads.push({ name: method, args });
      return Promise.resolve(
        method === "open-pulls" ? options.open ?? [] : options.merged ?? [],
      );
    },
  };
  const execute = new Function(
    "github",
    "context",
    "core",
    "process",
    "Buffer",
    `return (async () => {${script}\n})();`,
  );
  await execute(
    github,
    { repo: { owner: "example", repo: "code" }, runId: 123 },
    {
      info: () => {},
      warning: () => {},
      setOutput: (name: string, value: unknown) => outputs[name] = value,
    },
    { env: { STABLE_VERSION: options.stable ?? "0.1.1295" } },
    Buffer,
  );
  return { files, writes, reads, outputs };
}

it("prepares precisely the four RC version files and opens the normal gated PR", async () => {
  const { files, writes, outputs } = await runNextRcFixture();
  assertEquals(writes.map((write) => write.name), [
    "createTree",
    "createCommit",
    "createRef",
    "createPull",
    "addLabels",
  ]);
  const tree = writes[0].args.tree as Array<
    { path: string; content: string; mode: string; type: string }
  >;
  assertEquals(writes[0].args.base_tree, "main-tree");
  assertEquals(
    tree.map((entry) => entry.path).toSorted(),
    Object.keys(files).toSorted(),
  );
  for (const entry of tree) {
    assertEquals(
      entry.content,
      files[entry.path].replaceAll("0.1.1295", "0.1.1296-rc"),
    );
    assertEquals(entry.mode, "100644");
    assertEquals(entry.type, "blob");
  }
  assertEquals(writes[1].args.parents, ["main-sha"]);
  assertStringIncludes(
    String(writes[1].args.message),
    "Resume RC publication after stable 0.1.1295",
  );
  assertEquals(writes[2].args.ref, "refs/heads/release/prepare-0.1.1296-rc");
  assertEquals(writes[3].args.base, "main");
  assertStringIncludes(
    String(writes[3].args.body),
    "https://github.com/example/code/actions/runs/123",
  );
  assertStringIncludes(
    String(writes[3].args.body),
    "\nRefs veryfront/veryfront-issue-inbox#6686\n",
  );
  assertStringIncludes(
    String(writes[3].args.body),
    "<!-- stable-publication-hold:0.1.1295 -->",
  );
  assertEquals(writes[4].args, {
    owner: "example",
    repo: "code",
    issue_number: 42,
    labels: ["blocked"],
  });
  assertEquals(outputs.pr_number, 42);
});

it("does not expose a preparation PR when its blocked label could not be applied", async () => {
  const effects: string[] = [];
  await assertRejects(
    () => runNextRcFixture({ missingLabel: true, effects }),
    Error,
    "missing the blocked label",
  );
  assertEquals(effects, [
    "createTree",
    "createCommit",
    "createRef",
    "createPull",
    "addLabels",
  ]);
});

it("leaves an existing open or merged preparation PR alone even on a manual branch", async () => {
  for (const key of ["open", "merged"] as const) {
    const result = await runNextRcFixture({
      [key]: [{
        title: "chore(release): prepare 0.1.1296-rc",
        head: { repo: { full_name: "example/code" } },
      }],
    });
    assertEquals(result.writes, []);
    assertEquals(result.outputs, {});
  }
});

it("leaves main alone after its release line has already advanced", async () => {
  for (const mainVersion of ["0.1.1296-rc", "0.1.1297", "0.2.0-rc"]) {
    assertEquals((await runNextRcFixture({ mainVersion })).writes, []);
  }
});

it("recognizes differently titled preparation PRs by their immutable version file", async () => {
  const open = [{
    number: 7,
    title: "Start the development line",
    head: { sha: "open-sha", repo: { full_name: "example/code" } },
  }];
  const prepared = await runNextRcFixture({
    open,
    openVersions: { "open-sha": "0.1.1296-rc" },
  });
  assertEquals(prepared.writes, []);
  assertEquals(prepared.outputs, {});
  const unrelated = await runNextRcFixture({
    open,
    openVersions: { "open-sha": "0.1.1295" },
  });
  assertEquals(unrelated.writes.at(-1)?.name, "addLabels");
  const unreadable = await runNextRcFixture({ open });
  assertEquals(unreadable.writes.at(-1)?.name, "addLabels");
  const fork = await runNextRcFixture({
    open: [{
      ...open[0],
      head: { sha: "open-sha", repo: { full_name: "fork/code" } },
    }],
    openVersions: { "open-sha": "0.1.1296-rc" },
  });
  assertEquals(fork.writes.at(-1)?.name, "addLabels");
});

it("can finish an interrupted run without rewriting its prepared branch", async () => {
  const { writes } = await runNextRcFixture({ orphan: "next-tree" });
  assertEquals(writes.map((write) => write.name), [
    "createTree",
    "createPull",
    "addLabels",
  ]);
  await assertRejects(
    () => runNextRcFixture({ orphan: "foreign-tree" }),
    Error,
    "already exists with different content",
  );
});

it("fails closed before publishing a branch when a version file is inconsistent", async () => {
  for (
    const corrupt of [
      "scripts/deno.lock",
      "src/utils/version-constant.ts",
      "src/html/hydration-script-builder/hydration-runtime.generated.ts",
    ]
  ) {
    await assertRejects(() => runNextRcFixture({ corrupt }));
  }
  await assertRejects(
    () => runNextRcFixture({ stable: "0.1.1295-rc.7" }),
    Error,
    "stable version",
  );
});

it("does not turn a failed read or an uncertain branch write into a retry", async () => {
  const effects: string[] = [];
  await assertRejects(() => runNextRcFixture({ readError: 403, effects }));
  assertEquals(effects, []);
  await assertRejects(() => runNextRcFixture({ createError: 503, effects }));
  assertEquals(effects, ["createTree", "createCommit", "createRef"]);
});

const heldRcPr = {
  number: 42,
  title: "chore(release): prepare 0.1.1296-rc",
  user: { login: "veryfront-code-auto-merge[bot]" },
  head: {
    ref: "release/prepare-0.1.1296-rc",
    repo: { full_name: "example/code" },
  },
  base: { ref: "main" },
  state: "open",
  body: "<!-- stable-publication-hold:0.1.1295 -->",
  html_url: "https://github.com/example/code/pull/42",
  draft: false,
  labels: [{ name: "blocked" }],
};

it("resumes its own publication hold and preserves unrelated holds", async () => {
  const existing = await runNextRcFixture({ open: [heldRcPr] });
  assertEquals(existing.outputs.pr_number, heldRcPr.number);
  assertEquals(existing.writes, []);
  const renamed = await runNextRcFixture({
    open: [{ ...heldRcPr, title: "Start next release", labels: [] }],
  });
  assertEquals(renamed.outputs.pr_number, heldRcPr.number);
  assertEquals(renamed.writes.map((write) => write.name), ["addLabels"]);
  for (
    const held of [
      { ...heldRcPr, draft: true },
      { ...heldRcPr, auto_merge: { merge_method: "squash" } },
      { ...heldRcPr, body: "manual hold" },
      { ...heldRcPr, user: { login: "maintainer" } },
      { ...heldRcPr, head: { ...heldRcPr.head, ref: "manual/rc" } },
    ]
  ) {
    assertEquals((await runNextRcFixture({ open: [held] })).outputs, {});
  }
  const fork = await runNextRcFixture({
    open: [{
      ...heldRcPr,
      head: { ...heldRcPr.head, repo: { full_name: "fork/code" } },
    }],
  });
  assertEquals(fork.writes.at(-1)?.name, "addLabels");
});

const botLabelEvent = {
  event: "labeled",
  actor: heldRcPr.user,
  label: { name: "blocked" },
};

async function runEnableRcFixture(options: {
  pr?: Record<string, unknown>;
  events?: Array<Record<string, unknown>>;
  stableResult?: string;
  publicResult?: string;
  prepareResult?: string;
  fork?: boolean;
  cancelled?: boolean;
  prNumber?: string;
} = {}) {
  const workflow = await parseYamlFile(`${WORKFLOWS_DIR}/cicd.yml`);
  const job = asRecord(
    asRecord(workflow.jobs, "jobs")["enable-next-rc"],
    "enable-next-rc",
  );
  // Evaluate the actual job condition with the fixture's upstream results.
  const needs = {
    "prepare-next-rc": {
      result: options.prepareResult ?? "success",
      outputs: { pr_number: options.prNumber ?? "42" },
    },
    release: { result: options.stableResult ?? "success" },
    "publish-public-release": { result: options.publicResult ?? "success" },
  };
  const condition = String(job.if).slice(3, -2).trim()
    .replace(/needs\.([a-z-]+)\./g, 'needs["$1"].');
  const writes: Array<Record<string, unknown>> = [];
  const outputs: Record<string, unknown> = {};
  if (
    !new Function("needs", "cancelled", "github", `return (${condition});`)(
      needs,
      () => options.cancelled ?? false,
      {
        event_name: options.fork ? "pull_request" : "push",
        repository: "example/code",
        event: { pull_request: { head: { repo: { full_name: "fork/code" } } } },
      },
    )
  ) {
    return { writes, outputs };
  }
  const step = asSteps(job.steps, "enable steps")[1];
  const script = String(asRecord(step.with, "unblock script").script);
  await new Function(
    "github",
    "context",
    "core",
    "process",
    `return (async () => {${script}\n})();`,
  )(
    {
      rest: {
        pulls: {
          get: (args: Record<string, unknown>) => {
            assertEquals(args, {
              owner: "example",
              repo: "code",
              pull_number: 42,
            });
            return { data: options.pr ?? heldRcPr };
          },
        },
        issues: {
          listEvents: "events",
          removeLabel: (args: Record<string, unknown>) => {
            writes.push(args);
          },
        },
      },
      paginate: () => options.events ?? [botLabelEvent],
    },
    { repo: { owner: "example", repo: "code" } },
    {
      info: () => {},
      setOutput: (name: string, value: unknown) => outputs[name] = value,
    },
    {
      env: { STABLE_VERSION: "0.1.1295", PR_NUMBER: options.prNumber ?? "42" },
    },
  );
  return { writes, outputs };
}

it("leaves the early PR blocked if the stable or public publisher fails", async () => {
  const prepared = await runNextRcFixture();
  assertEquals(prepared.writes.at(-1)?.args.labels, ["blocked"]);
  for (const outcome of ["failure", "cancelled", "skipped"]) {
    for (
      const options of [{ stableResult: outcome }, { publicResult: outcome }, {
        prepareResult: outcome,
      }]
    ) {
      assertEquals(await runEnableRcFixture(options), {
        writes: [],
        outputs: {},
      });
    }
  }
  assertEquals(await runEnableRcFixture({ cancelled: true }), {
    writes: [],
    outputs: {},
  });
  assertEquals(await runEnableRcFixture({ prNumber: "" }), {
    writes: [],
    outputs: {},
  });
});

it("keeps the publication hold on fork pull requests even with successful upstream results", async () => {
  assertEquals(await runEnableRcFixture({ fork: true }), { writes: [], outputs: {} });
});

it("releases only the bot's own publication hold after both publishers succeed", async () => {
  const enabled = await runEnableRcFixture();
  assertEquals(enabled.writes, [{
    owner: "example",
    repo: "code",
    issue_number: 42,
    name: "blocked",
  }]);
  assertEquals(enabled.outputs.pr_url, heldRcPr.html_url);
  const resumed = await runEnableRcFixture({
    pr: { ...heldRcPr, labels: [] },
    events: [botLabelEvent, { ...botLabelEvent, event: "unlabeled" }],
  });
  assertEquals(resumed.writes, []);
  assertEquals(resumed.outputs.pr_url, heldRcPr.html_url);
  for (
    const pr of [
      { ...heldRcPr, state: "closed" },
      { ...heldRcPr, draft: true },
      { ...heldRcPr, auto_merge: {} },
      { ...heldRcPr, base: { ref: "other" } },
      { ...heldRcPr, body: "manual hold" },
      { ...heldRcPr, user: { login: "maintainer" } },
      { ...heldRcPr, head: { ...heldRcPr.head, ref: "manual/rc" } },
    ]
  ) {
    assertEquals(await runEnableRcFixture({ pr }), { writes: [], outputs: {} });
  }
  assertEquals(await runEnableRcFixture({ events: [] }), {
    writes: [],
    outputs: {},
  });
  assertEquals(
    await runEnableRcFixture({
      events: [botLabelEvent, {
        ...botLabelEvent,
        actor: { login: "maintainer" },
      }],
    }),
    { writes: [], outputs: {} },
  );
});

it("recovers an orphan branch against its original parent after unrelated main merges", async () => {
  const { writes } = await runNextRcFixture({
    orphan: "next-tree",
    movedMain: true,
  });
  assertEquals(writes.map((write) => write.name), [
    "createTree",
    "createPull",
    "addLabels",
  ]);
  assertEquals(writes[0].args.base_tree, "old-main-tree");
});
