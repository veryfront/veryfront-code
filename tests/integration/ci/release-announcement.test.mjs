import assert from "node:assert/strict";
import { test } from "node:test";
import { announce, selectAnnouncement } from "../../../scripts/ci/release-announcement.mjs";

const now = Date.parse("2026-12-30T10:00:00Z");
const rc = (n) => `1.2.3-rc.${n}`;
const receipt = { version: rc(1), announced_at: new Date(now - 30 * 60_000).toISOString() };
const choose = (versions, extra = {}) =>
  selectAnnouncement({
    versions,
    currentVersion: versions.at(-1),
    receipt,
    now,
    ...extra,
  });

test("eleven waiting releases stay published without an announcement", () => {
  assert.equal(choose(Array.from({ length: 11 }, (_, i) => rc(i + 2))), null);
});
test("twelve waiting releases announce the newest using numeric ordering", () => {
  assert.equal(choose(Array.from({ length: 12 }, (_, i) => rc(i + 2))).version, rc(13));
});
test("the hourly schedule drains pending candidates even 59 minutes after an early batch", () => {
  const recent = { ...receipt, announced_at: new Date(now - 59 * 60_000).toISOString() };
  assert.equal(choose([rc(2)], { receipt: recent, mode: "schedule" }).version, rc(2));
  assert.equal(choose([rc(1)], { receipt: recent, mode: "schedule" }), null);
});
test("publication does not drain a small queue merely because an hour elapsed", () => {
  const old = { ...receipt, announced_at: new Date(now - 3600_000).toISOString() };
  assert.equal(choose([rc(2)], { receipt: old }), null);
});
test("quiet trigger waits ten minutes after the latest candidate publication", () => {
  const quiet = (age) =>
    choose([rc(2)], {
      mode: "quiet",
      publishedAt: { [rc(2)]: new Date(now - age).toISOString() },
    });
  assert.equal(quiet(10 * 60_000 - 1), null);
  assert.deepEqual(quiet(10 * 60_000), { version: rc(2), reason: "quiet" });
  assert.equal(choose([rc(2)], { mode: "quiet" }), null);
});
test("quiet trigger respects thirty minutes since the last announcement", () => {
  const options = {
    mode: "quiet",
    publishedAt: { [rc(2)]: new Date(now - 10 * 60_000).toISOString() },
  };
  assert.equal(
    choose([rc(2)], {
      ...options,
      receipt: { ...receipt, announced_at: new Date(now - 30 * 60_000 + 1).toISOString() },
    }),
    null,
  );
  assert.equal(choose([rc(2)], options).reason, "quiet");
});
test("quiet trigger waits for newer published but unvalidated candidates", () => {
  assert.equal(
    choose([rc(2), rc(3)], {
      mode: "quiet",
      currentVersion: rc(2),
      publishedAt: {
        [rc(2)]: new Date(now - 20 * 60_000).toISOString(),
        [rc(3)]: new Date(now - 60_000).toISOString(),
      },
    }),
    null,
  );
});
test("serialized hourly and quiet triggers announce the same candidate only once", () => {
  const options = {
    publishedAt: { [rc(2)]: new Date(now - 10 * 60_000).toISOString() },
  };
  for (const [first, second] of [["quiet", "schedule"], ["schedule", "quiet"]]) {
    const selection = choose([rc(2)], { ...options, mode: first });
    assert.equal(selection.version, rc(2));
    assert.equal(
      choose([rc(2)], {
        ...options,
        mode: second,
        receipt: { version: selection.version, announced_at: new Date(now).toISOString() },
      }),
      null,
    );
  }
});
test("quiet trigger cannot bootstrap or announce stable releases", () => {
  assert.equal(choose([rc(2)], { mode: "quiet", receipt: null }), null);
  assert.equal(choose(["1.2.3"], { mode: "quiet" }), null);
});
test("stable and manual announcements bypass candidate batching", () => {
  assert.equal(choose(["1.2.3"]).reason, "stable");
  assert.equal(choose([rc(2)], { mode: "manual", manualVersion: rc(2) }).reason, "manual");
});
test("bootstrap establishes one cursor without counting release history", () => {
  assert.equal(choose([rc(2)], { receipt: null }).reason, "bootstrap");
  assert.equal(choose([rc(2)], { receipt: null, mode: "schedule" }).reason, "hourly");
  assert.equal(
    choose(Array.from({ length: 12 }, (_, i) => rc(i + 1)), { receipt: null }).reason,
    "bootstrap",
  );
});
test("manual accepts a published historical release and keeps the automatic cursor monotonic", () => {
  const selected = choose([rc(0), rc(2)], { mode: "manual", manualVersion: rc(0) });
  assert.equal(selected.version, rc(0));
  assert.equal(selected.cursorVersion, rc(1));
});
test("missing and newer-than-validated manual versions fail closed", () => {
  assert.throws(() => choose([rc(2)], { mode: "manual", manualVersion: rc(3) }));
  assert.throws(() =>
    choose([rc(2), rc(3)], { currentVersion: rc(2), mode: "manual", manualVersion: rc(3) })
  );
  assert.equal(choose([rc(20)], { currentVersion: rc(2) }), null);
});
test("invalid cursor timestamps fail rather than bypassing the hourly limit", () => {
  assert.throws(() => choose([rc(2)], { receipt: { ...receipt, announced_at: "bad" } }));
});
test("partial failure never advances the cursor or retries a refusal", async () => {
  const calls = [];
  let saved = false;
  await assert.rejects(announce(
    { version: rc(2) },
    {
      dispatch(repo, payload) {
        calls.push([repo, payload.version]);
        if (repo === "two") throw new Error("refused");
      },
      saveReceipt() {
        saved = true;
      },
    },
    ["one", "two", "three"],
    now,
  ));
  assert.deepEqual(calls, [["one", rc(2)], ["two", rc(2)]]);
  assert.equal(saved, false);
});
test("all recipients receive one version before the receipt advances", async () => {
  const calls = [];
  await announce(
    { version: rc(2) },
    {
      dispatch(repo, payload) {
        calls.push([repo, payload.version]);
      },
      saveReceipt(value) {
        calls.push(value);
      },
    },
    ["one", "two"],
    now,
  );
  assert.deepEqual(calls, [["one", rc(2)], ["two", rc(2)], {
    version: rc(2),
    announced_at: new Date(now).toISOString(),
  }]);
});

test("historical manual dispatch records actual version without moving the cursor backwards", async () => {
  let saved;
  await announce(
    { version: rc(0), cursorVersion: rc(1) },
    {
      dispatch() {},
      saveReceipt(value) {
        saved = value;
      },
    },
    ["one"],
    now,
  );
  assert.deepEqual(saved, {
    version: rc(1),
    announced_version: rc(0),
    announced_at: new Date(now).toISOString(),
  });
});

// Exercise the real CLI and its gh adapter, including stdout shape. The fake
// transport records arguments and payloads, never the child's environment.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

function runMain(
  {
    existing = false,
    fail = "",
    stableRace = false,
    manual = false,
    defer = false,
    tamper = false,
    newerPointer = false,
    quiet = false,
    recentCandidate = false,
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "announcement-fixture-"));
  try {
    const state = join(directory, "state.json"), log = join(directory, "calls.jsonl");
    let fixtureReceipt = existing ? receipt : null;
    if (quiet) {
      fixtureReceipt = {
        ...receipt,
        announced_at: new Date(Date.now() - 31 * 60_000).toISOString(),
      };
    }
    writeFileSync(
      state,
      JSON.stringify({
        receipt: fixtureReceipt,
        current: { version: newerPointer ? "1.2.4-rc.2" : "1.2.3-rc.1" },
      }),
    );
    const executable = join(directory, "gh");
    writeFileSync(
      executable,
      `#!/usr/bin/env node
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.FIXTURE_STATE, 'utf8'));
let payload;
if (args.includes('--input')) payload = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({args, ...(payload ? {payload} : {})})+'\\n');
if (args[0] === 'release' && args[1] === 'view') {
  if (args[2] === 'validated-release') console.log(JSON.stringify({schema_version:1,version:process.env.FIXTURE_STABLE_RACE ? '1.2.4-rc.2' : '1.2.3-rc.2',tarball_url:'https://example.invalid/package.tgz',integrity:'sha512-proof',source_sha:'a'.repeat(40)}));
  else if (args[2] === 'current-release') console.log(JSON.stringify(state.current));
  else if (state.receipt) console.log(JSON.stringify(state.receipt));
  else { console.error('release not found'); process.exit(1); }
} else if (args[0] === 'api' && args[1] !== undefined && args.some(arg => arg.startsWith('repos/veryfront/veryfront/releases?'))) {
  const query = args[args.indexOf('--jq')+1];
  if (query === '.[] | select(.draft == false) | .tag_name') console.log('v1.2.3-rc.1\\nv1.2.3-rc.2\\nv1.2.3\\nv1.2.4-rc.2');
  else if (query.includes('.published_at')) {
    const age = process.env.FIXTURE_RECENT_CANDIDATE ? 60_000 : 11 * 60_000;
    console.log('v1.2.3-rc.2\\t'+new Date(Date.now()-age).toISOString());
  } else console.log(JSON.stringify(['v1.2.3-rc.1','v1.2.3-rc.2']));
} else if (args[0] === 'api' && args[1].endsWith('/dispatches')) {
  if (args[1].includes(process.env.FIXTURE_FAIL || 'never-match')) {console.error('refused'); process.exit(1);}
} else if (args[0] === 'release' && ['create','edit'].includes(args[1])) {
  state[args[2] === 'current-release' ? 'current' : 'receipt']=JSON.parse(fs.readFileSync(args[args.indexOf('--notes-file')+1],'utf8'));
  fs.writeFileSync(process.env.FIXTURE_STATE, JSON.stringify(state));
} else if (args[0] === 'release' && args[1] === 'download') {
  const asset=args[args.indexOf('--pattern')+1], dir=args[args.indexOf('--dir')+1];
  const version=args[2].slice(1), bytes=Buffer.from('fixture tarball');
  const proof={schema_version:1,repository:'https://github.com/veryfront/veryfront-code',git_head:'a'.repeat(40),package:{name:'veryfront',version,integrity:process.env.FIXTURE_TAMPER ? 'wrong' : 'sha512-'+crypto.createHash('sha512').update(bytes).digest('base64')}};
  fs.writeFileSync(path.join(dir,asset),asset.endsWith('.tgz') ? bytes : JSON.stringify(proof));
} else {console.error('unexpected command'); process.exit(1);}
`,
    );
    chmodSync(executable, 0o755);
    let mode = stableRace || defer ? "publish" : "schedule";
    if (manual) mode = "manual";
    if (quiet) mode = "quiet";
    const result = spawnSync("node", [
      fileURLToPath(new URL("../../../scripts/ci/release-announcement.mjs", import.meta.url)),
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}${delimiter}${process.env.PATH}`,
        MODE: mode,
        FIXTURE_RECENT_CANDIDATE: recentCandidate ? "1" : "",
        FIXTURE_TAMPER: tamper ? "1" : "",
        VERSION: stableRace ? "1.2.3" : "1.2.3-rc.2",
        FIXTURE_STABLE_RACE: stableRace ? "1" : "",
        GH_TOKEN: "fixture-record-secret",
        DISPATCH_TOKEN: "fixture-dispatch-secret",
        GH_REPO: "veryfront/veryfront-code",
        GITHUB_SHA: "a".repeat(40),
        FIXTURE_STATE: state,
        FIXTURE_LOG: log,
        FIXTURE_FAIL: fail,
      },
    });
    const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    const output = result.stdout + result.stderr + JSON.stringify(calls);
    assert(!output.includes("fixture-record-secret"));
    assert(!output.includes("fixture-dispatch-secret"));
    return { result, calls, state: JSON.parse(readFileSync(state, "utf8")) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
for (const existing of [false, true]) {
  test(`real CLI dispatches all eight and ${existing ? "edits" : "creates"} the receipt`, () => {
    const { result, calls, state } = runMain({ existing });
    assert.equal(result.status, 0, result.stderr);
    const posts = calls.filter((call) => call.args[1]?.endsWith("/dispatches"));
    assert.equal(posts.length, 8);
    assert.equal(new Set(posts.map((call) => call.args[1])).size, 8);
    for (const post of posts) {
      assert.deepEqual(post.payload, {
        event_type: "veryfront-code-released",
        client_payload: { version: rc(2), npm_core_available: false },
      });
    }
    assert.equal(state.receipt.version, rc(2));
    assert(
      calls.some((call) =>
        call.args[0] === "release" && call.args[2] === "announced-release" &&
        call.args[1] === (existing ? "edit" : "create")
      ),
    );
  });
}
test("real CLI partial failure sends no receipt write", () => {
  const { result, calls, state } = runMain({ fail: "veryfront-job-runner" });
  assert.equal(result.status, 1);
  assert.equal(state.receipt, null);
  assert.equal(calls.filter((call) => call.args[1]?.endsWith("/dispatches")).length, 2);
  assert(
    !calls.some((call) =>
      call.args[0] === "release" && call.args[2] === "announced-release" &&
      ["edit", "create"].includes(call.args[1])
    ),
  );
});

test("real CLI stable publication still announces when current record advanced to a newer RC", () => {
  const { result, calls, state } = runMain({ stableRace: true, newerPointer: true });
  assert.equal(result.status, 0, result.stderr);
  const posts = calls.filter((call) => call.args[1]?.endsWith("/dispatches"));
  assert.equal(posts.length, 8);
  for (const post of posts) assert.equal(post.payload.client_payload.version, "1.2.3");
  assert.equal(state.receipt.version, "1.2.3");
  assert.equal(state.current.version, "1.2.3");
});

test("deferred publication leaves the announced pointer unchanged", () => {
  const { result, calls, state } = runMain({ existing: true, defer: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state.current.version, rc(1));
  assert(
    !calls.some((call) => call.args[0] === "release" && ["create", "edit"].includes(call.args[1])),
  );
  assert(!calls.some((call) => call.args[1]?.endsWith("/dispatches")));
});
test("current record is written and verified before dispatch, receipt after all dispatches", () => {
  const { result, calls } = runMain();
  assert.equal(result.status, 0, result.stderr);
  const pointerWrite = calls.findIndex((call) =>
    call.args[0] === "release" && call.args[1] === "edit" && call.args[2] === "current-release"
  );
  const pointerRead = calls.findIndex((call, index) =>
    index > pointerWrite && call.args[1] === "view" && call.args[2] === "current-release"
  );
  const firstPost = calls.findIndex((call) => call.args[1]?.endsWith("/dispatches"));
  const receiptWrite = calls.findIndex((call) =>
    call.args[1] === "create" && call.args[2] === "announced-release"
  );
  assert(
    pointerWrite >= 0 && pointerRead > pointerWrite && firstPost > pointerRead &&
      receiptWrite > firstPost + 7,
  );
});
test("tampered historical provenance fails before pointer changes or dispatch", () => {
  const { result, calls, state } = runMain({ stableRace: true, tamper: true });
  assert.equal(result.status, 1);
  assert.equal(state.current.version, rc(1));
  assert(
    !calls.some((call) => call.args[0] === "release" && ["create", "edit"].includes(call.args[1])),
  );
  assert(!calls.some((call) => call.args[1]?.endsWith("/dispatches")));
});

test("historical manual announcement aligns an already-newer pointer with every payload", () => {
  const { result, calls, state } = runMain({ manual: true, newerPointer: true, existing: true });
  assert.equal(result.status, 0, result.stderr);
  const posts = calls.filter((call) => call.args[1]?.endsWith("/dispatches"));
  assert.equal(posts.length, 8);
  for (const post of posts) assert.equal(post.payload.client_payload.version, rc(2));
  assert.equal(state.current.version, rc(2));
});

test("real CLI quiet schedule reads publication timestamps and announces eligible candidate", () => {
  const { result, calls, state } = runMain({ quiet: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).reason, "quiet");
  const releaseList = calls.find((call) =>
    call.args.includes("repos/veryfront/veryfront/releases?per_page=100")
  );
  assert(releaseList);
  assert(!releaseList.args.includes("--paginate"));
  assert.equal(calls.filter((call) => call.args[1]?.endsWith("/dispatches")).length, 8);
  assert.equal(state.receipt.version, rc(2));
});
test("real CLI quiet schedule leaves a recently published candidate pending", () => {
  const { result, calls } = runMain({ quiet: true, recentCandidate: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).announced, false);
  assert(!calls.some((call) => call.args[1]?.endsWith("/dispatches")));
});
