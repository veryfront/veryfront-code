import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createWatchdogClient,
  decideRecovery,
  type Deployment,
  type Inspection,
  type Job,
  recoverGate,
  type RecoveryIntent,
  type Run,
  scanGates,
  type WatchdogClient,
} from "./registry-gate-watchdog.ts";

const NOW = Date.parse("2026-10-05T13:50:00Z");
const run: Run = {
  id: 37315132316,
  run_number: 22200,
  run_attempt: 1,
  event: "push",
  head_branch: "main",
  path: ".github/workflows/cicd.yml",
  head_sha: "80d0c23a00858f066a44cb034aac31e5828f8060",
  status: "in_progress",
  created_at: "2026-10-05T13:13:19Z",
};
const gate: Job = {
  id: 111787668926,
  name: "quality gate (registry)",
  status: "queued",
  conclusion: null,
  created_at: "2026-10-05T13:31:23Z",
  started_at: null,
  steps: [],
};
const prerelease: Job = {
  ...gate,
  id: 2,
  name: "prerelease",
  status: "completed",
  conclusion: "success",
  started_at: "2026-10-05T13:14:00Z",
};
const jobs = [prerelease, gate];
const other: Run = { ...run, id: 3, run_number: 22201 };
function decide(
  candidateJobs = jobs,
  others: { run: Run; jobs: Job[] }[] = [],
) {
  return decideRecovery({ run, jobs: candidateJobs }, others, NOW);
}

describe("registry gate watchdog", () => {
  it("recovers the historical queued gate with no holder", () => {
    assertEquals(decide().recover, true);
    assertEquals(decide().message, "stuck, no holder, would recover");
  });
  it("does nothing for healthy, started, or recently queued gates", () => {
    for (
      const changed of [
        {
          status: "completed",
          conclusion: "success",
          started_at: gate.created_at,
        },
        { steps: [{ name: "Set up job", conclusion: "success" }] },
        { created_at: "2026-10-05T13:35:00Z" },
      ]
    ) {
      assertEquals(
        decide([prerelease, { ...gate, ...changed }]).recover,
        false,
      );
    }
  });
  it("recovers a queued zero-step gate even when REST populates started_at", () => {
    assertEquals(
      decide([prerelease, { ...gate, started_at: gate.created_at }]).recover,
      true,
    );
  });
  it("does not recover when any other branch holds or queues the gate", () => {
    for (const status of ["queued", "in_progress", "waiting", "pending"]) {
      assertEquals(
        decide(jobs, [{
          run: { ...other, head_branch: "feature" },
          jobs: [{ ...gate, status }],
        }]).recover,
        false,
      );
    }
  });
  it("does not recover if a newer main gate already dispatched", () => {
    const dispatched = {
      ...gate,
      status: "completed",
      conclusion: "success",
      steps: [{ name: "Trigger server deploy", conclusion: "success" }],
    };
    assertEquals(
      decide(jobs, [{ run: other, jobs: [dispatched] }]).recover,
      false,
    );
  });
  it("never retries a failed check or cancels unrelated unfinished work", () => {
    for (
      const changed of [
        { status: "in_progress", conclusion: null },
        { status: "completed", conclusion: "failure" },
        { status: "completed", conclusion: "cancelled" },
        { status: "completed", conclusion: "timed_out" },
      ]
    ) {
      assertEquals(
        decide([{ ...prerelease, ...changed }, gate]).recover,
        false,
      );
    }
  });
  it("excludes stable releases, other workflows, and completed runs", () => {
    assertEquals(decide([gate]).recover, false);
    for (
      const changed of [
        { event: "workflow_dispatch" },
        { head_branch: "release" },
        { path: ".github/workflows/other.yml" },
        { status: "completed" },
      ]
    ) {
      assertEquals(
        decideRecovery({ run: { ...run, ...changed }, jobs }, [], NOW).recover,
        false,
      );
    }
  });

  function client() {
    const calls: string[] = [];
    let cancelled = false;
    let intent: RecoveryIntent | undefined;
    const api: WatchdogClient = {
      inspect: () => Promise.resolve({ run, jobs }),
      recoveryIntent: () => Promise.resolve(intent),
      remember: (candidate) => {
        calls.push("intent");
        intent = {
          runId: candidate.run.id,
          attempt: candidate.run.run_attempt,
          sha: candidate.run.head_sha,
          gateId: gate.id,
        };
        return Promise.resolve();
      },
      deployments: () => Promise.resolve([]),
      others: () => Promise.resolve([]),
      cancel: () => {
        calls.push("cancel");
        cancelled = true;
        return Promise.resolve();
      },
      completed: () =>
        Promise.resolve(
          cancelled
            ? [
              { ...gate, status: "completed", conclusion: "cancelled" },
              prerelease,
            ]
            : jobs,
        ),
      rerunFailed: () => {
        calls.push("rerun-failed");
        return Promise.resolve();
      },
      comment: () => {
        calls.push("comment");
        return Promise.resolve();
      },
    };
    return { api, calls };
  }
  it("dry-run makes no mutations", async () => {
    const { api, calls } = client();
    await recoverGate(api, run.id, { dryRun: true, now: () => NOW });
    assertEquals(calls, []);
  });
  it("rechecks before cancellation and only reruns cancelled unstarted work", async () => {
    const { api, calls } = client();
    await recoverGate(api, run.id, { dryRun: false, now: () => NOW });
    assertEquals(calls, ["intent", "cancel", "rerun-failed", "comment"]);
  });
  it("does not act if the gate starts during the final recheck", async () => {
    const { api, calls } = client();
    let reads = 0;
    api.inspect = () =>
      Promise.resolve({
        run,
        jobs: ++reads === 1 ? jobs : [prerelease, {
          ...gate,
          status: "in_progress",
          started_at: gate.created_at,
        }],
      });
    await recoverGate(api, run.id, { dryRun: false, now: () => NOW });
    assertEquals(calls, ["intent", "comment"]);
  });
  it("closes intent without cancelling if the gate starts while intent is written", async () => {
    const { api, calls } = client();
    let started = false;
    const remember = api.remember;
    api.remember = async (candidate) => {
      await remember(candidate);
      started = true;
    };
    api.inspect = () =>
      Promise.resolve({
        run,
        jobs: started
          ? [prerelease, {
            ...gate,
            status: "in_progress",
            started_at: gate.created_at,
            steps: [{ name: "Trigger server deploy", conclusion: null }],
          }]
          : jobs,
      });
    const message = await recoverGate(api, run.id, {
      dryRun: false,
      now: () => NOW,
    });
    assertEquals(message.includes("recovery intent closed"), true);
    assertEquals(calls, ["intent", "comment"]);
  });
  it("closes intent without cancelling if a holder appears while intent is written", async () => {
    const { api, calls } = client();
    let written = false;
    const remember = api.remember;
    api.remember = async (candidate) => {
      await remember(candidate);
      written = true;
    };
    api.others = () =>
      Promise.resolve(
        written
          ? [{
            run: { ...other, head_branch: "feature" },
            jobs: [{ ...gate, status: "in_progress" }],
          }]
          : [],
      );
    await recoverGate(api, run.id, { dryRun: false, now: () => NOW });
    assertEquals(calls, ["intent", "comment"]);
  });
  it("closes intent without cancelling if a new attempt replaces the run while intent is written", async () => {
    const { api, calls } = client();
    let written = false;
    const remember = api.remember;
    api.remember = async (candidate) => {
      await remember(candidate);
      written = true;
    };
    api.inspect = () =>
      Promise.resolve({
        run: written ? { ...run, run_attempt: 2 } : run,
        jobs: written ? [prerelease, { ...gate, id: gate.id + 1 }] : jobs,
      });
    await recoverGate(api, run.id, { dryRun: false, now: () => NOW });
    assertEquals(calls, ["intent", "comment"]);
  });
  it("queues the rerun behind a holder appearing after verified cancellation", async () => {
    for (const head_branch of ["main", "feature"]) {
      const { api, calls } = client();
      let reads = 0;
      api.others = () =>
        Promise.resolve(
          ++reads < 3 ? [] : [{
            run: { ...other, head_branch },
            jobs: [{ ...gate, status: "in_progress" }],
          }],
        );
      await recoverGate(api, run.id, { dryRun: false, now: () => NOW });
      assertEquals(calls, ["intent", "cancel", "rerun-failed", "comment"]);
    }
  });
  it("reports a newer successful dispatch after cancellation without rerunning", async () => {
    const { api, calls } = client();
    let reads = 0;
    api.others = () =>
      Promise.resolve(
        ++reads < 3 ? [] : [{
          run: other,
          jobs: [{
            ...gate,
            status: "completed",
            conclusion: "success",
            steps: [{ name: "Trigger server deploy", conclusion: "success" }],
          }],
        }],
      );
    const message = await recoverGate(api, run.id, {
      dryRun: false,
      now: () => NOW,
    });
    assertEquals(message.includes("newer main gate dispatched"), true);
    assertEquals(calls, ["intent", "cancel", "comment"]);
  });
  it("continues inspecting other candidates and reports a scan failure", async () => {
    const { api, calls } = client();
    api.inspect = (id) =>
      id === 1
        ? Promise.reject(new Error("inspection unavailable"))
        : Promise.resolve({ run, jobs });
    const result = await scanGates(api, [1, run.id], {
      dryRun: true,
      now: () => NOW,
    });
    assertEquals(result.failed, true);
    assertEquals(result.lines, [
      "Run 1: ERROR: inspection unavailable",
      `Run ${run.id}: stuck, no holder, would recover`,
    ]);
    assertEquals(calls, []);
  });
  it("resumes a verified cancellation after a failed post-cancel inspection", async () => {
    const { api, calls } = client();
    let reads = 0;
    api.others = () =>
      ++reads === 3
        ? Promise.reject(new Error("API unavailable"))
        : Promise.resolve([]);
    await assertRejects(() =>
      recoverGate(api, run.id, { dryRun: false, now: () => NOW })
    );
    const cancelledJobs = [prerelease, {
      ...gate,
      status: "completed",
      conclusion: "cancelled",
    }];
    api.inspect = () =>
      Promise.resolve({
        run: { ...run, status: "completed" },
        jobs: cancelledJobs,
      });
    await recoverGate(api, run.id, { dryRun: false, now: () => NOW });
    assertEquals(calls, ["intent", "cancel", "rerun-failed", "comment"]);
  });
  it("resumes a failed rerun request but never repeats an ambiguously accepted attempt", async () => {
    for (const accepted of [false, true]) {
      const { api, calls } = client();
      api.rerunFailed = () => {
        calls.push("rerun-request");
        return Promise.reject(new Error("response lost"));
      };
      await assertRejects(() =>
        recoverGate(api, run.id, { dryRun: false, now: () => NOW })
      );
      api.inspect = () =>
        Promise.resolve({
          run: { ...run, status: "completed", run_attempt: accepted ? 2 : 1 },
          jobs: [prerelease, {
            ...gate,
            status: "completed",
            conclusion: accepted ? "failure" : "cancelled",
          }],
        });
      api.rerunFailed = () => {
        calls.push("rerun-failed");
        return Promise.resolve();
      };
      await recoverGate(api, run.id, { dryRun: false, now: () => NOW });
      assertEquals(
        calls,
        accepted
          ? ["intent", "cancel", "rerun-request", "comment"]
          : ["intent", "cancel", "rerun-request", "rerun-failed", "comment"],
      );
    }
  });
  it("clears intent when the original attempt finishes without a safe cancellation", async () => {
    for (const conclusion of ["success", "failure", "cancelled"]) {
      const { api, calls } = client();
      await api.remember({ run, jobs });
      api.inspect = () =>
        Promise.resolve({
          run: { ...run, status: "completed" },
          jobs: [prerelease, {
            ...gate,
            status: "completed",
            conclusion,
            steps: [{ name: "Set up job", conclusion: "success" }],
          }],
        });
      await recoverGate(api, run.id, { dryRun: false, now: () => NOW });
      assertEquals(calls, ["intent", "comment"]);
    }
  });
  it("does not resume a manually cancelled run without persisted intent", async () => {
    const { api, calls } = client();
    api.inspect = () =>
      Promise.resolve({
        run: { ...run, status: "completed" },
        jobs: [prerelease, {
          ...gate,
          status: "completed",
          conclusion: "cancelled",
        }],
      });
    assertEquals(
      await recoverGate(api, run.id, { dryRun: false, now: () => NOW }),
      "healthy, no action",
    );
    assertEquals(calls, []);
  });
  it("refuses a rerun if cancellation raced with a real failure", async () => {
    const { api, calls } = client();
    api.completed = () =>
      Promise.resolve([{ ...prerelease, conclusion: "failure" }, {
        ...gate,
        status: "completed",
        conclusion: "cancelled",
      }]);
    await assertRejects(() =>
      recoverGate(api, run.id, { dryRun: false, now: () => NOW })
    );
    assertEquals(calls, ["intent", "cancel"]);
  });
});

// Reconstructed from the GitHub REST job and deployment listings of main run
// 37344217491 attempt 1: publish-public-release was created at 17:01:07 and
// stayed queued with no steps, and its production deployment had no status.
// Every other job had finished by 17:09:38. Tuples: id, name, conclusion,
// created_at, step count. The target's later cancellation is not included.
const PUBLISH_RUN: Run = {
  id: 37344217491,
  run_number: 22186,
  run_attempt: 1,
  event: "push",
  head_branch: "main",
  path: ".github/workflows/cicd.yml",
  head_sha: "fb59fc05f5cc6646cb0934e36f5bdd79b7d5aed1",
  status: "in_progress",
  created_at: "2026-10-05T16:53:02Z",
};
const PUBLISH_NOW = Date.parse("2026-10-05T17:20:00Z");
const PUBLISH_JOBS: Job[] = ([
  [
    111878622956,
    "tested merge-queue run",
    "success",
    "2026-10-05T16:53:02Z",
    8,
  ],
  [111878623347, "version-check", "success", "2026-10-05T16:53:02Z", 5],
  [111878625009, "tests-proxy-binary", "skipped", "2026-10-05T16:53:03Z", 0],
  [
    111878767515,
    "Reused main Sonar coverage report",
    "success",
    "2026-10-05T16:53:23Z",
    11,
  ],
  [
    111878767818,
    "build-binaries (ubuntu-latest-m, x86_64-unknown-linux-gnu, veryfront-proxy-linux-x64, cli/proxy-m...",
    "success",
    "2026-10-05T16:53:23Z",
    13,
  ],
  [
    111878767867,
    "build-binaries (windows-2022, x86_64-pc-windows-msvc, veryfront-windows-x64.exe, cli/main.ts, full)",
    "success",
    "2026-10-05T16:53:23Z",
    13,
  ],
  [
    111878767874,
    "build-binaries (macos-latest, aarch64-apple-darwin, veryfront-macos-arm64, cli/main.ts, full)",
    "success",
    "2026-10-05T16:53:23Z",
    13,
  ],
  [
    111878767910,
    "build-binaries (ubuntu-latest-m, aarch64-unknown-linux-gnu, veryfront-proxy-linux-arm64, cli/prox...",
    "success",
    "2026-10-05T16:53:23Z",
    13,
  ],
  [
    111878767921,
    "build-binaries (ubuntu-latest-m, aarch64-unknown-linux-gnu, veryfront-linux-arm64, cli/main.ts, f...",
    "success",
    "2026-10-05T16:53:23Z",
    13,
  ],
  [
    111878767998,
    "build-binaries (ubuntu-latest-m, x86_64-unknown-linux-gnu, veryfront-linux-x64, cli/main.ts, full)",
    "success",
    "2026-10-05T16:53:23Z",
    13,
  ],
  [
    111878768083,
    "build-binaries (macos-latest, x86_64-apple-darwin, veryfront-macos-x64, cli/main.ts, full)",
    "success",
    "2026-10-05T16:53:23Z",
    13,
  ],
  [
    111878768991,
    "tests (Windows localhost routing)",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878769014,
    "native executor coverage",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [111878769084, "ci", "skipped", "2026-10-05T16:53:23Z", 0],
  [
    111878769145,
    "npm smoke Node version contract",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878769168,
    "tests (integration shard ${{ matrix.shard }}/3)",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878769438,
    "quality gate (release)",
    "success",
    "2026-10-05T16:53:23Z",
    3,
  ],
  [111878769479, "tests (split mode)", "skipped", "2026-10-05T16:53:23Z", 0],
  [111878769539, "tests (integration)", "success", "2026-10-05T16:53:23Z", 3],
  [
    111878769552,
    "tests (sentry runtime packages)",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878769565,
    "tests (rsc browser e2e)",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [111878769756, "tests (binary e2e)", "skipped", "2026-10-05T16:53:23Z", 0],
  [
    111878769812,
    "coverage shard ${{ matrix.shard }}/8",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878769861,
    "cancel-after-tested-run",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878769877,
    "integration client coverage",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878770111,
    "npm compatibility artifact",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878770303,
    "cancel-after-tests-integration",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [111878770339, "coverage gate", "skipped", "2026-10-05T16:53:23Z", 0],
  [111878770460, "cancel-after-ci", "skipped", "2026-10-05T16:53:23Z", 0],
  [
    111878770548,
    "cancel-after-coverage-integration-client",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878770756,
    "cancel-after-coverage-shards",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878770941,
    "cancel-after-coverage-node-executor",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878770988,
    "cancel-after-npm-compatibility-artifact",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878771039,
    "cancel-after-tests-e2e-rsc-browser",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878771124,
    "cancel-after-npm-smoke-node-versions",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [111878771165, "codecov upload", "skipped", "2026-10-05T16:53:23Z", 0],
  [111878771181, "Sonar coverage report", "skipped", "2026-10-05T16:53:23Z", 0],
  [
    111878771279,
    "tests (node sandbox, minimum Node)",
    "skipped",
    "2026-10-05T16:53:23Z",
    0,
  ],
  [
    111878771381,
    "quality gate (artifact)",
    "success",
    "2026-10-05T16:53:24Z",
    3,
  ],
  [
    111878771586,
    "tests (npm install smoke: Node ${{ matrix.node-version }})",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [
    111878771770,
    "cancel-after-tests-binary-e2e",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [111878771944, "tests (bun)", "skipped", "2026-10-05T16:53:24Z", 0],
  [111878771961, "SonarQube Cloud scan", "skipped", "2026-10-05T16:53:24Z", 0],
  [
    111878771976,
    "tests (runtime critical flow: ${{ matrix.runtime }})",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [
    111878772250,
    "tests (node shard ${{ matrix.shard }}/2)",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [111878772412, "cancel-after-coverage", "skipped", "2026-10-05T16:53:24Z", 0],
  [
    111878772478,
    "cancel-after-sonar-coverage",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [
    111878772767,
    "cancel-after-tests-npm-install-smoke",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [
    111878772842,
    "cancel-after-tests-bun",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [
    111878773035,
    "cancel-after-tests-node-sandbox",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [
    111878773234,
    "cancel-after-tests-runtime-critical-flow",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [
    111878773802,
    "cancel-after-tests-node",
    "skipped",
    "2026-10-05T16:53:24Z",
    0,
  ],
  [111878773964, "cancel-after-sonar", "skipped", "2026-10-05T16:53:24Z", 0],
  [111878809952, "cancel-after-tests", "skipped", "2026-10-05T16:53:29Z", 0],
  [111878821304, "prerelease", "success", "2026-10-05T16:53:31Z", 12],
  [
    111878997935,
    "Reused main SonarQube Cloud scan",
    "success",
    "2026-10-05T16:53:56Z",
    10,
  ],
  [111880178283, "release", "skipped", "2026-10-05T16:56:39Z", 0],
  [
    111880597599,
    "registry validation (RC)",
    "success",
    "2026-10-05T16:57:39Z",
    7,
  ],
  [111880597780, "GitHub prerelease", "success", "2026-10-05T16:57:39Z", 10],
  [111882075517, "publish-public-release", null, "2026-10-05T17:01:07Z", 0],
  [
    111885647766,
    "SonarQube Cloud quality gate",
    "success",
    "2026-10-05T17:09:31Z",
    3,
  ],
  [
    111885698769,
    "cancel-after-sonar-quality-gate",
    "skipped",
    "2026-10-05T17:09:38Z",
    0,
  ],
  [111885698806, "quality gate (merge)", "skipped", "2026-10-05T17:09:38Z", 0],
] as [number, string, string | null, string, number][]).map((
  [id, name, conclusion, created_at, steps],
) => ({
  id,
  name,
  status: conclusion ? "completed" : "queued",
  conclusion,
  created_at,
  started_at: steps ? created_at : null,
  steps: Array.from(
    { length: steps },
    (_, index) => ({ name: `step ${index + 1}`, conclusion: "success" }),
  ),
}));
const PUBLISH = PUBLISH_JOBS.find((job) =>
  job.name === "publish-public-release"
)!;
// Production deployments for the commit as of PUBLISH_NOW. Only the target's
// deployment (created with the job) has no status.
const PUBLISH_DEPLOYMENTS: Deployment[] = [
  { id: 6865041124, created_at: "2026-10-05T17:01:07Z", statuses: [] },
  {
    id: 6864968913,
    created_at: "2026-10-05T16:57:39Z",
    statuses: [{ state: "success" }, { state: "in_progress" }],
  },
  {
    id: 6864883005,
    created_at: "2026-10-05T16:53:31Z",
    statuses: [{ state: "success" }, { state: "in_progress" }],
  },
  {
    id: 6864873170,
    created_at: "2026-10-05T16:53:02Z",
    statuses: [{ state: "success" }],
  },
];
// Actions statuses link their job; a stalled job's deployment gets `waiting`.
const publishJobUrl =
  `https://github.com/veryfront/veryfront-code/actions/runs/${PUBLISH_RUN.id}/job/${PUBLISH.id}`;
function publishStatuses(...states: string[]) {
  return states.map((state) => ({
    state,
    log_url: publishJobUrl,
    target_url: publishJobUrl,
  }));
}
// The same listing with the target's deployment at `waiting`.
const PUBLISH_WAITING: Deployment[] = PUBLISH_DEPLOYMENTS.map((
  deployment,
  index,
) =>
  index === 0
    ? { ...deployment, statuses: publishStatuses("waiting") }
    : deployment
);
function decidePublish(
  candidateJobs = PUBLISH_JOBS,
  deployments: Deployment[] = PUBLISH_WAITING,
  others: { run: Run; jobs: Job[] }[] = [],
  candidateRun = PUBLISH_RUN,
) {
  return decideRecovery(
    { run: candidateRun, jobs: candidateJobs },
    others,
    PUBLISH_NOW,
    deployments,
  );
}
function withPublish(changed: Partial<Job>) {
  return PUBLISH_JOBS.map((job) =>
    job.id === PUBLISH.id ? { ...job, ...changed } : job
  );
}
const registryGate: Job = {
  ...gate,
  id: 111890000001,
  status: "pending",
  created_at: "2026-10-05T17:01:08Z",
};

describe("registry gate watchdog: unstarted publish-public-release", () => {
  it("recovers a queued publish-public-release whose own deployment is waiting", () => {
    const decision = decidePublish();
    assertEquals(decision.message, "stuck, no holder, would recover");
    assertEquals(decision.recover, true);
  });
  it("takes no action on the historical deployment with no status", () => {
    // With no status the deployment is not linked to any job; another
    // workflow using the production environment may have created it.
    const decision = decidePublish(PUBLISH_JOBS, PUBLISH_DEPLOYMENTS);
    assertEquals(
      decision.message,
      "production deployment started or is missing, no action",
    );
    assertEquals(decision.recover, false);
  });
  it("allows downstream jobs that have not started yet", () => {
    assertEquals(
      decidePublish([...PUBLISH_JOBS, registryGate, {
        ...registryGate,
        id: 111890000002,
        name: "Dispatch framework pin (veryfront-api)",
      }]).recover,
      true,
    );
  });
  it("does nothing when a downstream job already ran steps", () => {
    assertEquals(
      decidePublish([...PUBLISH_JOBS, {
        ...registryGate,
        status: "in_progress",
        steps: [{ name: "Set up job", conclusion: "success" }],
      }]).recover,
      false,
    );
  });
  it("does nothing for an unknown unfinished job", () => {
    assertEquals(
      decidePublish([...PUBLISH_JOBS, {
        ...registryGate,
        name: "some other job",
      }]).recover,
      false,
    );
  });
  it("never recovers a job waiting for approval", () => {
    assertEquals(
      decidePublish(withPublish({ status: "waiting" })).recover,
      false,
    );
  });
  it("does nothing for a recently queued or started publish job", () => {
    for (
      const changed of [
        { created_at: "2026-10-05T17:10:00Z" },
        { steps: [{ name: "Set up job", conclusion: "success" }] },
        { status: "in_progress" },
      ]
    ) {
      assertEquals(decidePublish(withPublish(changed)).recover, false);
    }
  });
  it("does nothing when the target's production deployment moved past waiting", () => {
    for (
      const statuses of [
        publishStatuses("queued"),
        publishStatuses("in_progress"),
        publishStatuses("error"),
        publishStatuses("success"),
        publishStatuses("inactive"),
        publishStatuses("queued", "waiting"),
      ]
    ) {
      const deployments = PUBLISH_WAITING.map((deployment, index) =>
        index === 0 ? { ...deployment, statuses } : deployment
      );
      assertEquals(decidePublish(PUBLISH_JOBS, deployments).recover, false);
    }
  });
  it("does nothing when a newer main run already published its RC", () => {
    const newer = {
      run: {
        ...PUBLISH_RUN,
        id: 3,
        run_number: PUBLISH_RUN.run_number + 1,
        head_sha: "1".repeat(40),
      },
      jobs: [{ ...PUBLISH, status: "completed", conclusion: "success" }],
    };
    const decision = decidePublish(PUBLISH_JOBS, PUBLISH_WAITING, [newer]);
    assertEquals(decision.message, "newer main release published, no action");
    // A finished older publish job, or a newer one that failed or was
    // cancelled, does not suppress recovery.
    for (
      const changed of [
        { run: { ...newer.run, run_number: PUBLISH_RUN.run_number - 1 } },
        { jobs: [{ ...PUBLISH, status: "completed", conclusion: "failure" }] },
        {
          jobs: [{ ...PUBLISH, status: "completed", conclusion: "cancelled" }],
        },
        { run: { ...newer.run, head_branch: "feature" } },
      ]
    ) {
      assertEquals(
        decidePublish(PUBLISH_JOBS, PUBLISH_WAITING, [{
          ...newer,
          ...changed,
        }]).recover,
        true,
      );
    }
  });
  it("waits while any other run's publish job is queued or running", () => {
    for (const offset of [1, -1]) {
      for (const status of ["queued", "waiting", "pending", "in_progress"]) {
        const decision = decidePublish(PUBLISH_JOBS, PUBLISH_WAITING, [{
          run: {
            ...PUBLISH_RUN,
            id: 3,
            run_number: PUBLISH_RUN.run_number + offset,
            head_sha: "1".repeat(40),
          },
          jobs: [{ ...PUBLISH, id: 5, status, conclusion: null }],
        }]);
        assertEquals(
          decision.message,
          "another release in progress, no action",
        );
        assertEquals(decision.recover, false);
      }
    }
  });
  it("fails closed when any deployment has a missing or malformed created_at", () => {
    for (
      const created_at of ["", "not a date", undefined as unknown as string]
    ) {
      // The malformed entry has no status, so only its timestamp could have
      // excluded it; an old healthy one must not be trusted either.
      for (const index of [0, 1]) {
        const deployments = PUBLISH_WAITING.map((deployment, i) =>
          i === index ? { ...deployment, created_at } : deployment
        );
        assertEquals(decidePublish(PUBLISH_JOBS, deployments).recover, false);
      }
    }
  });
  it("fails closed when deployments are missing or unchecked", () => {
    assertEquals(
      decidePublish(PUBLISH_JOBS, PUBLISH_WAITING.slice(1)).recover,
      false,
    );
    assertEquals(decidePublish(PUBLISH_JOBS, []).recover, false);
    assertEquals(
      decideRecovery({ run: PUBLISH_RUN, jobs: PUBLISH_JOBS }, [], PUBLISH_NOW)
        .recover,
      false,
    );
  });
  it("excludes a stable release", () => {
    assertEquals(
      decidePublish(PUBLISH_JOBS.filter((job) => job.name !== "prerelease"))
        .recover,
      false,
    );
  });
  it("keeps holder and newer-dispatch safety checks", () => {
    assertEquals(
      decidePublish(PUBLISH_JOBS, PUBLISH_WAITING, [{
        run: { ...other, head_branch: "feature" },
        jobs: [{ ...gate, status: "in_progress" }],
      }]).recover,
      false,
    );
    assertEquals(
      decidePublish(PUBLISH_JOBS, PUBLISH_WAITING, [{
        run: { ...PUBLISH_RUN, id: 3, run_number: PUBLISH_RUN.run_number + 1 },
        jobs: [{
          ...gate,
          status: "completed",
          conclusion: "success",
          steps: [{ name: "Trigger server deploy", conclusion: "success" }],
        }],
      }]).recover,
      false,
    );
  });

  function publishClient() {
    const calls: string[] = [];
    let cancelled = false;
    let intent: RecoveryIntent | undefined;
    const cancelledJobs = [
      ...PUBLISH_JOBS.map((job) =>
        job.id === PUBLISH.id
          ? { ...job, status: "completed", conclusion: "cancelled" }
          : job
      ),
      // GitHub may list jobs that never started as cancelled.
      { ...registryGate, status: "completed", conclusion: "cancelled" },
    ];
    const api: WatchdogClient = {
      inspect: () =>
        Promise.resolve(
          cancelled
            ? {
              run: { ...PUBLISH_RUN, status: "completed" },
              jobs: cancelledJobs,
            }
            : { run: PUBLISH_RUN, jobs: PUBLISH_JOBS },
        ),
      recoveryIntent: () => Promise.resolve(intent),
      remember: (candidate) => {
        calls.push("intent");
        intent = {
          runId: candidate.run.id,
          attempt: candidate.run.run_attempt,
          sha: candidate.run.head_sha,
          gateId: PUBLISH.id,
        };
        return Promise.resolve();
      },
      deployments: () => {
        calls.push("deployments");
        return Promise.resolve(PUBLISH_WAITING);
      },
      others: () => Promise.resolve([]),
      cancel: () => {
        calls.push("cancel");
        cancelled = true;
        return Promise.resolve();
      },
      completed: () => Promise.resolve(cancelledJobs),
      rerunFailed: () => {
        calls.push("rerun-failed");
        return Promise.resolve();
      },
      comment: (_run, message) => {
        calls.push(`comment: ${message.split(" in run")[0]}`);
        return Promise.resolve();
      },
    };
    return { api, calls, cancelledJobs };
  }
  it("cancels, verifies unstarted downstream work, reruns and names the job", async () => {
    const { api, calls } = publishClient();
    await recoverGate(api, PUBLISH_RUN.id, {
      dryRun: false,
      now: () => PUBLISH_NOW,
    });
    assertEquals(calls, [
      "deployments",
      "intent",
      "deployments",
      "cancel",
      "rerun-failed",
      "comment: Recovered publish-public-release",
    ]);
  });
  it("does not cancel if the deployment gains a status while intent is written", async () => {
    const { api, calls } = publishClient();
    let reads = 0;
    api.deployments = () => {
      calls.push("deployments");
      return Promise.resolve(
        ++reads === 1 ? PUBLISH_WAITING : PUBLISH_WAITING.map((
          deployment,
          index,
        ) =>
          index === 0
            ? { ...deployment, statuses: publishStatuses("in_progress") }
            : deployment
        ),
      );
    };
    await recoverGate(api, PUBLISH_RUN.id, {
      dryRun: false,
      now: () => PUBLISH_NOW,
    });
    assertEquals(calls, [
      "deployments",
      "intent",
      "deployments",
      "comment: Run 37344217491: production deployment started or is missing, no action; recovery intent closed without cancelling",
    ]);
  });
  it("takes no action when the deployment check errors", async () => {
    const { api, calls } = publishClient();
    api.deployments = () => Promise.reject(new Error("GitHub API GET: 403"));
    await assertRejects(() =>
      recoverGate(api, PUBLISH_RUN.id, {
        dryRun: false,
        now: () => PUBLISH_NOW,
      })
    );
    assertEquals(calls, []);
  });
  it("refuses a rerun if a downstream job ran steps before cancellation", async () => {
    const { api, calls, cancelledJobs } = publishClient();
    api.completed = () =>
      Promise.resolve(
        cancelledJobs.map((job) =>
          job.id === registryGate.id
            ? { ...job, steps: [{ name: "Set up job", conclusion: "success" }] }
            : job
        ),
      );
    await assertRejects(() =>
      recoverGate(api, PUBLISH_RUN.id, {
        dryRun: false,
        now: () => PUBLISH_NOW,
      })
    );
    assertEquals(calls, ["deployments", "intent", "deployments", "cancel"]);
  });
  it("resumes a verified publish cancellation after a failed rerun request", async () => {
    const { api, calls } = publishClient();
    api.rerunFailed = () => Promise.reject(new Error("response lost"));
    await assertRejects(() =>
      recoverGate(api, PUBLISH_RUN.id, {
        dryRun: false,
        now: () => PUBLISH_NOW,
      })
    );
    api.rerunFailed = () => {
      calls.push("rerun-failed");
      return Promise.resolve();
    };
    // The cancelled job's deployment now carries an error status; the
    // persisted intent already covers the pre-cancel deployment check.
    api.deployments = () => Promise.reject(new Error("must not be read"));
    await recoverGate(api, PUBLISH_RUN.id, {
      dryRun: false,
      now: () => PUBLISH_NOW,
    });
    assertEquals(calls, [
      "deployments",
      "intent",
      "deployments",
      "cancel",
      "rerun-failed",
      "comment: Recovered publish-public-release",
    ]);
  });
  it("does not rerun after cancellation if a newer main run published", async () => {
    const { api, calls } = publishClient();
    let reads = 0;
    api.others = () =>
      Promise.resolve(
        ++reads < 3 ? [] : [{
          run: {
            ...PUBLISH_RUN,
            id: 3,
            run_number: PUBLISH_RUN.run_number + 1,
          },
          jobs: [{ ...PUBLISH, status: "completed", conclusion: "success" }],
        }],
      );
    const message = await recoverGate(api, PUBLISH_RUN.id, {
      dryRun: false,
      now: () => PUBLISH_NOW,
    });
    assertEquals(
      message,
      "Run 37344217491: cancelled; newer main release published, no action",
    );
    assertEquals(calls, [
      "deployments",
      "intent",
      "deployments",
      "cancel",
      "comment: Run 37344217491: cancelled; newer main release published, no action",
    ]);
  });
  it("keeps the intent pending while another publish runs after cancellation", async () => {
    for (const offset of [1, -1]) {
      const { api, calls } = publishClient();
      let reads = 0;
      let active = true;
      api.others = () =>
        Promise.resolve(
          ++reads < 3 || !active ? [] : [{
            run: {
              ...PUBLISH_RUN,
              id: 3,
              run_number: PUBLISH_RUN.run_number + offset,
              head_sha: "1".repeat(40),
            },
            jobs: [{ ...PUBLISH, status: "in_progress", conclusion: null }],
          }],
        );
      const message = await recoverGate(api, PUBLISH_RUN.id, {
        dryRun: false,
        now: () => PUBLISH_NOW,
      });
      assertEquals(
        message,
        "Run 37344217491: cancelled; another release in progress, recovery stays pending",
      );
      // No comment replaced the pending intent and nothing was rerun.
      assertEquals(calls, ["deployments", "intent", "deployments", "cancel"]);
      // Once that job finished without publishing, the next scan resumes.
      active = false;
      api.deployments = () => Promise.reject(new Error("must not be read"));
      await recoverGate(api, PUBLISH_RUN.id, {
        dryRun: false,
        now: () => PUBLISH_NOW,
      });
      assertEquals(calls.slice(4), [
        "rerun-failed",
        "comment: Recovered publish-public-release",
      ]);
    }
  });
});

// Run 37518236440, attempt 1, as listed by the GitHub API at 19:53:30Z, after
// "registry validation (RC)" finished at 19:52:10Z and before the stalled
// publish-public-release was cancelled by hand at 19:54:31Z. The job stayed
// queued with no steps; its production deployment received only `waiting`
// (19:28:57Z), while every healthy deployment of the run went waiting, queued
// and in_progress within seconds. Entries: id|name|conclusion|created_at|steps.
const WAITING_RUN: Run = {
  id: 37518236440,
  run_number: 22341,
  run_attempt: 1,
  event: "push",
  head_branch: "main",
  path: ".github/workflows/cicd.yml",
  head_sha: "ce8d9eb0e4aa6658d6c30392661bd1b7de68a820",
  status: "in_progress",
  created_at: "2026-10-06T19:20:32Z",
};
const WAITING_NOW = Date.parse("2026-10-06T19:53:30Z");
const WAITING_JOBS: Job[] = [
  "112456582388|version-check|success|2026-10-06T19:20:33Z|5",
  "112456582739|tested merge-queue run|success|2026-10-06T19:20:33Z|8",
  "112456584562|tests-proxy-binary|skipped|2026-10-06T19:20:33Z|0",
  "112456733571|Reused main Sonar coverage report|success|2026-10-06T19:20:53Z|11",
  "112456733856|build-binaries (windows-2022, x86_64-pc-windows-msvc, veryfront-windows-x64.exe, cli/main.ts, full)|success|2026-10-06T19:20:54Z|13",
  "112456733936|build-binaries (ubuntu-latest-m, x86_64-unknown-linux-gnu, veryfront-linux-x64, cli/main.ts, full)|success|2026-10-06T19:20:54Z|13",
  "112456733948|build-binaries (macos-latest, aarch64-apple-darwin, veryfront-macos-arm64, cli/main.ts, full)|success|2026-10-06T19:20:54Z|13",
  "112456733958|build-binaries (ubuntu-latest-m, aarch64-unknown-linux-gnu, veryfront-proxy-linux-arm64, cli/prox...|success|2026-10-06T19:20:54Z|13",
  "112456733970|build-binaries (ubuntu-latest-m, aarch64-unknown-linux-gnu, veryfront-linux-arm64, cli/main.ts, f...|success|2026-10-06T19:20:54Z|13",
  "112456733981|build-binaries (macos-latest, x86_64-apple-darwin, veryfront-macos-x64, cli/main.ts, full)|success|2026-10-06T19:20:54Z|13",
  "112456734053|build-binaries (ubuntu-latest-m, x86_64-unknown-linux-gnu, veryfront-proxy-linux-x64, cli/proxy-m...|success|2026-10-06T19:20:54Z|13",
  "112456734287|tests (Windows localhost routing)|skipped|2026-10-06T19:20:54Z|0",
  "112456734325|integration client coverage|skipped|2026-10-06T19:20:54Z|0",
  "112456734425|coverage shard ${{ matrix.shard }}/8|skipped|2026-10-06T19:20:54Z|0",
  "112456734554|tests (integration shard ${{ matrix.shard }}/3)|skipped|2026-10-06T19:20:54Z|0",
  "112456735001|native executor coverage|skipped|2026-10-06T19:20:54Z|0",
  "112456735060|tests (split mode)|skipped|2026-10-06T19:20:54Z|0",
  "112456735170|npm smoke Node version contract|skipped|2026-10-06T19:20:54Z|0",
  "112456735204|tests (binary e2e)|skipped|2026-10-06T19:20:54Z|0",
  "112456735205|quality gate (release)|success|2026-10-06T19:20:54Z|3",
  "112456735282|tests (sentry runtime packages)|skipped|2026-10-06T19:20:54Z|0",
  "112456735468|tests (integration)|success|2026-10-06T19:20:54Z|3",
  "112456735513|npm compatibility artifact|skipped|2026-10-06T19:20:54Z|0",
  "112456735599|cancel-after-tested-run|skipped|2026-10-06T19:20:54Z|0",
  "112456735607|ci|skipped|2026-10-06T19:20:54Z|0",
  "112456735670|tests (rsc browser e2e)|skipped|2026-10-06T19:20:54Z|0",
  "112456736364|tests (bun)|skipped|2026-10-06T19:20:54Z|0",
  "112456736382|cancel-after-npm-compatibility-artifact|skipped|2026-10-06T19:20:54Z|0",
  "112456736601|tests (runtime critical flow: ${{ matrix.runtime }})|skipped|2026-10-06T19:20:54Z|0",
  "112456736716|tests (node shard ${{ matrix.shard }}/2)|skipped|2026-10-06T19:20:54Z|0",
  "112456736821|tests (node sandbox, minimum Node)|skipped|2026-10-06T19:20:54Z|0",
  "112456737051|cancel-after-coverage-node-executor|skipped|2026-10-06T19:20:54Z|0",
  "112456737136|cancel-after-coverage-integration-client|skipped|2026-10-06T19:20:54Z|0",
  "112456737200|cancel-after-tests-e2e-rsc-browser|skipped|2026-10-06T19:20:54Z|0",
  "112456737264|cancel-after-tests-integration|skipped|2026-10-06T19:20:54Z|0",
  "112456737389|quality gate (artifact)|success|2026-10-06T19:20:54Z|3",
  "112456737479|cancel-after-npm-smoke-node-versions|skipped|2026-10-06T19:20:54Z|0",
  "112456737485|cancel-after-tests-binary-e2e|skipped|2026-10-06T19:20:54Z|0",
  "112456737509|cancel-after-ci|skipped|2026-10-06T19:20:54Z|0",
  "112456737603|Sonar coverage report|skipped|2026-10-06T19:20:54Z|0",
  "112456737737|codecov upload|skipped|2026-10-06T19:20:54Z|0",
  "112456737803|coverage gate|skipped|2026-10-06T19:20:54Z|0",
  "112456738085|cancel-after-coverage-shards|skipped|2026-10-06T19:20:54Z|0",
  "112456738252|cancel-after-tests-bun|skipped|2026-10-06T19:20:54Z|0",
  "112456738610|cancel-after-tests-node-sandbox|skipped|2026-10-06T19:20:54Z|0",
  "112456739032|tests (npm install smoke: Node ${{ matrix.node-version }})|skipped|2026-10-06T19:20:54Z|0",
  "112456739071|cancel-after-tests-node|skipped|2026-10-06T19:20:54Z|0",
  "112456739361|cancel-after-tests-runtime-critical-flow|skipped|2026-10-06T19:20:54Z|0",
  "112456739446|SonarQube Cloud scan|skipped|2026-10-06T19:20:54Z|0",
  "112456739509|cancel-after-tests-npm-install-smoke|skipped|2026-10-06T19:20:54Z|0",
  "112456739679|cancel-after-sonar-coverage|skipped|2026-10-06T19:20:54Z|0",
  "112456739910|cancel-after-coverage|skipped|2026-10-06T19:20:54Z|0",
  "112456742281|cancel-after-sonar|skipped|2026-10-06T19:20:55Z|0",
  "112456772277|cancel-after-tests|skipped|2026-10-06T19:20:59Z|0",
  "112456782142|prerelease|success|2026-10-06T19:21:00Z|12",
  "112456921184|Reused main SonarQube Cloud scan|success|2026-10-06T19:21:20Z|10",
  "112458435094|registry validation (RC)|success|2026-10-06T19:24:52Z|7",
  "112458726928|GitHub prerelease|success|2026-10-06T19:25:33Z|10",
  "112458729580|release|skipped|2026-10-06T19:25:33Z|0",
  "112460167289|publish-public-release||2026-10-06T19:28:56Z|0",
  "112463952010|SonarQube Cloud quality gate|success|2026-10-06T19:37:34Z|3",
  "112463993993|cancel-after-sonar-quality-gate|skipped|2026-10-06T19:37:40Z|0",
  "112463994242|quality gate (merge)|skipped|2026-10-06T19:37:40Z|0",
].map((entry) => {
  const [id, name, conclusion, created_at, steps] = entry.split("|");
  return {
    id: Number(id),
    name: name!,
    status: conclusion ? "completed" : "queued",
    conclusion: conclusion || null,
    created_at: created_at!,
    started_at: Number(steps) ? created_at! : null,
    steps: Array.from(
      { length: Number(steps) },
      (_, index) => ({ name: `step ${index + 1}`, conclusion: "success" }),
    ),
  };
});
const HEALTHY_STATUSES = ["success", "in_progress", "queued", "waiting"].map((
  state,
) => ({ state }));
const WAITING_JOB_URL =
  "https://github.com/veryfront/veryfront-code/actions/runs/37518236440/job/112460167289";
const WAITING_DEPLOYMENTS: Deployment[] = [
  {
    id: 6893322675,
    created_at: "2026-10-06T19:28:56Z",
    statuses: [{
      state: "waiting",
      log_url: WAITING_JOB_URL,
      target_url: WAITING_JOB_URL,
    }],
  },
  {
    id: 6893254512,
    created_at: "2026-10-06T19:25:33Z",
    statuses: HEALTHY_STATUSES,
  },
  {
    id: 6893160412,
    created_at: "2026-10-06T19:21:00Z",
    statuses: HEALTHY_STATUSES,
  },
  {
    id: 6893150689,
    created_at: "2026-10-06T19:20:32Z",
    statuses: HEALTHY_STATUSES,
  },
];

describe("registry gate watchdog: publish-public-release with a waiting deployment", () => {
  it("recovers the historical publish job whose deployment stayed waiting", () => {
    const decision = decideRecovery(
      { run: WAITING_RUN, jobs: WAITING_JOBS },
      [],
      WAITING_NOW,
      WAITING_DEPLOYMENTS,
    );
    assertEquals(decision.message, "stuck, no holder, would recover");
    assertEquals(decision.recover, true);
  });
  it("waits while registry validation is still running", () => {
    const jobs = WAITING_JOBS.map((job) =>
      job.name === "registry validation (RC)"
        ? { ...job, status: "in_progress", conclusion: null }
        : job
    );
    assertEquals(
      decideRecovery(
        { run: WAITING_RUN, jobs },
        [],
        WAITING_NOW,
        WAITING_DEPLOYMENTS,
      ).recover,
      false,
    );
  });
  it("never recovers the job itself waiting for approval", () => {
    const jobs = WAITING_JOBS.map((job) =>
      job.name === "publish-public-release"
        ? { ...job, status: "waiting" }
        : job
    );
    assertEquals(
      decideRecovery(
        { run: WAITING_RUN, jobs },
        [],
        WAITING_NOW,
        WAITING_DEPLOYMENTS,
      ).recover,
      false,
    );
  });
});

describe("registry gate watchdog: deployment evidence belongs to the candidate run", () => {
  const WAITING_PUBLISH = WAITING_JOBS.find((job) =>
    job.name === "publish-public-release"
  )!;
  const jobUrl = (runId: number, jobId: number) =>
    `https://github.com/veryfront/veryfront-code/actions/runs/${runId}/job/${jobId}`;
  const linked = (state: string, runId: number, jobId: number) => ({
    state,
    log_url: jobUrl(runId, jobId),
    target_url: jobUrl(runId, jobId),
  });
  // A later run for the same commit (a manual or repeated execution).
  const LATER_RUN = 37518999999;
  const LATER_JOB = 112470000001;
  const laterDeployment = (states: string[]): Deployment => ({
    id: 6893400000,
    created_at: "2026-10-06T19:45:00Z",
    statuses: states.map((state) => linked(state, LATER_RUN, LATER_JOB)),
  });
  const sameCommitRun = {
    run: {
      ...WAITING_RUN,
      id: LATER_RUN,
      run_number: WAITING_RUN.run_number + 1,
      event: "workflow_dispatch",
      created_at: "2026-10-06T19:44:50Z",
    },
    jobs: [],
  };
  function decideWaiting(deployments: Deployment[], others: Inspection[] = []) {
    return decideRecovery(
      { run: WAITING_RUN, jobs: WAITING_JOBS },
      others,
      WAITING_NOW,
      deployments,
    );
  }
  const ownWaiting: Deployment = {
    ...WAITING_DEPLOYMENTS[0]!,
    statuses: [linked("waiting", WAITING_RUN.id, WAITING_PUBLISH.id)],
  };

  it("recovers on the target job's own waiting deployment", () => {
    assertEquals(
      decideWaiting([ownWaiting, ...WAITING_DEPLOYMENTS.slice(1)]).recover,
      true,
    );
  });
  it("ignores a later healthy deployment that another run created", () => {
    assertEquals(
      decideWaiting([
        ownWaiting,
        ...WAITING_DEPLOYMENTS.slice(1),
        laterDeployment(["success", "in_progress", "queued", "waiting"]),
      ], [sameCommitRun]).recover,
      true,
    );
  });
  it("never takes another run's waiting deployment as the target's", () => {
    assertEquals(
      decideWaiting([
        ...WAITING_DEPLOYMENTS.slice(1),
        laterDeployment(["waiting"]),
      ]).recover,
      false,
    );
  });
  it("fails closed on any unlinked deployment created since the target", () => {
    // Another workflow using the production environment (for example docs
    // sync) can create a deployment for the same commit that no known run
    // explains, so an unlinked deployment is never evidence.
    const unlinked = (statuses: Deployment["statuses"]): Deployment => ({
      id: 6893400001,
      created_at: "2026-10-06T19:40:00Z",
      statuses,
    });
    assertEquals(decideWaiting(WAITING_DEPLOYMENTS).recover, true);
    for (const statuses of [[], [{ state: "waiting" }]]) {
      assertEquals(
        decideWaiting([...WAITING_DEPLOYMENTS, unlinked(statuses)]).recover,
        false,
      );
      assertEquals(
        decideWaiting([
          { ...WAITING_DEPLOYMENTS[0]!, statuses },
          ...WAITING_DEPLOYMENTS.slice(1),
        ]).recover,
        false,
      );
    }
    // An unlinked deployment from before the target was created is ignored.
    assertEquals(
      decideWaiting([
        ...WAITING_DEPLOYMENTS,
        { ...unlinked([]), created_at: "2026-10-06T19:20:00Z" },
      ]).recover,
      true,
    );
  });
  it("does nothing when the target's own deployment moved past waiting", () => {
    assertEquals(
      decideWaiting([{
        ...ownWaiting,
        statuses: [
          linked("queued", WAITING_RUN.id, WAITING_PUBLISH.id),
          linked("waiting", WAITING_RUN.id, WAITING_PUBLISH.id),
        ],
      }]).recover,
      false,
    );
  });
  it("fails closed on a deployment linked to the target and another job", () => {
    assertEquals(
      decideWaiting([{
        ...ownWaiting,
        statuses: [
          linked("waiting", WAITING_RUN.id, WAITING_PUBLISH.id),
          linked("waiting", LATER_RUN, LATER_JOB),
        ],
      }]).recover,
      false,
    );
  });
});

describe("watchdog GitHub transport", () => {
  it("reads current-attempt jobs and paginates without using old failed jobs", async () => {
    const paths: string[] = [];
    const { client } = createWatchdogClient(
      "veryfront/veryfront-code",
      "test-token",
      (url) => {
        paths.push(url.pathname + url.search);
        const body = url.pathname.endsWith(`/runs/${run.id}`) ? run : {
          jobs: url.searchParams.get("page") === "1"
            ? Array.from({ length: 100 }, (_, id) => ({ ...prerelease, id }))
            : [gate],
        };
        return Promise.resolve(Response.json(body));
      },
    );
    assertEquals((await client.inspect(run.id)).jobs.length, 101);
    assertEquals(paths.length, 3);
    assertEquals(paths[1]!.includes("/attempts/1/jobs"), true);
    assertEquals(paths[2]!.includes("page=2"), true);
  });
  it("uses cancel and rerun-failed endpoints, never the rerun-all endpoint", async () => {
    const calls: string[] = [];
    const { client } = createWatchdogClient(
      "veryfront/veryfront-code",
      "test-token",
      (url, init) => {
        calls.push(`${init.method} ${url.pathname}`);
        return Promise.resolve(
          new Response(null, {
            status: url.pathname.endsWith("/cancel") ? 202 : 201,
          }),
        );
      },
    );
    await client.cancel(run.id);
    await client.rerunFailed(run.id);
    assertEquals(calls, [
      `POST /repos/veryfront/veryfront-code/actions/runs/${run.id}/cancel`,
      `POST /repos/veryfront/veryfront-code/actions/runs/${run.id}/rerun-failed-jobs`,
    ]);
  });
  it("posts one comment on the merged PR and accepts its JSON 201 response", async () => {
    const calls: string[] = [];
    const { client } = createWatchdogClient(
      "veryfront/veryfront-code",
      "test-token",
      (url, init) => {
        calls.push(`${init.method} ${url.pathname}`);
        return Promise.resolve(
          url.pathname.endsWith("/pulls")
            ? Response.json([{
              number: 5001,
              merged_at: "2026-10-08T10:00:00Z",
            }, { number: 5002, merged_at: null }])
            : init.method === "GET"
            ? Response.json([])
            : Response.json({ id: 1 }, { status: 201 }),
        );
      },
    );
    await client.comment(run, "Recovered registry gate");
    assertEquals(calls, [
      `GET /repos/veryfront/veryfront-code/commits/${run.head_sha}/pulls`,
      "GET /repos/veryfront/veryfront-code/issues/5001/comments",
      "POST /repos/veryfront/veryfront-code/issues/5001/comments",
    ]);
  });
  it("persists one bot-owned intent, discovers cancelled work, and updates its comment", async () => {
    const comments: { id: number; body: string; user: { login: string } }[] =
      [];
    const writes: string[] = [];
    const { client, candidates } = createWatchdogClient(
      "veryfront/veryfront-code",
      "test-token",
      (url, init) => {
        if (url.pathname === "/search/issues") {
          return Promise.resolve(
            Response.json({ items: [{ number: 5001 }] }),
          );
        }
        if (url.pathname.endsWith("/pulls")) {
          return Promise.resolve(
            Response.json([{
              number: 5001,
              merged_at: "2026-10-08T10:00:00Z",
            }]),
          );
        }
        if (url.pathname.endsWith("/runs")) {
          return Promise.resolve(
            Response.json({ workflow_runs: [] }),
          );
        }
        if (init.method === "GET") {
          return Promise.resolve(
            Response.json(comments),
          );
        }
        writes.push(`${init.method} ${url.pathname}`);
        const { body } = JSON.parse(String(init.body)) as { body: string };
        if (init.method === "PATCH") comments[0]!.body = body;
        else {comments.push({
            id: 7,
            body,
            user: { login: "github-actions[bot]" },
          });}
        return Promise.resolve(
          Response.json({ id: 7 }, {
            status: init.method === "PATCH" ? 200 : 201,
          }),
        );
      },
    );
    await client.remember({ run, jobs });
    assertEquals(await client.recoveryIntent(run), {
      runId: run.id,
      attempt: 1,
      sha: run.head_sha,
      gateId: gate.id,
    });
    assertEquals(await candidates(), [run.id]);
    await client.comment(run, "Recovered registry gate");
    assertEquals(await client.recoveryIntent(run), undefined);
    assertEquals(await candidates(), []);
    assertEquals(writes, [
      "POST /repos/veryfront/veryfront-code/issues/5001/comments",
      "PATCH /repos/veryfront/veryfront-code/issues/comments/7",
    ]);
    assertEquals(comments.length, 1);
  });
  it("ignores forged recovery intent comments", async () => {
    const intent = {
      runId: run.id,
      attempt: 1,
      sha: run.head_sha,
      gateId: gate.id,
    };
    const { client, candidates } = createWatchdogClient(
      "veryfront/veryfront-code",
      "test-token",
      (url) =>
        Promise.resolve(Response.json(
          url.pathname === "/search/issues"
            ? { items: [{ number: 5001 }] }
            : url.pathname.endsWith("/pulls")
            ? [{ number: 5001, merged_at: "2026-10-08T10:00:00Z" }]
            : url.pathname.endsWith("/runs")
            ? { workflow_runs: [] }
            : [{
              id: 7,
              user: { login: "untrusted" },
              body:
                `<!-- registry-gate-watchdog:${run.id} -->\nRegistry gate watchdog pending recovery\n<!-- intent:${
                  JSON.stringify(intent)
                } -->`,
            }],
        )),
    );
    assertEquals(await client.recoveryIntent(run), undefined);
    assertEquals(await candidates(), []);
  });
  it("fails closed when pending recovery search is incomplete", async () => {
    const { candidates } = createWatchdogClient(
      "veryfront/veryfront-code",
      "test-token",
      (url) =>
        Promise.resolve(Response.json(
          url.pathname === "/search/issues"
            ? { items: [], incomplete_results: true }
            : { workflow_runs: [] },
        )),
    );
    await assertRejects(() => candidates());
  });
  it("fails closed on unavailable API data", async () => {
    const { client } = createWatchdogClient(
      "veryfront/veryfront-code",
      "test-token",
      () => Promise.resolve(new Response(null, { status: 403 })),
    );
    await assertRejects(() => client.inspect(run.id));
    await assertRejects(() => client.deployments(run));
  });
  it("reads production deployments for the commit with their statuses", async () => {
    const paths: string[] = [];
    const { client } = createWatchdogClient(
      "veryfront/veryfront-code",
      "test-token",
      (url) => {
        paths.push(url.pathname + url.search);
        return Promise.resolve(Response.json(
          url.pathname.endsWith("/statuses")
            ? url.pathname.includes("/2/")
              ? [{
                state: "waiting",
                log_url: "https://github.com/o/r/actions/runs/9/job/8",
                target_url: "https://github.com/o/r/actions/runs/9/job/8",
                environment_url: "",
                creator: { login: "github-actions[bot]" },
              }]
              : [{ state: "success", target_url: null }]
            : [
              { id: 1, created_at: "2026-10-05T17:01:07Z" },
              { id: 2, created_at: "2026-10-05T16:57:39Z" },
            ],
        ));
      },
    );
    assertEquals(await client.deployments(run), [
      {
        id: 1,
        created_at: "2026-10-05T17:01:07Z",
        statuses: [{ state: "success" }],
      },
      {
        id: 2,
        created_at: "2026-10-05T16:57:39Z",
        statuses: [{
          state: "waiting",
          log_url: "https://github.com/o/r/actions/runs/9/job/8",
          target_url: "https://github.com/o/r/actions/runs/9/job/8",
        }],
      },
    ]);
    assertEquals(paths, [
      `/repos/veryfront/veryfront-code/deployments?sha=${run.head_sha}&environment=production&per_page=100&page=1`,
      "/repos/veryfront/veryfront-code/deployments/1/statuses?per_page=100&page=1",
      "/repos/veryfront/veryfront-code/deployments/2/statuses?per_page=100&page=1",
    ]);
  });
});
