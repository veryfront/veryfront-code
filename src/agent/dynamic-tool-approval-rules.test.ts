import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { dynamicTool } from "#veryfront/tool/factory.ts";
import type { ToolApprovalRequest } from "#veryfront/tool";
import { list } from "#veryfront/tool/approval.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import { executeConfiguredTool } from "./runtime/tool-helpers.ts";
import { snapshotAgentToolApprovalRules } from "./tool-approval-rules.ts";

const INPUT_SCHEMA = {
  type: "object",
  properties: { amount: { type: "number" } },
  required: ["amount"],
} as const;

function transferTool(
  approvers: ReturnType<typeof list>[],
  counts: { ran: number; decided: number },
) {
  return dynamicTool({
    id: "transfer_money",
    description: "Move money",
    inputSchema: undefined,
    inputSchemaJson: INPUT_SCHEMA,
    approval: () => {
      counts.decided++;
      return { approvers };
    },
    execute: () => {
      counts.ran++;
      return { ok: true };
    },
  });
}

function runUnderRule(transfer: ReturnType<typeof transferTool>, asked: ToolApprovalRequest[]) {
  const rules = snapshotAgentToolApprovalRules(
    [{ tools: ["*"], approvers: [list("finance")] }],
    "agent",
  );
  return executeConfiguredTool(
    "transfer_money",
    { amount: 1 },
    { transfer_money: transfer },
    {
      toolCallId: "call-1",
      requestToolApproval: (request) => {
        asked.push(request);
        return Promise.resolve({ approved: true, outcome: "approved" as const });
      },
    },
    undefined,
    undefined,
    undefined,
    { toolApprovalRules: rules },
  );
}

describe("agent tool approval rules on a dynamic tool", () => {
  it("asks once, of approvers both the rule and the approval function accept", async () => {
    toolRegistryInternal.clearAll();
    const counts = { ran: 0, decided: 0 };
    const asked: ToolApprovalRequest[] = [];
    const result = await runUnderRule(
      transferTool([list("finance"), list("treasury")], counts),
      asked,
    );
    assertEquals(result, { ok: true });
    assertEquals(
      asked.map((request) => request.policy.approvers?.map((target) => ({ ...target }))),
      [[{ kind: "list", name: "finance" }]],
    );
    assertEquals(counts, { ran: 1, decided: 1 });
  });

  it("refuses without asking when no approver satisfies both the rule and the function", async () => {
    toolRegistryInternal.clearAll();
    const counts = { ran: 0, decided: 0 };
    const asked: ToolApprovalRequest[] = [];
    const result = await runUnderRule(transferTool([list("treasury")], counts), asked);
    assertEquals((result as { status?: string }).status, "not_approved");
    assertEquals(asked.length, 0);
    assertEquals(counts, { ran: 0, decided: 1 });
  });
});
