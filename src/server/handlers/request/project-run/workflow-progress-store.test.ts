import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import { WorkflowProgressOwnershipLostError } from "#veryfront/workflow/backends/control-plane/index.ts";
import { createWorkflowProgressStore } from "./workflow-progress-store.ts";

const RUN_ID = "27714e62-7b05-466e-809e-0d8f1cdf1e62";
const changes = {
  baseVersion: 3,
  format: 1,
  put: [{ kind: "node" as const, key: "a", value: "1" }],
  delete: [{ kind: "node", key: "b" }],
};

function store(answers: (() => Response | Promise<Response>)[]) {
  const requests: { url: string; init: RequestInit; body?: Record<string, unknown> }[] = [];
  let clock = 0;
  const progress = createWorkflowProgressStore({
    apiUrl: "https://api.example.test",
    runId: RUN_ID,
    authToken: "synthetic-auth",
    eventToken: "synthetic-event",
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    fetch: ((url: string, init: RequestInit) => {
      requests.push({
        url,
        init,
        ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
      });
      const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
      return Promise.resolve().then(answer);
    }) as typeof fetch,
  });
  return { progress, requests, elapsed: () => clock };
}
const json = (body: unknown, status = 200) => () => Response.json(body, { status });
const offline = () => {
  throw new TypeError("synthetic network failure");
};

describe("workflow progress store", () => {
  it("saves with both credentials of the run", async () => {
    const { progress, requests } = store([json({ version: 4 })]);
    assertEquals(await progress.commit(changes), { version: 4 });
    const [{ url, init, body }] = requests as [typeof requests[number]];
    assertEquals(url, `https://api.example.test/runs/${RUN_ID}/workflow-progress/commits`);
    const headers = new Headers(init.headers);
    assertEquals(headers.get("authorization"), "Bearer synthetic-auth");
    assertEquals(headers.get("x-veryfront-run-event-token"), "synthetic-event");
    assertEquals(body?.base_version, 3);
    assertEquals(body?.put, changes.put);
    assertEquals(body?.delete, changes.delete);
  });

  it("repeats the same save when the answer is lost, and uses a new ID for the next one", async () => {
    const { progress, requests } = store([
      offline,
      json({}, 503),
      () => new Response("{", { status: 200 }),
      json({ version: 4 }),
    ]);
    await progress.commit(changes);
    const ids = requests.map((request) => request.body?.commit_id);
    assertEquals(ids.length, 4);
    assertEquals(new Set(ids).size, 1);
    await progress.commit(changes);
    assert(requests.at(-1)?.body?.commit_id !== ids[0]);
  });

  it("gives up after a minute without an answer", async () => {
    const { progress, elapsed } = store([offline]);
    await assertRejects(() => progress.commit(changes), VeryfrontError, "did not answer");
    assert(elapsed() > 45_000 && elapsed() <= 60_000);
  });

  for (
    const [name, answer] of [
      ["a refused attempt", json({}, 403)],
      ["another version", json({ code: "workflow_progress_version_conflict" }, 409)],
    ] as const
  ) {
    it(`reports ${name} as a lost run, without repeating`, async () => {
      const { progress, requests } = store([answer]);
      await assertRejects(() => progress.commit(changes), WorkflowProgressOwnershipLostError);
      assertEquals(requests.length, 1);
    });
  }

  it("names the size limit, and keeps other refusals apart from a lost run", async () => {
    await assertRejects(
      () =>
        store([json({ detail: 'Entry node "report" is 5 bytes; the limit is 4 bytes.' }, 413)])
          .progress.commit(changes),
      VeryfrontError,
      'Entry node "report" is 5 bytes',
    );
    await assertRejects(
      () => store([json({ code: "workflow_progress_store_off" }, 409)]).progress.commit(changes),
      VeryfrontError,
      "workflow_progress_store_off",
    );
  });

  it("reads all pages of one version, and starts again when it changes", async () => {
    const page = (version: number, key: string, next: string | null) =>
      json({ format: 1, version, entries: [{ kind: "node", key, value: "1" }], next_cursor: next });
    const { progress, requests } = store([
      page(1, "old", "c1"),
      page(2, "mixed", null),
      page(2, "a", "c2"),
      page(2, "b", null),
    ]);
    const saved = await progress.load();
    assertEquals(saved.version, 2);
    assertEquals(saved.entries.map((entry) => entry.key), ["a", "b"]);
    assert(requests[3]?.url.endsWith("/workflow-progress?cursor=c2"));
  });
});
