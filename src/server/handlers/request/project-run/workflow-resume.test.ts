import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { WorkflowClientView } from "./workflow-client.ts";
import type { WorkflowRunView } from "./workflow-wait.ts";
import {
  awaitRunPauseDecision,
  resumeWaitingWorkflowRun,
  wasLeftRunning,
} from "./workflow-resume.ts";

function fakeClient(
  run: WorkflowRunView | null,
  overrides: Partial<WorkflowClientView> = {},
): WorkflowClientView {
  return {
    register() {},
    start: () => Promise.reject(new Error("not started in this test")),
    getRun: () => Promise.resolve(run),
    cancel: () => Promise.resolve(),
    destroy: () => Promise.resolve(),
    ...overrides,
  };
}

const deps = { now: () => 0, sleep: () => Promise.resolve() };

describe("workflow resume", () => {
  it("returns the control plane's pause decision", async () => {
    const stop = await awaitRunPauseDecision(
      () => Promise.resolve(false),
      new AbortController().signal,
      deps,
      "run-1",
    );
    assertEquals(stop, false);
  });

  it("holds the boundary when the decision stays unknown until the run stops", async () => {
    const run = new AbortController();
    let rounds = 0;
    const stop = await awaitRunPauseDecision(
      () => {
        rounds++;
        return Promise.resolve(undefined);
      },
      run.signal,
      {
        sleep: () => {
          run.abort();
          return Promise.resolve();
        },
      },
      "run-1",
    );
    assertEquals(stop, true);
    assertEquals(rounds, 1);
  });

  it("refuses to resume without durable persistence", async () => {
    const result = await resumeWaitingWorkflowRun(
      fakeClient({ status: "waiting" }, { statePersistence: "ephemeral" }),
      "run-1",
      { type: "manual" },
      new AbortController().signal,
      deps,
      { pollingStopped: new AbortController().signal, cancelRun: () => Promise.resolve() },
    );
    assertEquals(result, {
      failure: "Cannot resume a workflow run without durable workflow persistence",
    });
  });

  it("applies an approval decision and polls to the next boundary", async () => {
    const decided: unknown[] = [];
    let run: WorkflowRunView = {
      status: "waiting",
      currentNodes: ["review"],
      pendingApprovals: [{ id: "a1", nodeId: "review" }],
    };
    const client = fakeClient(null, {
      statePersistence: "durable",
      getRun: () => Promise.resolve(run),
      approve: (...args) => {
        decided.push(args);
        run = { status: "completed", output: "ok" };
        return Promise.resolve();
      },
    });
    const result = await resumeWaitingWorkflowRun(
      client,
      "run-1",
      { type: "approval", node_id: "review", approved: true, approver: "u1" },
      new AbortController().signal,
      deps,
      { pollingStopped: new AbortController().signal, cancelRun: () => Promise.resolve() },
    );
    assertEquals(result, { run: { status: "completed", output: "ok" } });
    assertEquals(decided, [["run-1", "a1", "u1", undefined, undefined]]);
  });

  it("treats a run left mid-step as interrupted unless a manual pause left it between steps", async () => {
    const between: WorkflowRunView = {
      status: "running",
      currentNodes: [],
      nodeStates: { first: { status: "completed" } },
    };
    assertEquals(await wasLeftRunning(fakeClient(between), "run-1", { type: "manual" }), false);
    assertEquals(
      await wasLeftRunning(fakeClient({ ...between, currentNodes: ["second"] }), "run-1", {
        type: "manual",
      }),
      true,
    );
    assertEquals(
      await wasLeftRunning(fakeClient({ status: "completed" }), "run-1", { type: "manual" }),
      false,
    );
  });
});
