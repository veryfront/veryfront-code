import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { dynamicTool } from "./factory.ts";
import { role, type ToolApprovalDecision, type ToolApprovalRequest } from "./approval.ts";
import type { ToolExecutionContext } from "./types.ts";

const INPUT_SCHEMA = {
  type: "object",
  properties: { amount: { type: "number" } },
  required: ["amount"],
} as const;

function gated(
  onRun: (input: unknown) => void,
  approval: Parameters<typeof dynamicTool>[0]["approval"],
) {
  return dynamicTool({
    id: "transfer_funds",
    description: "Transfer funds",
    inputSchema: undefined,
    inputSchemaJson: INPUT_SCHEMA,
    approval,
    execute: (input) => {
      onRun(input);
      return { sent: true };
    },
  });
}

function context(
  decision: ToolApprovalDecision,
  requests: ToolApprovalRequest[] = [],
): ToolExecutionContext {
  return {
    toolCallId: "call-1",
    requestToolApproval: (request) => {
      requests.push(request);
      return Promise.resolve(decision);
    },
  };
}

describe("dynamicTool approval", () => {
  it("asks the gate and runs the approved arguments", async () => {
    const runs: unknown[] = [];
    const requests: ToolApprovalRequest[] = [];
    const tool = gated((input) => runs.push(input), {
      approvers: [role("admin")],
      summary: "Transfer {amount}",
    });

    const result = await tool.execute(
      { amount: 5 },
      context({ approved: true, outcome: "approved" }, requests),
    );

    assertEquals(result, { sent: true });
    assertEquals(runs, [{ amount: 5 }]);
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.toolName, "transfer_funds");
    assertEquals(requests[0]!.policy.approvers, [{ kind: "role", role: "admin" }]);
    assert(tool.approval !== undefined);
  });

  it("returns the refusal and never runs when the call is denied", async () => {
    const runs: unknown[] = [];
    const tool = gated((input) => runs.push(input), { approvers: [role("admin")] });

    const result = await tool.execute(
      { amount: 5 },
      context({ approved: false, outcome: "denied", comment: "no" }),
    );

    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(runs, []);
  });

  it("fails closed without an approval channel", async () => {
    const runs: unknown[] = [];
    const tool = gated((input) => runs.push(input), { approvers: [role("admin")] });

    await assertRejects(
      () => tool.execute({ amount: 5 }, { toolCallId: "call-1" }),
      Error,
      "approval channel",
    );
    assertEquals(runs, []);
  });

  it("decides per call with an approval function", async () => {
    const runs: unknown[] = [];
    const requests: ToolApprovalRequest[] = [];
    const tool = gated(
      (input) => runs.push(input),
      ({ input }) => Number(input.amount) < 100 ? "not-required" : { approvers: [role("admin")] },
    );
    const ctx = context({ approved: false, outcome: "denied" }, requests);

    await tool.execute({ amount: 5 }, ctx);
    const refused = await tool.execute({ amount: 500 }, ctx);

    assertEquals(runs, [{ amount: 5 }]);
    assertEquals(requests.length, 1);
    assertEquals((refused as { status: string }).status, "not_approved");
  });

  it("refuses a policy that names no approvers when it is defined", () => {
    assertThrows(() => gated(() => {}, {} as Parameters<typeof dynamicTool>[0]["approval"]));
  });

  it("widens a declared output contract with the refusal", () => {
    const tool = dynamicTool({
      id: "lookup",
      description: "Look up",
      inputSchema: undefined,
      inputSchemaJson: INPUT_SCHEMA,
      outputSchemaJson: { type: "object", properties: { ok: { type: "boolean" } } },
      approval: { approvers: [role("admin")] },
      execute: () => ({ ok: true }),
    });

    assert(Array.isArray((tool.outputSchemaJson as { anyOf?: unknown[] }).anyOf));
  });

  it("leaves an ungated dynamic tool unchanged", async () => {
    const tool = dynamicTool({
      id: "lookup",
      description: "Look up",
      inputSchema: undefined,
      inputSchemaJson: INPUT_SCHEMA,
      execute: (input) => input,
    });

    assertEquals(tool.approval, undefined);
    assertEquals(await tool.execute({ amount: 1 }), { amount: 1 });
  });
});
