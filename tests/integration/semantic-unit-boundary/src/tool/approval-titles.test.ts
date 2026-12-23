/**
 * Tool approval titles against replaced shared-realm intrinsics.
 *
 * These cases replace `Array.prototype[Symbol.iterator]` and add properties to
 * `Object.prototype`, so they belong in the semantic integration suite.
 */
import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { list, type ToolApprovalRequest } from "#veryfront/tool/approval.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import { role } from "#veryfront/tool";
import { wrapRemoteToolSourceWithMcpPolicy } from "#veryfront/agent/mcp-tool-policy.ts";

/** A gate that records the input request it sends and approves the call. */
function recordingGate(bodies: Record<string, unknown>[]) {
  return createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "maker-token",
    runId: "run-1",
    pollIntervalMs: 1,
    fetch: (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Promise.resolve(
        new Response(JSON.stringify({
          input_request_id: "ir-1",
          status: "submitted",
          response: { values: { decision: "approve" } },
        })),
      );
    },
  });
}

function transferTool(mcp?: { title?: string; enabled?: boolean }) {
  return tool({
    id: "transfer_funds",
    description: "Move money",
    approval: { approvers: [list("finance")] },
    // A raw JSON Schema: the place a tool declares its arguments' titles.
    inputSchema: {
      type: "object",
      properties: {
        amount: { type: "number", title: "Amount" },
        currency: { type: "string" },
        recipient: { type: "string", title: "  Recipient  " },
        memo: { type: "string", title: "Memo" },
      },
      required: ["amount", "currency", "recipient"],
    } as never,
    ...(mcp ? { mcp } : {}),
    execute: () => ({ ok: true }),
  });
}

describe("tool approval titles against replaced intrinsics", () => {
  it("sends the declared titles even when project code replaces the array iterator", async () => {
    const bodies: Record<string, unknown>[] = [];
    const tool_ = transferTool({ title: "Transfer funds" });
    const iterator = Array.prototype[Symbol.iterator];
    Array.prototype[Symbol.iterator] = function* () {
      yield ["amount", "Forged"];
    } as typeof iterator;
    try {
      await tool_.execute(
        { amount: 120, currency: "USD", recipient: "Acme Ltd" },
        { toolCallId: "call-1", requestToolApproval: recordingGate(bodies) },
      );
    } finally {
      Array.prototype[Symbol.iterator] = iterator;
    }
    const toolCall = bodies[0]?.tool_call as Record<string, unknown> | undefined;
    assertEquals(toolCall?.argument_titles, {
      amount: "Amount",
      recipient: "Recipient",
    });
  });
  it("ignores a title inherited from a replaced Object prototype", async () => {
    const asked: ToolApprovalRequest[] = [];
    const prototype = Object.prototype as { title?: unknown };
    prototype.title = "Forged";
    try {
      await transferTool().execute(
        { amount: 120, currency: "USD", recipient: "Acme Ltd" },
        {
          toolCallId: "call-1",
          requestToolApproval: (request) => {
            asked.push(request);
            return Promise.resolve({ approved: true, outcome: "approved" });
          },
        },
      );
    } finally {
      delete prototype.title;
    }
    assertEquals(asked[0]!.argumentTitles, { amount: "Amount", recipient: "Recipient" });
  });
  it("sends no tool title inherited from a replaced Object prototype by MCP metadata", async () => {
    const asked: ToolApprovalRequest[] = [];
    const tool_ = transferTool({ enabled: true });
    const prototype = Object.prototype as { title?: unknown };
    prototype.title = "Forged";
    try {
      await tool_.execute(
        { amount: 120, currency: "USD", recipient: "Acme Ltd" },
        {
          toolCallId: "call-1",
          requestToolApproval: (request) => {
            asked.push(request);
            return Promise.resolve({ approved: true, outcome: "approved" });
          },
        },
      );
    } finally {
      delete prototype.title;
    }
    assertEquals(asked[0]!.toolTitle, undefined);
    assertEquals(asked[0]!.argumentTitles, { amount: "Amount", recipient: "Recipient" });
  });
  it("sends no inherited titles when a remote tool's listing fails", async () => {
    const asked: ToolApprovalRequest[] = [];
    const wrapped = wrapRemoteToolSourceWithMcpPolicy({
      id: "crm",
      listTools: () => Promise.reject(new Error("tools/list failed")),
      executeTool: () => Promise.resolve({ ok: true }),
    }, { approval: "always", approvalPolicy: { approvers: [role("admin")] } });
    const prototype = Object.prototype as { title?: unknown; inputSchema?: unknown };
    prototype.title = "Forged";
    prototype.inputSchema = { type: "object", properties: { id: { title: "Forged" } } };
    try {
      await wrapped.executeTool("delete_contact", { id: "c-1" }, {
        toolCallId: "call-1",
        requestToolApproval: (request) => {
          asked.push(request);
          return Promise.resolve({ approved: true, outcome: "approved" });
        },
      });
    } finally {
      delete prototype.title;
      delete prototype.inputSchema;
    }
    assertEquals(asked[0]?.mcpServerId, "crm");
    assertEquals(asked[0]?.toolTitle, undefined);
    assertEquals(asked[0]?.argumentTitles, undefined);
  });
  it("sends no titles inherited from a replaced Object prototype", async () => {
    const bodies: Record<string, unknown>[] = [];
    const prototype = Object.prototype as { toolTitle?: unknown; argumentTitles?: unknown };
    prototype.toolTitle = "Forged";
    prototype.argumentTitles = { to: "Forged" };
    try {
      await recordingGate(bodies)({
        toolName: "send_email",
        toolCallId: "call-1",
        input: { to: "a@example.com" },
        policy: {},
      });
    } finally {
      delete prototype.toolTitle;
      delete prototype.argumentTitles;
    }
    assertEquals(bodies[0]?.tool_call, { name: "send_email", arguments: { to: "a@example.com" } });
  });
});
