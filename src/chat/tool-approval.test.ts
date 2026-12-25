import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createAgUiChatEventDecoderState, decodeAgUiSseChunk } from "./ag-ui.ts";

const request = {
  id: "approval-1",
  toolCallId: "call-1",
  kind: "form",
  status: "open",
  title: "Transfer 25 EUR",
  fields: [{ name: "decision", type: "radio", options: [{ value: "approve" }, { value: "deny" }] }],
};

function decode(event: string, overrides: Record<string, unknown> = {}) {
  const frame = `event: ${event}\ndata: ${
    JSON.stringify({ inputRequest: { ...request, ...overrides } })
  }\n\n`;
  return decodeAgUiSseChunk(createAgUiChatEventDecoderState({ validationMode: "strict" }), frame)
    .events.flatMap((entry) => entry.chatEvents);
}

const call = { approvalId: "approval-1", toolCallId: "call-1" };

describe("tool approval chat events", () => {
  it("announces a waiting call after its lifecycle data", () => {
    const events = decode("InputRequestCreated");
    assertEquals(events.map((event) => event.type), [
      "data-veryfront.input_request.lifecycle",
      "tool-approval-request",
    ]);
    assertEquals(events[1], { type: "tool-approval-request", ...call });
  });

  it("announces how the approval settled", () => {
    for (
      const [overrides, outcome] of [
        [{ status: "submitted", metadata: { decision: "approved" } }, "approved"],
        [{ status: "submitted", metadata: { decision: "denied" } }, "denied"],
        [{ status: "expired" }, "expired"],
        [{ status: "cancelled" }, "cancelled"],
      ] as const
    ) {
      assertEquals(decode("InputRequestUpdated", overrides)[1], {
        type: "tool-approval-response",
        ...call,
        outcome,
      });
    }
  });

  it("claims no outcome for a settled request that does not say what was decided", () => {
    for (const metadata of [null, {}, { decision: "maybe" }]) {
      assertEquals(decode("InputRequestUpdated", { status: "submitted", metadata }).length, 1);
    }
  });

  it("leaves ordinary forms and requests without a tool call alone", () => {
    assertEquals(decode("InputRequestCreated", { fields: [] }).length, 1);
    assertEquals(decode("InputRequestCreated", { toolCallId: undefined }).length, 1);
  });
});
