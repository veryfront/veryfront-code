import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import { list, type ToolApprovalRequest, user } from "#veryfront/tool/approval.ts";
import { MemoryBackend } from "./backends/memory.ts";
import { createWorkflowApprovalGate, TOOL_APPROVAL_WORKFLOW_ID } from "./tool-approval-gate.ts";

const ALICE = "6f1c1d0e-6d3e-4a43-9b7e-6f5d0d1c2b3a";
const BOB = "0b7a8a2e-3c1f-4f5e-8d2a-1e9c7b6a5d4c";

function call(policy: ToolApprovalRequest["policy"]): ToolApprovalRequest {
  return { toolName: "transfer_funds", toolCallId: "call-1", input: { amount: 10 }, policy };
}

async function firstPending(gate: ReturnType<typeof createWorkflowApprovalGate>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [pending] = await gate.pending();
    if (pending) return pending;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("no approval was opened");
}

describe("createWorkflowApprovalGate", () => {
  it("lets a named approver approve a call on the store", async () => {
    const backend = new MemoryBackend();
    const approvals = createWorkflowApprovalGate({ backend, pollIntervalMs: 1 });
    const gate = approvals.forRun({ requester: ALICE });

    const decision = gate(call({ approvers: [user(ALICE), user(BOB)], summary: "Pay {amount}" }));
    const pending = await firstPending(approvals);
    assertEquals(pending.message, "Pay 10");
    assertEquals(pending.approvers, [BOB]);
    assertEquals(pending.requestedBy, ALICE);
    assertEquals(pending.call.toolName, "transfer_funds");
    await approvals.decide({
      runId: pending.runId,
      approvalId: pending.approvalId,
      responder: BOB.toUpperCase(),
      approved: true,
    });

    const settled = await decision;
    assertEquals(settled.approved, true);
    assertEquals(settled.checker, { type: "user", id: BOB });
    const run = await backend.getRun(pending.runId);
    assertEquals(run?.workflowId, TOOL_APPROVAL_WORKFLOW_ID);
    assertEquals(run?.status, "completed");
    assertEquals(run?.nodeStates.approval?.status, "completed");
    assertEquals(await approvals.pending(), []);
    // Settled calls leave no recovery work behind.
    assertEquals(await backend.listApprovalDecisionClaims(), []);
  });

  it("tells the approver page which arguments only approvers may read", async () => {
    const approvals = createWorkflowApprovalGate({
      backend: new MemoryBackend(),
      pollIntervalMs: 1,
    });
    const decision = approvals.forRun({ requester: ALICE })({
      ...call({ approvers: [user(BOB)] }),
      sensitiveArguments: ["amount"],
    });
    const pending = await firstPending(approvals);
    assertEquals(pending.call.input, { amount: 10 });
    assertEquals(pending.call.sensitiveArguments, ["amount"]);
    await approvals.decide({
      runId: pending.runId,
      approvalId: pending.approvalId,
      responder: BOB,
      approved: false,
    });
    await decision;
  });

  it("refuses the person who started the run and keeps the call waiting", async () => {
    const backend = new MemoryBackend();
    const approvals = createWorkflowApprovalGate({
      backend,
      pollIntervalMs: 1,
      // The requester is in the list the policy names; the gate still never lets them decide.
      resolveApprovers: () => [ALICE, BOB],
    });
    const gate = approvals.forRun({ requester: ALICE });

    const decision = gate(call({ approvers: [list("treasury")] }));
    const pending = await firstPending(approvals);
    const error = await assertRejects(
      () =>
        approvals.decide({
          runId: pending.runId,
          approvalId: pending.approvalId,
          responder: ALICE,
          approved: true,
        }),
      VeryfrontError,
    );
    assertEquals((error as VeryfrontError).slug, "permission-denied");
    assertEquals((await approvals.pending()).length, 1);

    await approvals.decide({
      runId: pending.runId,
      approvalId: pending.approvalId,
      responder: BOB,
      approved: false,
      comment: "not today",
    });
    const settled = await decision;
    assertEquals(settled.approved, false);
    assertEquals(settled.outcome, "denied");
    assertEquals(settled.comment, "not today");
  });

  it("refuses a maker", async () => {
    const backend = new MemoryBackend();
    const approvals = createWorkflowApprovalGate({
      backend,
      pollIntervalMs: 1,
      resolveApprovers: () => ["bob", "carol"],
    });
    const gate = approvals.forRun({ requester: "alice", makers: ["Carol"] });

    const decision = gate(call({ approvers: [list("treasury")] }));
    const pending = await firstPending(approvals);
    assertEquals(pending.approvers, ["bob"]);
    await assertRejects(
      () =>
        approvals.decide({
          runId: pending.runId,
          approvalId: pending.approvalId,
          responder: "carol",
          approved: true,
        }),
      VeryfrontError,
    );
    await approvals.decide({
      runId: pending.runId,
      approvalId: pending.approvalId,
      responder: "bob",
      approved: true,
    });
    assertEquals((await decision).approved, true);
  });

  it("refuses without opening anything when the policy names nobody", async () => {
    const backend = new MemoryBackend();
    const approvals = createWorkflowApprovalGate({ backend, pollIntervalMs: 1 });
    const gate = approvals.forRun({ requester: ALICE });

    const decision = await gate(call({ approvers: [] }));

    assertEquals(decision.approved, false);
    assertEquals(await backend.listRuns({}), []);
  });

  it("closes the request on the store when the call is withdrawn", async () => {
    const backend = new MemoryBackend();
    const approvals = createWorkflowApprovalGate({ backend, pollIntervalMs: 1 });
    const controller = new AbortController();

    const decision = approvals.forRun({ requester: ALICE })(
      call({ approvers: [user(BOB)] }),
      controller.signal,
    );
    const pending = await firstPending(approvals);
    controller.abort();

    assertEquals((await decision).outcome, "withdrawn");
    // The store is closed in the background, so the gate never waits on it.
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await backend.getRun(pending.runId))?.status === "cancelled") break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assertEquals((await backend.getRun(pending.runId))?.status, "cancelled");
    assertEquals(await approvals.pending(), []);
    await assertRejects(() =>
      approvals.decide({
        runId: pending.runId,
        approvalId: pending.approvalId,
        responder: BOB,
        approved: true,
      })
    );
  });

  it("fails closed when the store fails", async () => {
    const backend = new MemoryBackend();
    backend.createRun = () => Promise.reject(new Error("store down"));
    const approvals = createWorkflowApprovalGate({ backend, pollIntervalMs: 1 });

    const decision = await approvals.forRun({ requester: ALICE })(call({ approvers: [user(BOB)] }));

    assertEquals(decision.approved, false);
    assert(decision.reason?.includes("failed"));
  });

  it("refuses the call when its run was cancelled before anyone decided", async () => {
    const backend = new MemoryBackend();
    const approvals = createWorkflowApprovalGate({ backend, pollIntervalMs: 1 });

    const decision = approvals.forRun({ requester: ALICE })(call({ approvers: [user(BOB)] }));
    const pending = await firstPending(approvals);
    await backend.updateRun(pending.runId, { status: "cancelled", completedAt: new Date() });

    const settled = await decision;
    assertEquals(settled.approved, false);
    await assertRejects(() =>
      approvals.decide({
        runId: pending.runId,
        approvalId: pending.approvalId,
        responder: BOB,
        approved: true,
      })
    );
  });

  it("refuses a policy that needs a recent sign-in, without opening anything", async () => {
    const backend = new MemoryBackend();
    const approvals = createWorkflowApprovalGate({ backend, pollIntervalMs: 1 });

    const decision = await approvals.forRun({ requester: ALICE })(
      call({ approvers: [user(BOB)], stepUpSeconds: 300 }),
    );

    assertEquals(decision.approved, false);
    assertEquals(await backend.listRuns({}), []);
  });

  it("ends the run when the approval cannot be recorded", async () => {
    const backend = new MemoryBackend();
    backend.savePendingApprovalIfAbsent = () => Promise.reject(new Error("store down"));
    const approvals = createWorkflowApprovalGate({ backend, pollIntervalMs: 1 });

    const decision = await approvals.forRun({ requester: ALICE })(call({ approvers: [user(BOB)] }));

    assertEquals(decision.approved, false);
    const [run] = await backend.listRuns({});
    assertEquals(run?.status, "failed");
  });

  it("refuses a backend that cannot update a run atomically", () => {
    const backend = new MemoryBackend();
    Object.defineProperty(backend, "updateRunIfStatus", { value: undefined });
    assertThrows(
      () => createWorkflowApprovalGate({ backend }),
      VeryfrontError,
      "updateRunIfStatus",
    );
  });

  it("refuses to decide a run that is not a tool approval", async () => {
    const approvals = createWorkflowApprovalGate({ backend: new MemoryBackend() });
    await assertRejects(
      () =>
        approvals.decide({ runId: "run-x", approvalId: "apr-x", responder: BOB, approved: true }),
      VeryfrontError,
    );
  });
});
