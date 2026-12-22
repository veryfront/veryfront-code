import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals } from "#veryfront/testing/assert";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "./factory.ts";
import { list } from "./approval.ts";
import type { ToolExecutionDataEvent } from "./types.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";

const INPUT_REQUEST_ID = "11111111-1111-4111-a111-111111111111";
const CONVERSATION_ID = "22222222-2222-4222-a222-222222222222";
const RUN_ID = "33333333-3333-4333-a333-333333333333";

/** A Runs API input request row as the gate reads it. */
function apiRow(overrides: Record<string, unknown> = {}) {
  return {
    input_request_id: INPUT_REQUEST_ID,
    conversation_id: CONVERSATION_ID,
    run_id: RUN_ID,
    tool_call_id: "call-1",
    kind: "form",
    status: "open",
    requested_responder_type: "human",
    title: "Transfer 9 EUR to acme",
    description: null,
    fields: [
      {
        name: "decision",
        type: "radio",
        label: "Decision",
        required: true,
        options: [
          { value: "approve", label: "Approve" },
          { value: "deny", label: "Deny" },
        ],
      },
      { name: "comment", type: "textarea", label: "Comment", required: false },
    ],
    tool_call: { name: "transfer", arguments: { amount: 9, to: "acme" } },
    responder_rules: { exclude_run_starters: true, approvers: [{ type: "user", user_id: "u-1" }] },
    recommendations: null,
    metadata: null,
    created_at: "2099-01-01T00:00:00.000Z",
    expires_at: "2099-01-01T00:30:00.000Z",
    resolved_at: null,
    response: null,
    ...overrides,
  };
}

function gateAnswering(rows: unknown[]) {
  return createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "maker-token",
    runId: RUN_ID,
    pollIntervalMs: 1,
    fetch: () => Promise.resolve(new Response(JSON.stringify(rows.shift()))),
  });
}

type Lifecycle = {
  action: string;
  inputRequest: { id: string; toolCallId?: string; status: string; title: string };
};

function lifecycle(events: ToolExecutionDataEvent[]): Lifecycle[] {
  return events.map((event) => {
    assertEquals(event.type, "veryfront.input_request.lifecycle");
    assertEquals(event.name, "veryfront.input_request.lifecycle");
    return event.value as Lifecycle;
  });
}

describe("tool approval lifecycle events", () => {
  it("announces the request when it opens and again when the checker decides, keyed by the call", async () => {
    const events: ToolExecutionDataEvent[] = [];
    const decision = await gateAnswering([
      apiRow(),
      apiRow(),
      apiRow({
        status: "submitted",
        resolved_at: "2099-01-01T00:01:00.000Z",
        response: {
          response_id: "44444444-4444-4444-a444-444444444444",
          values: { decision: "approve", comment: "Checked the invoice" },
          actor: { type: "user", id: "checker-7" },
          created_at: "2099-01-01T00:01:00.000Z",
        },
      }),
    ])({
      toolName: "transfer",
      toolCallId: "call-1",
      input: { amount: 9, to: "acme" },
      policy: {},
      publishDataEvent: (event) => {
        events.push(event);
      },
    });
    assertEquals(decision.outcome, "approved");
    const announced = lifecycle(events);
    assertEquals(
      announced.map(({ action, inputRequest }) => [
        action,
        inputRequest.id,
        inputRequest.toolCallId,
        inputRequest.status,
        inputRequest.title,
      ]),
      [
        ["created", INPUT_REQUEST_ID, "call-1", "open", "Transfer 9 EUR to acme"],
        ["updated", INPUT_REQUEST_ID, "call-1", "submitted", "Transfer 9 EUR to acme"],
      ],
    );
    // The chat learns the decision only: never who decided or what they wrote.
    const decided = (events[1]!.value as { inputRequest: Record<string, unknown> }).inputRequest;
    assertEquals(decided.latestResponse, null);
    assertEquals(decided.metadata, { decision: "approved" });
    for (const secret of ["checker-7", "Checked the invoice", "actor"]) {
      assertEquals(JSON.stringify(events).includes(secret), false, secret);
    }
    // Who may approve stays in the approval record: the event never carries the responder rules.
    assertEquals(JSON.stringify(events).includes("u-1"), false);
    assertEquals(JSON.stringify(events).includes("responder"), false);
  });

  for (const status of ["expired", "cancelled"] as const) {
    it(`announces a request that ends ${status}`, async () => {
      const events: ToolExecutionDataEvent[] = [];
      await gateAnswering([
        apiRow(),
        apiRow({ status, resolved_at: "2099-01-01T00:30:00.000Z" }),
      ])({
        toolName: "transfer",
        toolCallId: "call-1",
        input: { amount: 9, to: "acme" },
        policy: {},
        publishDataEvent: (event) => {
          events.push(event);
        },
      });
      assertEquals(
        lifecycle(events).map(({ action, inputRequest }) => [action, inputRequest.status]),
        [["created", "open"], ["updated", status]],
      );
    });
  }

  it("still decides the call when the stream cannot take the event", async () => {
    const decision = await gateAnswering([
      apiRow({ status: "expired", resolved_at: "2099-01-01T00:30:00.000Z" }),
    ])({
      toolName: "transfer",
      toolCallId: "call-1",
      input: { amount: 9, to: "acme" },
      policy: {},
      publishDataEvent: () => {
        throw new Error("stream closed");
      },
    });
    assertEquals(decision.outcome, "expired");
  });

  it("publishes on the stream of the tool execution that asks", async () => {
    const events: ToolExecutionDataEvent[] = [];
    const gated = tool({
      id: "transfer",
      description: "Move money",
      approval: { approvers: [list("finance")], summary: "Transfer {amount} EUR to {to}" },
      inputSchema: defineSchema((v) => v.object({ amount: v.number(), to: v.string() }))(),
      execute: () => ({ ok: true }),
    });
    const result = await gated.execute({ amount: 9, to: "acme" }, {
      toolCallId: "call-1",
      requestToolApproval: gateAnswering([
        apiRow(),
        apiRow({ status: "cancelled", resolved_at: "2099-01-01T00:01:00.000Z" }),
      ]),
      publishDataEvent: (event) => {
        events.push(event);
      },
    });
    assertEquals((result as { status?: string }).status, "not_approved");
    for (const event of events) {
      const value = event.value as { inputRequest: { metadata: unknown } };
      assertEquals(value.inputRequest.metadata, { approval_summary: "Transfer 9 EUR to acme" });
    }

    assertEquals(
      lifecycle(events).map(({ action, inputRequest }) => [action, inputRequest.toolCallId]),
      [["created", "call-1"], ["updated", "call-1"]],
    );
  });
});
