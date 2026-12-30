import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { parse } from "#std/yaml/parse";

type YamlRecord = Record<string, unknown>;

const WORKFLOW_PATH = new URL("../../../.github/workflows/cicd.yml", import.meta.url);
const VERSION = "0.1.5-rc.10";
const SOURCE_SHA = "3d43cdfb299f95c9befab12fc67ee310c944a8ba";
const TARBALL_URL =
  `https://github.com/veryfront/veryfront/releases/download/v${VERSION}/veryfront-${VERSION}.tgz`;
const TARBALL = new TextEncoder().encode("veryfront release tarball bytes\n");

function asRecord(value: unknown, context: string): YamlRecord {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${context} must be an object`,
  );
  return value as YamlRecord;
}

async function jobs(): Promise<YamlRecord> {
  const workflow = asRecord(parse(await Deno.readTextFile(WORKFLOW_PATH)), "cicd.yml");
  return asRecord(workflow.jobs, "cicd.yml jobs");
}

async function recordStep(): Promise<YamlRecord> {
  const job = asRecord((await jobs())["publish-current-release"], "publish-current-release");
  assert(Array.isArray(job.steps));
  assertEquals(job.steps.length, 1);
  return asRecord(job.steps[0], "record step");
}

function step0(job: YamlRecord): YamlRecord {
  assert(Array.isArray(job.steps));
  return asRecord(job.steps[0], "record step");
}

async function integrityOf(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", bytes));
  return `sha512-${btoa(String.fromCharCode(...digest))}`;
}

async function complete(version: string): Promise<Record<string, unknown>> {
  return {
    schema_version: 1,
    version,
    tarball_url: `https://registry.npmjs.org/veryfront/-/veryfront-${version}.tgz`,
    integrity: await integrityOf(TARBALL),
    source_sha: SOURCE_SHA,
  };
}

const FAKE_CURL = `#!/usr/bin/env bash
set -euo pipefail
out=""; url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) out="$2"; shift 2 ;;
    --max-time|--retry|--proto|--proto-redir) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
echo "$url" >> "$STATE/curl.log"
case "$url" in
  "$EXPECTED_BASE/v$VERSION/veryfront-$VERSION.npm-provenance.json") cp "$FIXTURES/provenance.json" "$out" ;;
  "$EXPECTED_BASE/v$VERSION/veryfront-$VERSION.tgz") cp "$FIXTURES/package.tgz" "$out" ;;
  *) echo "unexpected URL $url" >&2; exit 22 ;;
esac
`;

const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$STATE/gh.log"
[ "$1" = release ] || exit 64
[ "$3" = current-release ] || exit 64
notes() { while [ "$#" -gt 0 ]; do [ "$1" = --notes-file ] && { cp "$2" "$STATE/body"; return; }; shift; done; exit 64; }
case "$2" in
  view)
    if [ -n "\${GH_VIEW_ERROR:-}" ]; then echo "$GH_VIEW_ERROR" >&2; exit 1; fi
    if [ -f "$STATE/body" ]; then cat "$STATE/body"; else echo "release not found" >&2; exit 1; fi ;;
  edit|create) notes "$@" ;;
  *) exit 64 ;;
esac
`;

interface Run {
  output: Deno.CommandOutput;
  gh: string[];
  body: string | undefined;
  // What the step handed to later jobs through its outputs.
  stored: string;
}

async function run(
  options: {
    existing?: unknown;
    provenance?: unknown;
    env?: Record<string, string>;
  } = {},
): Promise<Run> {
  const step = await recordStep();
  return await withTempDir(async (dir) => {
    const bin = `${dir}/bin`, state = `${dir}/state`, fixtures = `${dir}/fixtures`;
    for (const path of [bin, state, fixtures, `${dir}/runner`]) await Deno.mkdir(path);
    await Deno.writeTextFile(`${bin}/curl`, FAKE_CURL, { mode: 0o755 });
    await Deno.writeTextFile(`${bin}/gh`, FAKE_GH, { mode: 0o755 });
    await Deno.writeFile(`${fixtures}/package.tgz`, TARBALL);
    const provenance = options.provenance ?? {
      schema_version: 1,
      package: { name: "veryfront", version: VERSION, integrity: await integrityOf(TARBALL) },
      git_head: SOURCE_SHA,
      repository: "https://github.com/veryfront/veryfront-code",
    };
    await Deno.writeTextFile(`${fixtures}/provenance.json`, JSON.stringify(provenance));
    if (options.existing !== undefined) {
      await Deno.writeTextFile(
        `${state}/body`,
        typeof options.existing === "string" ? options.existing : JSON.stringify(options.existing),
      );
    }
    const env = asRecord(step.env, "record step env");
    const output = await new Deno.Command("bash", {
      args: ["-c", String(step.run)],
      env: {
        PATH: `${bin}:${Deno.env.get("PATH")}`,
        STATE: state,
        FIXTURES: fixtures,
        EXPECTED_BASE: String(env.RELEASE_BASE),
        RELEASE_BASE: String(env.RELEASE_BASE),
        RECORD_TAG: String(env.RECORD_TAG),
        VERSION,
        GITHUB_SHA: "1111111111111111111111111111111111111111",
        RUNNER_TEMP: `${dir}/runner`,
        GITHUB_STEP_SUMMARY: `${dir}/summary`,
        GITHUB_OUTPUT: `${dir}/output`,
        ...options.env,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const gh = (await Deno.readTextFile(`${state}/gh.log`).catch(() => "")).trim().split("\n")
      .filter(Boolean);
    const body = await Deno.readTextFile(`${state}/body`).catch(() => undefined);
    const stored = await Deno.readTextFile(`${dir}/output`).catch(() => "");
    return { output, gh, body, stored };
  });
}

// Execute the workflow's fixed script with a fake transport and clock.
async function dispatchPin(
  failures: unknown[],
  payload = JSON.stringify({ version: VERSION }),
) {
  const job = asRecord((await jobs())["dispatch-framework-pins"], "pin job");
  assert(Array.isArray(job.steps));
  const step = job.steps.map((entry) => asRecord(entry, "step"))
    .find((entry) => entry.name === "Trigger framework pin");
  const inputs = asRecord(step?.with, "dispatch inputs");
  const script = inputs.script;
  if (typeof script !== "string") {
    throw new Error("dispatch must run the bounded retry script");
  }
  const calls: unknown[] = [], waits: number[] = [];
  const run = new Function(
    "github",
    "core",
    "process",
    "setTimeout",
    "AbortSignal",
    `return (async () => { ${script} })()`,
  );
  let error: unknown;
  try {
    await run(
      {
        rest: {
          repos: {
            createDispatchEvent: (request: unknown) => {
              calls.push(request);
              if (calls.length <= failures.length) {
                throw failures[calls.length - 1];
              }
              return Promise.resolve({ status: 204 });
            },
          },
        },
      },
      { warning: () => {} },
      {
        env: { REPOSITORY: "veryfront/example", PAYLOAD: payload },
      },
      (callback: () => void, ms: number) => {
        waits.push(ms);
        callback();
      },
      { timeout: (ms: number) => ({ timeout: ms }) },
    );
  } catch (caught) {
    error = caught;
  }
  return { calls, waits, error };
}

describe("framework pin dispatch transport", () => {
  it("recovers from one dropped response with the identical payload", async () => {
    const result = await dispatchPin([new Error("other side closed")]);
    assertEquals(result.error, undefined);
    assertEquals(result.calls.length, 2);
    assertEquals(result.calls[0], result.calls[1]);
    assertEquals(result.calls[0], {
      owner: "veryfront",
      repo: "example",
      event_type: "veryfront-code-released",
      client_payload: { version: VERSION },
      request: { signal: { timeout: 10000 } },
    });
    assertEquals(result.waits, [2000]);
  });

  it("retries Octokit-wrapped socket and request deadline failures", async () => {
    for (
      const cause of [
        { cause: { code: "UND_ERR_SOCKET" } },
        { name: "TimeoutError" },
      ]
    ) {
      const error = Object.assign(new Error("fetch failed"), { status: 500, cause });
      const result = await dispatchPin([error]);
      assertEquals(result.error, undefined);
      assertEquals(result.calls.length, 2);
    }
    const result = await dispatchPin([]);
    assertEquals(result.error, undefined);
    assertEquals(result.calls.length, 1);
    assertEquals(result.waits, []);
  });

  it("bounds repeated network failures to three requests", async () => {
    const error = Object.assign(new Error("fetch failed"), {
      status: 500,
      cause: { code: "ECONNRESET" },
    });
    const result = await dispatchPin([error, error, error]);
    assertEquals(result.error, error);
    assertEquals(result.calls.length, 3);
    assertEquals(result.waits, [2000, 2000]);
  });

  it("does not retry HTTP refusals, server responses, or certificate errors", async () => {
    for (const status of [400, 401, 403, 404, 422, 429, 500, 503]) {
      const error = Object.assign(new Error("other side closed"), {
        status,
        response: { status },
      });
      const result = await dispatchPin([error]);
      assertEquals(result.error, error);
      assertEquals(result.calls.length, 1);
      assertEquals(result.waits, []);
    }
    const error = Object.assign(new Error("certificate verification failed"), {
      code: "CERT_HAS_EXPIRED",
    });
    const result = await dispatchPin([error]);
    assertEquals(result.error, error);
    assertEquals(result.calls.length, 1);
  });

  it("refuses an empty version before making any request", async () => {
    for (
      const payload of ["{}", '{"version":""}', '{"version":123}', "invalid"]
    ) {
      const result = await dispatchPin([], payload);
      assert(result.error !== undefined);
      assertEquals(result.calls, []);
    }
  });
});

// Runs the pin dispatch job's payload step against a record holding `existing`.
async function payload(
  existing: unknown,
  env: Record<string, string> = {},
): Promise<{ code: number; payload: string; gh: string[] }> {
  const job = asRecord((await jobs())["dispatch-framework-pins"], "dispatch-framework-pins");
  assert(Array.isArray(job.steps));
  const step = job.steps.map((entry) => asRecord(entry, "pin dispatch step"))
    .find((entry) => entry.id === "payload");
  const stepEnv = asRecord(step?.env, "payload env");
  return await withTempDir(async (dir) => {
    const bin = `${dir}/bin`, state = `${dir}/state`;
    for (const path of [bin, state, `${dir}/runner`]) await Deno.mkdir(path);
    await Deno.writeTextFile(`${bin}/gh`, FAKE_GH, { mode: 0o755 });
    if (existing !== undefined) {
      await Deno.writeTextFile(
        `${state}/body`,
        typeof existing === "string" ? existing : JSON.stringify(existing),
      );
    }
    const output = await new Deno.Command("bash", {
      args: ["-c", String(step?.run)],
      env: {
        PATH: `${bin}:${Deno.env.get("PATH")}`,
        STATE: state,
        RECORD_TAG: String(stepEnv.RECORD_TAG),
        VERSION,
        RUNNER_TEMP: `${dir}/runner`,
        GITHUB_OUTPUT: `${dir}/output`,
        ...env,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const gh = (await Deno.readTextFile(`${state}/gh.log`).catch(() => "")).trim().split("\n")
      .filter(Boolean);
    return {
      code: output.code,
      payload: await Deno.readTextFile(`${dir}/output`).catch(() => ""),
      gh,
    };
  });
}

function stderr(result: Run): string {
  return new TextDecoder().decode(result.output.stderr);
}

describe("current release record", () => {
  it("is published only after this run dispatched its release to the components", async () => {
    const all = await jobs();
    const gate = asRecord(all["quality-gate-registry"], "quality-gate-registry");
    assertEquals(
      asRecord(gate.outputs, "registry gate outputs").current_release,
      "${{ steps.sandbox-dispatch.outcome == 'success' && steps.version.outputs.version || '' }}",
    );
    assert(Array.isArray(gate.steps));
    const dispatch = gate.steps.map((step) => asRecord(step, "gate step"))
      .find((step) => step.id === "sandbox-dispatch");
    assertEquals(dispatch?.name, "Trigger sandbox deploy");

    const job = asRecord(all["publish-current-release"], "publish-current-release");
    assertEquals(job.needs, ["quality-gate-registry", "prerelease"]);
    // The record comes from the release assets whatever npm does.
    const recordEnv = asRecord(step0(job).env, "record env");
    assertEquals(recordEnv.NPM_CORE_SUSPENDED, undefined);
    assertEquals(recordEnv.NPM_REGISTRY, undefined);
    // No npm lookup of any kind.
    assertEquals(String(step0(job).run).includes("npmjs"), false);
    assertEquals(job.permissions, { contents: "write" });
    assertEquals(job.concurrency, { group: "veryfront-current-release", queue: "max" });
    for (
      const clause of [
        "github.event_name != 'pull_request'",
        "github.ref == 'refs/heads/main'",
        "needs.quality-gate-registry.result == 'success'",
        "needs.quality-gate-registry.outputs.current_release != ''",
      ]
    ) assertStringIncludes(String(job.if), clause);
    const step = await recordStep();
    assertEquals(step.uses, undefined, "the record job runs fixed workflow code only");
    assertEquals(String(step.run).includes("scripts/"), false);
  });

  it("dispatches framework pins only after the record is published, one repository per job", async () => {
    const all = await jobs();
    const job = asRecord(all["dispatch-framework-pins"], "dispatch-framework-pins");
    assertEquals(job.needs, ["quality-gate-registry", "publish-current-release"]);
    for (
      const clause of [
        "github.event_name != 'pull_request'",
        "github.ref == 'refs/heads/main'",
        "needs.quality-gate-registry.result == 'success'",
        "needs.quality-gate-registry.outputs.current_release != ''",
        "needs.publish-current-release.result == 'success'",
        // A record job that left a newer record in place also succeeds, so its
        // result alone does not prove this run's version is the stored one.
        "needs.publish-current-release.outputs.stored_version != ''",
        "needs.publish-current-release.outputs.stored_version == needs.quality-gate-registry.outputs.current_release",
      ]
    ) assertStringIncludes(String(job.if), clause);
    // The fork guard holds the only alternative; nothing may bypass the stored version.
    assertEquals(String(job.if).split("||").length, 2);
    const record = asRecord(all["publish-current-release"], "publish-current-release");
    assertEquals(asRecord(record.outputs, "record outputs"), {
      stored_version: "${{ steps.record.outputs.stored_version }}",
    });
    assertEquals(step0(record).id, "record");
    // One group holds the record job and every dispatch, so the record cannot
    // be replaced between the dispatch job's check and its dispatch.
    assertEquals(job.concurrency, record.concurrency);
    assertEquals(job.concurrency, { group: "veryfront-current-release", queue: "max" });
    assertEquals(job.permissions, { contents: "read" });
    const strategy = asRecord(job.strategy, "pin dispatch strategy");
    assertEquals(strategy["fail-fast"], false);
    assertEquals(asRecord(strategy.matrix, "pin dispatch matrix").repository, [
      "veryfront-api",
      "veryfront-studio",
      "veryfront-agent",
      "veryfront-operator",
      "veryfront-e2e",
    ]);
    assert(Array.isArray(job.steps));
    const steps = job.steps.map((step) => asRecord(step, "pin dispatch step"));
    const token = steps.find((step) => step.id === "release-app-token");
    for (const name of ["Create release GitHub App token", "Trigger framework pin"]) {
      assertEquals(
        steps.find((step) => step.name === name)?.if,
        "${{ steps.payload.outputs.payload != '' }}",
        `${name} must wait for a payload`,
      );
    }
    assertEquals(
      asRecord(token?.with, "pin dispatch token inputs").repositories,
      "${{ matrix.repository }}",
      "each token reaches only the repository it dispatches to",
    );
    const dispatchStep = asRecord(
      steps.find((step) => step.name === "Trigger framework pin"),
      "pin dispatch step",
    );
    const dispatch = asRecord(dispatchStep.with, "pin dispatch inputs");
    assertEquals(
      dispatchStep.uses,
      "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3",
    );
    assertEquals(dispatch.retries, 0);
    assertEquals(
      dispatch["github-token"],
      "${{ steps.release-app-token.outputs.token }}",
    );
    assertEquals(dispatchStep.env, {
      REPOSITORY: "veryfront/${{ matrix.repository }}",
      PAYLOAD: "${{ steps.payload.outputs.payload }}",
    });
    assertEquals(
      asRecord(steps.find((step) => step.id === "payload")?.env, "payload env").VERSION,
      "${{ needs.publish-current-release.outputs.stored_version }}",
    );
    assertStringIncludes(
      String(steps.find((step) => step.id === "payload")?.run),
      'if [ -z "$VERSION" ]; then',
      "an empty stored version must stop the dispatch",
    );

    // The record's own dispatch gate must not wait on these repositories.
    const gate = asRecord(all["quality-gate-registry"], "quality-gate-registry");
    assert(Array.isArray(gate.steps));
    const gateSteps = JSON.stringify(gate.steps);
    for (
      const repository of [
        "veryfront-api",
        "veryfront-studio",
        "veryfront-agent",
        "veryfront-e2e",
        "veryfront-operator",
      ]
    ) {
      assertEquals(
        gateSteps.includes(`veryfront/${repository}`),
        false,
        `${repository} is dispatched outside the registry gate`,
      );
    }
  });

  it("builds a pin payload only while the record still names this run's release", async () => {
    const current = await payload(await complete(VERSION));
    assertEquals(current.code, 0);
    assertEquals(current.payload, `payload={"version":"${VERSION}"}\n`);
    assertEquals(current.gh, ["release view current-release --json body --jq .body"]);

    // A later run replaced the record while this one waited: succeed, announce nothing.
    for (const other of ["0.1.5-rc.11", "0.1.5-rc.9"]) {
      const moved = await payload(await complete(other));
      assertEquals(moved.code, 0);
      assertEquals(moved.payload, "");
    }

    // Anything that leaves the stored version unknown stops the job.
    for (
      const broken of [
        () => payload(undefined),
        () => payload("not json"),
        () => payload({ schema_version: 1 }),
        () => payload({ version: 1 }),
        () => payload(undefined, { GH_VIEW_ERROR: "HTTP 502: Bad Gateway" }),
      ]
    ) {
      const result = await broken();
      assert(result.code !== 0);
      assertEquals(result.payload, "");
    }

    const empty = await payload(await complete(VERSION), { VERSION: "" });
    assert(empty.code !== 0);
    assertEquals(empty.payload, "");
    assertEquals(empty.gh, [], "an empty version stops before the record is read");
  });

  it("creates the record from provenance that matches the published tarball", async () => {
    const result = await run();
    assertEquals(result.output.code, 0, stderr(result));
    assertEquals(JSON.parse(result.body ?? ""), {
      schema_version: 1,
      version: VERSION,
      tarball_url: TARBALL_URL,
      integrity: await integrityOf(TARBALL),
      source_sha: SOURCE_SHA,
    });
    const create = result.gh.find((call) => call.startsWith("release create current-release"));
    assert(create, result.gh.join("\n"));
    assertStringIncludes(create, "--prerelease --latest=false");
    assertStringIncludes(create, "--target 1111111111111111111111111111111111111111");
    assertEquals(result.stored, `stored_version=${VERSION}\n`);
  });

  it("refuses provenance whose integrity differs from the tarball", async () => {
    const result = await run({
      provenance: {
        schema_version: 1,
        package: {
          name: "veryfront",
          version: VERSION,
          integrity: await integrityOf(new Uint8Array([1])),
        },
        git_head: SOURCE_SHA,
        repository: "https://github.com/veryfront/veryfront-code",
      },
    });
    assert(result.output.code !== 0);
    assertEquals(result.body, undefined);
    assertEquals(result.gh.filter((call) => /^release (create|edit)/.test(call)), []);
  });

  it("refuses provenance for another version or with extra fields", async () => {
    for (
      const provenance of [
        {
          schema_version: 1,
          package: {
            name: "veryfront",
            version: "0.1.5-rc.9",
            integrity: await integrityOf(TARBALL),
          },
          git_head: SOURCE_SHA,
          repository: "https://github.com/veryfront/veryfront-code",
        },
        {
          schema_version: 1,
          package: { name: "veryfront", version: VERSION, integrity: await integrityOf(TARBALL) },
          git_head: SOURCE_SHA,
          repository: "https://github.com/veryfront/veryfront-code",
          extra: true,
        },
      ]
    ) {
      const result = await run({ provenance });
      assert(result.output.code !== 0);
      assertEquals(result.body, undefined);
    }
  });

  it("replaces an older record and never moves a newer one back", async () => {
    const older = await run({ existing: await complete("0.1.5-rc.9") });
    assertEquals(older.output.code, 0, stderr(older));
    assert(older.gh.some((call) => call.startsWith("release edit current-release")));
    assertEquals(JSON.parse(older.body ?? "").version, VERSION);
    assertEquals(older.stored, `stored_version=${VERSION}\n`);

    for (const newer of ["0.1.5-rc.11", "0.1.5", "0.1.10-rc.1"]) {
      const result = await run({ existing: await complete(newer) });
      assertEquals(result.output.code, 0, stderr(result));
      assertEquals(result.gh.filter((call) => /^release (create|edit)/.test(call)), []);
      assertEquals(JSON.parse(result.body ?? "").version, newer);
      assertEquals(result.stored, "", "a run that stored nothing announces nothing");
    }
  });

  it("repairs an incomplete record even when it names a newer version", async () => {
    for (
      const existing of [
        { version: "0.1.6" },
        {
          schema_version: 1,
          version: "0.1.6",
          tarball_url: "https://x",
          integrity: "sha512-x",
          source_sha: SOURCE_SHA,
        },
      ]
    ) {
      const result = await run({ existing });
      assertEquals(result.output.code, 0, stderr(result));
      assertEquals(JSON.parse(result.body ?? "").version, VERSION);
    }
  });

  it("replaces an unreadable record with the verified one", async () => {
    const result = await run({ existing: "not json" });
    assertEquals(result.output.code, 0, stderr(result));
    assertEquals(JSON.parse(result.body ?? "").version, VERSION);
  });

  it("fails closed when the current record cannot be read", async () => {
    const result = await run({ env: { GH_VIEW_ERROR: "HTTP 502: Bad Gateway" } });
    assert(result.output.code !== 0);
    assertEquals(result.stored, "");
    assertStringIncludes(
      new TextDecoder().decode(result.output.stdout),
      "Could not read the current release record",
    );
    assertEquals(result.gh.filter((call) => /^release (create|edit)/.test(call)), []);
  });

  it("refuses a malformed version before any download", async () => {
    const result = await run({ env: { VERSION: "0.1.5-rc.10/../x" } });
    assert(result.output.code !== 0);
    assertEquals(result.gh, []);
  });
});
