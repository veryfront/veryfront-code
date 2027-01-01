import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { parse } from "#std/yaml/parse";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";

const scriptPath = `${Deno.cwd()}/scripts/ci/publish-npm-packages.sh`;
const decoder = new TextDecoder();

async function sha256File(path: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await Deno.readFile(path),
  );
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function writeCanonicalTarballArtifact(
  stateDir: string,
  artifactDir: string,
  gitHead?: string,
): Promise<void> {
  const packageRoot = `${stateDir}/staging/package`;
  const tarball = `${artifactDir}/veryfront-0.1.0.tgz`;
  await Deno.mkdir(packageRoot, { recursive: true });
  await Deno.mkdir(artifactDir);
  await Deno.writeTextFile(
    `${packageRoot}/package.json`,
    JSON.stringify({
      name: "veryfront",
      version: "0.1.0",
      ...(gitHead === undefined ? {} : { gitHead }),
    }),
  );
  const tar = await new Deno.Command("tar", {
    args: ["-czf", tarball, "package"],
    cwd: `${stateDir}/staging`,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(tar.code, 0, decoder.decode(tar.stderr));
  await Deno.writeTextFile(
    `${artifactDir}/manifest.json`,
    JSON.stringify({
      schemaVersion: 1,
      rootPackage: "veryfront",
      rootExtensionNames: [],
      packages: [{
        name: "veryfront",
        version: "0.1.0",
        file: "veryfront-0.1.0.tgz",
        sha256: await sha256File(tarball),
      }],
    }),
  );
}

async function runBash(
  source: string,
  env: Record<string, string>,
): Promise<Deno.CommandOutput> {
  return await new Deno.Command("bash", {
    args: ["-c", "curl() { return 7; }\n" + source],
    env: { ...env, SCRIPT_PATH: scriptPath },
    stdout: "piped",
    stderr: "piped",
  }).output();
}

interface PackageFixture {
  packageDir: string;
  npmLog: string;
}

async function withPackageFixture(
  packageName: string,
  fn: (fixture: PackageFixture) => Promise<void>,
): Promise<void> {
  await withTempDir(async (stateDir) => {
    const packageDir = `${stateDir}/package`;
    const npmLog = `${stateDir}/npm.log`;
    await Deno.mkdir(packageDir);
    await Deno.writeTextFile(
      `${packageDir}/package.json`,
      JSON.stringify({ name: packageName }),
    );
    await Deno.writeTextFile(npmLog, "");
    await fn({ packageDir, npmLog });
  });
}

const LOG_NPM_CALL = '  printf "%s\\n" "$*" >> "$NPM_LOG"';

// Compose a release-publish run whose npm mock logs every call to $NPM_LOG.
function releasePublishScript(npmMockBody: string[]): string {
  return [
    "set -euo pipefail",
    'source "$SCRIPT_PATH"',
    "npm() {",
    '  if [ "$1" = config ]; then return 1; fi',
    LOG_NPM_CALL,
    ...npmMockBody,
    "}",
    "sleep() { :; }",
    'release_publish_package_dir "$PACKAGE_DIR"',
    'wait_for_stable_npm_git_heads "$PACKAGE_NAME"',
  ].join("\n");
}

async function loggedNpmCalls(npmLog: string): Promise<string[]> {
  return (await Deno.readTextFile(npmLog)).trim().split("\n");
}

function shellFailureDiagnostics(
  output: Deno.CommandOutput,
  packageDir: string,
  npmLog: string,
): string {
  const sanitize = (text: string): string =>
    text
      .replace(/Bearer\s+[^\s]+/g, "Bearer <REDACTED>")
      .replace(/([?&]token=|_authToken=)[^\s&]+/g, "$1<REDACTED>")
      .replaceAll(packageDir, "<package>")
      .replaceAll(npmLog, "<npm-log>")
      .replaceAll(scriptPath, "<publish-script>");
  const bound = (text: string): string =>
    text.length > 2_048
      ? `${text.slice(0, 1_024)}\n<omitted>\n${text.slice(-1_024)}`
      : text;
  return `shell exit=${output.code}\nstdout:\n${
    bound(sanitize(decoder.decode(output.stdout)))
  }\nstderr:\n${bound(sanitize(decoder.decode(output.stderr)))}`;
}

describe("stable root publication", () => {
  for (
    const scenario of [
      "available",
      "missing",
      "missing-optional",
      "wrong-name",
      "lookup-failed",
      "wrong-version",
      "wrong-pin",
    ]
  ) {
    it(`stable root publication checks pinned extensions: ${scenario}`, async () => {
      await withTempDir(async (stateDir) => {
        const root = `${stateDir}/npm`;
        await Deno.mkdir(root);
        await Deno.writeTextFile(
          `${root}/package.json`,
          JSON.stringify({
            name: "veryfront",
            dependencies: {
              "@veryfront/ext-yaml": scenario === "wrong-pin"
                ? "0.1.1"
                : "0.1.0",
            },
            optionalDependencies: { "@veryfront/ext-parser-babel": "0.1.0" },
          }),
        );
        const log = `${stateDir}/log`;
        await Deno.writeTextFile(log, "");
        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "verify_npm_compatibility_artifact() { :; }",
            'package_dirs() { echo "$ROOT"; }',
            "canonical_tarball_for_package_dir() { echo package.tgz; }",
            'publish_npm_package_with_retry() { echo publish >> "$LOG"; }',
            "wait_for_stable_npm_git_heads() { :; }",
            "fetch_npm_abbreviated_packument() {",
            '  echo "lookup:$1" >> "$LOG"',
            '  if [ "$SCENARIO" = lookup-failed ]; then return 1; fi',
            `  if [ "$SCENARIO" = missing ]; then echo '{"versions":{}}'; return; fi`,
            `  if [ "$SCENARIO" = missing-optional ] && [ "$1" = @veryfront/ext-parser-babel ]; then echo '{"versions":{}}'; return; fi`,
            '  if [ "$SCENARIO" = wrong-name ]; then set -- @veryfront/ext-other; fi',
            '  version=0.1.0; if [ "$SCENARIO" = wrong-version ]; then version=0.1.1; fi',
            `  jq -n --arg name "$1" --arg version "$version" '{versions:{"0.1.0":{name:$name,version:$version}}}'`,
            "}",
            "run_release_publish",
          ].join("\n"),
          {
            ROOT: root,
            LOG: log,
            SCENARIO: scenario,
            VERSION: "0.1.0",
            GITHUB_SHA: "expected-head",
            NPM_PACK_DIR: "artifact",
            NPM_INSTALL_INDEX_WAIT_ATTEMPTS: "1",
          },
        );
        const lines = (await Deno.readTextFile(log)).trim().split("\n");
        assertEquals(
          output.code,
          scenario === "available" ? 0 : 1,
          decoder.decode(output.stderr),
        );
        assertEquals(lines.includes("publish"), scenario === "available");
        if (scenario === "available") {
          assertEquals(lines, [
            "lookup:@veryfront/ext-yaml",
            "lookup:@veryfront/ext-parser-babel",
            "publish",
          ]);
        }
      });
    });
  }
});

describe("stable root install index wait", () => {
  async function verifyWithReads(
    appearsOnRead: number,
    attempts: number,
  ) {
    return await withTempDir(async (stateDir) => {
      const root = `${stateDir}/npm`;
      await Deno.mkdir(root);
      await Deno.writeTextFile(
        `${root}/package.json`,
        JSON.stringify({
          name: "veryfront",
          dependencies: { "@veryfront/ext-yaml": "0.1.0" },
        }),
      );
      const reads = `${stateDir}/reads`;
      await Deno.writeTextFile(reads, "");
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "sleep() { :; }",
          "fetch_npm_abbreviated_packument() {",
          '  echo read >> "$READS"',
          '  n="$(wc -l < "$READS" | tr -d \' \')"',
          '  if [ "$n" -lt "$APPEARS_ON" ]; then echo \'{"versions":{}}\'; return; fi',
          `  jq -n --arg name "$1" '{versions:{"0.1.0":{name:$name,version:"0.1.0"}}}'`,
          "}",
          'verify_stable_root_extensions "$ROOT"',
        ].join("\n"),
        {
          ROOT: root,
          READS: reads,
          APPEARS_ON: String(appearsOnRead),
          VERSION: "0.1.0",
          NPM_INSTALL_INDEX_WAIT_ATTEMPTS: String(attempts),
        },
      );
      const count = (await Deno.readTextFile(reads)).trim().split("\n").length;
      return { output, count };
    });
  }

  it("continues when the extension appears on the third read", async () => {
    const { output, count } = await verifyWithReads(3, 5);
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(count, 3);
  });

  it("fails closed within the limit when the extension never appears", async () => {
    const { output, count } = await verifyWithReads(1000, 4);
    assertEquals(output.code, 1);
    assertEquals(count, 4);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "unavailable in the npm install index; root latest is unchanged",
    );
  });
});

describe("npm package publishing", () => {
  for (
    const [current, candidate, expectedTag] of [
      ["0.1.2-rc.201", "0.1.2-rc.200", "rc-history"],
      ["0.1.2-rc.200", "0.1.2-rc.201", "rc"],
      ["0.1.2-rc.201", "0.1.2-rc.201", "rc"],
      ["0.1.10-rc.1", "0.1.9-rc.999", "rc-history"],
      ["0.1.2-rc.1000", "0.1.2-rc.999", "rc-history"],
      ["", "0.1.2-rc.200", "rc"],
      ["0.1.2-beta.201", "0.1.2-beta.200", "rc-history"],
      ["0.1.2-rc.preview.200", "0.1.2-rc.preview.201", "rc"],
      ["0.1.2-alpha.10.200", "0.1.2-alpha.9.999", "rc-history"],
      ["0.1.2-beta.200", "0.1.2-rc.1", "rc"],
      ["0.1.2-rc.preview.200", "0.1.2-rc.999", "rc-history"],
      ["0.1.2-rc.1.200", "0.1.2-rc.1.preview.1", "rc"],
    ]
  ) {
    it(`keeps rc monotonic when ${candidate} follows ${current || "no tag"}`, async () => {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          'npm() { if [ "$1" = config ]; then return 1; fi; echo "$CURRENT_TAGS"; }',
          "rc_tag_for_package veryfront",
        ].join("\n"),
        { CURRENT_TAGS: current ? `rc: ${current}` : "", VERSION: candidate! },
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(decoder.decode(output.stdout).trim(), expectedTag);
    });
  }

  it("fails closed on an unavailable rc tag lookup", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        'npm() { if [ "$1" = config ]; then return 1; fi; echo "npm error code E503" >&2; return 1; }',
        "rc_tag_for_package veryfront",
      ].join("\n"),
      { VERSION: "0.1.2-rc.200" },
    );
    assertEquals(output.code, 1);
    assertStringIncludes(decoder.decode(output.stderr), "rc tag lookup failed");
  });

  for (const current of ["0.1.2", "0.1.2-rc..200", "0.1.2-rc.0201"]) {
    it(`rejects unexpected rc tag ${current}`, async () => {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          'npm() { if [ "$1" = config ]; then return 1; fi; echo "$CURRENT_TAGS"; }',
          "rc_tag_for_package veryfront",
        ].join("\n"),
        { CURRENT_TAGS: `rc: ${current}`, VERSION: "0.1.2-rc.200" },
      );
      assertEquals(output.code === 0, false);
    });
  }

  it("publishes an older immutable RC after a newer one without moving rc backwards", async () => {
    await withPackageFixture("veryfront", async ({ packageDir, npmLog }) => {
      const tagState = `${packageDir}/rc-tag`;
      await Deno.writeTextFile(tagState, "");
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "verify_npm_compatibility_artifact() { :; }",
          'deno() { for dir in $(package_dirs); do run_rc_publish_package "$dir"; done; }',
          'package_dirs() { echo "$PACKAGE_DIR"; }',
          'canonical_tarball_for_package_dir() { echo "candidate-$VERSION.tgz"; }',
          'curl() { printf \'%s\\n\' "$(jq -n --arg version "$VERSION" --arg head "$GITHUB_SHA" \'{name:"veryfront",version:$version,gitHead:$head}\')" 200; }',
          "npm() {",
          LOG_NPM_CALL,
          '  if [ "$1" = config ]; then echo https://registry.npmjs.org/; return; fi',
          '  if [ "$1" = dist-tag ]; then tag=$(cat "$TAG_STATE"); if [ -n "$tag" ]; then echo "rc: $tag"; fi; return 0; fi',
          '  if [ "$1" = view ]; then if [ "$3" = gitHead ]; then echo "$GITHUB_SHA"; return 0; fi; return 1; fi',
          '  if [ "${!#}" = rc ]; then echo "$VERSION" > "$TAG_STATE"; fi',
          "}",
          "VERSION=0.1.2-rc.201; run_rc_publish",
          "VERSION=0.1.2-rc.200; run_rc_publish",
        ].join("\n"),
        {
          PACKAGE_DIR: packageDir,
          NPM_LOG: npmLog,
          TAG_STATE: tagState,
          NPM_PACK_DIR: packageDir,
          GITHUB_SHA: "expected-commit",
        },
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals((await Deno.readTextFile(tagState)).trim(), "0.1.2-rc.201");
      assertEquals(
        (await loggedNpmCalls(npmLog)).filter((call) =>
          call.startsWith("publish ")
        ),
        [
          "publish candidate-0.1.2-rc.201.tgz --provenance --access public --tag rc",
          "publish candidate-0.1.2-rc.200.tgz --provenance --access public --tag rc-history",
        ],
      );
    });
  });

  // veryfront-issue-inbox#4564: npm acknowledged the newer run's publish
  // minutes before its version and rc tag were visible. The newer run released
  // the publisher lock on the acknowledgement, the older run read the stale rc,
  // published with --tag rc, and its write landed last. Each entry of $READS is
  // the packument the next uncached read returns (the last one repeats).
  // Versions carry npm attestations unless listed in unattested.
  type Packument =
    | { rc?: string; versions: string[]; unattested?: string[] }
    | { missing: true }
    | { unreadable: true };
  async function runRcTagSettle(
    reads: Packument[] | Record<string, Packument[]>,
    env: Record<string, string> = {},
    markers: Array<
      {
        id: number;
        run: string;
        version: string;
        packages?: string[];
        at?: string;
      }
    > = [],
  ) {
    const byPackage = Array.isArray(reads)
      ? { "@veryfront/ext-yaml": reads }
      : reads;
    return await withTempDir(async (stateDir) => {
      const readsFile = `${stateDir}/reads.json`;
      const packageDirs: string[] = [];
      for (const [index, name] of Object.keys(byPackage).entries()) {
        const packageDir = `${stateDir}/package-${index}`;
        await Deno.mkdir(packageDir);
        await Deno.writeTextFile(
          `${packageDir}/package.json`,
          JSON.stringify({ name }),
        );
        packageDirs.push(packageDir);
      }
      await Deno.writeTextFile(
        readsFile,
        JSON.stringify(
          Object.fromEntries(
            Object.entries(byPackage).map((
              [name, packuments],
            ) => [encodeURIComponent(name), packuments]),
          ),
        ),
      );
      const markersFile = `${stateDir}/markers.json`;
      await Deno.writeTextFile(markersFile, JSON.stringify(markers));
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "sleep() { :; }",
          "package_dirs() { printf '%s\\n' $PACKAGE_DIRS; }",
          // Each side waits for the other request to start. Bound a serial regression.
          'if [[ "${PAIR_READS:-}" == true ]]; then',
          '  mkfifo "$STATE_DIR/alpha" "$STATE_DIR/beta"',
          '  exec 7<> "$STATE_DIR/alpha" 8<> "$STATE_DIR/beta"',
          "fi",
          "curl() {",
          '  case "${!#}" in',
          '    */dist-tags) echo "${MEASURE_TAGS:-}"; echo 200; return 0 ;;',
          '    */"$VERSION") echo "${MEASURE_VERSION:-}"; echo 200; return 0 ;;',
          '  esac',
          '  local key="${!#}"; key="${key##*/}"',
          '  local counter="$STATE_DIR/count-$key" n',
          '  n=$(cat "$counter" 2>/dev/null || echo 0); echo $((n + 1)) > "$counter"',
          '  if [[ "${PAIR_READS:-}" == true ]]; then',
          '    case "$key" in',
          "      alpha) echo ready >&7; read -r -t 5 <&8 || return 7 ;;",
          "      beta) echo ready >&8; read -r -t 5 <&7 || return 7 ;;",
          "    esac",
          "  fi",
          '  local doc; doc=$(jq -c --arg key "$key" --argjson n "$n" \'.[$key] | (.[$n] // .[-1])\' "$READS_FILE")',
          '  if [ "$(jq -r \'.missing // false\' <<< "$doc")" = true ]; then printf \'{"error":"Not found"}\\n404\'; return 0; fi',
          '  if [ "$(jq -r \'.unreadable // false\' <<< "$doc")" = true ]; then printf \'{"error":"Bad gateway"}\\n502\'; return 0; fi',
          '  jq -c \'{"dist-tags": (if .rc then {rc: .rc} else {} end), versions: ((.unattested // []) as $u | .versions | map(. as $v | {key: $v, value: (if ($u | index($v)) != null then {dist: {}} else {dist: {attestations: {provenance: {}}}} end)}) | from_entries)}\' <<< "$doc"',
          "  printf '\\n200'",
          "}",
          "npm() {",
          '  if [ "$1" = config ]; then echo https://registry.npmjs.org/; return 0; fi',
          "  return 91",
          "}",
          "gh() {",
          '  case "$*" in',
          '    *"artifacts?name=rc-publication-intent"*) jq -r \'.[] | "\\(.id) \\(.run) \\(.at // "2026-12-07T10:00:00Z")"\' "$MARKERS_FILE" ;;',
          "    *\"artifacts?name=rc-publication-settled\"*) printf '%s %s\\n' $SETTLED_RUNS ;;",
          '    *"artifacts?name=rc-publication-deferred-"*)',
          '      if [[ "$*" == *"name=rc-publication-deferred-$DEFERRED_ID&"* ]]; then echo 99; fi ;;',
          '    *"/zip") local id="${2##*/artifacts/}"; id="${id%/zip}"; (cd "$STATE_DIR" && jq -r --argjson id "$id" \'.[] | select(.id == $id) | .version\' "$MARKERS_FILE" > version && jq -r --argjson id "$id" \'.[] | select(.id == $id) | (.packages // ["@veryfront/ext-yaml"])[]\' "$MARKERS_FILE" > packages && zip -q - version packages) ;;',
          '    *"/actions/runs/"*"/jobs"*) [ "${FAILED_PUBLICATION_JOBS:-0}" = unreadable ] && return 1; echo "${FAILED_PUBLICATION_JOBS:-0}" ;;',
          "    *) return 1 ;;",
          "  esac",
          "}",
          '${SETTLE_COMMAND:-run_rc_tag_settle "${SETTLE_SCOPE:-own}"}',
        ].join("\n"),
        {
          PACKAGE_DIRS: packageDirs.join(" "),
          STATE_DIR: stateDir,
          READS_FILE: readsFile,
          MARKERS_FILE: markersFile,
          SETTLED_RUNS: "",
          DEFERRED_ID: "",
          RC_PUBLICATION_MARKER: stateDir + "/rc-publication",
          GITHUB_REPOSITORY: "veryfront/veryfront-code",
          GITHUB_RUN_ID: "500",
          VERSION: "0.1.1289-rc.26376",
          NPM_RC_TAG_SETTLE_ROUNDS: "6",
          // 2026-12-07T10:30:00Z: half an hour after the default intent time.
          NPM_RC_NOW_EPOCH_SECONDS: "1796639400",
          ...env,
        },
      );
      const readsByPackage: Record<string, number> = {};
      for await (const entry of Deno.readDir(stateDir)) {
        if (entry.name.startsWith("count-")) {
          readsByPackage[decodeURIComponent(entry.name.slice("count-".length))] = Number(
            await Deno.readTextFile(`${stateDir}/${entry.name}`),
          );
        }
      }
      return {
        output,
        reads: Object.values(readsByPackage).reduce((sum, n) => sum + n, 0),
        readsByPackage,
        deferred: await Deno.readTextFile(stateDir + "/rc-publication.deferred")
          .catch(() => ""),
      };
    });
  }

  it("confirms only after this run's version and rc tag are visible", async () => {
    const { output, reads } = await runRcTagSettle([
      // npm acknowledged the publish, but nothing is visible yet
      { rc: "0.1.1289-rc.26374", versions: ["0.1.1289-rc.26374"] },
      // the version is visible before its rc tag
      {
        rc: "0.1.1289-rc.26374",
        versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26376"],
      },
      {
        rc: "0.1.1289-rc.26376",
        versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26376"],
      },
    ]);
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    // two lagging reads, then two consecutive settled reads
    assertEquals(reads, 4);
  });

  it("measures faster endpoint visibility without changing settlement", async () => {
    const candidate = "0.1.1289-rc.26376";
    const { output, reads } = await runRcTagSettle(
      {
        veryfront: [{ versions: [] }, { rc: candidate, versions: [candidate] }],
      },
      {
        MEASURE_VERSION: JSON.stringify({
          name: "veryfront",
          version: candidate,
          dist: { attestations: { provenance: {} } },
        }),
        MEASURE_TAGS: JSON.stringify({ rc: candidate }),
      },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(reads, 3);
    const stdout = decoder.decode(output.stdout);
    assertStringIncludes(stdout, "version-attested first-visible round=1");
    assertStringIncludes(stdout, "dist-tags-rc first-visible round=1");
    assertStringIncludes(stdout, "packument-settled first-visible round=2");
    assertEquals(stdout.match(/version-attested first-visible/g)?.length, 1);
    assertEquals(stdout.match(/dist-tags-rc first-visible/g)?.length, 1);
  });

  it("ignores missing attestations and stale tags in shadow reads", async () => {
    const candidate = "0.1.1289-rc.26376";
    const { output, reads } = await runRcTagSettle(
      { veryfront: [{ rc: candidate, versions: [candidate] }] },
      {
        MEASURE_VERSION: JSON.stringify({
          name: "veryfront",
          version: candidate,
          dist: {},
        }),
        MEASURE_TAGS: JSON.stringify({ rc: "0.1.1289-rc.26375" }),
      },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(reads, 2);
    const stdout = decoder.decode(output.stdout);
    assertEquals(stdout.includes("version-attested first-visible"), false);
    assertEquals(stdout.includes("dist-tags-rc first-visible"), false);
    assertStringIncludes(stdout, "packument-settled first-visible round=1");
  });

  it("settles an older run's publish once rc stays on the newer RC", async () => {
    const { output, reads } = await runRcTagSettle(
      [{
        rc: "0.1.1289-rc.26376",
        versions: ["0.1.1289-rc.26375", "0.1.1289-rc.26376"],
      }],
      { VERSION: "0.1.1289-rc.26375" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(reads, 2);
  });

  it("fails loudly when this run's version never becomes visible", async () => {
    const { output } = await runRcTagSettle([
      { rc: "0.1.1289-rc.26374", versions: ["0.1.1289-rc.26374"] },
    ]);
    assertNotEquals(output.code, 0);
    assertStringIncludes(decoder.decode(output.stderr), "did not settle");
  });

  it("refuses to publish while an earlier run's rc write is still landing", async () => {
    // The previous publisher timed out in its own wait and released the lock;
    // its version is visible but rc still points at an older RC.
    const { output } = await runRcTagSettle(
      [{
        rc: "0.1.1289-rc.26374",
        versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26376"],
      }],
      { SETTLE_SCOPE: "prior", VERSION: "0.1.1289-rc.26377" },
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "Refusing to publish 0.1.1289-rc.26377",
    );
  });

  it("publishes once an earlier run's rc write has landed", async () => {
    const { output, reads } = await runRcTagSettle(
      [
        {
          rc: "0.1.1289-rc.26374",
          versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26376"],
        },
        {
          rc: "0.1.1289-rc.26376",
          versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26376"],
        },
      ],
      { SETTLE_SCOPE: "prior", VERSION: "0.1.1289-rc.26377" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(reads, 3);
  });

  it("does not wait on a package that has no RC of this line yet", async () => {
    const { output, reads } = await runRcTagSettle(
      [{ versions: [] }],
      { SETTLE_SCOPE: "prior", VERSION: "0.1.1289-rc.26377" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(reads, 2);
  });

  it("never waits on rc for a maintenance release", async () => {
    const { output, reads } = await runRcTagSettle(
      [{ rc: "0.1.1289-rc.26374", versions: ["0.1.1289-rc.26374"] }],
      { NPM_MAINTENANCE_RELEASE: "true" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(reads, 0);
  });

  it("refuses to publish while another prerelease family's rc write is landing", async () => {
    // rc can move to a prerelease of any family; a landing write from another
    // family must block this run just like one from its own line.
    const { output } = await runRcTagSettle(
      [{
        rc: "0.1.1289-rc.26374",
        versions: ["0.1.1289-rc.26374", "0.1.1290-beta.1"],
      }],
      { SETTLE_SCOPE: "prior", VERSION: "0.1.1289-rc.26377" },
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "Refusing to publish 0.1.1289-rc.26377",
    );
  });

  it("keeps watching a settled package until the whole batch settles twice", async () => {
    const settled = {
      rc: "0.1.1289-rc.26376",
      versions: ["0.1.1289-rc.26376"],
    };
    const lagging = {
      rc: "0.1.1289-rc.26374",
      versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26376"],
    };
    const { output, reads } = await runRcTagSettle({
      // settles, then a delayed write moves rc back, then settles again
      "@veryfront/ext-yaml": [settled, settled, lagging, settled],
      // settles only in the third round
      "@veryfront/ext-toml": [lagging, lagging, settled],
    });
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    // round 3 lags ext-yaml, so rounds 4 and 5 are the settled pair
    assertEquals(reads, 10);
  });

  it("lets a package npm has never seen be published for the first time", async () => {
    const { output, reads } = await runRcTagSettle(
      [{ missing: true }],
      { SETTLE_SCOPE: "prior", VERSION: "0.1.1289-rc.26377" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(reads, 2);
  });

  it("keeps waiting while a just-published package is still missing on npm", async () => {
    const { output } = await runRcTagSettle([{ missing: true }]);
    assertNotEquals(output.code, 0);
    assertStringIncludes(decoder.decode(output.stdout), "is not on npm yet");
  });

  it("refuses to publish while an earlier run's unsettled version has not landed", async () => {
    // Run 400 timed out before npm showed 0.1.1289-rc.26376 at all.
    const { output } = await runRcTagSettle(
      [{ rc: "0.1.1289-rc.26374", versions: ["0.1.1289-rc.26374"] }],
      { SETTLE_COMMAND: "run_rc_unsettled_check", VERSION: "0.1.1289-rc.26377" },
      [{ id: 7, run: "400", version: "0.1.1289-rc.26376" }],
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "Run 400 may still land 0.1.1289-rc.26376 on npm. Refusing to publish 0.1.1289-rc.26377",
    );
  });

  it("blocks on a late write even when another intent settles, then recovers without a receipt", async () => {
    const first = "0.1.1289-rc.26375";
    const second = "0.1.1289-rc.26376";
    const intents = [
      { id: 7, run: "400", version: first },
      { id: 8, run: "401", version: second },
    ];
    const env = {
      SETTLE_COMMAND: "run_rc_unsettled_check",
      VERSION: "0.1.1289-rc.26377",
      NPM_RC_TAG_SETTLE_ROUNDS: "3",
    };
    const visible = { rc: second, versions: [first, second] };
    const late = { ...visible, rc: first };
    const blocked = await runRcTagSettle(
      [visible, visible, visible, late, visible],
      env,
      intents,
    );
    assertEquals(blocked.output.code, 75);
    assertEquals(blocked.deferred, "8\n");
    const recovered = await runRcTagSettle([visible], {
      ...env,
      DEFERRED_ID: "8",
    }, intents);
    assertEquals(
      recovered.output.code,
      0,
      decoder.decode(recovered.output.stderr),
    );
    assertEquals(recovered.reads, 4);
  });

  it("checks a deferred intent once and still requires two clean rounds when it lands", async () => {
    const intent = { id: 7, run: "400", version: "0.1.1289-rc.26376" };
    const env = {
      SETTLE_COMMAND: "run_rc_unsettled_check",
      VERSION: "0.1.1289-rc.26377",
      DEFERRED_ID: "7",
    };
    const missing = { missing: true } as const;
    const packages = { "@veryfront/ext-yaml": [missing], "@veryfront/ext-react-ssr": [missing] };
    const repeat = await runRcTagSettle(packages, env, [
      { ...intent, packages: Object.keys(packages) },
    ]);
    assertEquals(repeat.output.code, 75);
    assertEquals(repeat.readsByPackage, { "@veryfront/ext-yaml": 1 });
    assertEquals(repeat.deferred, "");

    const fresh = await runRcTagSettle([missing], env, [{ ...intent, id: 71 }]);
    assertEquals(fresh.output.code, 75);
    assertEquals(fresh.reads, 6);
    assertEquals(fresh.deferred, "71\n");

    const visible = { rc: intent.version, versions: [intent.version] };
    const transient = await runRcTagSettle([visible, missing], env, [intent]);
    assertEquals(transient.output.code, 75);
    assertEquals(transient.reads, 2);
    const landed = await runRcTagSettle([visible], env, [intent]);
    assertEquals(landed.output.code, 0, decoder.decode(landed.output.stderr));
    assertEquals(landed.reads, 2);
  });

  it("publishes once an earlier run's unsettled version has landed", async () => {
    const { output } = await runRcTagSettle(
      [{
        rc: "0.1.1289-rc.26376",
        versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26376"],
      }],
      { SETTLE_COMMAND: "run_rc_unsettled_check", VERSION: "0.1.1289-rc.26377" },
      [
        { id: 7, run: "400", version: "0.1.1289-rc.26376" },
        // this run's own marker from an earlier attempt is ignored
        { id: 8, run: "500", version: "0.1.1289-rc.26377" },
      ],
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertStringIncludes(
      decoder.decode(output.stdout),
      "Every earlier RC publication has settled.",
    );
  });

  // npm acknowledged ext-react-ssr@0.1.1290-rc.27476 at 20:13 and held it in
  // publish-time scanning, while every other package of that batch landed. Its
  // intent blocked every later run until the artifact would expire.
  const STUCK_INTENT = {
    id: 7,
    run: "400",
    version: "0.1.1290-rc.27476",
    packages: ["@veryfront/ext-react-ssr", "@veryfront/ext-yaml"],
    at: "2026-12-13T20:13:50Z",
  };
  const STUCK_REGISTRY = {
    "@veryfront/ext-react-ssr": [{
      rc: "0.1.1290-rc.27470",
      versions: ["0.1.1290-rc.27470"],
    }],
    "@veryfront/ext-yaml": [{
      rc: "0.1.1290-rc.27476",
      versions: ["0.1.1290-rc.27470", "0.1.1290-rc.27476"],
    }],
  };
  // 2026-12-15T22:00:00Z, past the 48-hour abandon age of the stuck intent.
  const AFTER_ABANDON_AGE = "1797372000";

  it("treats a long-unconfirmed version npm never showed as abandoned", async () => {
    const { output } = await runRcTagSettle(
      STUCK_REGISTRY,
      {
        SETTLE_COMMAND: "run_rc_unsettled_check",
        VERSION: "0.1.1290-rc.27480",
        NPM_RC_NOW_EPOCH_SECONDS: AFTER_ABANDON_AGE,
      },
      [STUCK_INTENT],
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    const stdout = decoder.decode(output.stdout);
    assertStringIncludes(
      stdout,
      "::warning::Run 400 recorded 0.1.1290-rc.27476 more than 48 hours ago and npm still does not show it for: @veryfront/ext-react-ssr. Treating that publication as abandoned.",
    );
    assertStringIncludes(stdout, "Every earlier RC publication has settled.");
  });

  it("checks abandoned intents concurrently with one fresh read per package per round", async () => {
    const second = { ...STUCK_INTENT, id: 8, run: "401", version: "0.1.1290-rc.27477" };
    const intents = [
      { ...STUCK_INTENT, packages: ["alpha", "shared"] },
      { ...second, packages: ["beta", "shared"] },
    ];
    const env = {
      SETTLE_COMMAND: "run_rc_unsettled_check",
      NPM_RC_NOW_EPOCH_SECONDS: AFTER_ABANDON_AGE,
      NPM_RC_TAG_SETTLE_ROUNDS: "2",
      PAIR_READS: "true",
    };
    const missing = { missing: true } as const;
    const registry = {
      alpha: [missing],
      beta: [missing],
      shared: [{ rc: STUCK_INTENT.version, versions: [STUCK_INTENT.version] }],
    };
    const { output, readsByPackage } = await runRcTagSettle(registry, env, intents);
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(readsByPackage, { alpha: 2, beta: 2, shared: 2 });
    const stdout = decoder.decode(output.stdout);
    assertStringIncludes(stdout, "Run 400 recorded " + STUCK_INTENT.version);
    assertStringIncludes(stdout, "does not show it for: alpha.");
    assertStringIncludes(stdout, "Run 401 recorded " + second.version);
    assertStringIncludes(stdout, "does not show it for: beta shared.");

    // Only the second candidate is visible. Its tag falls behind in round two.
    const lagging = { rc: STUCK_INTENT.version, versions: [second.version] };
    const failed = await runRcTagSettle(
      {
        ...registry,
        shared: [missing, lagging],
      },
      env,
      intents,
    );
    assertEquals(failed.output.code, 75);
    assertStringIncludes(decoder.decode(failed.output.stderr), "Run 401 may still land");
    assert(!decoder.decode(failed.output.stdout).includes("Every earlier RC publication"));
    assertEquals(failed.deferred, "");

    // A hard evaluation error in one intent takes precedence over another's hold.
    const invalid = await runRcTagSettle(
      {
        ...registry,
        alpha: [{ unreadable: true }],
        beta: [missing, { rc: "invalid", versions: [second.version] }],
      },
      env,
      intents,
    );
    assertEquals(invalid.output.code, 1, decoder.decode(invalid.output.stderr));
    assertStringIncludes(decoder.decode(invalid.output.stderr), "Could not evaluate the rc tag");
    assertStringIncludes(decoder.decode(invalid.output.stderr), "Run 401 may still land");
  });

  it("rechecks only pending abandoned intents before checking recent ones", async () => {
    const missing = { missing: true } as const;
    const second = { ...STUCK_INTENT, id: 8, run: "401", version: "0.1.1290-rc.27477" };
    const recent = {
      ...STUCK_INTENT,
      id: 9,
      run: "402",
      at: "2026-12-15T21:59:00Z",
      packages: ["recent"],
    };
    const { output, readsByPackage, deferred } = await runRcTagSettle(
      {
        alpha: [missing],
        beta: [missing, { unreadable: true }, missing],
        recent: [missing],
      },
      {
        SETTLE_COMMAND: "run_rc_unsettled_check",
        NPM_RC_NOW_EPOCH_SECONDS: AFTER_ABANDON_AGE,
        NPM_RC_TAG_SETTLE_ROUNDS: "4",
      },
      [recent, { ...STUCK_INTENT, packages: ["alpha"] }, { ...second, packages: ["beta"] }],
    );
    assertEquals(output.code, 75, decoder.decode(output.stderr));
    assertEquals(readsByPackage, { alpha: 2, beta: 4, recent: 4 });
    assertEquals(deferred, "9\n");
    const stdout = decoder.decode(output.stdout);
    assertStringIncludes(stdout, "Run 401 recorded");
    assert(stdout.indexOf("Run 401 recorded") < stdout.indexOf("Run 402 did not confirm"));
    assertStringIncludes(decoder.decode(output.stderr), "Run 402 may still land");
  });

  it("reads prior tags concurrently in each of two fresh rounds", async () => {
    const missing = { missing: true } as const;
    const { output, readsByPackage } = await runRcTagSettle(
      { alpha: [missing], beta: [missing] },
      { SETTLE_SCOPE: "prior", NPM_RC_TAG_SETTLE_ROUNDS: "2", PAIR_READS: "true" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(readsByPackage, { alpha: 2, beta: 2 });
  });

  it("keeps refusing a version npm may still release from scanning", async () => {
    const { output } = await runRcTagSettle(
      STUCK_REGISTRY,
      {
        SETTLE_COMMAND: "run_rc_unsettled_check",
        VERSION: "0.1.1290-rc.27480",
        // 2026-12-15T06:00:00Z: past npm's 24-hour scanning window, but under
        // the 48-hour abandon age.
        NPM_RC_NOW_EPOCH_SECONDS: "1797314400",
      },
      [STUCK_INTENT],
    );
    // 75: npm may still land it, which the workflow reports as a hold.
    assertEquals(output.code, 75);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "Run 400 may still land 0.1.1290-rc.27476 on npm. Refusing to publish 0.1.1290-rc.27480",
    );
  });

  it("never abandons an old intent whose version is visible but rc lags", async () => {
    const { output } = await runRcTagSettle(
      {
        "@veryfront/ext-react-ssr": [{
          rc: "0.1.1290-rc.27470",
          versions: ["0.1.1290-rc.27470", "0.1.1290-rc.27476"],
        }],
        "@veryfront/ext-yaml": STUCK_REGISTRY["@veryfront/ext-yaml"],
      },
      {
        SETTLE_COMMAND: "run_rc_unsettled_check",
        VERSION: "0.1.1290-rc.27480",
        NPM_RC_NOW_EPOCH_SECONDS: AFTER_ABANDON_AGE,
      },
      [STUCK_INTENT],
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(decoder.decode(output.stderr), "Run 400 may still land");
  });

  it("never abandons an old intent while npm cannot be read", async () => {
    const { output } = await runRcTagSettle(
      {
        ...STUCK_REGISTRY,
        "@veryfront/ext-react-ssr": [{ unreadable: true }],
      },
      {
        SETTLE_COMMAND: "run_rc_unsettled_check",
        VERSION: "0.1.1290-rc.27480",
        NPM_RC_NOW_EPOCH_SECONDS: AFTER_ABANDON_AGE,
      },
      [STUCK_INTENT],
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(decoder.decode(output.stderr), "Run 400 may still land");
  });

  describe("rc-hold-report", () => {
    // 2026-12-15T06:00:00Z, about 34 hours after STUCK_INTENT was recorded.
    const LATER = { SETTLE_COMMAND: "run_rc_hold_report", NPM_RC_NOW_EPOCH_SECONDS: "1797314400" };

    it("reports a version npm acknowledged two hours ago and still does not show", async () => {
      const { output } = await runRcTagSettle(STUCK_REGISTRY, LATER, [STUCK_INTENT]);
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        decoder.decode(output.stdout).trim().split("\n").map((line) => JSON.parse(line)),
        [{
          version: "0.1.1290-rc.27476",
          run_id: "400",
          recorded_at: "2026-12-13T20:13:50Z",
          publication_failed: false,
          missing: ["@veryfront/ext-react-ssr"],
          details: ["@veryfront/ext-react-ssr: npm does not show 0.1.1290-rc.27476"],
        }],
      );
    });

    it("marks a publication whose publishing job failed, apart from a hold", async () => {
      const { output } = await runRcTagSettle(
        STUCK_REGISTRY,
        { ...LATER, FAILED_PUBLICATION_JOBS: "1" },
        [STUCK_INTENT],
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(JSON.parse(decoder.decode(output.stdout)).publication_failed, true);
    });

    it("reports an acknowledged version when the publishing jobs cannot be read", async () => {
      const { output } = await runRcTagSettle(
        STUCK_REGISTRY,
        { ...LATER, FAILED_PUBLICATION_JOBS: "unreadable" },
        [STUCK_INTENT],
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(JSON.parse(decoder.decode(output.stdout)).publication_failed, false);
    });

    it("reports a visible version whose rc tag is behind", async () => {
      const { output } = await runRcTagSettle(
        {
          ...STUCK_REGISTRY,
          "@veryfront/ext-react-ssr": [{
            rc: "0.1.1290-rc.27470",
            versions: ["0.1.1290-rc.27470", "0.1.1290-rc.27476"],
          }],
        },
        LATER,
        [STUCK_INTENT],
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(JSON.parse(decoder.decode(output.stdout)).details, [
        "@veryfront/ext-react-ssr: rc is behind 0.1.1290-rc.27476",
      ]);
    });

    it("reads each package once however many publications name it", async () => {
      const { output, readsByPackage } = await runRcTagSettle(STUCK_REGISTRY, LATER, [
        STUCK_INTENT,
        { ...STUCK_INTENT, id: 8, run: "401", version: "0.1.1290-rc.27477" },
      ]);
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(decoder.decode(output.stdout).trim().split("\n").length, 2);
      assertEquals(readsByPackage, { "@veryfront/ext-react-ssr": 1, "@veryfront/ext-yaml": 1 });
    });

    it("reports nothing before the alert age", async () => {
      const { output } = await runRcTagSettle(
        STUCK_REGISTRY,
        { ...LATER, NPM_RC_HOLD_ALERT_AFTER_SECONDS: "200000" },
        [STUCK_INTENT],
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(decoder.decode(output.stdout), "");
    });

    it("reports nothing once the publication settled", async () => {
      const { output } = await runRcTagSettle(
        STUCK_REGISTRY,
        { ...LATER, SETTLED_RUNS: "400 2026-12-14T00:00:00Z" },
        [STUCK_INTENT],
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(decoder.decode(output.stdout), "");
    });

    it("counts a package npm cannot be read for as missing", async () => {
      const { output } = await runRcTagSettle(
        { ...STUCK_REGISTRY, "@veryfront/ext-yaml": [{ unreadable: true }] },
        LATER,
        [STUCK_INTENT],
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(JSON.parse(decoder.decode(output.stdout)).missing, [
        "@veryfront/ext-react-ssr",
        "@veryfront/ext-yaml",
      ]);
    });

    it("fails when an intent cannot be read", async () => {
      const { output } = await runRcTagSettle(STUCK_REGISTRY, LATER, [
        { ...STUCK_INTENT, version: "$(touch pwned)" },
      ]);
      assertEquals(output.code, 1);
      assertStringIncludes(decoder.decode(output.stderr), "names an invalid version");
    });
  });

  it("refuses an intent whose creation time cannot be read", async () => {
    const { output } = await runRcTagSettle(
      STUCK_REGISTRY,
      {
        SETTLE_COMMAND: "run_rc_unsettled_check",
        VERSION: "0.1.1290-rc.27480",
        NPM_RC_NOW_EPOCH_SECONDS: AFTER_ABANDON_AGE,
      },
      [{ ...STUCK_INTENT, at: "yesterday" }],
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "has no readable creation time",
    );
  });

  it("refuses to publish once an abandoned version lands late and rc lags", async () => {
    // The abandoned write lands after rc.27480, moving rc back to rc.27476.
    const { output } = await runRcTagSettle(
      [{
        rc: "0.1.1290-rc.27476",
        versions: ["0.1.1290-rc.27470", "0.1.1290-rc.27476", "0.1.1290-rc.27480"],
      }],
      { SETTLE_SCOPE: "prior", VERSION: "0.1.1290-rc.27481" },
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "Refusing to publish 0.1.1290-rc.27481",
    );
    assertEquals(output.code, 75);
  });

  it("refuses to publish when an unsettled marker names an invalid version", async () => {
    const { output } = await runRcTagSettle(
      [{ rc: "0.1.1289-rc.26376", versions: ["0.1.1289-rc.26376"] }],
      { SETTLE_COMMAND: "run_rc_unsettled_check", VERSION: "0.1.1289-rc.26377" },
      [{ id: 7, run: "400", version: "$(touch pwned)" }],
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(decoder.decode(output.stderr), "names an invalid version");
  });

  it("settles the package set the failed run recorded, not today's", async () => {
    // ext-yaml was added after run 400 failed, so its rc is irrelevant here.
    const { output } = await runRcTagSettle(
      {
        "@veryfront/ext-yaml": [{
          rc: "0.1.1289-rc.26374",
          versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26380"],
        }],
        "@veryfront/ext-toml": [{
          rc: "0.1.1289-rc.26376",
          versions: ["0.1.1289-rc.26376"],
        }],
      },
      { SETTLE_COMMAND: "run_rc_unsettled_check", VERSION: "0.1.1289-rc.26377" },
      [{
        id: 7,
        run: "400",
        version: "0.1.1289-rc.26376",
        packages: ["@veryfront/ext-toml"],
      }],
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
  });

  it("refuses to publish when an unsettled marker names invalid packages", async () => {
    const { output } = await runRcTagSettle(
      [{ rc: "0.1.1289-rc.26376", versions: ["0.1.1289-rc.26376"] }],
      { SETTLE_COMMAND: "run_rc_unsettled_check", VERSION: "0.1.1289-rc.26377" },
      [{ id: 7, run: "400", version: "0.1.1289-rc.26376", packages: ["../x y"] }],
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(decoder.decode(output.stderr), "names invalid packages");
  });

  it("lets a bootstrapped package without an rc tag take its first trusted RC", async () => {
    // The owner published the bootstrap prerelease under a non-rc tag.
    const { output } = await runRcTagSettle(
      [{ versions: ["0.0.1-bootstrap.0"] }],
      { SETTLE_SCOPE: "prior", VERSION: "0.1.1289-rc.26377" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
  });

  async function runMarker(
    stateDir: string,
    earlier: { version: string; packages: string } | null,
  ) {
    if (earlier) {
      await Deno.mkdir(`${stateDir}/earlier`);
      await Deno.writeTextFile(`${stateDir}/earlier/version`, earlier.version);
      await Deno.writeTextFile(`${stateDir}/earlier/packages`, earlier.packages);
    }
    return await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "package_dirs() { echo a; echo b; }",
        'jq() { case "$3" in a/*) echo @veryfront/ext-yaml ;; *) echo @veryfront/ext-toml ;; esac; }',
        "gh() {",
        '  case "$*" in',
        // run 499 is another run; run 500 is this run's earlier attempt
        '    *"artifacts?name=rc-publication-intent"*) echo "6 499"; [ -d "$STATE_DIR/earlier" ] && echo "7 500"; return 0 ;;',
        '    *"/artifacts/7/zip") (cd "$STATE_DIR/earlier" && zip -q - version packages) ;;',
        "    *) return 1 ;;",
        "  esac",
        "}",
        'run_rc_publication_marker "$MARKER_DIR"',
      ].join("\n"),
      {
        VERSION: "0.1.1289-rc.26376",
        MARKER_DIR: `${stateDir}/marker`,
        GITHUB_OUTPUT: `${stateDir}/output`,
        STATE_DIR: stateDir,
        GITHUB_REPOSITORY: "veryfront/veryfront-code",
        GITHUB_RUN_ID: "500",
      },
    );
  }

  it("records the version and exact package set before publishing", async () => {
    await withTempDir(async (stateDir) => {
      const output = await runMarker(stateDir, null);
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        await Deno.readTextFile(`${stateDir}/marker/version`),
        "0.1.1289-rc.26376\n",
      );
      assertEquals(
        await Deno.readTextFile(`${stateDir}/marker/packages`),
        "@veryfront/ext-toml\n@veryfront/ext-yaml\n",
      );
      assertEquals(
        await Deno.readTextFile(`${stateDir}/output`),
        "record-intent=true\n",
      );
    });
  });

  it("keeps an earlier attempt's intent when a re-run publishes fewer packages", async () => {
    // Attempt 1 also wrote the core; attempt 2 runs with the core suspended.
    // Replacing attempt 1's intent would delete it before the new upload is
    // durable, so it stays, and this attempt settles all of its packages.
    await withTempDir(async (stateDir) => {
      const output = await runMarker(stateDir, {
        version: "0.1.1289-rc.26376\n",
        packages: "@veryfront/ext-toml\n@veryfront/ext-yaml\nveryfront\n",
      });
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        await Deno.readTextFile(`${stateDir}/marker/packages`),
        "@veryfront/ext-toml\n@veryfront/ext-yaml\nveryfront\n",
      );
      assertEquals(
        await Deno.readTextFile(`${stateDir}/output`),
        "record-intent=false\n",
      );
    });
  });

  it("refuses a re-run that would publish packages its earlier intent does not name", async () => {
    await withTempDir(async (stateDir) => {
      const output = await runMarker(stateDir, {
        version: "0.1.1289-rc.26376\n",
        packages: "@veryfront/ext-yaml\nveryfront\n",
      });
      assertNotEquals(output.code, 0);
      assertStringIncludes(
        decoder.decode(output.stderr),
        "replacing that intent is not safe",
      );
      await assertRejects(() => Deno.readTextFile(`${stateDir}/output`));
    });
  });

  it("refuses to record an intent over an earlier attempt for another version", async () => {
    await withTempDir(async (stateDir) => {
      const output = await runMarker(stateDir, {
        version: "0.1.1289-rc.26300\n",
        packages: "veryfront\n",
      });
      assertNotEquals(output.code, 0);
      assertStringIncludes(
        decoder.decode(output.stderr),
        "Could not read the earlier attempt",
      );
    });
  });

  it("skips an intent whose run recorded a settled publication", async () => {
    const { output, reads } = await runRcTagSettle(
      [{ rc: "0.1.1289-rc.26374", versions: ["0.1.1289-rc.26374"] }],
      {
        SETTLE_COMMAND: "run_rc_unsettled_check",
        VERSION: "0.1.1289-rc.26377",
        SETTLED_RUNS: "300\n2026-12-07T09:00:00Z\n400\n2026-12-07T10:05:00Z",
      },
      [{ id: 7, run: "400", version: "0.1.1289-rc.26376" }],
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(reads, 0);
  });

  it("does not let an earlier attempt's settled artifact settle a re-run's intent", async () => {
    // Attempt 1 of run 400 settled at 10:05; attempt 2 overwrote the intent at
    // 11:00 and was cancelled before npm showed its write.
    const { output } = await runRcTagSettle(
      [{ rc: "0.1.1289-rc.26374", versions: ["0.1.1289-rc.26374"] }],
      {
        SETTLE_COMMAND: "run_rc_unsettled_check",
        VERSION: "0.1.1289-rc.26377",
        SETTLED_RUNS: "400\n2026-12-07T10:05:00Z",
      },
      [{
        id: 7,
        run: "400",
        version: "0.1.1289-rc.26376",
        at: "2026-12-07T11:00:00Z",
      }],
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(decoder.decode(output.stderr), "Run 400 may still land");
  });

  it("ignores a manual bootstrap prerelease that sorts above the RCs", async () => {
    const { output } = await runRcTagSettle([{
      rc: "0.1.1289-rc.26376",
      versions: ["0.1.1289-setup.0", "0.1.1289-rc.26376"],
      unattested: ["0.1.1289-setup.0"],
    }]);
    assertEquals(output.code, 0, decoder.decode(output.stderr));
  });

  it("fails closed when npm exposes no attestations in the packument", async () => {
    const versions = ["0.1.1289-rc.26374", "0.1.1289-rc.26376"];
    const { output } = await runRcTagSettle(
      [{ rc: "0.1.1289-rc.26376", versions, unattested: versions }],
      { SETTLE_SCOPE: "prior", VERSION: "0.1.1289-rc.26377" },
    );
    assertNotEquals(output.code, 0);
    assertStringIncludes(
      decoder.decode(output.stdout),
      "cannot be told apart",
    );
  });

  it("settles this run's candidate before npm shows its attestations", async () => {
    const { output } = await runRcTagSettle([{
      rc: "0.1.1289-rc.26376",
      versions: ["0.1.1289-rc.26374", "0.1.1289-rc.26376"],
      unattested: ["0.1.1289-rc.26376"],
    }]);
    assertEquals(output.code, 0, decoder.decode(output.stderr));
  });

  it("settles with the same rc_key comparator as the publisher", async () => {
    const script = await Deno.readTextFile(scriptPath);
    const normalize = (value: string | undefined) =>
      value?.split("\n").map((line) => line.trim()).filter(Boolean).join("\n");
    const shared = script.match(/RC_KEY_JQ='\n([\s\S]*?)\n'/)?.[1];
    const inline = script.match(
      /rc_tag_for_package\(\) \{[\s\S]*?\n(\s*def rc_key:[\s\S]*?\)\)\];)/,
    )
      ?.[1];
    assert(shared && inline, "both rc_key copies must exist");
    assertEquals(normalize(shared), normalize(inline));
  });

  it("lets the next run see the settled rc and publish an older RC as rc-history", async () => {
    // The newer run (26376) waited for its rc tag above, so when the older run
    // (26375) takes the lock its tag lookup reads the newer rc.
    await withPackageFixture(
      "@veryfront/ext-yaml",
      async ({ packageDir, npmLog }) => {
        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            LOG_NPM_CALL,
            '  if [ "$1" = dist-tag ]; then echo "rc: 0.1.1289-rc.26376"; return 0; fi',
            "  return 91",
            "}",
            'rc_tag_for_package "$PACKAGE_NAME"',
          ].join("\n"),
          {
            NPM_LOG: npmLog,
            PACKAGE_DIR: packageDir,
            PACKAGE_NAME: "@veryfront/ext-yaml",
            VERSION: "0.1.1289-rc.26375",
          },
        );
        assertEquals(output.code, 0, decoder.decode(output.stderr));
        assertEquals(decoder.decode(output.stdout).trim(), "rc-history");
      },
    );
  });

  it("waits for the RC tag write when checking gitHead", async () => {
    await withTempDir(async (stateDir) => {
      const count = `${stateDir}/reads`;
      await Deno.writeTextFile(count, "0");
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "sleep() { :; }",
          'curl() { printf \'%s\\n\' "$(jq -n --arg version "$VERSION" --arg head "$GITHUB_SHA" \'{name:"veryfront",version:$version,gitHead:$head}\')" 200; }',
          "npm() {",
          '  if [ "$1" = config ]; then echo https://registry.npmjs.org/; return; fi',
          '  n=$(cat "$READ_COUNT"); n=$((n + 1)); echo "$n" > "$READ_COUNT"',
          `  if [ "$n" -eq 1 ]; then echo 'rc: 0.1.2-rc.200'; else echo 'rc: 0.1.2-rc.201'; fi`,
          "}",
          "wait_for_npm_git_head veryfront rc",
        ].join("\n"),
        {
          VERSION: "0.1.2-rc.201",
          GITHUB_SHA: "expected-commit",
          READ_COUNT: count,
          NPM_GIT_HEAD_WAIT_ATTEMPTS: "2",
          NPM_GIT_HEAD_WAIT_DELAY_SECONDS: "0",
        },
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals((await Deno.readTextFile(count)).trim(), "2");
    });
  });

  it("publishes the canonical tarball without repacking the materialized package", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/npm`;
      const artifactDir = `${stateDir}/artifact`;
      const tarball = `${artifactDir}/veryfront-0.1.0.tgz`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.mkdir(artifactDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "veryfront", version: "0.1.0" }),
      );
      await Deno.writeTextFile(tarball, "canonical tarball bytes");
      await Deno.writeTextFile(
        `${artifactDir}/manifest.json`,
        JSON.stringify({
          packages: [{
            name: "veryfront",
            version: "0.1.0",
            file: "veryfront-0.1.0.tgz",
            sha256: "0".repeat(64),
          }],
        }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "verify_npm_compatibility_artifact() { :; }",
          'deno() { for dir in $(package_dirs); do run_rc_publish_package "$dir"; done; }',
          "package_dirs() { printf '%s\\n' \"$PACKAGE_DIR\"; }",
          "update_package_version() { return 97; }",
          "rc_tag_for_package() { echo rc; }",
          "wait_for_npm_git_head() { return 0; }",
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "view" ]; then return 1; fi',
          "}",
          "run_rc_publish",
        ].join("\n"),
        {
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PACK_DIR: artifactDir,
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        (await Deno.readTextFile(npmLog)).trim().split("\n"),
        [
          "view veryfront@0.1.0 version",
          `publish ${tarball} --provenance --access public --tag rc`,
        ],
      );
    });
  });

  for (
    const publishFunction of [
      "rc_publish_package_dir",
      "release_publish_package_dir",
    ]
  ) {
    it(`sanitizes failed npm publish output from ${publishFunction}`, async () => {
      await withTempDir(async (stateDir) => {
        const packageDir = `${stateDir}/package`;
        await Deno.mkdir(packageDir);
        await Deno.writeTextFile(
          `${packageDir}/package.json`,
          JSON.stringify({ name: "@veryfront/ext-auth-jwt" }),
        );

        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            '  if [ "$1" = "view" ]; then return 1; fi',
            '  printf "%s\\n" "npm error auth Bearer fixture-publish-token" >&2',
            '  printf "%s\\n" "npm error cache=/tmp/npm-private/publish.log" >&2',
            "  return 42",
            "}",
            `${publishFunction} "$PACKAGE_DIR"`,
          ].join("\n"),
          {
            GITHUB_SHA: "expected-commit",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.1069",
          },
        );

        const combinedOutput = decoder.decode(
          new Uint8Array([...output.stdout, ...output.stderr]),
        );
        assertEquals(output.code, 42, combinedOutput);
        assertStringIncludes(combinedOutput, "Bearer <REDACTED>");
        assertStringIncludes(combinedOutput, "cache=<path>");
        assertEquals(combinedOutput.includes("fixture-publish-token"), false);
        assertEquals(combinedOutput.includes("/tmp/npm-private"), false);
      });
    });
  }

  for (const publishFunction of ["run_rc_publish", "run_release_publish"]) {
    it(`blocks ${publishFunction} before publish when canonical artifact verification fails`, async () => {
      await withTempDir(async (stateDir) => {
        const artifactDir = `${stateDir}/artifact`;
        const tarball = `${artifactDir}/veryfront-0.1.0.tgz`;
        const callLog = `${stateDir}/calls.log`;
        await Deno.mkdir(artifactDir);
        await Deno.writeTextFile(tarball, "tampered tarball bytes");
        await Deno.writeTextFile(
          `${artifactDir}/manifest.json`,
          JSON.stringify({
            schemaVersion: 1,
            rootPackage: "veryfront",
            rootExtensionNames: [],
            packages: [{
              name: "veryfront",
              version: "0.1.0",
              file: "veryfront-0.1.0.tgz",
              sha256: "0".repeat(64),
            }],
          }),
        );
        await Deno.writeTextFile(callLog, "");

        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            'package_dirs() { printf "%s\\n" "package_dirs" >> "$CALL_LOG"; }',
            'npm() { if [ "$1" = config ]; then return 1; fi; printf "%s\\n" "npm $*" >> "$CALL_LOG"; }',
            publishFunction,
          ].join("\n"),
          {
            CALL_LOG: callLog,
            GITHUB_SHA: "expected-commit",
            NPM_PACK_DIR: artifactDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(output.code, 1, decoder.decode(output.stderr));
        assertStringIncludes(
          decoder.decode(output.stderr),
          "npm compatibility artifact verify failed.",
        );
        assertStringIncludes(
          decoder.decode(output.stderr),
          "Canonical npm compatibility artifact verification failed",
        );
        assertEquals(
          await Deno.readTextFile(callLog),
          "",
          "Verification must fail before package enumeration or npm publish",
        );
      });
    });
  }

  for (const publishFunction of ["run_rc_publish", "run_release_publish"]) {
    for (const artifactGitHead of [undefined, "f".repeat(40)]) {
      const identityCase = artifactGitHead === undefined
        ? "missing"
        : "mismatched";
      it(`blocks ${publishFunction} before publish when canonical tarball gitHead is ${identityCase}`, async () => {
        await withTempDir(async (stateDir) => {
          const packageDir = `${stateDir}/npm`;
          const artifactDir = `${stateDir}/artifact`;
          const callLog = `${stateDir}/calls.log`;
          await Deno.mkdir(packageDir);
          await Deno.writeTextFile(
            `${packageDir}/package.json`,
            JSON.stringify({ name: "veryfront", version: "0.1.0" }),
          );
          await writeCanonicalTarballArtifact(
            stateDir,
            artifactDir,
            artifactGitHead,
          );
          await Deno.writeTextFile(callLog, "");

          const output = await runBash(
            [
              "set -euo pipefail",
              'source "$SCRIPT_PATH"',
              'package_dirs() { printf "%s\\n" "package_dirs" >> "$CALL_LOG"; }',
              'npm() { if [ "$1" = config ]; then return 1; fi; printf "%s\\n" "npm $*" >> "$CALL_LOG"; }',
              publishFunction,
            ].join("\n"),
            {
              CALL_LOG: callLog,
              GITHUB_SHA: "0".repeat(40),
              NPM_PACK_DIR: artifactDir,
              VERSION: "0.1.0",
            },
          );

          assertEquals(output.code, 1, decoder.decode(output.stderr));
          assertStringIncludes(
            decoder.decode(output.stderr),
            "Canonical npm compatibility artifact verification failed",
          );
          assertEquals(
            await Deno.readTextFile(callLog),
            "",
            "Commit identity verification must fail before package enumeration or npm publish",
          );
        });
      });
    }
  }

  for (const publishFunction of ["run_rc_publish", "run_release_publish"]) {
    it(`blocks ${publishFunction} when the manifest omits a package`, async () => {
      await withTempDir(async (stateDir) => {
        const packageDir = `${stateDir}/npm`;
        const artifactDir = `${stateDir}/artifact`;
        const npmLog = `${stateDir}/npm.log`;
        await Deno.mkdir(packageDir);
        await Deno.mkdir(artifactDir);
        await Deno.writeTextFile(
          `${packageDir}/package.json`,
          JSON.stringify({ name: "veryfront", version: "0.1.0" }),
        );
        await Deno.writeTextFile(
          `${artifactDir}/manifest.json`,
          JSON.stringify({ packages: [] }),
        );
        await Deno.writeTextFile(npmLog, "");

        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "verify_npm_compatibility_artifact() { :; }",
            'deno() { for dir in $(package_dirs); do run_rc_publish_package "$dir"; done; }',
            "package_dirs() { printf '%s\\n' \"$PACKAGE_DIR\"; }",
            'npm() { if [ "$1" = config ]; then return 1; fi; printf "%s\\n" "$*" >> "$NPM_LOG"; }',
            publishFunction,
          ].join("\n"),
          {
            GITHUB_SHA: "expected-commit",
            NPM_LOG: npmLog,
            NPM_PACK_DIR: artifactDir,
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(output.code, 1, decoder.decode(output.stderr));
        assertStringIncludes(
          decoder.decode(output.stderr),
          "Canonical npm publish spec for veryfront is empty",
        );
        assertEquals(
          await Deno.readTextFile(npmLog),
          "",
          "A package missing from the manifest must fail before npm publish",
        );
      });
    });
  }

  it("tolerates npm gitHead metadata appearing after 120 seconds", async () => {
    const stateDir = await Deno.makeTempDir();
    const countFile = `${stateDir}/npm-view-count`;
    await Deno.writeTextFile(countFile, "0");

    try {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          '  if [ "$count" -ge 26 ]; then',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "  fi",
          "}",
          "sleep() { :; }",
          'wait_for_npm_git_head "@veryfront/ext-auth-jwt"',
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1069",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(await Deno.readTextFile(countFile), "26");
    } finally {
      await Deno.remove(stateDir, { recursive: true });
    }
  });

  it("fails fast when npm reports a wrong non-empty gitHead", async () => {
    const stateDir = await Deno.makeTempDir();
    const countFile = `${stateDir}/npm-view-count`;
    const sleepFile = `${stateDir}/sleep-count`;
    await Deno.writeTextFile(countFile, "0");
    await Deno.writeTextFile(sleepFile, "0");

    try {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          '  printf "%s\\n" "wrong-commit"',
          "}",
          "sleep() {",
          '  count="$(cat "$SLEEP_FILE")"',
          '  printf "%s" "$((count + 1))" > "$SLEEP_FILE"',
          "}",
          'if wait_for_npm_git_head "@veryfront/ext-auth-jwt"; then',
          "  exit 91",
          "fi",
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          GITHUB_SHA: "expected-commit",
          SLEEP_FILE: sleepFile,
          VERSION: "0.1.1069",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(await Deno.readTextFile(countFile), "1");
      assertEquals(await Deno.readTextFile(sleepFile), "0");
    } finally {
      await Deno.remove(stateDir, { recursive: true });
    }
  });

  it("rejects an RC rerun when the existing version has a mismatched gitHead", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-auth-jwt" }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then',
          '    printf "%s\\n" "$VERSION"',
          "    return 0",
          "  fi",
          '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
          '    printf "%s\\n" "wrong-commit"',
          "    return 0",
          "  fi",
          "  return 92",
          "}",
          'rc_publish_package_dir "$PACKAGE_DIR"',
        ].join("\n"),
        {
          GITHUB_SHA: "expected-commit",
          NPM_LOG: npmLog,
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.1069",
        },
      );

      assertEquals(output.code, 1, decoder.decode(output.stderr));
      assertStringIncludes(
        decoder.decode(output.stderr),
        "gitHead does not match this commit",
      );
      assertEquals(
        (await Deno.readTextFile(npmLog)).trim().split("\n"),
        [
          "view @veryfront/ext-auth-jwt@0.1.1069 version",
          "view @veryfront/ext-auth-jwt@0.1.1069 gitHead",
        ],
      );
    });
  });

  it("allows stable registry processing past 180 reads without polling settled extensions again", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "round=0",
        "extensions=0",
        "sleep() { round=$((round + 1)); }",
        "lookup_npm_git_head() {",
        '  PUBLISHED_GIT_HEAD=""',
        '  if [ "$1" = extension ]; then',
        "    extensions=$((extensions + 1))",
        '    PUBLISHED_GIT_HEAD="$GITHUB_SHA"',
        '  elif [ "$round" -ge 200 ]; then',
        '    PUBLISHED_GIT_HEAD="$GITHUB_SHA"',
        "  fi",
        "}",
        "wait_for_stable_npm_git_heads extension veryfront",
        'echo "rounds=$round extensions=$extensions"',
      ].join("\n"),
      { VERSION: "0.1.1300", GITHUB_SHA: "expected-head" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertStringIncludes(
      decoder.decode(output.stdout),
      "rounds=200 extensions=1",
    );
  });

  for (
    const scenario of [
      "converges",
      "mismatch",
      "exhausted",
      "budget",
      "lookup-budget",
    ]
  ) {
    it(`stable metadata batch ${scenario} preserves verification after all publishes`, async () => {
      await withTempDir(async (stateDir) => {
        const log = `${stateDir}/log`;
        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "verify_npm_compatibility_artifact() { :; }",
            "package_dirs() { printf '%s\\n' extension npm; }",
            "canonical_tarball_for_package_dir() { echo package.tgz; }",
            'jq() { echo "$PACKAGE_DIR"; }',
            'publish_npm_package_with_retry() { echo "publish:$1:$2" >> "$LOG"; }',
            "round=0",
            'sleep() { echo sleep >> "$LOG"; round=$((round + 1)); }',
            "lookup_npm_git_head() {",
            '  echo "lookup:$1:$round" >> "$LOG"',
            '  PUBLISHED_GIT_HEAD=""',
            '  if [ "$SCENARIO" = mismatch ]; then PUBLISHED_GIT_HEAD=wrong; fi',
            '  if [ "$SCENARIO" = lookup-budget ]; then NPM_GIT_HEAD_WAIT_SPENT_SECONDS=$((NPM_GIT_HEAD_WAIT_SPENT_SECONDS + 10)); fi',
            '  if [ "$SCENARIO" = converges ] && [ "$round" -ge 2 ]; then PUBLISHED_GIT_HEAD="$GITHUB_SHA"; fi',
            "}",
            "run_release_publish",
          ].join("\n"),
          {
            VERSION: "0.1.0",
            GITHUB_SHA: "expected-head",
            NPM_PACK_DIR: "artifact",
            LOG: log,
            SCENARIO: scenario,
            NPM_GIT_HEAD_WAIT_ATTEMPTS: "3",
            NPM_GIT_HEAD_WAIT_DELAY_SECONDS: "10",
            NPM_GIT_HEAD_WAIT_TOTAL_SECONDS: scenario.endsWith("budget")
              ? "20"
              : "200",
          },
        );
        const lines = (await Deno.readTextFile(log)).trim().split("\n");
        assertEquals(lines.slice(0, 2), [
          "publish:fail-closed:extension",
          "publish:fail-closed:npm",
        ]);
        assertEquals(output.code, scenario === "converges" ? 0 : 1);
        const sleeps = lines.filter((line) => line === "sleep").length;
        assertEquals(
          sleeps,
          { converges: 2, budget: 2, exhausted: 3 }[scenario as string] ?? 0,
        );
        if (scenario === "converges") {
          assertEquals(lines.slice(2), [
            "lookup:extension:0",
            "lookup:npm:0",
            "sleep",
            "lookup:extension:1",
            "lookup:npm:1",
            "sleep",
            "lookup:extension:2",
            "lookup:npm:2",
          ]);
        } else {
          assertStringIncludes(
            decoder.decode(output.stdout),
            `::error::Published extension@0.1.0 gitHead is ${
              scenario === "mismatch" ? "wrong" : ""
            }, expected expected-head.`,
          );
        }
      });
    });
  }

  // A stable publish on 2026-09-21 landed 58 minutes after `npm publish` started
  // and its gitHead metadata appeared 43 seconds after a five-minute wait gave
  // up, so the release failed after npm had already published the version.
  it("tolerates npm gitHead metadata appearing after the former five-minute window", async () => {
    await withTempDir(async (stateDir) => {
      const countFile = `${stateDir}/npm-view-count`;
      await Deno.writeTextFile(countFile, "0");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          '  if [ "$count" -ge 100 ]; then',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "  fi",
          "}",
          "sleep() { :; }",
          'wait_for_npm_git_head "veryfront"',
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1260",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(await Deno.readTextFile(countFile), "100");
    });
  });

  it("bounds the gitHead metadata wait by NPM_GIT_HEAD_WAIT_ATTEMPTS", async () => {
    await withTempDir(async (stateDir) => {
      const countFile = `${stateDir}/npm-view-count`;
      await Deno.writeTextFile(countFile, "0");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          "}",
          "sleep() { :; }",
          'if wait_for_npm_git_head "veryfront"; then exit 0; else exit 7; fi',
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1260",
          NPM_GIT_HEAD_WAIT_ATTEMPTS: "3",
        },
      );

      assertEquals(output.code, 7);
      // Three polling reads plus the final confirmation read.
      assertEquals(await Deno.readTextFile(countFile), "4");
    });
  });

  it("shares one gitHead metadata deadline across every package in a release", async () => {
    await withTempDir(async (stateDir) => {
      const countFile = `${stateDir}/npm-view-count`;
      await Deno.writeTextFile(countFile, "0");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          "}",
          "sleep() { :; }",
          // The shared budget is already spent, so neither package polls again:
          // each makes one read plus the final confirmation read.
          'wait_for_npm_git_head "veryfront" && exit 3',
          'wait_for_npm_git_head "@veryfront/ext-auth-jwt" && exit 4',
          "exit 0",
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1261",
          NPM_GIT_HEAD_WAIT_TOTAL_SECONDS: "0",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(await Deno.readTextFile(countFile), "4");
    });
  });

  it("defaults the shared metadata budget to cover a full release at normal registry pace", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        'printf "%s %s" "$NPM_GIT_HEAD_WAIT_TOTAL_SECONDS" "$NPM_GIT_HEAD_WAIT_DELAY_SECONDS"',
      ].join("\n"),
      {},
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    const [totalSeconds, delaySeconds] = decoder.decode(output.stdout).split(
      " ",
    ).map(Number);
    // 0.1.1261 needed up to 19 metadata polls per package and spent the old
    // 30-minute budget on its first 21 packages; a release publishes ~30.
    const slowestNormalPackageSeconds = 19 * delaySeconds;
    const releasePackageCount = 30;
    assertEquals(
      totalSeconds >= releasePackageCount * slowestNormalPackageSeconds,
      true,
      `budget ${totalSeconds}s`,
    );
    // Still bounded well under GitHub's 6-hour default job limit.
    assertEquals(totalSeconds <= 4 * 60 * 60, true, `budget ${totalSeconds}s`);
  });

  it("counts only time spent waiting against the shared metadata budget", async () => {
    await withTempDir(async (stateDir) => {
      const countFile = `${stateDir}/npm-view-count`;
      await Deno.writeTextFile(countFile, "0");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          "}",
          "sleep() { :; }",
          // Wall-clock time (for example spent publishing other packages) must
          // not consume the budget: a clock that jumps far ahead changes nothing.
          "date() { echo 9999999999; }",
          // 20s budget at 10s per wait: the first package polls twice, then
          // the second package gets only its initial read and a confirmation.
          'wait_for_npm_git_head "veryfront" && exit 3',
          'wait_for_npm_git_head "@veryfront/ext-auth-jwt" && exit 4',
          "exit 0",
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1261",
          NPM_GIT_HEAD_WAIT_TOTAL_SECONDS: "20",
          NPM_GIT_HEAD_WAIT_DELAY_SECONDS: "10",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      // Package 1: 3 polling reads + 1 confirmation; package 2: 1 read + 1 confirmation.
      assertEquals(await Deno.readTextFile(countFile), "6");
    });
  });

  it("charges slow registry lookups to the shared metadata budget", async () => {
    await withTempDir(async (stateDir) => {
      const countFile = `${stateDir}/npm-view-count`;
      const clockFile = `${stateDir}/clock`;
      await Deno.writeTextFile(countFile, "0");
      await Deno.writeTextFile(clockFile, "1000");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          // Each registry lookup takes 50 seconds on the stubbed clock.
          '  clock="$(cat "$CLOCK_FILE")"',
          '  printf "%s" "$((clock + 50))" > "$CLOCK_FILE"',
          "}",
          "sleep() { :; }",
          'date() { cat "$CLOCK_FILE"; }',
          // 120s budget, 10s per wait: lookups 50+10, 50+10, then 50 spends it.
          'wait_for_npm_git_head "veryfront" && exit 3',
          'wait_for_npm_git_head "@veryfront/ext-auth-jwt" && exit 4',
          "exit 0",
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          CLOCK_FILE: clockFile,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1261",
          NPM_GIT_HEAD_WAIT_TOTAL_SECONDS: "120",
          NPM_GIT_HEAD_WAIT_DELAY_SECONDS: "10",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      // Package 1: 3 polling reads + 1 confirmation; package 2: 1 read + 1 confirmation.
      assertEquals(await Deno.readTextFile(countFile), "6");
    });
  });

  it("charges successful slow lookups to the shared metadata budget", async () => {
    await withTempDir(async (stateDir) => {
      const countFile = `${stateDir}/npm-view-count`;
      const clockFile = `${stateDir}/clock`;
      await Deno.writeTextFile(countFile, "0");
      await Deno.writeTextFile(clockFile, "1000");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          '  clock="$(cat "$CLOCK_FILE")"',
          '  printf "%s" "$((clock + 50))" > "$CLOCK_FILE"',
          // The first package resolves (slowly); the second stays empty.
          '  if [ "$2" = "veryfront@${VERSION}" ]; then printf "%s\\n" "$GITHUB_SHA"; fi',
          "}",
          "sleep() { :; }",
          'date() { cat "$CLOCK_FILE"; }',
          'wait_for_npm_git_head "veryfront" || exit 3',
          'wait_for_npm_git_head "@veryfront/ext-auth-jwt" && exit 4',
          "exit 0",
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          CLOCK_FILE: clockFile,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1261",
          NPM_GIT_HEAD_WAIT_TOTAL_SECONDS: "60",
          NPM_GIT_HEAD_WAIT_DELAY_SECONDS: "10",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      // Package 1's successful 50s lookup is charged, so package 2's first 50s
      // lookup spends the 60s budget: one read plus the confirmation.
      assertEquals(await Deno.readTextFile(countFile), "3");
    });
  });

  it("bounds every metadata lookup with a fetch timeout and a single retry", async () => {
    await withTempDir(async (stateDir) => {
      const npmLog = `${stateDir}/npm.log`;
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          'npm() { if [ "$1" = config ]; then return 1; fi; printf "%s\\n" "$*" >> "$NPM_LOG"; }',
          "sleep() { :; }",
          'wait_for_npm_git_head "veryfront" && exit 3',
          "exit 0",
        ].join("\n"),
        {
          NPM_LOG: npmLog,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1261",
          NPM_GIT_HEAD_WAIT_ATTEMPTS: "1",
          NPM_GIT_HEAD_LOOKUP_TIMEOUT_MS: "45000",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals((await Deno.readTextFile(npmLog)).trim().split("\n"), [
        "view veryfront@0.1.1261 gitHead --fetch-timeout=45000 --fetch-retries=1",
        "view veryfront@0.1.1261 gitHead --fetch-timeout=45000 --fetch-retries=1",
      ]);
    });
  });

  it("charges the final confirmation lookup to the shared metadata budget", async () => {
    await withTempDir(async (stateDir) => {
      const countFile = `${stateDir}/npm-view-count`;
      const clockFile = `${stateDir}/clock`;
      await Deno.writeTextFile(countFile, "0");
      await Deno.writeTextFile(clockFile, "1000");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  count="$(cat "$COUNT_FILE")"',
          "  count=$((count + 1))",
          '  printf "%s" "$count" > "$COUNT_FILE"',
          '  clock="$(cat "$CLOCK_FILE")"',
          '  printf "%s" "$((clock + 50))" > "$CLOCK_FILE"',
          "}",
          "sleep() { :; }",
          'date() { cat "$CLOCK_FILE"; }',
          'wait_for_npm_git_head "veryfront" && exit 3',
          'wait_for_npm_git_head "@veryfront/ext-auth-jwt" && exit 4',
          "exit 0",
        ].join("\n"),
        {
          COUNT_FILE: countFile,
          CLOCK_FILE: clockFile,
          GITHUB_SHA: "expected-commit",
          VERSION: "0.1.1261",
          NPM_GIT_HEAD_WAIT_ATTEMPTS: "2",
          NPM_GIT_HEAD_WAIT_TOTAL_SECONDS: "200",
          NPM_GIT_HEAD_WAIT_DELAY_SECONDS: "10",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      // Package 1: 2 polling reads + a charged 50s confirmation (170s spent);
      // package 2: its first read spends the budget, then one confirmation.
      assertEquals(await Deno.readTextFile(countFile), "5");
    });
  });

  it("waits for an existing RC version's missing gitHead metadata", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-auth-jwt" }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then',
          '    printf "%s\\n" "$VERSION"',
          "    return 0",
          "  fi",
          '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
          '    if [ "$(grep -c gitHead "$NPM_LOG")" -lt 4 ]; then return 0; fi',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "    return 0",
          "  fi",
          "  return 92",
          "}",
          "sleep() { :; }",
          'rc_publish_package_dir "$PACKAGE_DIR"',
        ].join("\n"),
        {
          GITHUB_SHA: "expected-commit",
          NPM_LOG: npmLog,
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.1069",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertStringIncludes(
        decoder.decode(output.stdout),
        "already published for this commit; skipping npm publish",
      );
      const calls = (await Deno.readTextFile(npmLog)).trim().split("\n");
      assertEquals(
        calls.filter((line) => line.startsWith("publish")).length,
        0,
      );
      assertEquals(
        calls.filter((line) => / gitHead( |$)/.test(line)).length,
        4,
      );
    });
  });

  it("reports a sanitized npm lookup failure when an existing RC version gitHead cannot be read", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-auth-jwt" }),
      );

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then',
          '    printf "%s\\n" "$VERSION"',
          "    return 0",
          "  fi",
          '  printf "%s\\n" "npm error code E503" >&2',
          '  printf "%s\\n" "npm error auth Bearer fixture-lookup-token" >&2',
          '  printf "%s\\n" "npm error cache=/tmp/npm-private/git-head.log" >&2',
          "  return 42",
          "}",
          'rc_publish_package_dir "$PACKAGE_DIR"',
        ].join("\n"),
        {
          GITHUB_SHA: "expected-commit",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.1069",
        },
      );

      const stderr = decoder.decode(output.stderr);
      assertEquals(output.code, 42, stderr);
      assertStringIncludes(
        stderr,
        "npm registry gitHead lookup failed for @veryfront/ext-auth-jwt@0.1.1069 (status 42)",
      );
      assertStringIncludes(stderr, "npm error code E503");
      assertStringIncludes(stderr, "Bearer <REDACTED>");
      assertStringIncludes(stderr, "cache=<path>");
      assertEquals(stderr.includes("fixture-lookup-token"), false);
      assertEquals(stderr.includes("/tmp/npm-private"), false);
      assertEquals(
        stderr.includes("gitHead does not match this commit"),
        false,
      );
    });
  });

  it("skips an RC package already published for the same commit", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-auth-jwt" }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then',
          '    printf "%s\\n" "$VERSION"',
          "    return 0",
          "  fi",
          '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "    return 0",
          "  fi",
          "  return 92",
          "}",
          'rc_publish_package_dir "$PACKAGE_DIR"',
        ].join("\n"),
        {
          GITHUB_SHA: "expected-commit",
          NPM_LOG: npmLog,
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.1069",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(
        (await Deno.readTextFile(npmLog)).trim().split("\n"),
        [
          "view @veryfront/ext-auth-jwt@0.1.1069 version",
          "view @veryfront/ext-auth-jwt@0.1.1069 gitHead",
        ],
      );
      assertStringIncludes(
        decoder.decode(output.stdout),
        "already published for this commit; skipping npm publish",
      );
    });
  });

  it("does not recover a package already published for the commit on a release rerun", async () => {
    const stateDir = await Deno.makeTempDir();
    const packageDir = `${stateDir}/package`;
    const npmLog = `${stateDir}/npm.log`;
    await Deno.mkdir(packageDir);
    await Deno.writeTextFile(
      `${packageDir}/package.json`,
      JSON.stringify({ name: "@veryfront/ext-auth-jwt" }),
    );
    await Deno.writeTextFile(npmLog, "");

    try {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "    return 0",
          "  fi",
          '  printf "%s\\n" "previously published versions: $VERSION"',
          "  return 92",
          "}",
          "sleep() { return 93; }",
          'release_publish_package_dir "$PACKAGE_DIR"',
        ].join("\n"),
        {
          GITHUB_SHA: "expected-commit",
          NPM_LOG: npmLog,
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.1069",
        },
      );

      assertEquals(output.code, 92, decoder.decode(output.stderr));
      const calls = (await Deno.readTextFile(npmLog)).trim().split("\n");
      assertEquals(calls, [
        `publish ${packageDir} --provenance --access public`,
      ]);
      assertEquals(
        decoder.decode(output.stdout).includes("skipping npm publish"),
        false,
      );
    } finally {
      await Deno.remove(stateDir, { recursive: true });
    }
  });

  it("rejects an E404 unbootstrapped package name during release preflight", async () => {
    const stateDir = await Deno.makeTempDir();
    const npmLog = `${stateDir}/npm.log`;
    await Deno.writeTextFile(npmLog, "");

    try {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "package_names_from_workspace() {",
          '  printf "%s\\n" "@veryfront/ext-existing" "@veryfront/ext-new"',
          "}",
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "view" ] && [ "$2" = "@veryfront/ext-existing@*" ] && [ "$3" = "name" ]; then',
          '    printf "%s\\n" "@veryfront/ext-existing"',
          "    return 0",
          "  fi",
          '  printf "%s\\n" "npm error code E404" >&2',
          '  printf "%s\\n" "npm error 404 Not Found - GET https://registry.npmjs.org/@veryfront%2fext-new - Not found" >&2',
          "  return 1",
          "}",
          "run_preflight",
        ].join("\n"),
        {
          GITHUB_SHA: "expected-commit",
          NPM_LOG: npmLog,
          VERSION: "0.1.1189",
        },
      );

      assertEquals(output.code, 1, decoder.decode(output.stderr));
      assertStringIncludes(
        decoder.decode(output.stderr),
        "@veryfront/ext-new is not registered on npm",
      );
      assertStringIncludes(
        decoder.decode(output.stderr),
        "Publish each package once with a prerelease version and a non-latest dist-tag",
      );
      assertEquals(
        decoder.decode(output.stderr).includes("npm registry lookup failed"),
        false,
      );
      const calls = (await Deno.readTextFile(npmLog)).trim().split("\n");
      assertEquals(calls, [
        "view @veryfront/ext-existing@* name",
        "view @veryfront/ext-new@* name",
      ]);
    } finally {
      await Deno.remove(stateDir, { recursive: true });
    }
  });

  it("reports sanitized non-E404 registry lookup failures", async () => {
    const stateDir = await Deno.makeTempDir();
    const npmLog = `${stateDir}/npm.log`;
    await Deno.writeTextFile(npmLog, "");

    try {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "package_names_from_workspace() {",
          '  printf "%s\\n" "@veryfront/ext-existing" "@veryfront/ext-flaky"',
          "}",
          "npm() {",
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "view" ] && [ "$2" = "@veryfront/ext-existing@*" ] && [ "$3" = "name" ]; then',
          '    printf "%s\\n" "@veryfront/ext-existing"',
          "    return 0",
          "  fi",
          '  printf "%s\\n" "npm error code E503" >&2',
          '  printf "%s\\n" "npm error 503 Service Unavailable" >&2',
          '  printf "%s\\n" "npm error auth Bearer fixture-token_~-/+=" >&2',
          '  printf "%s\\n" "npm error quoted-bearer=\\"Bearer fixture-token_~-/+=\\"" >&2',
          '  printf "%s\\n" "npm error comma-bearer=Bearer fixture-token_~-/+=," >&2',
          '  printf "%s\\n" "npm error quoted-url=\\"https://registry.npmjs.org/?token=fixture-token_~-/+=\\"" >&2',
          '  printf "%s\\n" "npm error comma-url=https://registry.npmjs.org/?token=fixture-token_~-/+=," >&2',
          '  printf "%s\\n" "npm error quoted-auth=\\"_authToken=fixture-token_~-/+=\\"" >&2',
          '  printf "%s\\n" "npm error comma-auth=_authToken=fixture-token_~-/+=," >&2',
          '  printf "%s\\n" "npm error cache=/tmp/npm-private/cache.log" >&2',
          '  printf "%s\\n" "npm error quoted=\\"/tmp/npm-private/quoted.log\\"" >&2',
          '  printf "%s\\n" "npm error paren-posix=(/tmp/npm-private/paren.log)" >&2',
          '  printf "%s\\n" "npm error comma-posix=/tmp/npm-private/comma.log," >&2',
          '  printf "%s\\n" "npm error single-posix=\'/tmp/npm-private/single.log\'" >&2',
          '  printf "%s\\n" "npm error bracket-posix=[/tmp/npm-private/bracket.log]" >&2',
          '  printf "%s\\n" "npm error spaced-posix=\\"/tmp/npm private/spaced.log\\"" >&2',
          '  printf "%s\\n" "npm error file-posix=file:///tmp/npm-private/file.log" >&2',
          '  printf "%s\\n" "npm error paren-file=(file:///tmp/npm-private/paren.log)" >&2',
          '  printf "%s\\n" "npm error comma-file=file:///tmp/npm-private/comma.log," >&2',
          '  printf "%s\\n" "npm error file-windows=file:///C:/Users/runner/file.log" >&2',
          '  printf "%s\\n" "npm error config C:\\\\Users\\\\runner\\\\.npmrc" >&2',
          '  printf "%s\\n" "npm error quoted-win=\\"C:\\\\Users\\\\runner\\\\quoted.log\\"" >&2',
          '  printf "%s\\n" "npm error paren-win=(C:\\\\Users\\\\runner\\\\paren.log)" >&2',
          '  printf "%s\\n" "npm error comma-win=C:\\\\Users\\\\runner\\\\comma.log," >&2',
          '  printf "%s\\n" "npm error single-win=\'C:\\\\Users\\\\CI Runner\\\\single.log\'" >&2',
          '  printf "%s\\n" "npm error workspace D:/build/private/package" >&2',
          '  printf "%s\\n" "npm error share \\\\\\\\server\\\\private\\\\debug.log" >&2',
          '  printf "%s\\n" "npm error quoted-share=\\"\\\\\\\\server\\\\private\\\\quoted.log\\"" >&2',
          '  printf "%s\\n" "npm error paren-share=(\\\\\\\\server\\\\private\\\\paren.log)" >&2',
          '  printf "%s\\n" "npm error comma-share=\\\\\\\\server\\\\private\\\\comma.log," >&2',
          '  printf "%s\\n" "npm error registry https://registry.npmjs.org/@veryfront%2fext-flaky" >&2',
          '  printf "%s\\n" "npm error A complete log of this run can be found in: /Users/runner/.npm/_logs/debug.log" >&2',
          "  return 42",
          "}",
          "run_preflight",
        ].join("\n"),
        {
          GITHUB_SHA: "expected-commit",
          NPM_LOG: npmLog,
          VERSION: "0.1.1189",
        },
      );

      assertEquals(output.code, 1, decoder.decode(output.stderr));
      const stderr = decoder.decode(output.stderr);
      assertStringIncludes(
        stderr,
        "npm registry lookup failed for @veryfront/ext-flaky (status 42)",
      );
      assertStringIncludes(stderr, "npm error code E503");
      assertStringIncludes(stderr, "Bearer <REDACTED>");
      assertStringIncludes(stderr, 'quoted-bearer="Bearer <REDACTED>"');
      assertStringIncludes(stderr, "comma-bearer=Bearer <REDACTED>,");
      assertStringIncludes(
        stderr,
        'quoted-url="https://registry.npmjs.org/?token=<REDACTED>"',
      );
      assertStringIncludes(
        stderr,
        "comma-url=https://registry.npmjs.org/?token=<REDACTED>,",
      );
      assertStringIncludes(stderr, 'quoted-auth="_authToken=<REDACTED>"');
      assertStringIncludes(stderr, "comma-auth=_authToken=<REDACTED>,");
      assertStringIncludes(stderr, "cache=<path>");
      assertStringIncludes(stderr, 'quoted="<path>"');
      assertStringIncludes(stderr, "paren-posix=(<path>)");
      assertStringIncludes(stderr, "comma-posix=<path>,");
      assertStringIncludes(stderr, "single-posix='<path>'");
      assertStringIncludes(stderr, "bracket-posix=[<path>]");
      assertStringIncludes(stderr, 'spaced-posix="<path>"');
      assertStringIncludes(stderr, "file-posix=file://<path>");
      assertStringIncludes(stderr, "paren-file=(file://<path>)");
      assertStringIncludes(stderr, "comma-file=file://<path>,");
      assertStringIncludes(stderr, "file-windows=file://<path>");
      assertStringIncludes(stderr, "config <path>");
      assertStringIncludes(stderr, 'quoted-win="<path>"');
      assertStringIncludes(stderr, "paren-win=(<path>)");
      assertStringIncludes(stderr, "comma-win=<path>,");
      assertStringIncludes(stderr, "single-win='<path>'");
      assertStringIncludes(stderr, 'quoted-share="<path>"');
      assertStringIncludes(stderr, "paren-share=(<path>)");
      assertStringIncludes(stderr, "comma-share=<path>,");
      assertStringIncludes(
        stderr,
        "registry https://registry.npmjs.org/@veryfront%2fext-flaky",
      );
      assertEquals(stderr.includes("fixture-token"), false);
      assertEquals(stderr.includes("/tmp/"), false);
      assertEquals(stderr.includes("C:\\"), false);
      assertEquals(stderr.includes("D:/"), false);
      assertEquals(stderr.includes("\\\\server"), false);
      assertEquals(stderr.includes("is not registered on npm"), false);
      assertEquals(
        stderr.includes("Publish each package once with a prerelease version"),
        false,
      );
      assertEquals(stderr.includes("/Users/"), false);
      const calls = (await Deno.readTextFile(npmLog)).trim().split("\n");
      assertEquals(calls, [
        "view @veryfront/ext-existing@* name",
        "view @veryfront/ext-flaky@* name",
      ]);
    } finally {
      await Deno.remove(stateDir, { recursive: true });
    }
  });

  for (
    const [reason, lookupError] of [
      ["registry outage", "npm error code E503"],
      ["permission refusal", "npm error code E403"],
      ["DNS failure", "npm error code EAI_AGAIN"],
      ["unknown failure", ""],
      [
        "incidental not-found text",
        "npm error code E503\nnpm error detail upstream E404",
      ],
      ["conflicting npm codes", "npm error code E404\nnpm error code E503"],
    ]
  ) {
    it(`fails the release version preflight closed on ${reason}`, async () => {
      await withTempDir(async (stateDir) => {
        const npmLog = `${stateDir}/npm.log`;
        await Deno.writeTextFile(npmLog, "");
        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            'package_names_from_workspace() { printf "%s\\n" "@veryfront/ext-existing"; }',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            LOG_NPM_CALL,
            '  if [ "$3" = "name" ]; then printf "%s\\n" "@veryfront/ext-existing"; return 0; fi',
            '  printf "%s\\n" "$LOOKUP_ERROR" >&2',
            '  printf "%s\\n" "npm error auth Bearer fixture-preflight-token" >&2',
            '  printf "%s\\n" "npm error cache=/tmp/private-preflight/cache.log" >&2',
            "  return 42",
            "}",
            "run_preflight",
            'printf "%s\\n" "preflight accepted"',
          ].join("\n"),
          { VERSION: "0.1.1285", NPM_LOG: npmLog, LOOKUP_ERROR: lookupError },
        );
        assertEquals(output.code, 1, decoder.decode(output.stderr));
        const stderr = decoder.decode(output.stderr);
        assertStringIncludes(
          stderr,
          "npm registry version lookup failed for @veryfront/ext-existing@0.1.1285 (status 42)",
        );
        assertStringIncludes(stderr, "Bearer <REDACTED>");
        assertStringIncludes(stderr, "cache=<path>");
        assertEquals(stderr.includes("fixture-preflight-token"), false);
        assertEquals(stderr.includes("/tmp/private-preflight"), false);
        assertEquals(
          decoder.decode(output.stdout).includes("preflight accepted"),
          false,
        );
        assertEquals(await loggedNpmCalls(npmLog), [
          "view @veryfront/ext-existing@* name",
          "view @veryfront/ext-existing@0.1.1285 version",
        ]);
      });
    });
  }

  it("accepts only confirmed missing target versions for every registered package", async () => {
    await withTempDir(async (stateDir) => {
      const npmLog = `${stateDir}/npm.log`;
      await Deno.writeTextFile(npmLog, "");
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          'package_names_from_workspace() { printf "%s\\n" "@veryfront/ext-first" "veryfront"; }',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          LOG_NPM_CALL,
          '  if [ "$3" = "name" ]; then printf "%s\\n" "registered"; return 0; fi',
          '  if [ "$2" = "@veryfront/ext-first@0.1.1285" ]; then',
          '    printf "%s\\n" "npm ERR! 404 Not Found" >&2',
          "  else",
          '    printf "%s\\n" "npm error code E404" >&2',
          "  fi",
          "  return 1",
          "}",
          "run_preflight",
        ].join("\n"),
        { VERSION: "0.1.1285", NPM_LOG: npmLog },
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(await loggedNpmCalls(npmLog), [
        "view @veryfront/ext-first@* name",
        "view veryfront@* name",
        "view @veryfront/ext-first@0.1.1285 version",
        "view veryfront@0.1.1285 version",
      ]);
      assertEquals(decoder.decode(output.stderr), "");
    });
  });

  it("fails the release preflight when a version already exists, even for this commit", async () => {
    await withTempDir(async (stateDir) => {
      const npmLog = `${stateDir}/npm.log`;
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "package_names_from_workspace() {",
          '  printf "%s\\n" "@veryfront/ext-existing"',
          "}",
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          LOG_NPM_CALL,
          '  if [ "$1" = "view" ] && [ "$3" = "name" ]; then',
          '    printf "%s\\n" "@veryfront/ext-existing"',
          "    return 0",
          "  fi",
          '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then',
          '    printf "%s\\n" "$VERSION"',
          "    return 0",
          "  fi",
          '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "    return 0",
          "  fi",
          "  return 1",
          "}",
          "run_preflight",
        ].join("\n"),
        {
          GITHUB_SHA: "expected-commit",
          NPM_LOG: npmLog,
          VERSION: "0.1.1189",
        },
      );

      assertEquals(output.code, 1, decoder.decode(output.stderr));
      assertStringIncludes(
        decoder.decode(output.stdout),
        "already exists on npm. Bump deno.json before releasing.",
      );
      const calls = await loggedNpmCalls(npmLog);
      assertEquals(calls, [
        "view @veryfront/ext-existing@* name",
        "view @veryfront/ext-existing@0.1.1189 version",
      ], "preflight must fail closed without consulting gitHead metadata");
    });
  });

  // npm answers a burst of publishes with `409 Conflict - Failed to save
  // packument`. The write sometimes still lands, so the publish path has to
  // recheck the registry and retry rather than failing the whole release.
  const CONFLICT_OUTPUT =
    "npm error code E409\nnpm error 409 Conflict - PUT https://registry.npmjs.org/@veryfront%2fext-llm-google - Failed to save packument.";

  for (
    const publishFunction of [
      "rc_publish_package_dir",
      "release_publish_package_dir",
    ]
  ) {
    it(`retries a transient npm 409 conflict in ${publishFunction}`, async () => {
      await withTempDir(async (stateDir) => {
        const packageDir = `${stateDir}/package`;
        const npmLog = `${stateDir}/npm.log`;
        await Deno.mkdir(packageDir);
        await Deno.writeTextFile(
          `${packageDir}/package.json`,
          JSON.stringify({ name: "@veryfront/ext-llm-google" }),
        );
        await Deno.writeTextFile(npmLog, "");

        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            '  printf "%s\\n" "$*" >> "$NPM_LOG"',
            '  if [ "$1" = "publish" ]; then',
            '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 1 ]; then',
            '      printf "%s\\n" "$CONFLICT_OUTPUT"',
            "      return 1",
            "    fi",
            "    return 0",
            "  fi",
            '  if [ "$1" = "view" ]; then',
            // no published version yet, so the conflict was a genuine failure
            '    if [ "$(grep -c "^publish" "$NPM_LOG")" -le 1 ]; then return 1; fi',
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            "}",
            `${publishFunction} "$PACKAGE_DIR"`,
          ].join("\n"),
          {
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(output.code, 0, decoder.decode(output.stderr));
        const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
          .filter((line) => line.startsWith("publish"));
        assertEquals(publishes.length, 2);
      });
    });
  }

  // The GitHub Actions OIDC endpoint that `--provenance` calls for each
  // publish separately can fail a single request under the same back-to-back
  // loop, without the publish ever reaching the registry.
  const IDENTITY_TOKEN_OUTPUT =
    "npm error code IDENTITY_TOKEN_READ_ERROR\nnpm error error retrieving identity token";

  for (
    const publishFunction of [
      "rc_publish_package_dir",
      "release_publish_package_dir",
    ]
  ) {
    it(`retries a transient npm identity token error in ${publishFunction}`, async () => {
      await withTempDir(async (stateDir) => {
        const packageDir = `${stateDir}/package`;
        const npmLog = `${stateDir}/npm.log`;
        await Deno.mkdir(packageDir);
        await Deno.writeTextFile(
          `${packageDir}/package.json`,
          JSON.stringify({ name: "@veryfront/ext-llm-google" }),
        );
        await Deno.writeTextFile(npmLog, "");

        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            '  printf "%s\\n" "$*" >> "$NPM_LOG"',
            '  if [ "$1" = "publish" ]; then',
            '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 1 ]; then',
            '      printf "%s\\n" "$IDENTITY_TOKEN_OUTPUT"',
            "      return 1",
            "    fi",
            "    return 0",
            "  fi",
            '  if [ "$1" = "view" ]; then',
            // the publish never reached the registry, so it is still absent
            '    if [ "$(grep -c "^publish" "$NPM_LOG")" -le 1 ]; then return 1; fi',
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            "}",
            `${publishFunction} "$PACKAGE_DIR"`,
          ].join("\n"),
          {
            IDENTITY_TOKEN_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(output.code, 0, decoder.decode(output.stderr));
        const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
          .filter((line) => line.startsWith("publish"));
        assertEquals(publishes.length, 2);
      });
    });
  }

  // Recorded from code main run 41022290968: Sigstore's transparency log
  // rejected a retried entry write whose first attempt had already landed.
  // npm signs provenance before uploading, so the registry never saw it.
  const REKOR_CONFLICT_OUTPUT = [
    "npm error code TLOG_CREATE_ENTRY_ERROR",
    "npm error error creating tlog entry - (409) an equivalent entry already exists in the transparency log with UUID 24296fb24b8ad77a",
  ].join("\n");
  // Recorded from code main run 48753024221: Rekor answered entry creation
  // with a 500 on three packages in one second; the next attempts passed.
  const REKOR_SERVER_ERROR_OUTPUT = [
    "npm error code TLOG_CREATE_ENTRY_ERROR",
    "npm error error creating tlog entry - (500) unexpected result from transparency log",
  ].join("\n");
  const REKOR_BAD_GATEWAY_OUTPUT = [
    "npm error code TLOG_CREATE_ENTRY_ERROR",
    "npm error error creating tlog entry - (502) bad gateway",
  ].join("\n");
  const OTHER_TLOG_OUTPUT = [
    "npm error code TLOG_CREATE_ENTRY_ERROR",
    "npm error error creating tlog entry - (400) invalid entry",
  ].join("\n");

  const runTlogPublish = async (
    publishFunction: string,
    firstFailure: string,
  ) => {
    return await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-observability-sentry" }),
      );
      await Deno.writeTextFile(npmLog, "");
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "publish" ]; then',
          '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 1 ]; then',
          '      printf "%s\\n" "$FIRST_FAILURE"',
          "      return 1",
          "    fi",
          "    return 0",
          "  fi",
          '  if [ "$1" = "view" ]; then',
          '    if [ "$(grep -c "^publish" "$NPM_LOG")" -le 1 ]; then return 1; fi',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "    return 0",
          "  fi",
          "}",
          `${publishFunction} "$PACKAGE_DIR"`,
        ].join("\n"),
        {
          FIRST_FAILURE: firstFailure,
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );
      const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
        .filter((line) => line.startsWith("publish"));
      return { output, publishes };
    });
  };

  for (
    const publishFunction of [
      "rc_publish_package_dir",
      "release_publish_package_dir",
    ]
  ) {
    it(`retries a Rekor 409 transparency-log conflict in ${publishFunction}`, async () => {
      const { output, publishes } = await runTlogPublish(
        publishFunction,
        REKOR_CONFLICT_OUTPUT,
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(publishes.length, 2);
      assertStringIncludes(decoder.decode(output.stdout), "attempt 1/");
    });

    for (
      const [status, failure] of [
        ["500", REKOR_SERVER_ERROR_OUTPUT],
        ["502", REKOR_BAD_GATEWAY_OUTPUT],
      ]
    ) {
      it(`retries a Rekor ${status} transparency-log server error in ${publishFunction}`, async () => {
        const { output, publishes } = await runTlogPublish(
          publishFunction,
          failure,
        );
        assertEquals(output.code, 0, decoder.decode(output.stderr));
        assertEquals(publishes.length, 2);
        assertStringIncludes(decoder.decode(output.stdout), "attempt 1/");
      });
    }

    it(`fails at once on a Rekor 4xx other than 409 in ${publishFunction}`, async () => {
      const { output, publishes } = await runTlogPublish(
        publishFunction,
        OTHER_TLOG_OUTPUT,
      );
      assertNotEquals(output.code, 0);
      assertEquals(publishes.length, 1);
    });
  }

  // npm reports a trusted-publishing write whose OIDC token exchange failed as a
  // bare E404; only the debug log it names holds the exchange status.
  const runOidcExchangePublish = async (
    publishFunction: string,
    exchangeLogLine: string | null,
  ) => {
    return await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      const debugLog = `${stateDir}/debug.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-example" }),
      );
      await Deno.writeTextFile(npmLog, "");
      if (exchangeLogLine !== null) {
        await Deno.writeTextFile(debugLog, `silly oidc start\n${exchangeLogLine}\n`);
      }
      const firstFailure = [
        "npm error code E404",
        "npm error 404 Not Found - PUT https://registry.npmjs.org/@veryfront%2fext-example",
        `npm error A complete log of this run can be found in: ${debugLog}`,
      ].join("\n");
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "publish" ]; then',
          '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 1 ]; then',
          '      printf "%s\\n" "$FIRST_FAILURE"',
          "      return 1",
          "    fi",
          "    return 0",
          "  fi",
          '  if [ "$1" = "view" ]; then',
          '    if [ "$(grep -c "^publish" "$NPM_LOG")" -le 1 ]; then return 1; fi',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "    return 0",
          "  fi",
          "}",
          `${publishFunction} "$PACKAGE_DIR"`,
        ].join("\n"),
        {
          FIRST_FAILURE: firstFailure,
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );
      const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
        .filter((line) => line.startsWith("publish"));
      return { output, publishes };
    });
  };

  const OIDC_EXCHANGE_URL = "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/%40veryfront%2fext-example";

  for (
    const publishFunction of [
      "rc_publish_package_dir",
      "release_publish_package_dir",
    ]
  ) {
    it(`retries a 5xx OIDC token exchange that npm reports as E404 in ${publishFunction}`, async () => {
      const { output, publishes } = await runOidcExchangePublish(
        publishFunction,
        `http fetch POST 503 ${OIDC_EXCHANGE_URL} 120ms`,
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals(publishes.length, 2);
      assertStringIncludes(decoder.decode(output.stdout), "attempt 1/");
    });

    it(`fails at once on an E404 whose OIDC token exchange was not a 5xx in ${publishFunction}`, async () => {
      const { output, publishes } = await runOidcExchangePublish(
        publishFunction,
        `http fetch POST 403 ${OIDC_EXCHANGE_URL} 120ms`,
      );
      assertNotEquals(output.code, 0);
      assertEquals(publishes.length, 1);
    });

    it(`fails at once on an E404 with no npm debug log in ${publishFunction}`, async () => {
      const { output, publishes } = await runOidcExchangePublish(publishFunction, null);
      assertNotEquals(output.code, 0);
      assertEquals(publishes.length, 1);
    });
  }

  it("classifies diagnostic-heavy identity-token failures without SIGPIPE", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        'is_transient_publish_failure "$IDENTITY_TOKEN_OUTPUT"',
        'is_identity_token_read_failure "$IDENTITY_TOKEN_OUTPUT"',
      ].join("\n"),
      {
        IDENTITY_TOKEN_OUTPUT: `${IDENTITY_TOKEN_OUTPUT}\n${
          "diagnostic ".repeat(10_000)
        }`,
      },
    );
    assertEquals(output.code, 0, `classifier shell exit=${output.code}`);
  });

  it("redacts credentials and fixture paths from shell assertion diagnostics", () => {
    const diagnostics = shellFailureDiagnostics(
      {
        code: 1,
        success: false,
        signal: null,
        stdout: new TextEncoder().encode(
          "Bearer fixture-secret\nhttps://registry.example/?token=fixture-secret\n_authToken=fixture-secret",
        ),
        stderr: new TextEncoder().encode(
          `${scriptPath}: /fixture/package /fixture/npm.log`,
        ),
      },
      "/fixture/package",
      "/fixture/npm.log",
    );
    assertStringIncludes(diagnostics, "shell exit=1");
    assertStringIncludes(diagnostics, "Bearer <REDACTED>");
    assertStringIncludes(diagnostics, "token=<REDACTED>");
    assertStringIncludes(diagnostics, "_authToken=<REDACTED>");
    assertStringIncludes(diagnostics, "<publish-script>: <package> <npm-log>");
    assertEquals(diagnostics.includes("fixture-secret"), false);
    assertEquals(diagnostics.includes("/fixture"), false);
  });

  for (
    const [suffix, identityOutput] of [
      ["", IDENTITY_TOKEN_OUTPUT],
      [
        " with diagnostic-heavy output",
        `${IDENTITY_TOKEN_OUTPUT}\n${
          "diagnostic ".repeat(10_000)
        }\nBearer fixture-secret\nhttps://registry.example/?token=fixture-secret\n_authToken=fixture-secret`,
      ],
    ]
  ) {
    it(`does not poll registry metadata after identity-token retries are exhausted${suffix}`, async () => {
      await withPackageFixture(
        "@veryfront/ext-llm-google",
        async ({ packageDir, npmLog }) => {
          const output = await runBash(
            [
              "set -euo pipefail",
              'source "$SCRIPT_PATH"',
              "npm() {",
              '  if [ "$1" = config ]; then return 1; fi',
              LOG_NPM_CALL,
              '  if [ "$1" = "publish" ]; then',
              '    printf "%s\\n" "$IDENTITY_TOKEN_OUTPUT"',
              "    return 1",
              "  fi",
              "  return 1",
              "}",
              "sleep() { :; }",
              'rc_publish_package_dir "$PACKAGE_DIR" || echo "EXIT=$?"',
            ].join("\n"),
            {
              IDENTITY_TOKEN_OUTPUT: identityOutput!,
              GITHUB_SHA: "0".repeat(40),
              NPM_LOG: npmLog,
              NPM_PUBLISH_CONFLICT_ATTEMPTS: "2",
              NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
              PACKAGE_DIR: packageDir,
              VERSION: "0.1.0",
            },
          );

          const diagnostics = shellFailureDiagnostics(
            output,
            packageDir,
            npmLog,
          );
          assertStringIncludes(
            decoder.decode(output.stdout),
            "EXIT=1",
            diagnostics,
          );
          const calls = await loggedNpmCalls(npmLog);
          assertEquals(
            calls.filter((line) => line.startsWith("publish ")).length,
            2,
            diagnostics,
          );
          assertEquals(
            calls.filter((line) => line.startsWith("view ")).length,
            7,
            diagnostics,
          );
          assertEquals(diagnostics.includes("fixture-secret"), false);
        },
      );
    });
  }

  it("accepts a 409 whose publish already landed in rc_publish_package_dir", async () => {
    await withPackageFixture(
      "@veryfront/ext-llm-google",
      async ({ packageDir, npmLog }) => {
        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            LOG_NPM_CALL,
            '  if [ "$1" = "publish" ]; then',
            '    printf "%s\\n" "$CONFLICT_OUTPUT"',
            "    return 1",
            "  fi",
            // not published before the attempt; the conflicting write did land
            '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then return 1; fi',
            '  if [ "$1" = "view" ]; then',
            '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 0 ]; then return 1; fi',
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            "}",
            'rc_publish_package_dir "$PACKAGE_DIR"',
          ].join("\n"),
          {
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(output.code, 0, decoder.decode(output.stderr));
        const publishes = (await loggedNpmCalls(npmLog))
          .filter((line) => line.startsWith("publish"));
        assertEquals(publishes.length, 1);
      },
    );
  });

  // The stable path must never accept a conflicted write through registry
  // metadata: gitHead is attacker-controllable, so an existing version after a
  // 409 fails the release even when the reported gitHead matches this commit.
  it("fails closed when a conflicted release publish lands on the registry", async () => {
    await withPackageFixture(
      "@veryfront/ext-llm-google",
      async ({ packageDir, npmLog }) => {
        const output = await runBash(
          releasePublishScript([
            '  if [ "$1" = "publish" ]; then',
            '    printf "%s\\n" "$CONFLICT_OUTPUT"',
            "    return 1",
            "  fi",
            // the conflicting write landed with a matching (spoofable) gitHead
            '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then',
            '    printf "%s\\n" "$VERSION"',
            "    return 0",
            "  fi",
            '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            "  return 1",
          ]),
          {
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(
          output.code,
          1,
          "a stable release must fail closed once the conflicted version exists",
        );
        assertStringIncludes(
          decoder.decode(output.stderr),
          "Stable releases fail closed",
        );
        assertEquals(
          decoder.decode(output.stdout).includes(
            "landed despite an npm registry conflict",
          ),
          false,
          "an existing stable version must never be recovered via gitHead metadata",
        );
        const calls = await loggedNpmCalls(npmLog);
        assertEquals(
          calls.filter((line) => line.startsWith("publish")).length,
          1,
        );
        assertEquals(
          calls.filter((line) => line.endsWith("gitHead")).length,
          0,
          "fail-closed conflict handling must not consult gitHead metadata",
        );
      },
    );
  });

  it("does not retry a non-conflict npm publish failure", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-llm-google" }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "publish" ]; then',
          '    printf "%s\\n" "npm error code E403"',
          "    return 1",
          "  fi",
          '  if [ "$1" = "view" ]; then return 1; fi',
          "}",
          'rc_publish_package_dir "$PACKAGE_DIR" || echo "EXIT=$?"',
        ].join("\n"),
        {
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );

      assertStringIncludes(decoder.decode(output.stdout), "EXIT=1");
      const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
        .filter((line) => line.startsWith("publish"));
      assertEquals(publishes.length, 1);
    });
  });

  it("prints npm's trusted publishing log lines when a publish is rejected", async () => {
    await withPackageFixture("veryfront", async ({ packageDir, npmLog }) => {
      const debugLog = `${packageDir}/npm-debug.log`;
      await Deno.writeTextFile(
        debugLog,
        [
          "10 verbose title npm publish",
          "11 verbose oidc Failed token exchange request with body message: no trusted publisher eyJhbGciOi.eyJzdWIiOiJ4In0.c2ln",
          "12 http fetch POST 404 https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/veryfront 120ms",
          "13 http fetch PUT 404 https://registry.npmjs.org/veryfront 900ms",
          "14 verbose stack HttpErrorGeneral: 404 Not Found",
        ].join("\n"),
      );

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          LOG_NPM_CALL,
          '  if [ "$1" = "publish" ]; then',
          '    printf "%s\\n" "npm error code E404"',
          '    printf "%s\\n" "npm error A complete log of this run can be found in: $NPM_DEBUG_LOG"',
          "    return 1",
          "  fi",
          '  if [ "$1" = "view" ]; then return 1; fi',
          "}",
          'rc_publish_package_dir "$PACKAGE_DIR" || echo "EXIT=$?"',
        ].join("\n"),
        {
          GITHUB_SHA: "0".repeat(40),
          NPM_DEBUG_LOG: debugLog,
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );

      const stdout = decoder.decode(output.stdout);
      const diagnostics = shellFailureDiagnostics(output, packageDir, npmLog);
      assertStringIncludes(stdout, "EXIT=1", diagnostics);
      assertStringIncludes(
        stdout,
        "npm trusted publishing (OIDC) log lines for the rejected veryfront@0.1.0 publish:",
        diagnostics,
      );
      assertStringIncludes(
        stdout,
        "verbose oidc Failed token exchange request with body message: no trusted publisher <REDACTED>",
        diagnostics,
      );
      assertStringIncludes(
        stdout,
        "oidc/token/exchange/package/veryfront",
        diagnostics,
      );
      assertStringIncludes(stdout, "http fetch PUT 404", diagnostics);
      assertEquals(stdout.includes("eyJhbGciOi"), false, diagnostics);
      assertEquals(stdout.includes("verbose stack"), false, diagnostics);
      assertEquals(stdout.includes(debugLog), false, diagnostics);
    });
  });

  it("says so when a rejected publish leaves no npm debug log", async () => {
    await withPackageFixture("veryfront", async ({ packageDir, npmLog }) => {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          LOG_NPM_CALL,
          '  if [ "$1" = "publish" ]; then',
          '    printf "%s\\n" "npm error code E404"',
          "    return 1",
          "  fi",
          '  if [ "$1" = "view" ]; then return 1; fi',
          "}",
          'rc_publish_package_dir "$PACKAGE_DIR" || echo "EXIT=$?"',
        ].join("\n"),
        {
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );

      const stdout = decoder.decode(output.stdout);
      assertStringIncludes(stdout, "EXIT=1");
      assertStringIncludes(
        stdout,
        "No npm debug log is available for the rejected veryfront@0.1.0 publish",
      );
    });
  });

  it("gives up after the bounded number of conflict retries", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-llm-google" }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "publish" ]; then',
          '    printf "%s\\n" "$CONFLICT_OUTPUT"',
          "    return 1",
          "  fi",
          '  if [ "$1" = "view" ]; then return 1; fi',
          "}",
          "sleep() { :; }",
          'rc_publish_package_dir "$PACKAGE_DIR" || echo "EXIT=$?"',
        ].join("\n"),
        {
          CONFLICT_OUTPUT,
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_ATTEMPTS: "3",
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );

      assertStringIncludes(decoder.decode(output.stdout), "EXIT=1");
      const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
        .filter((line) => line.startsWith("publish"));
      assertEquals(publishes.length, 3);
    });
  });

  // The conflicting write can surface while the retry delay elapses. npm
  // refuses to reuse a published name/version, so a blind republish would turn
  // a recoverable conflict into a fatal already-published error. Only the RC
  // path may recover through gitHead; the stable path fails closed instead
  // (covered above).
  for (
    const [publishFunction, gitHeadVisibleAfter] of [
      ["rc_publish_package_dir", "1"],
    ]
  ) {
    it(`rechecks gitHead after the conflict delay in ${publishFunction}`, async () => {
      await withTempDir(async (stateDir) => {
        const packageDir = `${stateDir}/package`;
        const npmLog = `${stateDir}/npm.log`;
        await Deno.mkdir(packageDir);
        await Deno.writeTextFile(
          `${packageDir}/package.json`,
          JSON.stringify({ name: "@veryfront/ext-llm-google" }),
        );
        await Deno.writeTextFile(npmLog, "");

        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            '  printf "%s\\n" "$*" >> "$NPM_LOG"',
            '  if [ "$1" = "publish" ]; then',
            '    printf "%s\\n" "$CONFLICT_OUTPUT"',
            "    return 1",
            "  fi",
            // gitHead stays invisible until the conflict delay has elapsed
            '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
            '    if [ "$(grep -c gitHead "$NPM_LOG")" -le "$GIT_HEAD_VISIBLE_AFTER" ]; then',
            "      return 1",
            "    fi",
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            "  return 1",
            "}",
            `${publishFunction} "$PACKAGE_DIR"`,
          ].join("\n"),
          {
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            GIT_HEAD_VISIBLE_AFTER: gitHeadVisibleAfter,
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(
          output.code,
          0,
          `${publishFunction} must accept the conflicted publish once gitHead converges: ${
            decoder.decode(output.stderr)
          }`,
        );
        assertStringIncludes(
          decoder.decode(output.stdout),
          "landed despite an npm registry conflict",
        );
        const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
          .filter((line) => line.startsWith("publish"));
        assertEquals(
          publishes.length,
          1,
          `${publishFunction} must not republish an immutable name@version after the conflict delay, but issued: ${
            publishes.join(", ")
          }`,
        );
      });
    });
  }

  it("waits instead of republishing when an RC conflict version lacks gitHead", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      const delayMarker = `${stateDir}/delay-elapsed`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-llm-google" }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "publish" ]; then',
          '    if [ "$(grep -c "^publish" "$NPM_LOG")" -gt 1 ]; then',
          '      printf "%s\\n" "npm error code E403"',
          "      return 1",
          "    fi",
          '    printf "%s\\n" "$CONFLICT_OUTPUT"',
          "    return 1",
          "  fi",
          '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then',
          '    if [ ! -f "$DELAY_MARKER" ]; then return 1; fi',
          '    printf "%s\\n" "$VERSION"',
          "    return 0",
          "  fi",
          '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
          '    if [ "$(grep -c gitHead "$NPM_LOG")" -lt 4 ]; then return 0; fi',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "    return 0",
          "  fi",
          "  return 1",
          "}",
          'sleep() { : > "$DELAY_MARKER"; }',
          'rc_publish_package_dir "$PACKAGE_DIR"',
        ].join("\n"),
        {
          CONFLICT_OUTPUT,
          DELAY_MARKER: delayMarker,
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );

      assertEquals(output.code, 0, decoder.decode(output.stderr));
      const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
        .filter((line) => line.startsWith("publish"));
      assertEquals(
        publishes.length,
        1,
        "an immutable name@version must not be republished while gitHead converges",
      );
    });
  });

  // The conflicting write can land while its gitHead never converges. The
  // version is immutable either way, so the helper must report the unresolved
  // identity instead of republishing over it.
  it("fails without republishing when a conflicted RC version never reports a gitHead", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-llm-google" }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "publish" ]; then',
          '    printf "%s\\n" "$CONFLICT_OUTPUT"',
          "    return 1",
          "  fi",
          // the conflicting write lands, but its gitHead stays empty forever
          '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then',
          '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 0 ]; then return 1; fi',
          '    printf "%s\\n" "$VERSION"',
          "    return 0",
          "  fi",
          "  return 1",
          "}",
          "sleep() { :; }",
          'rc_publish_package_dir "$PACKAGE_DIR"',
        ].join("\n"),
        {
          CONFLICT_OUTPUT,
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );

      const stderr = decoder.decode(output.stderr);
      assertEquals(
        output.code,
        1,
        `a published version without a readable gitHead must fail the RC publish: ${stderr}`,
      );
      assertStringIncludes(stderr, "gitHead metadata did not converge");
      const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
        .filter((line) => line.startsWith("publish"));
      assertEquals(
        publishes.length,
        1,
        `the retry must stop once the version exists, but issued: ${
          publishes.join(", ")
        }`,
      );
    });
  });

  for (
    const publishFunction of [
      "rc_publish_package_dir",
    ]
  ) {
    it(`rechecks after the final conflict in ${publishFunction}`, async () => {
      await withTempDir(async (stateDir) => {
        const packageDir = `${stateDir}/package`;
        const npmLog = `${stateDir}/npm.log`;
        await Deno.mkdir(packageDir);
        await Deno.writeTextFile(
          `${packageDir}/package.json`,
          JSON.stringify({ name: "@veryfront/ext-llm-google" }),
        );
        await Deno.writeTextFile(npmLog, "");

        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            '  printf "%s\\n" "$*" >> "$NPM_LOG"',
            '  if [ "$1" = "publish" ]; then',
            '    printf "%s\\n" "$CONFLICT_OUTPUT"',
            "    return 1",
            "  fi",
            '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
            '    if [ "$(grep -c gitHead "$NPM_LOG")" -le 2 ]; then return 1; fi',
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            '  if [ "$1" = "view" ]; then return 1; fi',
            "}",
            "sleep() { :; }",
            `${publishFunction} "$PACKAGE_DIR"`,
          ].join("\n"),
          {
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_ATTEMPTS: "1",
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(output.code, 0, decoder.decode(output.stderr));
        const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
          .filter((line) => line.startsWith("publish"));
        assertEquals(publishes.length, 1);
      });
    });
  }

  // The stable path has no final-conflict gitHead recovery: when the bounded
  // retries end in a conflict, the release fails even though the registry
  // reports a matching gitHead for the version.
  it("fails closed after the final release conflict despite a matching gitHead", async () => {
    await withPackageFixture(
      "@veryfront/ext-llm-google",
      async ({ packageDir, npmLog }) => {
        const output = await runBash(
          releasePublishScript([
            '  if [ "$1" = "publish" ]; then',
            '    printf "%s\\n" "$CONFLICT_OUTPUT"',
            "    return 1",
            "  fi",
            '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            "  return 1",
          ]),
          {
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_ATTEMPTS: "1",
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(
          output.code,
          1,
          "a stable release must not recover the final conflict through gitHead metadata",
        );
        assertStringIncludes(
          decoder.decode(output.stderr),
          "npm registry conflict persisted",
        );
        const calls = await loggedNpmCalls(npmLog);
        assertEquals(
          calls.filter((line) => line.startsWith("publish")).length,
          1,
        );
        assertEquals(
          calls.filter((line) => line.endsWith("gitHead")).length,
          0,
          "fail-closed conflict handling must not consult gitHead metadata",
        );
      },
    );
  });

  // The retry mode is part of the publish security contract, so a typo in a
  // caller must fail the conflicted publish instead of quietly recovering.
  it("fails a conflicted publish under an unknown retry mode", async () => {
    await withPackageFixture(
      "@veryfront/ext-llm-google",
      async ({ packageDir, npmLog }) => {
        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            LOG_NPM_CALL,
            '  if [ "$1" = "publish" ]; then',
            '    printf "%s\\n" "$CONFLICT_OUTPUT"',
            "    return 1",
            "  fi",
            "  return 1",
            "}",
            'publish_npm_package_with_retry bogus veryfront "$PACKAGE_DIR" || echo "EXIT=$?"',
          ].join("\n"),
          {
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertStringIncludes(decoder.decode(output.stdout), "EXIT=1");
        assertStringIncludes(
          decoder.decode(output.stderr),
          'Unknown npm publish retry mode "bogus"',
        );
        const publishes = (await loggedNpmCalls(npmLog))
          .filter((line) => line.startsWith("publish"));
        assertEquals(publishes.length, 1);
      },
    );
  });

  // The conflicting write can also land between the pre-retry registry check
  // and the retry publish. npm rejects that publish as an ordinary
  // already-published error rather than a conflict, so the registry has to
  // settle whether the earlier conflict published this commit.
  const ALREADY_PUBLISHED_OUTPUT =
    "npm error code E403\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/@veryfront%2fext-llm-google - You cannot publish over the previously published versions: 0.1.0.";

  it("drains diagnostic-heavy already-published classifier input under pipefail", async () => {
    for (
      const [message, expectedCode] of [
        [ALREADY_PUBLISHED_OUTPUT, 0],
        ["npm error unrelated rejection", 1],
      ] as const
    ) {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "output=\"$MESSAGE\"$'\\n'",
          'for ((index=0; index<10000; index++)); do output+=" diagnostic"; done',
          'is_npm_version_already_published "$output"',
        ].join("\n"),
        { MESSAGE: message, VERSION: "0.1.0" },
      );
      assertEquals(output.code, expectedCode, decoder.decode(output.stderr));
    }
  });

  it("accepts an already-published retry rejection in rc_publish_package_dir", async () => {
    await withPackageFixture(
      "@veryfront/ext-llm-google",
      async ({ packageDir, npmLog }) => {
        const output = await runBash(
          [
            "set -euo pipefail",
            'source "$SCRIPT_PATH"',
            "npm() {",
            '  if [ "$1" = config ]; then return 1; fi',
            LOG_NPM_CALL,
            '  if [ "$1" = "publish" ]; then',
            '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 1 ]; then',
            '      printf "%s\\n" "$CONFLICT_OUTPUT"',
            "    else",
            '      printf "%s\\n" "$ALREADY_PUBLISHED_OUTPUT"',
            "    fi",
            "    return 1",
            "  fi",
            // the conflicting write stays invisible until the retry races it
            '  if [ "$1" = "view" ]; then',
            '    if [ "$(grep -c "^publish" "$NPM_LOG")" -le 1 ]; then return 1; fi',
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            "  return 1",
            "}",
            'rc_publish_package_dir "$PACKAGE_DIR"',
          ].join("\n"),
          {
            ALREADY_PUBLISHED_OUTPUT,
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(
          output.code,
          0,
          `the RC publish must accept a raced already-published rejection whose gitHead matches this commit: ${
            decoder.decode(output.stderr)
          }`,
        );
        const publishes = (await loggedNpmCalls(npmLog))
          .filter((line) => line.startsWith("publish"));
        assertEquals(
          publishes.length,
          2,
          `the RC publish must stop publishing once the registry shows this commit, but issued: ${
            publishes.join(", ")
          }`,
        );
      },
    );
  });

  // The same raced rejection fails a stable release: after an earlier
  // conflict, an already-published answer means the version cannot be
  // attributed to this workflow, matching gitHead or not.
  it("fails closed when a raced release retry is rejected as already published", async () => {
    await withPackageFixture(
      "@veryfront/ext-llm-google",
      async ({ packageDir, npmLog }) => {
        const output = await runBash(
          releasePublishScript([
            '  if [ "$1" = "publish" ]; then',
            '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 1 ]; then',
            '      printf "%s\\n" "$CONFLICT_OUTPUT"',
            "    else",
            '      printf "%s\\n" "$ALREADY_PUBLISHED_OUTPUT"',
            "    fi",
            "    return 1",
            "  fi",
            // the read replica lags while gitHead would report this commit
            '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then return 1; fi',
            '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
            '    printf "%s\\n" "$GITHUB_SHA"',
            "    return 0",
            "  fi",
            "  return 1",
          ]),
          {
            ALREADY_PUBLISHED_OUTPUT: `${ALREADY_PUBLISHED_OUTPUT}\n${
              " diagnostic".repeat(10000)
            }`,
            CONFLICT_OUTPUT,
            GITHUB_SHA: "0".repeat(40),
            NPM_LOG: npmLog,
            NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
            PACKAGE_DIR: packageDir,
            VERSION: "0.1.0",
          },
        );

        assertEquals(
          output.code,
          1,
          "a stable release must fail once npm rejects the retry over an existing version",
        );
        assertEquals(
          decoder.decode(output.stdout).includes(
            "landed despite an npm registry conflict",
          ),
          false,
          "an already-published stable rejection must never be recovered",
        );
        const calls = await loggedNpmCalls(npmLog);
        assertEquals(
          calls.filter((line) => line.startsWith("publish")).length,
          2,
        );
        assertEquals(
          calls.filter((line) => line.endsWith("gitHead")).length,
          0,
          "fail-closed conflict handling must not consult gitHead metadata",
        );
      },
    );
  });

  it("fails closed when a release publish is rejected over an existing version", async () => {
    await withTempDir(async (stateDir) => {
      const packageDir = `${stateDir}/package`;
      const npmLog = `${stateDir}/npm.log`;
      await Deno.mkdir(packageDir);
      await Deno.writeTextFile(
        `${packageDir}/package.json`,
        JSON.stringify({ name: "@veryfront/ext-llm-google" }),
      );
      await Deno.writeTextFile(npmLog, "");

      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          "npm() {",
          '  if [ "$1" = config ]; then return 1; fi',
          '  printf "%s\\n" "$*" >> "$NPM_LOG"',
          '  if [ "$1" = "publish" ]; then',
          '    printf "%s\\n" "npm error code E403"',
          '    printf "%s\\n" "npm error 403 You cannot publish over the previously published versions: 0.1.0"',
          "    return 1",
          "  fi",
          '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
          '    printf "%s\\n" "$GITHUB_SHA"',
          "    return 0",
          "  fi",
          "  return 1",
          "}",
          'release_publish_package_dir "$PACKAGE_DIR"',
          'echo "RECOVERY_REACHED"',
        ].join("\n"),
        {
          GITHUB_SHA: "0".repeat(40),
          NPM_LOG: npmLog,
          NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
          PACKAGE_DIR: packageDir,
          VERSION: "0.1.0",
        },
      );

      const stdout = decoder.decode(output.stdout);
      assertEquals(output.code, 1, decoder.decode(output.stderr));
      assertEquals(
        stdout.includes("gitHead matches this commit; continuing."),
        false,
        "an existing release version must never be recovered, even for a matching gitHead",
      );
      assertEquals(stdout.includes("RECOVERY_REACHED"), false);
      const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
        .filter((line) => line.startsWith("publish"));
      assertEquals(publishes.length, 1);
    });
  });

  // npm's write side can reject a reused name/version while its read replica
  // still reports the package absent. The RC path has no stable-release
  // fallback, so it has to poll instead of trusting one absent lookup.
  for (const diagnostics of ["", " diagnostic".repeat(10000)]) {
    for (const registryHead of ["0".repeat(40), "1".repeat(40)]) {
      it(`checks RC gitHead after already-published rejection (${diagnostics ? "heavy" : "short"}, ${registryHead.startsWith("0") ? "matching" : "mismatched"})`, async () => {
        await withTempDir(async (stateDir) => {
          const packageDir = `${stateDir}/package`;
          const npmLog = `${stateDir}/npm.log`;
          await Deno.mkdir(packageDir);
          await Deno.writeTextFile(
            `${packageDir}/package.json`,
            JSON.stringify({ name: "@veryfront/ext-llm-google" }),
          );
          await Deno.writeTextFile(npmLog, "");

          const output = await runBash(
            [
              "set -euo pipefail",
              'source "$SCRIPT_PATH"',
              // wait_for_npm_git_head sleeps between polls; keep the test bounded
              "sleep() { :; }",
              "npm() {",
              '  if [ "$1" = config ]; then return 1; fi',
              '  printf "%s\\n" "$*" >> "$NPM_LOG"',
              '  if [ "$1" = "publish" ]; then',
              '    if [ "$(grep -c "^publish" "$NPM_LOG")" -eq 1 ]; then',
              '      printf "%s\\n" "$CONFLICT_OUTPUT"',
              "      return 1",
              "    fi",
              // the conflicted write landed, so npm refuses the immutable version
              '    printf "%s\\n" "npm error code E403"',
              '    printf "%s\\n" "npm error 403 You cannot publish over the previously published versions: 0.1.0"',
              '    printf "%s\\n" "$DIAGNOSTICS"',
              "    return 1",
              "  fi",
              // the read replica never exposes the version itself
              '  if [ "$1" = "view" ] && [ "$3" = "version" ]; then return 1; fi',
              '  if [ "$1" = "view" ] && [ "$3" = "gitHead" ]; then',
              '    if [ "$(grep -c gitHead "$NPM_LOG")" -le 3 ]; then return 1; fi',
              '    printf "%s\\n" "$REGISTRY_HEAD"',
              "    return 0",
              "  fi",
              "  return 1",
              "}",
              'rc_publish_package_dir "$PACKAGE_DIR"',
            ].join("\n"),
            {
              CONFLICT_OUTPUT,
              DIAGNOSTICS: diagnostics,
              REGISTRY_HEAD: registryHead,
              GITHUB_SHA: "0".repeat(40),
              NPM_LOG: npmLog,
              NPM_PUBLISH_CONFLICT_ATTEMPTS: "3",
              NPM_PUBLISH_CONFLICT_DELAY_SECONDS: "0",
              PACKAGE_DIR: packageDir,
              VERSION: "0.1.0",
            },
          );

          assertEquals(
            output.code,
            registryHead.startsWith("0") ? 0 : 1,
            `an already-published rejection after a handled conflict must poll for gitHead instead of failing the RC publish: ${
              decoder.decode(output.stderr)
            }`,
          );
          if (registryHead.startsWith("0")) {
            assertStringIncludes(
              decoder.decode(output.stdout),
              "landed despite an npm registry conflict",
            );
          } else {
            assertStringIncludes(
              decoder.decode(output.stderr),
              `instead of ${"0".repeat(40)}`,
            );
          }
          const calls = await loggedNpmCalls(npmLog);
          assertEquals(
            calls.filter((line) => line.includes(" gitHead")).length,
            4,
          );
          const publishes = (await Deno.readTextFile(npmLog)).trim().split("\n")
            .filter((line) => line.startsWith("publish"));
          assertEquals(
            publishes.length,
            2,
            `the RC publish must stop republishing once npm reports the version already exists, but issued: ${
              publishes.join(", ")
            }`,
          );
        });
      });
    }
  }
});

describe("RC publication deadline", () => {
  for (const status of [0, 124, 137, 42]) {
    it(`preserves publish status ${status} and diagnoses deadline failures`, async () => {
      const workflow = parse(
        await Deno.readTextFile(
          new URL("../../.github/workflows/cicd.yml", import.meta.url),
        ),
      ) as {
        jobs: { "npm-rc-publication": { steps: { name?: string; run?: string }[] } };
      };
      const publish = workflow.jobs["npm-rc-publication"].steps.find((step) =>
        step.name === "Publish tested RC npm artifact"
      )!;
      await withTempDir(async (stateDir) => {
        const output = await runBash(
          [
            "set -euo pipefail",
            'timeout() { [[ "$*" == *" rc-publish" ]] || return 92; return "$PUBLISH_STATUS"; }',
            publish.run!,
          ].join("\n"),
          {
            PUBLISH_STATUS: String(status),
            GITHUB_OUTPUT: `${stateDir}/output`,
            GITHUB_STEP_SUMMARY: `${stateDir}/summary`,
            RC_PUBLICATION_MARKER: `${stateDir}/rc-publication`,
          },
        );
        assertEquals(output.code, status, decoder.decode(output.stderr));

        const stderr = decoder.decode(output.stderr);
        if (status === 124 || status === 137) {
          assertStringIncludes(
            stderr,
            "RC npm publication exceeded its eight-minute deadline",
          );
        } else {
          assertEquals(stderr, "");
        }
      });
    });
  }

  async function confirmationScript() {
    const workflow = parse(
      await Deno.readTextFile(
        new URL("../../.github/workflows/cicd.yml", import.meta.url),
      ),
    ) as {
      jobs: {
        "npm-registry-validation-rc": {
          steps: { name?: string; run?: string }[];
        };
      };
    };
    return workflow.jobs["npm-registry-validation-rc"].steps.find((step) =>
      step.name === "Confirm RC publication"
    )!.run!;
  }

  it("rejects incomplete or mismatched intents and validates maintenance without an intent", async () => {
    const confirm = await confirmationScript();
    const version = "0.1.0-rc.1";
    for (
      const [intent, packages, maintenance, code] of [
        [version, "", false, 1],
        ["0.1.0-rc.2", "veryfront", false, 1],
        ["", "", true, 0],
      ] as const
    ) {
      await withTempDir(async (stateDir) => {
        if (!maintenance) {
          await Deno.writeTextFile(`${stateDir}/version`, intent);
          await Deno.writeTextFile(`${stateDir}/packages`, packages);
        }
        const output = await runBash("timeout() { return 92; }\n" + confirm, {
          VERSION: version,
          NPM_MAINTENANCE_RELEASE: String(maintenance),
          GITHUB_OUTPUT: `${stateDir}/output`,
          RC_PUBLICATION_MARKER: stateDir,
        });
        assertEquals(output.code, code, decoder.decode(output.stderr));
        const outputs = await Deno.readTextFile(`${stateDir}/output`).catch(
          () => "",
        );
        assertEquals(outputs.includes("settled=true"), maintenance);
      });
    }
  });

  for (
    const [settle, code, settled] of [[0, 0, true], [75, 0, false], [
      124,
      0,
      false,
    ], [
      9,
      9,
      false,
    ]] as const
  ) {
    let outcome = "a held version";
    if (code) outcome = "a failure";
    else if (settled) outcome = "settled";
    it(`treats settle status ${settle} after an acknowledged publish as ${outcome}`, async () => {
      const confirm = await confirmationScript();
      await withTempDir(async (stateDir) => {
        const output = await runBash(
          [
            "set -euo pipefail",
            "timeout() {",
            '  [[ "$*" == *" rc-tag-settle own" ]] || return 92',
            '  [[ "$RC_SETTLE_PACKAGES" == "$EXPECTED" ]] || return 91',
            '  return "$SETTLE_STATUS"',
            "}",
            'mkdir -p "$RC_PUBLICATION_MARKER"',
            'echo "$VERSION" > "$RC_PUBLICATION_MARKER/version"',
            'echo "$EXPECTED" > "$RC_PUBLICATION_MARKER/packages"',
            confirm,
          ].join("\n"),
          {
            EXPECTED: "@veryfront/ext-yaml\nveryfront",
            SETTLE_STATUS: String(settle),
            VERSION: "0.1.0-rc.1",
            GITHUB_OUTPUT: `${stateDir}/output`,
            RC_PUBLICATION_MARKER: `${stateDir}/rc-publication`,
          },
        );
        assertEquals(output.code, code, decoder.decode(output.stderr));
        const outputs = await Deno.readTextFile(`${stateDir}/output`).catch(
          () => "",
        );
        assertEquals(outputs.includes("settled=true"), settled);
        if (settle === 75 || settle === 124) {
          assertStringIncludes(
            decoder.decode(output.stdout),
            "::warning::npm acknowledged 0.1.0-rc.1",
          );
        }
      });
    });
  }

  it("records the active intent on deferral even when timeout stops the check", async () => {
    const workflow = parse(
      await Deno.readTextFile(
        new URL("../../.github/workflows/cicd.yml", import.meta.url),
      ),
    ) as {
      jobs: { "npm-rc-publication": { steps: { name?: string; run?: string }[] } };
    };
    const check = workflow.jobs["npm-rc-publication"].steps.find((step) =>
      step.name === "Check earlier RC publications"
    )!;
    for (const status of [75, 124, 137]) {
      await withTempDir(async (stateDir) => {
        const output = await runBash(
          [
            "set -euo pipefail",
            "deno() { :; }",
            "timeout() {",
            '  if [[ "$*" == *" rc-unsettled-check" ]]; then',
            '    echo 7 > "$RC_PUBLICATION_MARKER.deferred"',
            '    return "$STATUS"',
            "  fi",
            "}",
            check.run!,
          ].join("\n"),
          {
            STATUS: String(status),
            VERSION: "0.1.0-rc.1",
            GITHUB_OUTPUT: `${stateDir}/output`,
            GITHUB_STEP_SUMMARY: `${stateDir}/summary`,
            RC_PUBLICATION_MARKER: `${stateDir}/rc-publication`,
          },
        );
        assertEquals(output.code, 0, decoder.decode(output.stderr));
        const outputs = await Deno.readTextFile(`${stateDir}/output`);
        assertStringIncludes(outputs, "deferred=true\n");
        assertStringIncludes(outputs, "deferred-intent=7\n");
      });
    }
  });

  it("records the publication intent only after both earlier-run checks pass", async () => {
    const workflow = parse(
      await Deno.readTextFile(
        new URL("../../.github/workflows/cicd.yml", import.meta.url),
      ),
    ) as {
      jobs: { "npm-rc-publication": { steps: { name?: string; run?: string }[] } };
    };
    const check = workflow.jobs["npm-rc-publication"].steps.find((step) =>
      step.name === "Check earlier RC publications"
    )!;
    for (const failing of ["", " rc-tag-settle prior", " rc-unsettled-check"]) {
      await withTempDir(async (stateDir) => {
        // A materialized-looking tree, so the marker lists packages.
        await Deno.mkdir(`${stateDir}/npm/extensions/ext-yaml`, {
          recursive: true,
        });
        await Deno.writeTextFile(
          `${stateDir}/npm/extensions/ext-yaml/package.json`,
          JSON.stringify({ name: "@veryfront/ext-yaml" }),
        );
        await Deno.writeTextFile(
          `${stateDir}/npm/package.json`,
          JSON.stringify({ name: "veryfront" }),
        );
        await Deno.symlink(
          new URL("../../scripts", import.meta.url).pathname,
          `${stateDir}/scripts`,
        );
        const output = await runBash(
          [
            "set -euo pipefail",
            'cd "$WORK_DIR"',
            "deno() { :; }",
            'timeout() { if [ -n "$FAILING" ] && [[ "$*" == *"$FAILING" ]]; then return 9; fi; return 0; }',
            // no earlier intent of this run
            "gh() { return 0; }",
            "export -f gh",
            check.run!,
          ].join("\n"),
          {
            FAILING: failing,
            GITHUB_REPOSITORY: "veryfront/veryfront-code",
            GITHUB_OUTPUT: `${stateDir}/output`,
            GITHUB_RUN_ID: "500",
            GITHUB_STEP_SUMMARY: `${stateDir}/summary`,
            VERSION: "0.1.1289-rc.26376",
            RC_PUBLICATION_MARKER: `${stateDir}/rc-publication`,
            WORK_DIR: stateDir,
          },
        );
        if (failing) {
          assertEquals(output.code, 9);
          await assertRejects(() => Deno.stat(`${stateDir}/rc-publication`));
          return;
        }
        assertEquals(output.code, 0, decoder.decode(output.stderr));
        assertEquals(
          await Deno.readTextFile(`${stateDir}/rc-publication/version`),
          "0.1.1289-rc.26376\n",
        );
        assertEquals(
          (await Deno.readTextFile(`${stateDir}/rc-publication/packages`))
            .trim().split("\n").sort(),
          ["@veryfront/ext-yaml", "veryfront"],
        );
      });
    }
  });

  it("does not fail a successful publish while metadata is still propagating", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "verify_npm_compatibility_artifact() { :; }",
        'deno() { for dir in $(package_dirs); do run_rc_publish_package "$dir"; done; }',
        "package_dirs() { echo npm; }",
        "canonical_tarball_for_package_dir() { echo package.tgz; }",
        "jq() { echo veryfront; }",
        "rc_tag_for_package() { echo rc; }",
        "rc_publish_package_dir() { :; }",
        "wait_for_npm_git_head() { PUBLISHED_GIT_HEAD=''; return 1; }",
        "run_rc_publish",
      ].join("\n"),
      {
        VERSION: "0.1.0-rc.1",
        GITHUB_SHA: "expected-head",
        NPM_PACK_DIR: "artifact",
      },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(decoder.decode(output.stderr), "");
  });
});

describe("RC metadata verification order", () => {
  for (
    const [scenario, body, status, tag, transportStatus] of [
      [
        "wrong package",
        { name: "other", version: "0.1.0-rc.1", gitHead: "expected-head" },
        "200",
        "0.1.0-rc.1",
        "0",
      ],
      [
        "wrong version",
        { name: "veryfront", version: "0.1.0-rc.2", gitHead: "expected-head" },
        "200",
        "0.1.0-rc.1",
        "0",
      ],
      [
        "wrong hash",
        { name: "veryfront", version: "0.1.0-rc.1", gitHead: "other-head" },
        "200",
        "0.1.0-rc.1",
        "0",
      ],
      [
        "invalid hash",
        { name: "veryfront", version: "0.1.0-rc.1", gitHead: 123 },
        "200",
        "0.1.0-rc.1",
        "0",
      ],
      [
        "missing hash",
        { name: "veryfront", version: "0.1.0-rc.1" },
        "200",
        "0.1.0-rc.1",
        "0",
      ],
      [
        "old tag",
        { name: "veryfront", version: "0.1.0-rc.1", gitHead: "expected-head" },
        "200",
        "0.1.0-rc.0",
        "0",
      ],
      ["server error", {}, "503", "0.1.0-rc.1", "0"],
      ["transport error", {}, "000", "0.1.0-rc.1", "7"],
      ["malformed JSON", "not-json", "200", "0.1.0-rc.1", "0"],
    ] as const
  ) {
    it(`refuses exact-version RC metadata with ${scenario}`, async () => {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          'npm() { if [ "$1" = config ]; then echo https://registry.npmjs.org/; else echo "rc: $RC_TAG"; fi; }',
          'curl() { printf \'%s\\n\' "$BODY" "$HTTP_STATUS"; return "$TRANSPORT_STATUS"; }',
          "wait_for_npm_git_head veryfront rc",
        ].join("\n"),
        {
          VERSION: "0.1.0-rc.1",
          GITHUB_SHA: "expected-head",
          BODY: typeof body === "string" ? body : JSON.stringify(body),
          HTTP_STATUS: status,
          RC_TAG: tag,
          TRANSPORT_STATUS: transportStatus,
          NPM_GIT_HEAD_WAIT_TOTAL_SECONDS: "0",
        },
      );
      assertEquals(output.code === 0, false);
    });
  }

  it("waits for an exact RC version that is not yet visible", async () => {
    await withTempDir(async (stateDir) => {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          'npm() { if [ "$1" = config ]; then echo https://registry.npmjs.org/; else echo "rc: $VERSION"; fi; }',
          'curl() { if [ ! -f "$READ_MARKER" ]; then : > "$READ_MARKER"; printf \'%s\\n\' "{}" 404; else printf \'%s\\n\' \'{"name":"veryfront","version":"0.1.0-rc.1","gitHead":"expected-head"}\' 200; fi; }',
          "wait_for_npm_git_head veryfront rc",
          'test "$PUBLISHED_GIT_HEAD" = "$GITHUB_SHA"',
        ].join("\n"),
        {
          VERSION: "0.1.0-rc.1",
          GITHUB_SHA: "expected-head",
          READ_MARKER: `${stateDir}/read`,
          NPM_GIT_HEAD_WAIT_ATTEMPTS: "2",
          NPM_GIT_HEAD_WAIT_DELAY_SECONDS: "0",
        },
      );
      assertEquals(output.code, 0, decoder.decode(output.stderr));
    });
  });

  it("verifies the exact RC version when a cached package document omits it", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        'npm() { case "$1" in view) return 0 ;; config) echo https://registry.npmjs.org/ ;; dist-tag) echo "rc: $VERSION" ;; *) return 91 ;; esac; }',
        'curl() { case "$*" in *https://registry.npmjs.org/%40veryfront%2Fexample/0.1.0-rc.1*) printf \'%s\\n\' \'{"name":"@veryfront/example","version":"0.1.0-rc.1","gitHead":"expected-head"}\' 200 ;; *) return 92 ;; esac; }',
        "lookup_npm_git_head @veryfront/example rc",
        'test "$PUBLISHED_GIT_HEAD" = "$GITHUB_SHA"',
      ].join("\n"),
      { VERSION: "0.1.0-rc.1", GITHUB_SHA: "expected-head" },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
  });

  it("publishes the batch without waiting for registry propagation", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "verify_npm_compatibility_artifact() { :; }",
        'deno() { for dir in $(package_dirs); do run_rc_publish_package "$dir"; done; }',
        "package_dirs() { printf '%s\\n' extension history npm; }",
        "canonical_tarball_for_package_dir() { echo package.tgz; }",
        'jq() { echo "$PACKAGE_DIR"; }',
        'rc_tag_for_package() { if [ "$1" = history ]; then echo rc-history; else echo rc; fi; }',
        'rc_publish_package_dir() { echo "publish:$1:$3"; }',
        'wait_for_npm_git_head() { echo "verify:$1:$2"; }',
        "run_rc_publish",
      ].join("\n"),
      {
        VERSION: "0.1.0-rc.1",
        GITHUB_SHA: "expected-head",
        NPM_PACK_DIR: "artifact",
      },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(decoder.decode(output.stdout).trim().split("\n"), [
      "publish:extension:rc",
      "publish:history:rc-history",
      "publish:npm:rc",
    ]);
  });
  it("refuses a maintenance batch before any publish if any package would move rc", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "verify_npm_compatibility_artifact() { :; }",
        'deno() { for dir in $(package_dirs); do run_rc_publish_package "$dir"; done; }',
        "package_dirs() { printf '%s\\n' extension npm; }",
        "canonical_tarball_for_package_dir() { echo package.tgz; }",
        'jq() { echo "$PACKAGE_DIR"; }',
        'rc_tag_for_package() { if [ "$1" = extension ]; then echo rc-history; else echo rc; fi; }',
        'npm() { if [ "$1" = config ]; then return 1; fi; printf "%s\n" "npm error code E404" >&2; return 1; }',
        'rc_publish_package_dir() { echo "UNSAFE-PUBLISH"; }',
        "run_rc_publish",
      ].join("\n"),
      {
        VERSION: "0.1.0-rc.1",
        GITHUB_SHA: "expected-head",
        NPM_PACK_DIR: "artifact",
        NPM_MAINTENANCE_RELEASE: "true",
      },
    );
    assertEquals(output.code, 1);
    assertEquals(
      decoder.decode(output.stdout).includes("UNSAFE-PUBLISH"),
      false,
    );
  });

  it("refuses a maintenance batch before any publish if a later immutable version belongs to another commit", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "verify_npm_compatibility_artifact() { :; }",
        'deno() { for dir in $(package_dirs); do run_rc_publish_package "$dir"; done; }',
        "package_dirs() { printf '%s\\n' extension npm; }",
        "canonical_tarball_for_package_dir() { echo package.tgz; }",
        'jq() { echo "$PACKAGE_DIR"; }',
        "rc_tag_for_package() { echo rc-history; }",
        'npm() { if [ "$1" = config ]; then return 1; fi; case "$*" in "view npm@0.1.0-rc.1 version") echo 0.1.0-rc.1 ;; "view npm@0.1.0-rc.1 gitHead") echo other-head ;; "view "*" version") printf "%s\n" "npm error code E404" >&2; return 1 ;; *) return 90 ;; esac; }',
        'rc_publish_package_dir() { echo "UNSAFE-PUBLISH"; }',
        "run_rc_publish",
      ].join("\n"),
      {
        VERSION: "0.1.0-rc.1",
        GITHUB_SHA: "expected-head",
        NPM_PACK_DIR: "artifact",
        NPM_MAINTENANCE_RELEASE: "true",
      },
    );
    assertEquals(output.code, 1);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "npm@0.1.0-rc.1 already exists, but its gitHead does not match this commit.",
    );
    assertEquals(
      decoder.decode(output.stdout).includes("UNSAFE-PUBLISH"),
      false,
    );
  });

  it("refuses a maintenance batch before any publish if an immutable version lookup fails", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "verify_npm_compatibility_artifact() { :; }",
        'deno() { for dir in $(package_dirs); do run_rc_publish_package "$dir"; done; }',
        "package_dirs() { printf '%s\n' extension npm; }",
        "canonical_tarball_for_package_dir() { echo package.tgz; }",
        'jq() { echo "$PACKAGE_DIR"; }',
        "rc_tag_for_package() { echo rc-history; }",
        'npm() { if [ "$1" = config ]; then return 1; fi; case "$*" in "view extension@0.1.0-rc.1 version") printf "%s\n" "npm error code E503" >&2; printf "%s\n" "npm error 503 Service Unavailable" >&2; return 1 ;; "view npm@0.1.0-rc.1 version") printf "%s\n" "npm error code E404" >&2; return 1 ;; *) return 90 ;; esac; }',
        'rc_publish_package_dir() { echo "UNSAFE-PUBLISH"; }',
        "run_rc_publish",
      ].join("\n"),
      {
        VERSION: "0.1.0-rc.1",
        GITHUB_SHA: "expected-head",
        NPM_PACK_DIR: "artifact",
        NPM_MAINTENANCE_RELEASE: "true",
      },
    );
    assertEquals(output.code, 1);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "npm registry version lookup failed for extension@0.1.0-rc.1",
    );
    assertEquals(
      decoder.decode(output.stdout).includes("UNSAFE-PUBLISH"),
      false,
    );
  });

  it("keeps the maintenance publish lookup fail-closed after batch preflight", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "jq() { echo veryfront; }",
        'npm() { if [ "$1" = config ]; then return 1; fi; echo "npm error code ETIMEDOUT" >&2; return 1; }',
        'publish_npm_package_with_retry() { echo "UNSAFE-PUBLISH"; }',
        "rc_publish_package_dir package",
      ].join("\n"),
      {
        VERSION: "0.1.0-rc.1",
        GITHUB_SHA: "expected-head",
        NPM_MAINTENANCE_RELEASE: "true",
      },
    );
    assertEquals(output.code, 1);
    assertEquals(
      decoder.decode(output.stdout).includes("UNSAFE-PUBLISH"),
      false,
    );
    assertStringIncludes(
      decoder.decode(output.stderr),
      "npm registry version lookup failed",
    );
  });

  it("keeps maintenance dispatch disabled while retaining the release gates", async () => {
    const workflow = parse(
      await Deno.readTextFile(
        new URL("../../.github/workflows/cicd.yml", import.meta.url),
      ),
    ) as {
      jobs: Record<
        string,
        {
          if?: string;
          steps?: Array<{
            name?: string;
            if?: string;
            env?: Record<string, string>;
            run?: string;
          }>;
        }
      >;
    };
    for (
      const name of ["quality-gate-release", "version-check", "build-binaries"]
    ) {
      assertStringIncludes(workflow.jobs[name].if ?? "", "workflow_dispatch");
      assertStringIncludes(
        workflow.jobs[name].if ?? "",
        "maintenance_release_number",
      );
    }
    for (const step of workflow.jobs["quality-gate-registry"].steps ?? []) {
      if (step.name?.startsWith("Trigger ")) {
        assertStringIncludes(
          step.if ?? "",
          "!(github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != '')",
        );
      }
    }
    const githubRelease = workflow.jobs["publish-public-release"].steps?.find(
      (step) => step.name === "Create GitHub releases",
    );
    assertEquals(
      githubRelease?.env?.MAINTENANCE_RELEASE,
      "${{ github.event_name == 'workflow_dispatch' && inputs.maintenance_release_number != '' }}",
    );
    assertStringIncludes(
      githubRelease?.run ?? "",
      'install_target="veryfront@${VERSION}"',
    );
    assertStringIncludes(
      githubRelease?.run ?? "",
      'install_target="veryfront@rc"',
    );
  });
});

describe("RC dependency scheduling", () => {
  it("delegates the verified package batch to the bounded dependency scheduler", async () => {
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "verify_npm_compatibility_artifact() { :; }",
        "package_dirs() { printf '%s\\n' npm/extensions/ext-a npm/extensions/ext-b npm; }",
        "jq() { echo veryfront; }",
        "canonical_tarball_for_package_dir() { echo package.tgz; }",
        "rc_tag_for_package() { echo rc; }",
        "rc_publish_package_dir() { echo serial-publish; }",
        'deno() { printf "%s\\n" "$*"; }',
        "run_rc_publish",
      ].join("\n"),
      {
        VERSION: "0.1.0-rc.1",
        GITHUB_SHA: "expected-head",
        NPM_PACK_DIR: "artifact",
      },
    );
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertStringIncludes(
      decoder.decode(output.stdout),
      "scripts/ci/publish-rc-packages.ts npm/extensions/ext-a npm/extensions/ext-b npm",
    );
    assertEquals(
      decoder.decode(output.stdout).includes("serial-publish"),
      false,
    );
  });
});

describe("npm core publication suspension", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";

  it("omits only the root package while suspended", async () => {
    for (
      const [suspended, expected] of [
        ["false", "npm/extensions/ext-a\nnpm\n"],
        ["true", "npm/extensions/ext-a\n"],
      ]
    ) {
      await withTempDir(async (stateDir) => {
        await Deno.mkdir(`${stateDir}/npm/extensions/ext-a`, {
          recursive: true,
        });
        await Deno.writeTextFile(
          `${stateDir}/npm/extensions/ext-a/package.json`,
          JSON.stringify({ name: "@veryfront/ext-a" }),
        );
        const output = await new Deno.Command("bash", {
          args: [
            "-c",
            'set -euo pipefail; source "$SCRIPT_PATH"; package_dirs',
          ],
          cwd: stateDir,
          env: {
            SCRIPT_PATH: scriptPath,
            NPM_CORE_PUBLISH_SUSPENDED: suspended,
            PATH: Deno.env.get("PATH") ?? "",
          },
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(output.code, 0, decoder.decode(output.stderr));
        assertEquals(decoder.decode(output.stdout), expected);
      });
    }
  });

  it("refuses the root package and stable releases while suspended", async () => {
    for (
      const [call, message] of [
        ["run_rc_publish_package npm", "suspended"],
        ["run_release_publish", "Stable releases are not supported"],
      ]
    ) {
      const output = await runBash(
        [
          "set -euo pipefail",
          'source "$SCRIPT_PATH"',
          'npm() { if [ "$1" = config ]; then return 1; fi; echo "unexpected npm $*"; }',
          "verify_npm_compatibility_artifact() { echo unexpected-verify; }",
          call,
        ].join("\n"),
        {
          NPM_CORE_PUBLISH_SUSPENDED: "true",
          VERSION: "0.1.0",
          GITHUB_SHA: sha,
          NPM_PACK_DIR: "/nonexistent",
          PATH: Deno.env.get("PATH") ?? "",
        },
      );
      assertEquals(output.code === 0, false);
      assertStringIncludes(decoder.decode(output.stderr), message);
      assertEquals(decoder.decode(output.stdout).includes("unexpected"), false);
    }
  });

  it("rejects an invalid suspension switch", async () => {
    const output = await runBash(
      'set -euo pipefail; source "$SCRIPT_PATH"; validate_npm_core_publish_suspended',
      { NPM_CORE_PUBLISH_SUSPENDED: "yes" },
    );
    assertEquals(output.code, 1);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "must be true or false",
    );
  });

  async function writeReleaseArtifact(
    stateDir: string,
    artifactDir: string,
    packages: Array<{ name: string; file: string; manifest?: Record<string, unknown> }>,
  ): Promise<void> {
    await Deno.mkdir(artifactDir);
    const entries = [];
    for (const [index, { name, file, manifest }] of packages.entries()) {
      const packageRoot = `${stateDir}/staging-${index}/package`;
      await Deno.mkdir(packageRoot, { recursive: true });
      await Deno.writeTextFile(
        `${packageRoot}/package.json`,
        JSON.stringify({ name, version: "0.1.0", gitHead: sha, ...manifest }),
      );
      const tar = await new Deno.Command("tar", {
        args: ["-czf", `${artifactDir}/${file}`, "package"],
        cwd: `${stateDir}/staging-${index}`,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(tar.code, 0, decoder.decode(tar.stderr));
      entries.push({
        name,
        version: "0.1.0",
        file,
        sha256: await sha256File(`${artifactDir}/${file}`),
      });
    }
    await Deno.writeTextFile(
      `${artifactDir}/manifest.json`,
      JSON.stringify({
        schemaVersion: 1,
        rootPackage: "veryfront",
        rootExtensionNames: [],
        packages: entries,
      }),
    );
  }

  const RELEASE_PACKAGES = [
    { name: "veryfront", file: "veryfront-0.1.0.tgz" },
    { name: "@veryfront/ext-yaml", file: "veryfront-ext-yaml-0.1.0.tgz" },
  ];

  async function runReleaseAssets(
    stateDir: string,
    env: Record<string, string> = {},
    names = "@veryfront/ext-yaml veryfront",
  ) {
    const outputDir = `${stateDir}/release`;
    await Deno.mkdir(outputDir);
    const output = await runBash(
      [
        "set -euo pipefail",
        'source "$SCRIPT_PATH"',
        "verify_npm_compatibility_artifact() { :; }",
        "package_names_from_workspace() { printf '%s\\n' $NAMES; }",
        'run_release_assets "$OUTPUT_DIR"',
      ].join("\n"),
      {
        VERSION: "0.1.0",
        GITHUB_SHA: sha,
        NPM_PACK_DIR: `${stateDir}/artifact`,
        OUTPUT_DIR: outputDir,
        NAMES: names,
        PATH: Deno.env.get("PATH") ?? "",
        ...env,
      },
    );
    return { output, outputDir };
  }

  it("attaches every package's tested tarball, its provenance and an index", async () => {
    await withTempDir(async (stateDir) => {
      await writeReleaseArtifact(stateDir, `${stateDir}/artifact`, RELEASE_PACKAGES);
      const { output, outputDir } = await runReleaseAssets(stateDir);
      assertEquals(output.code, 0, decoder.decode(output.stderr));
      assertEquals([...Deno.readDirSync(outputDir)].map((entry) => entry.name).sort(), [
        "veryfront-0.1.0.npm-provenance.json",
        "veryfront-0.1.0.release-packages.json",
        "veryfront-0.1.0.tgz",
        "veryfront-ext-yaml-0.1.0.npm-provenance.json",
        "veryfront-ext-yaml-0.1.0.tgz",
      ]);
      for (const { name, file } of RELEASE_PACKAGES) {
        const tarball = await Deno.readFile(`${outputDir}/${file}`);
        assertEquals(tarball, await Deno.readFile(`${stateDir}/artifact/${file}`));
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", tarball));
        const integrity = `sha512-${btoa(String.fromCharCode(...digest))}`;
        assertEquals(
          JSON.parse(
            await Deno.readTextFile(
              `${outputDir}/${file.replace(/\.tgz$/, ".npm-provenance.json")}`,
            ),
          ),
          {
            schema_version: 1,
            package: { name, version: "0.1.0", integrity },
            git_head: sha,
            repository: "https://github.com/veryfront/veryfront-code",
          },
        );
      }
      assertEquals(
        JSON.parse(await Deno.readTextFile(`${outputDir}/veryfront-0.1.0.release-packages.json`)),
        {
          schema_version: 1,
          version: "0.1.0",
          git_head: sha,
          repository: "https://github.com/veryfront/veryfront-code",
          npm_core_suspended: false,
          packages: ["@veryfront/ext-yaml", "veryfront"],
        },
      );
    });
  });

  it("records a suspended core in the index and refuses an unknown suspension value", async () => {
    for (
      const [value, code, recorded] of [["true", 0, true], ["", 0, false], [
        "yes",
        1,
        undefined,
      ]] as const
    ) {
      await withTempDir(async (stateDir) => {
        await writeReleaseArtifact(stateDir, `${stateDir}/artifact`, RELEASE_PACKAGES);
        const { output, outputDir } = await runReleaseAssets(stateDir, {
          NPM_CORE_PUBLISH_SUSPENDED: value,
        });
        assertEquals(output.code, code, decoder.decode(output.stderr));
        if (code !== 0) {
          assertEquals([...Deno.readDirSync(outputDir)], []);
          return;
        }
        const index = JSON.parse(
          await Deno.readTextFile(`${outputDir}/veryfront-0.1.0.release-packages.json`),
        );
        assertEquals(index.npm_core_suspended, recorded);
      });
    }
  });

  for (
    const [label, packages, env, names, message] of [
      [
        "a short commit",
        RELEASE_PACKAGES,
        { GITHUB_SHA: "0123456" },
        undefined,
        "full lowercase commit SHA",
      ],
      [
        "another version",
        RELEASE_PACKAGES,
        { VERSION: "0.2.0" },
        undefined,
        "Canonical artifact file",
      ],
      [
        "an extension missing from the tested artifact",
        RELEASE_PACKAGES.slice(0, 1),
        {},
        undefined,
        "Canonical artifact file for @veryfront/ext-yaml",
      ],
      [
        "an extension packed from another commit",
        [RELEASE_PACKAGES[0], { ...RELEASE_PACKAGES[1], manifest: { gitHead: "f".repeat(40) } }],
        {},
        undefined,
        "does not contain @veryfront/ext-yaml@0.1.0",
      ],
      [
        "a package list without the core",
        RELEASE_PACKAGES,
        {},
        "@veryfront/ext-yaml",
        "Could not list the release packages",
      ],
      [
        "a package name outside the scope",
        RELEASE_PACKAGES,
        {},
        "veryfront left-pad",
        "cannot name a release asset",
      ],
    ] as const
  ) {
    it(`refuses release assets for ${label}`, async () => {
      await withTempDir(async (stateDir) => {
        await writeReleaseArtifact(stateDir, `${stateDir}/artifact`, [...packages]);
        const { output, outputDir } = await runReleaseAssets(stateDir, env, names);
        assertEquals(output.code === 0, false);
        assertStringIncludes(decoder.decode(output.stderr), message);
        assertEquals([...Deno.readDirSync(outputDir)], []);
      });
    });
  }
});

function stableVersionMetadataBody(
  scenario: string,
  packageName: string,
): string {
  if (scenario === "malformed JSON") return "not-json";
  const hashes: Record<string, unknown> = {
    "wrong hash": "other-head",
    "invalid hash": 123,
  };
  const metadata: Record<string, unknown> = {
    name: scenario === "wrong package" ? "other" : packageName,
    version: scenario === "wrong version" ? "0.1.1" : "0.1.0",
  };
  if (scenario !== "missing hash") {
    metadata.gitHead = hashes[scenario] ?? "expected-head";
  }
  return JSON.stringify(metadata);
}

describe("stable version endpoint metadata", () => {
  for (const packageName of ["veryfront", "@veryfront/example"]) {
    for (
      const scenario of [
        "visible",
        "404",
        "missing hash",
        "wrong hash",
        "wrong package",
        "wrong version",
        "invalid hash",
        "malformed JSON",
        "server error",
        "transport error",
      ]
    ) {
      it(`${packageName}: ${scenario}`, async () => {
        await withTempDir(async (stateDir) => {
          const log = `${stateDir}/calls`;
          const count = `${stateDir}/count`;
          await Deno.writeTextFile(log, "");
          await Deno.writeTextFile(count, "0");
          const body = stableVersionMetadataBody(scenario, packageName);
          const output = await runBash(
            [
              "set -euo pipefail",
              'source "$SCRIPT_PATH"',
              'npm() { if [ "$1" = config ]; then echo https://registry.npmjs.org/; else echo "npm:$*" >> "$LOG"; echo "$GITHUB_SHA"; fi; }',
              "curl() {",
              '  echo "curl:$*" >> "$LOG"',
              '  n=$(cat "$COUNT"); n=$((n + 1)); echo "$n" > "$COUNT"',
              '  if [ "$SCENARIO" = "transport error" ]; then return 7; fi',
              '  if [ "$SCENARIO" = "server error" ]; then printf \'%s\\n\' "{}" 503; return; fi',
              '  if [ "$SCENARIO" = "404" ] && [ "$n" = 1 ]; then printf \'%s\\n\' "{}" 404; return; fi',
              "  printf '%s\\n' \"$BODY\" 200",
              "}",
              'sleep() { echo sleep >> "$LOG"; }',
              'wait_for_stable_npm_git_heads "$PACKAGE_NAME"',
            ].join("\n"),
            {
              VERSION: "0.1.0",
              GITHUB_SHA: "expected-head",
              BODY: body,
              PACKAGE_NAME: packageName,
              SCENARIO: scenario,
              LOG: log,
              COUNT: count,
              NPM_GIT_HEAD_WAIT_ATTEMPTS: "2",
              NPM_GIT_HEAD_WAIT_DELAY_SECONDS: "0",
            },
          );
          const calls = await Deno.readTextFile(log);
          const fallback = scenario === "server error" ||
            scenario === "transport error";
          const success = fallback || scenario === "visible" ||
            scenario === "404";
          assertEquals(
            output.code === 0,
            success,
            decoder.decode(output.stderr),
          );
          assertStringIncludes(calls, "Cache-Control: no-cache");
          assertStringIncludes(calls, "--max-time 60");
          assertStringIncludes(
            calls,
            `https://registry.npmjs.org/${encodeURIComponent(packageName)}/0.1.0`,
          );
          assertEquals(calls.includes("npm:view"), fallback, calls);
          assertEquals(
            calls.includes("sleep"),
            scenario === "404" || scenario === "missing hash",
            calls,
          );
          const requestCounts: Record<string, string> = {
            "404": "2\n",
            "missing hash": "3\n",
          };
          assertEquals(
            await Deno.readTextFile(count),
            requestCounts[scenario] ?? "1\n",
          );
          // The release log must say whether the version document or only its
          // gitHead is missing.
          const waitLines = decoder.decode(output.stdout)
            .split("\n").filter((line) => line.startsWith("Waiting for npm"));
          const expectedState: Record<string, string> = {
            "404": "version-missing",
            "missing hash": "git-head-missing",
          };
          if (expectedState[scenario]) {
            assertEquals(waitLines.length > 0, true, "no wait line logged");
            for (const line of waitLines) {
              assertStringIncludes(line, `, ${expectedState[scenario]})`);
            }
          } else {
            assertEquals(waitLines, []);
          }
        });
      });
    }
  }
});

describe("Verify release asset attestations", () => {
  async function verifyStep(): Promise<string> {
    const workflow = parse(
      await Deno.readTextFile(
        new URL("../../.github/workflows/cicd.yml", import.meta.url),
      ),
    ) as {
      jobs: {
        "publish-public-release": { steps: { name?: string; run?: string }[] };
      };
    };
    return workflow.jobs["publish-public-release"].steps.find((step) =>
      step.name === "Verify release asset attestations"
    )!.run!;
  }

  // A fake gh records each call and holds it until eight run at once, so a
  // serial loop times out instead of passing. It refuses the assets named in
  // UNATTESTED, and, like a cold runner racing on the TUF cache, any verify
  // that is not handed the trusted root fetched once up front.
  const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$STATE_DIR/calls"
if [ "$2" = trusted-root ]; then
  [ -z "\${TRUSTED_ROOT_FAILS:-}" ] || { echo "tuf refresh failed" >&2; exit 1; }
  echo '{"mediaType":"application/vnd.dev.sigstore.trustedroot+json;version=0.1"}'
  exit 0
fi
asset="$3"
[ "$4" = --custom-trusted-root ] && grep -q trustedroot "$5" ||
  { echo "no valid Sigstore verifiers could be initialized" >&2; exit 1; }
touch "$STATE_DIR/running.\${asset##*/}"
for _ in $(seq 1 200); do
  [ "$(ls "$STATE_DIR" | grep -c '^running\\.')" -ge 8 ] && break
  sleep 0.05
done
[ "$(ls "$STATE_DIR" | grep -c '^running\\.')" -ge 8 ] || { echo "ran alone" >&2; exit 2; }
case " $UNATTESTED " in
  *" \${asset##*/} "*) echo "no attestations found for \${asset##*/}" >&2; exit 1 ;;
esac
echo "verified"
`;

  async function runVerify(
    assets: string[],
    unattested: string[],
    extraEnv: Record<string, string> = {},
  ): Promise<{ output: Deno.CommandOutput; calls: string[] }> {
    return await withTempDir(async (dir) => {
      await Deno.mkdir(`${dir}/bin`);
      await Deno.mkdir(`${dir}/state`);
      await Deno.mkdir(`${dir}/public-release-assets`);
      await Deno.mkdir(`${dir}/tmp`);
      await Deno.writeTextFile(`${dir}/bin/gh`, fakeGh, { mode: 0o755 });
      for (const asset of assets) {
        await Deno.writeTextFile(
          `${dir}/public-release-assets/${asset}`,
          asset,
        );
      }
      const output = await runBash(
        ['cd "$WORK_DIR"', await verifyStep()].join("\n"),
        {
          WORK_DIR: dir,
          STATE_DIR: `${dir}/state`,
          PATH: `${dir}/bin:${Deno.env.get("PATH")}`,
          UNATTESTED: unattested.join(" "),
          GITHUB_REPOSITORY: "veryfront/veryfront-code",
          SOURCE_DIGEST: "abc123",
          RUNNER_TEMP: `${dir}/tmp`,
          ...extraEnv,
        },
      );
      const calls = (await Deno.readTextFile(`${dir}/state/calls`).catch(() =>
        ""
      ))
        .split("\n").filter(Boolean).sort()
        .map((call) => call.replaceAll(dir, "$DIR"));
      return { output, calls };
    });
  }

  const assets = Array.from(
    { length: 12 },
    (_, i) => `veryfront-ext-${i}-0.1.0.tgz`,
  );

  it("verifies every asset concurrently against one trusted root", async () => {
    const { output, calls } = await runVerify(assets, []);
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    assertEquals(
      calls,
      [
        "attestation trusted-root",
        ...assets.map((asset) =>
          `attestation verify public-release-assets/${asset}` +
          " --custom-trusted-root $DIR/tmp/attestation-trusted-root.jsonl" +
          " --repo veryfront/veryfront-code" +
          " --signer-workflow veryfront/veryfront-code/.github/workflows/cicd.yml" +
          " --source-digest abc123 --deny-self-hosted-runners"
        ),
      ].sort(),
    );
    assertEquals(decoder.decode(output.stdout), "");
  });

  it("fails before verifying when the trusted root cannot be fetched", async () => {
    const { output, calls } = await runVerify(assets, [], {
      TRUSTED_ROOT_FAILS: "1",
    });
    assertNotEquals(output.code, 0);
    assertEquals(calls, ["attestation trusted-root"]);
    assertStringIncludes(decoder.decode(output.stderr), "tuf refresh failed");
  });

  it("fails, names each unattested asset and still verifies the rest", async () => {
    const tampered = [assets[3]!, assets[10]!];
    const { output, calls } = await runVerify(assets, tampered);
    assertNotEquals(output.code, 0);
    assertEquals(calls.length, assets.length + 1);
    const stderr = decoder.decode(output.stderr);
    for (const asset of tampered) {
      assertStringIncludes(
        stderr,
        `::error::Release asset ${asset} failed attestation verification`,
      );
      assertStringIncludes(stderr, `no attestations found for ${asset}`);
    }
    assert(!stderr.includes(`Release asset ${assets[0]} failed`), stderr);
  });

  it("fails when there is no asset to verify", async () => {
    const { output, calls } = await runVerify([], []);
    assertNotEquals(output.code, 0);
    assertEquals(calls, []);
    assertStringIncludes(
      decoder.decode(output.stderr),
      "No release assets to verify",
    );
  });
});
