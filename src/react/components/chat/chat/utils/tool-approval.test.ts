import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ChatDynamicToolPart, ChatMessagePart } from "#veryfront/agent/react";
import { getToolApproval, withToolApprovals } from "./tool-approval.ts";
import { groupPartsInOrder } from "./message-parts.ts";
import { getWorkingStatus } from "../components/working-status.tsx";
import { combineToolRuns } from "../components/tool-group.tsx";

const tool: ChatDynamicToolPart = {
  type: "dynamic-tool",
  toolCallId: "call-1",
  toolName: "transfer",
  state: "input-available",
};
const request = {
  id: "approval-1",
  toolCallId: tool.toolCallId,
  kind: "form",
  status: "open",
  title: "Transfer 25 EUR",
  expiresAt: "2026-12-21T12:00:00Z",
  fields: [{ name: "decision", type: "radio", options: [{ value: "approve" }, { value: "deny" }] }],
};
function event(overrides: Record<string, unknown> = {}): ChatMessagePart {
  return {
    type: "data-veryfront.input_request.lifecycle",
    data: {
      action: "updated",
      inputRequest: { ...request, ...overrides },
    },
  };
}
describe("tool approval lifecycle", () => {
  it("matches the tool call and uses the latest event without mutating persisted parts", () => {
    const parts = [
      tool,
      event(),
      event({ status: "submitted", metadata: { decision: "denied" } }),
      event({ toolCallId: "other" }),
    ];
    const approval = getToolApproval(tool, parts);
    assertEquals(approval?.status, "submitted");
    assertEquals(approval?.decision, "denied");
    assertEquals(getToolApproval(withToolApprovals(parts)[0] as ChatDynamicToolPart), approval);
    assertEquals(getToolApproval(tool), undefined);
  });
  it("ignores ordinary forms and malformed lifecycle data", () => {
    for (
      const data of [
        null,
        {},
        { inputRequest: null },
        { inputRequest: { ...request, fields: [] } },
        { inputRequest: { ...request, fields: [{ name: "decision", type: "text" }] } },
      ]
    ) {
      assertEquals(
        getToolApproval(tool, [{ type: "data-veryfront.input_request.lifecycle", data }]),
        undefined,
      );
    }
  });
  it("keeps approval cards outside collapsed tool runs", () => {
    const parts = [tool, { ...tool, toolCallId: "call-2" }, event()];
    const items = combineToolRuns(groupPartsInOrder(parts), 1);
    assertEquals(items.length, 2);
    assertEquals(items[0]?.type, "part");
  });
  it("does not imply work continues while a human decides", () => {
    const parts = [tool, event()];
    assertEquals(getWorkingStatus([{ id: "a", role: "assistant", parts }]), null);
  });
});
