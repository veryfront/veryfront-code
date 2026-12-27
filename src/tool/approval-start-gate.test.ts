import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import type { ToolApprovalDecision, ToolApprovalRequest } from "./approval.ts";
import {
  type ApprovedToolStart,
  type ConfirmApprovedToolStart,
  confirmApprovedToolStart,
  createApprovedToolStarts,
} from "./approval-start-gate.ts";

const REQUEST: ToolApprovalRequest = {
  toolName: "pay",
  toolCallId: "call-1",
  input: {},
  policy: {},
};
const approval = (approvalId?: string): ToolApprovalDecision => ({
  approved: true,
  outcome: "approved",
  approvalId,
});

/** One attempt that is given `decisions` for the call, and then starts it. */
async function attempt(
  confirm: ConfirmApprovedToolStart,
  decisions: ToolApprovalDecision[],
  { timeoutMs, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
  const starts = createApprovedToolStarts(confirm, { timeoutMs });
  await starts.run(async () => {
    for (const decision of decisions) {
      await starts.gate(() => Promise.resolve(decision))(REQUEST, signal);
    }
    await confirmApprovedToolStart("pay", { toolCallId: "call-1", abortSignal: signal });
  });
}

describe("createApprovedToolStarts", () => {
  it("names every approval of the call in one confirmation", async () => {
    const seen: ApprovedToolStart[] = [];
    const confirm: ConfirmApprovedToolStart = (start) => {
      seen.push(start);
      return Promise.resolve("confirmed");
    };
    await attempt(confirm, [approval("a"), approval("b"), approval("a")]);
    await attempt(confirm, [approval("a")]);
    assertEquals(seen.map(({ approvalIds }) => approvalIds), [["a", "b"], ["a"]]);
    assertEquals([seen[0]!.toolName, seen[0]!.toolCallId], ["pay", "call-1"]);
    assertEquals(seen[0]!.attemptId === seen[1]!.attemptId, false);
  });

  it("keeps the call from starting on any other answer", async () => {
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
      await assertRejects(
        () => attempt(answer as never, [approval("a")], { timeoutMs: 20 }),
        VeryfrontError,
        "was not confirmed",
      );
    }
    clearTimeout(alive);
  });

  it("refuses an approval that the start could not name", async () => {
    const confirm = () => Promise.resolve("confirmed" as const);
    await assertRejects(
      () => attempt(confirm, [approval()]),
      VeryfrontError,
      "was not confirmed",
    );
    // Outside the attempt the start would not find the approval.
    const gate = createApprovedToolStarts(confirm).gate(() => Promise.resolve(approval("a")));
    await assertRejects(() => gate(REQUEST), VeryfrontError, "was not confirmed");
  });

  it("ends with the run's own reason when the run is cancelled", async () => {
    const run = new AbortController();
    const confirm = () => {
      run.abort(new Error("cancelled"));
      return new Promise<never>(() => {});
    };
    await assertRejects(
      () => attempt(confirm, [approval("a")], { signal: run.signal }),
      Error,
      "cancelled",
    );
  });

  it("asks nothing about a call that used no approval", async () => {
    const confirm = () => {
      throw new Error("must not be asked");
    };
    await attempt(confirm, []);
    await attempt(confirm, [approval("a"), { approved: false, outcome: "denied" }]);
    await confirmApprovedToolStart("pay", { toolCallId: "call-1" });
  });
});
