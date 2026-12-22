import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { role } from "#veryfront/tool/approval.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import { createHostedChatRuntimeAgentAdapter } from "../hosted/chat-runtime-agent-adapter.ts";
import type { Agent } from "../types.ts";
import { createAgUiHandler } from "./handler.ts";

const INPUT_REQUEST_ID = "11111111-1111-4111-a111-111111111111";
const TOOL_CALL_ID = "call-transfer-1";
const encoder = new TextEncoder();

/** The Runs API answers: the request opens, then a checker approves it. */
function approvingGate() {
  const row = {
    input_request_id: INPUT_REQUEST_ID,
    conversation_id: "22222222-2222-4222-a222-222222222222",
    run_id: "33333333-3333-4333-a333-333333333333",
    tool_call_id: TOOL_CALL_ID,
    kind: "form",
    status: "open",
    requested_responder_type: "human",
    title: "Transfer 9 EUR to acme",
    description: null,
    fields: [{
      name: "decision",
      type: "radio",
      label: "Decision",
      required: true,
      options: [{ value: "approve", label: "Approve" }, { value: "deny", label: "Deny" }],
    }],
    created_at: "2099-01-01T00:00:00.000Z",
    expires_at: "2099-01-01T00:30:00.000Z",
    response: null,
  };
  const rows: unknown[] = [row, {
    ...row,
    status: "submitted",
    resolved_at: "2099-01-01T00:01:00.000Z",
    response: {
      response_id: "44444444-4444-4444-a444-444444444444",
      values: { decision: "approve", comment: "Checked the invoice" },
      actor: { type: "user", id: "checker-7" },
      created_at: "2099-01-01T00:01:00.000Z",
    },
  }];
  return createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "maker-token",
    runId: row.run_id,
    pollIntervalMs: 1,
    fetch: () => Promise.resolve(new Response(JSON.stringify(rows.shift()))),
  });
}

const transfer = tool({
  id: "transfer",
  description: "Move money",
  approval: { approvers: [role("admin")], summary: "Transfer {amount} EUR to {to}" },
  inputSchema: defineSchema((v) => v.object({ amount: v.number(), to: v.string() }))(),
  execute: () => ({ ok: true }),
});

/**
 * A run that calls the gated tool on the stream's own context, as the runtime does, and streams
 * the call once it settled. The stream only starts when read, after the host installed its bridge.
 */
function runCallingGatedTool(context: Record<string, unknown> | undefined) {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const output = await transfer.execute({ amount: 9, to: "acme" }, {
        ...(context as ToolExecutionContext),
        toolCallId: TOOL_CALL_ID,
        requestToolApproval: approvingGate(),
      });
      for (
        const event of [
          { type: "message-start", messageId: "assistant-1" },
          {
            type: "tool-input-available",
            toolCallId: TOOL_CALL_ID,
            toolName: "transfer",
            input: { amount: 9, to: "acme" },
          },
          { type: "tool-output-available", toolCallId: TOOL_CALL_ID, output },
          { type: "message-finish" },
        ]
      ) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.close();
    },
  }, { highWaterMark: 0 });
}

type Lifecycle = {
  action: string;
  inputRequest: {
    id: string;
    toolCallId: string;
    status: string;
    submittedAt: string | null;
    latestResponse: unknown;
    metadata: unknown;
  };
};

function summarize(lifecycles: Lifecycle[]) {
  return lifecycles.map(({ action, inputRequest }) => [
    action,
    inputRequest.id,
    inputRequest.toolCallId,
    inputRequest.status,
    inputRequest.submittedAt,
    inputRequest.latestResponse,
    inputRequest.metadata,
  ]);
}

/** The chat learns the declared summary and decision, never who decided or what they wrote. */
const EXPECTED = [
  ["created", INPUT_REQUEST_ID, TOOL_CALL_ID, "open", null, null, {
    approval_summary: "Transfer 9 EUR to acme",
  }],
  [
    "updated",
    INPUT_REQUEST_ID,
    TOOL_CALL_ID,
    "submitted",
    "2099-01-01T00:01:00.000Z",
    null,
    { approval_summary: "Transfer 9 EUR to acme", decision: "approved" },
  ],
];

function assertSummaryAndDecision(lifecycles: Lifecycle[]) {
  assertEquals(summarize(lifecycles), EXPECTED);
  const wire = JSON.stringify(lifecycles);
  for (const secret of ["checker-7", "Checked the invoice", "actor"]) {
    assertEquals(wire.includes(secret), false, secret);
  }
}

describe("tool approval lifecycle on the chat streams", () => {
  it("createAgUiHandler streams the approval request created and then decided", async () => {
    const agent: Agent = {
      id: "payments",
      config: {
        id: "payments",
        system: "Pay.",
        model: "anthropic/claude-sonnet-4-6",
      } as Agent["config"],
      generate: () => Promise.reject(new Error("not used")),
      stream: (input) =>
        Promise.resolve({
          toDataStreamResponse: () =>
            new Response(runCallingGatedTool(input.context), {
              headers: { "Content-Type": "text/event-stream" },
            }),
        }),
      respond: () => Promise.resolve(new Response("not used")),
      getMemory: () => {
        throw new Error("not used");
      },
      getMemoryStats: () =>
        Promise.resolve({ totalMessages: 0, estimatedTokens: 0, type: "conversation" }),
      clearMemory: () => Promise.resolve(),
    };
    const response = await createAgUiHandler({ agent })(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Pay" }] }],
        }),
      }),
    );
    assertEquals(response.status, 200);
    const lifecycles: Lifecycle[] = [];
    // AG-UI carries the lifecycle as its native input request events.
    const actions: Record<string, string> = {
      InputRequestCreated: "created",
      InputRequestUpdated: "updated",
    };
    for (const block of (await response.text()).split("\n\n")) {
      const event = /^event: (.+)$/mu.exec(block)?.[1];
      const data = /^data: (.+)$/mu.exec(block)?.[1];
      if (!event || !data || !actions[event]) continue;
      const payload = JSON.parse(data) as { inputRequest: Lifecycle["inputRequest"] };
      lifecycles.push({ action: actions[event]!, inputRequest: payload.inputRequest });
    }
    assertSummaryAndDecision(lifecycles);
  });

  it("the hosted chat stream carries the approval request created and then decided", async () => {
    const adapter = createHostedChatRuntimeAgentAdapter({
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      runtimeAgent: {
        stream: (input) =>
          Promise.resolve({
            toDataStreamResponse: () => new Response(runCallingGatedTool(input.context)),
          }),
      },
    });
    const result = await adapter.stream({
      messages: [],
      abortSignal: new AbortController().signal,
    });
    const lifecycles: Lifecycle[] = [];
    for await (const chunk of result.toUIMessageStream()) {
      if (chunk.type === "data-veryfront.input_request.lifecycle") {
        lifecycles.push((chunk as { data: Lifecycle }).data);
      }
    }
    assertSummaryAndDecision(lifecycles);
  });
});
