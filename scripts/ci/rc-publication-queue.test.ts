import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createQueueClient,
  PUBLICATION,
  PUBLISH_STEP,
  type QueueClient,
  type QueueJob,
  type QueueRun,
  recoverNewest,
  SUPERSEDED_STEP,
  supersededBy,
} from "./rc-publication-queue.ts";

type State =
  | "waiting"
  | "running"
  | "published"
  | "superseded"
  | "deferred"
  | "failed"
  | "cancelled"
  | "checks failed"
  | "stable";
interface Entry {
  number: number;
  state: State;
  event?: string;
  finished?: boolean;
  /** Earlier results of the publication job, oldest first. */
  earlier?: State[];
  /** False for a commit that does not contain the others. */
  onMain?: boolean;
  /** When the publication job finished; two hours ago by default. */
  completedAt?: string;
  /** When another job of the run was cancelled. */
  gateCancelledAt?: string;
  attempt?: number;
}

const NOW = Date.parse("2026-12-27T12:00:00Z");

const CONCLUSIONS: Partial<Record<State, string>> = {
  published: "success",
  superseded: "success",
  deferred: "success",
  failed: "failure",
  cancelled: "cancelled",
  stable: "skipped",
};

const JOB_STATUS: Partial<Record<State, string>> = {
  running: "in_progress",
  waiting: "pending",
};
const PUBLISH_RESULT: Partial<Record<State, string>> = {
  published: "success",
  failed: "failure",
};
const ADMISSION_RESULT: Partial<Record<State, string>> = {
  "checks failed": "failure",
  stable: "skipped",
};

function publication(entry: Entry, state: State, start: number): QueueJob {
  const conclusion = CONCLUSIONS[state] ?? null;
  return {
    id: entry.number * 10 + start,
    name: PUBLICATION,
    status: JOB_STATUS[state] ?? "completed",
    conclusion,
    started_at: conclusion === "skipped" ? null : `start-${start}`,
    completed_at: conclusion
      ? entry.completedAt ?? "2026-12-27T10:00:00Z"
      : null,
    steps: state === "waiting" ? [] : [
      {
        name: SUPERSEDED_STEP,
        conclusion: state === "superseded" ? "success" : "skipped",
      },
      {
        name: PUBLISH_STEP,
        conclusion: PUBLISH_RESULT[state] ?? "skipped",
      },
    ],
  };
}

function fixture(entries: Entry[]) {
  const reruns: number[] = [];
  const find = (id: number) => entries.find((entry) => entry.number === id)!;
  const latest = (entry: Entry): QueueJob[] => [
    {
      id: entry.number * 10 + 9,
      name: "prerelease",
      status: "completed",
      conclusion: ADMISSION_RESULT[entry.state] ?? "success",
      started_at: "admitted",
      completed_at: "admitted",
    },
    ...(entry.gateCancelledAt
      ? [{
        id: entry.number * 10 + 8,
        name: "quality gate (registry)",
        status: "completed",
        conclusion: "cancelled",
        started_at: null,
        completed_at: entry.gateCancelledAt,
      }]
      : []),
    ...(entry.state === "checks failed"
      ? []
      : [publication(entry, entry.state, entry.earlier?.length ?? 0)]),
  ];
  const client: QueueClient = {
    runs: () =>
      Promise.resolve(entries.map((entry): QueueRun => ({
        id: entry.number,
        run_number: entry.number,
        run_attempt: entry.attempt ?? 1,
        event: entry.event ?? "push",
        head_branch: "main",
        head_sha: `sha-${entry.number}`,
        status: entry.finished ?? !["waiting", "running"].includes(entry.state)
          ? "completed"
          : "in_progress",
      }))),
    jobs: (id) => Promise.resolve(latest(find(id))),
    allJobs: (id) =>
      Promise.resolve([
        ...(find(id).earlier ?? []).map((state, index) =>
          publication(find(id), state, index)
        ),
        ...latest(find(id)),
      ]),
    contains: (newer) =>
      Promise.resolve(find(Number(newer.slice(4))).onMain !== false),
    rerunJob: (job) => {
      reruns.push(job);
      return Promise.resolve();
    },
  };
  return { client, reruns };
}

const gaveWayTo = async (own: number, entries: Entry[]) =>
  (await supersededBy(fixture(entries).client, own))?.head_sha;

describe("giving way in the npm RC queue", () => {
  it("gives way to the newest waiting RC, which itself publishes", async () => {
    const queue: Entry[] = [
      { number: 1, state: "running" },
      { number: 2, state: "waiting" },
      { number: 3, state: "waiting" },
    ];
    assertEquals(await gaveWayTo(1, queue), "sha-3");
    assertEquals(
      await gaveWayTo(3, [queue[1]!, { number: 3, state: "running" }]),
      undefined,
    );
  });

  it("publishes when no newer run has passed its checks and waits", async () => {
    for (
      const state of [
        "checks failed",
        "stable",
        "cancelled",
        "failed",
        "published",
      ] as const
    ) {
      // An unfinished run can still contain a finished publication job.
      for (const finished of [true, false]) {
        assertEquals(
          await gaveWayTo(1, [{ number: 1, state: "running" }, {
            number: 2,
            state,
            finished,
          }]),
          undefined,
          `${state}, finished ${finished}`,
        );
      }
    }
  });

  it("never gives way to a commit that does not contain it", async () => {
    assertEquals(
      await gaveWayTo(1, [
        { number: 1, state: "running" },
        { number: 2, state: "waiting" },
        { number: 3, state: "waiting", onMain: false },
      ]),
      "sha-2",
    );
  });

  it("leaves maintenance releases out on both sides", async () => {
    const maintenance = "workflow_dispatch";
    assertEquals(
      await gaveWayTo(1, [
        { number: 1, state: "running", event: maintenance },
        { number: 2, state: "waiting" },
      ]),
      undefined,
    );
    assertEquals(
      await gaveWayTo(1, [
        { number: 1, state: "running" },
        { number: 2, state: "waiting", event: maintenance },
      ]),
      undefined,
    );
  });
});

describe("publishing the newest RC again", () => {
  const cases: [string, Entry[], number[]][] = [
    ["does nothing when the newest RC published", [
      { number: 1, state: "failed" },
      { number: 2, state: "published" },
    ], []],
    ["does nothing while a newer run can still publish", [
      { number: 1, state: "superseded" },
      { number: 2, state: "failed" },
      { number: 3, state: "waiting" },
    ], []],
    ["reruns a failed newest RC once", [
      { number: 1, state: "superseded" },
      { number: 2, state: "failed" },
    ], [20]],
    ["ignores newer commits whose checks failed and stable releases", [
      { number: 1, state: "failed" },
      { number: 2, state: "checks failed" },
      { number: 3, state: "stable" },
    ], [10]],
    ["publishes the newest run that gave way after a second failure", [
      { number: 1, state: "superseded" },
      { number: 2, state: "superseded" },
      { number: 3, state: "failed", earlier: ["failed"] },
    ], [20]],
    ["publishes the newest run that gave way to a cancelled one", [
      { number: 1, state: "superseded" },
      { number: 2, state: "superseded" },
      { number: 3, state: "cancelled" },
    ], [20]],
    ["still publishes a run that gave way twice", [
      { number: 1, state: "superseded", earlier: ["superseded"] },
      { number: 2, state: "cancelled" },
    ], [11]],
    ["does not rerun older failures while npm refuses every RC", [
      { number: 1, state: "failed" },
      { number: 2, state: "failed", earlier: ["failed"] },
    ], []],
    ["publishes a newest RC that was deferred", [
      { number: 1, state: "superseded" },
      { number: 2, state: "deferred" },
    ], [20]],
    ["leaves an hour between attempts of a deferred RC", [
      { number: 1, state: "superseded" },
      { number: 2, state: "deferred", completedAt: "2026-12-27T11:30:00Z" },
    ], []],
    ["keeps retrying a fallback that was deferred behind the failed RC", [
      {
        number: 1,
        state: "deferred",
        earlier: ["superseded", "deferred", "deferred"],
      },
      { number: 2, state: "failed", earlier: ["failed"] },
    ], [13]],
    ["retries a first failure after deferrals", [
      { number: 1, state: "failed", earlier: ["deferred", "deferred"] },
    ], [12]],
    ["does not count skipped or cancelled attempts as failures", [
      { number: 1, state: "failed", earlier: ["stable", "cancelled"] },
    ], [12]],
    ["leaves an hour to the recovery of a cancelled registry gate", [
      { number: 1, state: "superseded" },
      { number: 2, state: "failed", gateCancelledAt: "2026-12-27T11:30:00Z" },
    ], []],
    ["retries a run whose other job was cancelled for good", [
      { number: 1, state: "superseded" },
      { number: 2, state: "failed", gateCancelledAt: "2026-12-27T10:30:00Z" },
    ], [20]],
    ["counts a published RC whose registry gate was cancelled as published", [
      { number: 1, state: "superseded" },
      {
        number: 2,
        state: "published",
        gateCancelledAt: "2026-12-27T10:30:00Z",
      },
    ], []],
    ["stops before GitHub's limit of reruns", [
      { number: 1, state: "deferred", attempt: 45 },
    ], []],
    ["waits for the failed run to finish", [
      { number: 1, state: "failed", finished: false },
    ], []],
  ];
  for (const [name, entries, expected] of cases) {
    it(name, async () => {
      const { client, reruns } = fixture(entries);
      await recoverNewest(client, { dryRun: false, now: NOW });
      assertEquals(reruns, expected);
    });
  }

  it("does not count a job copied into a later attempt as a second failure", async () => {
    const { client, reruns } = fixture([{ number: 1, state: "failed" }]);
    const jobs = client.allJobs;
    client.allJobs = async (id) => [...await jobs(id), ...await jobs(id)];
    await recoverNewest(client, { dryRun: false, now: NOW });
    assertEquals(reruns, [10]);
  });

  it("changes nothing in a dry run", async () => {
    const { client, reruns } = fixture([{ number: 1, state: "failed" }]);
    assertEquals(
      await recoverNewest(client, { dryRun: true, now: NOW }),
      "run 1 (sha-1): would publish again (failed), no newer RC reached npm",
    );
    assertEquals(reruns, []);
  });
});

describe("queue API client", () => {
  it("fails on API errors and incomplete job lists instead of guessing", async () => {
    const answer = (body: unknown, status = 200) =>
      createQueueClient(
        "veryfront/veryfront-code",
        "token",
        () => Promise.resolve(new Response(JSON.stringify(body), { status })),
      );
    await assertRejects(() => answer({}, 502).runs(), Error, "502");
    await assertRejects(
      () => answer({ total_count: 2, jobs: [] }).jobs(1),
      Error,
      "incomplete job list",
    );
    // Every attempt of a run that was retried for two days.
    const paged = createQueueClient(
      "veryfront/veryfront-code",
      "token",
      (url) => {
        const page = Number(new URL(url).searchParams.get("page"));
        const count = Math.min(100, 45 * 81 - (page - 1) * 100);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              total_count: 45 * 81,
              jobs: Array(count).fill({}),
            }),
          ),
        );
      },
    );
    assertEquals((await paged.allJobs(1)).length, 45 * 81);
    assertEquals(await answer({ status: "ahead" }).contains("b", "a"), true);
    assertEquals(
      await answer({ status: "diverged" }).contains("b", "a"),
      false,
    );
  });
});
