import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createQueueClient,
  PUBLICATION,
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
}

const CONCLUSIONS: Partial<Record<State, string>> = {
  published: "success",
  superseded: "success",
  failed: "failure",
  cancelled: "cancelled",
  stable: "skipped",
};

function publication(entry: Entry, state: State, start: number): QueueJob {
  const conclusion = CONCLUSIONS[state] ?? null;
  return {
    id: entry.number * 10 + start,
    name: PUBLICATION,
    status: conclusion
      ? "completed"
      : state === "running"
      ? "in_progress"
      : "pending",
    conclusion,
    started_at: conclusion === "skipped" ? null : `start-${start}`,
    steps: state === "waiting" ? [] : [
      {
        name: SUPERSEDED_STEP,
        conclusion: state === "superseded" ? "success" : "skipped",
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
      conclusion: entry.state === "checks failed"
        ? "failure"
        : entry.state === "stable"
        ? "skipped"
        : "success",
      started_at: "admitted",
    },
    ...(entry.state === "checks failed"
      ? []
      : [publication(entry, entry.state, entry.earlier?.length ?? 0)]),
  ];
  const client: QueueClient = {
    runs: () =>
      Promise.resolve(entries.map((entry): QueueRun => ({
        id: entry.number,
        run_number: entry.number,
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
    ["waits for the failed run to finish", [
      { number: 1, state: "failed", finished: false },
    ], []],
  ];
  for (const [name, entries, expected] of cases) {
    it(name, async () => {
      const { client, reruns } = fixture(entries);
      await recoverNewest(client, { dryRun: false });
      assertEquals(reruns, expected);
    });
  }

  it("does not count a job copied into a later attempt as a second failure", async () => {
    const { client, reruns } = fixture([{ number: 1, state: "failed" }]);
    const jobs = client.allJobs;
    client.allJobs = async (id) => [...await jobs(id), ...await jobs(id)];
    await recoverNewest(client, { dryRun: false });
    assertEquals(reruns, [10]);
  });

  it("changes nothing in a dry run", async () => {
    const { client, reruns } = fixture([{ number: 1, state: "failed" }]);
    assertEquals(
      await recoverNewest(client, { dryRun: true }),
      "run 1 (sha-1): would publish again, no newer RC reached npm",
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
    assertEquals(await answer({ status: "ahead" }).contains("b", "a"), true);
    assertEquals(
      await answer({ status: "diverged" }).contains("b", "a"),
      false,
    );
  });
});
