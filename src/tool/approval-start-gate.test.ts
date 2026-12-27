import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import type { ToolApprovalDecision, ToolApprovalRequest } from "./approval.ts";
import { type ApprovedToolStart, confirmApprovedToolStarts } from "./approval-start-gate.ts";

const REQUEST: ToolApprovalRequest = {
  toolName: "pay",
  toolCallId: "call-1",
  input: {},
  policy: {},
};
const APPROVED: ToolApprovalDecision = {
  approved: true,
  outcome: "approved",
  approvalId: "approval-1",
};
const decide = (decision: ToolApprovalDecision) => () => Promise.resolve(decision);

describe("confirmApprovedToolStarts", () => {
  it("gives an approval only after its start is confirmed, under one attempt per gate", async () => {
    const starts: ApprovedToolStart[] = [];
    const answer = Promise.withResolvers<"confirmed">();
    const gate = confirmApprovedToolStarts(decide(APPROVED), (start) => {
      starts.push(start);
      return answer.promise;
    });
    let settled = false;
    const first = gate(REQUEST).finally(() => settled = true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals([starts.length, settled], [1, false]);
    answer.resolve("confirmed");
    assertEquals(await first, APPROVED);
    await gate(REQUEST);
    assertEquals(starts[1], starts[0]);
    assertEquals([starts[0]!.approvalId, starts[0]!.toolCallId], ["approval-1", "call-1"]);
  });

  it("keeps the call from running on any other answer", async () => {
    const answers = [
      () => Promise.resolve("refused"),
      () => Promise.resolve(undefined),
      () => Promise.resolve({ confirmed: true }),
      () => Promise.reject(new TypeError("connection lost")),
      () => new Promise(() => {}),
    ];
    // The deadline does not keep the process alive by itself.
    const alive = setTimeout(() => {}, 10_000);
    for (const answer of answers) {
      const gate = confirmApprovedToolStarts(decide(APPROVED), answer as never, { timeoutMs: 20 });
      await assertRejects(() => gate(REQUEST), VeryfrontError, "was not confirmed");
    }
    clearTimeout(alive);
  });

  it("refuses an approval that has no id to confirm", async () => {
    const gate = confirmApprovedToolStarts(
      decide({ approved: true, outcome: "approved" }),
      () => Promise.resolve("confirmed"),
    );
    await assertRejects(() => gate(REQUEST), VeryfrontError, "was not confirmed");
  });

  it("ends with the run's own reason when the run is cancelled", async () => {
    const run = new AbortController();
    const gate = confirmApprovedToolStarts(decide(APPROVED), () => {
      run.abort(new Error("cancelled"));
      return new Promise(() => {});
    });
    await assertRejects(() => gate(REQUEST, run.signal), Error, "cancelled");
  });

  it("asks nothing about a call that was not approved", async () => {
    const denied: ToolApprovalDecision = { approved: false, outcome: "denied" };
    const gate = confirmApprovedToolStarts(decide(denied), () => {
      throw new Error("must not be asked");
    });
    assertEquals(await gate(REQUEST), denied);
  });
});
