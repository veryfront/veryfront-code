import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { WorkflowClientView } from "./workflow-client.ts";
import type { WorkflowRunView } from "./workflow-wait.ts";
import {
  isTerminalWorkflowStatus,
  readPendingWaits,
  sleepUntilAborted,
  waitForWorkflowResult,
} from "./workflow-polling.ts";

function fakeClient(
  runs: Array<WorkflowRunView | null>,
  overrides: Partial<WorkflowClientView> = {},
): WorkflowClientView & { cancelled: string[] } {
  const cancelled: string[] = [];
  return {
    cancelled,
    register() {},
    start: () => Promise.reject(new Error("not started in this test")),
    getRun: () => Promise.resolve(runs.length > 1 ? runs.shift()! : runs[0]!),
    cancel: (runId) => {
      cancelled.push(runId);
      return Promise.resolve();
    },
    destroy: () => Promise.resolve(),
    ...overrides,
  };
}

const deps = { now: () => 0, sleep: () => Promise.resolve() };

describe("workflow polling", () => {
  it("polls until the run reaches a terminal status", async () => {
    const client = fakeClient([{ status: "running" }, { status: "completed", output: 7 }]);
    const run = await waitForWorkflowResult(client, "run-1", new AbortController().signal, deps);
    assertEquals(run, { status: "completed", output: 7 });
  });

  it("reports a durable pause once the same waits are read twice", async () => {
    const waiting: WorkflowRunView = {
      status: "waiting",
      pendingApprovals: [{ id: "a1", nodeId: "review" }],
    };
    let reads = 0;
    const client = fakeClient([waiting], {
      statePersistence: "durable",
      getRun: () => {
        reads++;
        return Promise.resolve(waiting);
      },
    });
    const run = await waitForWorkflowResult(client, "run-1", new AbortController().signal, deps);
    assertEquals(run, waiting);
    assertEquals(reads, 2);
  });

  it("cancels a run that is still going when the request aborts", async () => {
    const client = fakeClient([{ status: "running", output: "partial" }]);
    const aborted = new AbortController();
    aborted.abort();
    const run = await waitForWorkflowResult(client, "run-1", aborted.signal, deps);
    assertEquals(run.status, "cancelled");
    assertEquals(client.cancelled, ["run-1"]);
  });

  it("fails a missing run", async () => {
    const client = fakeClient([null]);
    await assertRejects(
      () => waitForWorkflowResult(client, "run-1", new AbortController().signal, deps),
      Error,
      "Workflow run not found: run-1",
    );
  });

  it("reads only pending waits and well-formed child-run waits", async () => {
    const client = fakeClient([], {
      getPendingEventWaits: () =>
        Promise.resolve([
          { eventName: "go", status: "pending" },
          { eventName: "done", status: "received" },
        ] as never),
    });
    const waits = await readPendingWaits(client, "run-1", {
      status: "waiting",
      currentNodes: ["children", "broken"],
      nodeStates: {
        children: { input: { type: "child_run", runIds: ["c1"] }, _waitInstanceId: "w1" },
        broken: { input: { type: "child_run", runIds: [""] }, _waitInstanceId: "w2" },
      },
      pendingApprovals: [
        { id: "a1", nodeId: "n1" },
        { id: "a2", nodeId: "n2", status: "approved" },
      ],
    });
    assertEquals(waits.approvals, [{ id: "a1", nodeId: "n1" }]);
    assertEquals(waits.eventWaits.length, 1);
    assertEquals(waits.childRunWaits, [{
      nodeId: "children",
      runIds: ["c1"],
      waitInstanceId: "w1",
    }]);
  });

  it("ends a sleep early once a signal aborts", async () => {
    const stop = new AbortController();
    let woke = false;
    const slept = sleepUntilAborted(() => new Promise<void>(() => {}), 60_000, [stop.signal])
      .then(() => (woke = true));
    await Promise.resolve();
    assertEquals(woke, false);
    stop.abort();
    await slept;
    assertEquals(woke, true);
  });

  it("names the terminal statuses", () => {
    assertEquals(
      ["completed", "failed", "cancelled", "waiting", "running"].map(isTerminalWorkflowStatus),
      [true, true, true, false, false],
    );
  });
});
