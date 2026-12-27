/**
 * Example: a self-hosted app gates a tool call on its own workflow store, as the
 * "Approve tool calls without Veryfront Cloud" guide shows. The person who
 * started the run cannot approve it; another named approver can.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import { defineSchema } from "../../../src/schemas/index.ts";
import { list, tool } from "../../../src/tool/index.ts";
import { createWorkflowApprovalGate, MemoryBackend } from "../../../src/workflow/index.ts";

function treasuryApp() {
  const approvals = createWorkflowApprovalGate({
    backend: new MemoryBackend(),
    resolveApprovers: () => ["alice@example.com", "bob@example.com"],
    pollIntervalMs: 1,
  });
  const sent: number[] = [];
  const transferFunds = tool({
    id: "transfer_funds",
    description: "Transfer funds to a supplier",
    approval: { approvers: [list("treasury")], summary: "Transfer {amount} EUR" },
    inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
    execute: ({ amount }) => {
      sent.push(amount);
      return { sent: amount };
    },
  });
  return { approvals, transferFunds, sent };
}

async function nextPending(approvals: ReturnType<typeof treasuryApp>["approvals"]) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const [pending] = await approvals.pending();
    if (pending) return pending;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("the gated call never asked");
}

describe("example: self-hosted tool approvals", () => {
  it("runs the call once another treasury member approves it", async () => {
    const { approvals, transferFunds, sent } = treasuryApp();

    // Alice starts the run; the call waits on the store.
    const call = transferFunds.execute({ amount: 120 }, {
      toolCallId: "call-1",
      requestToolApproval: approvals.forRun({ requester: "alice@example.com" }),
    });

    // The approver UI lists the call and Bob approves it.
    const pending = await nextPending(approvals);
    assertEquals(pending.message, "Transfer 120 EUR");
    assertEquals(pending.approvers, ["bob@example.com"]);
    await approvals.decide({
      runId: pending.runId,
      approvalId: pending.approvalId,
      responder: "Bob@Example.com",
      approved: true,
    });

    assertEquals(await call, { sent: 120 });
    assertEquals(sent, [120]);
  });

  it("refuses the person who started the run, and the call does not run", async () => {
    const { approvals, transferFunds, sent } = treasuryApp();
    const controller = new AbortController();

    const call = transferFunds.execute({ amount: 120 }, {
      toolCallId: "call-1",
      abortSignal: controller.signal,
      requestToolApproval: approvals.forRun({ requester: "alice@example.com" }),
    });
    const pending = await nextPending(approvals);

    const error = await assertRejects(
      () =>
        approvals.decide({
          runId: pending.runId,
          approvalId: pending.approvalId,
          responder: "alice@example.com",
          approved: true,
        }),
      VeryfrontError,
    );
    assertEquals((error as VeryfrontError).slug, "permission-denied");
    assertEquals(sent, []);

    // Nobody else decides; cancelling the run withdraws the call.
    controller.abort();
    const result = await call as { status?: string; outcome?: string };
    assertEquals(result.status, "not_approved");
    assertEquals(result.outcome, "withdrawn");
    assertEquals(sent, []);
  });
});
