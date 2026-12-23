import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals } from "#veryfront/testing/assert";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "./factory.ts";
import { list, type ToolApprovalRequest } from "./approval.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";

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

function transferTool(mcp?: { title?: string }) {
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

describe("tool approval titles", () => {
  it("sends the tool's title and each called argument's schema title with the input request", async () => {
    const bodies: Record<string, unknown>[] = [];
    await transferTool({ title: "Transfer funds" }).execute(
      { amount: 120, currency: "USD", recipient: "Acme Ltd" },
      { toolCallId: "call-1", requestToolApproval: recordingGate(bodies) },
    );
    assertEquals(bodies[0]?.tool_call, {
      name: "transfer_funds",
      arguments: { amount: 120, currency: "USD", recipient: "Acme Ltd" },
      title: "Transfer funds",
      argument_titles: { amount: "Amount", recipient: "Recipient" },
    });
  });

  it("sends only the name and arguments for a tool that declares no titles", async () => {
    const bodies: Record<string, unknown>[] = [];
    await tool({
      id: "send_email",
      description: "Send an email",
      approval: { approvers: [list("finance")] },
      inputSchema: defineSchema((v) => v.object({ to: v.string() }))(),
      execute: () => ({ ok: true }),
    }).execute({ to: "a@example.com" }, {
      toolCallId: "call-1",
      requestToolApproval: recordingGate(bodies),
    });
    assertEquals(bodies[0]?.tool_call, {
      name: "send_email",
      arguments: { to: "a@example.com" },
    });
  });

  it("hands the titles to the approval channel", async () => {
    const asked: ToolApprovalRequest[] = [];
    await transferTool({ title: "Transfer funds" }).execute(
      { amount: 120, currency: "USD", recipient: "Acme Ltd", memo: "rent" },
      {
        toolCallId: "call-1",
        requestToolApproval: (request) => {
          asked.push(request);
          return Promise.resolve({ approved: true, outcome: "approved" });
        },
      },
    );
    assertEquals(asked[0]!.toolTitle, "Transfer funds");
    assertEquals(asked[0]!.argumentTitles, {
      amount: "Amount",
      recipient: "Recipient",
      memo: "Memo",
    });
  });

  it("leaves out titles the Runs API would refuse, and titles of arguments the call lacks", async () => {
    const bodies: Record<string, unknown>[] = [];
    await recordingGate(bodies)({
      toolName: "transfer_funds",
      toolCallId: "call-1",
      input: { amount: 120, currency: "USD" },
      policy: {},
      toolTitle: "x".repeat(201),
      argumentTitles: { amount: "   ", currency: "Currency", recipient: "Recipient" },
    });
    assertEquals(bodies[0]?.tool_call, {
      name: "transfer_funds",
      arguments: { amount: 120, currency: "USD" },
      argument_titles: { currency: "Currency" },
    });
  });
  it("leaves out titles with control, bidi or zero-width characters", async () => {
    const bodies: Record<string, unknown>[] = [];
    await recordingGate(bodies)({
      toolName: "transfer_funds",
      toolCallId: "call-1",
      input: { amount: 120, recipient: "Acme Ltd", memo: "rent" },
      policy: {},
      toolTitle: "Transfer \u202efunds",
      argumentTitles: { amount: "Amo\u200bunt", recipient: "Recipient\nname", memo: "Memo" },
    });
    assertEquals(bodies[0]?.tool_call, {
      name: "transfer_funds",
      arguments: { amount: 120, recipient: "Acme Ltd", memo: "rent" },
      argument_titles: { memo: "Memo" },
    });
  });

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
