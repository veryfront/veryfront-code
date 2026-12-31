import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentRuntimeMessage } from "../runtime/message-adapter.ts";
import { restoreActiveSkillPair } from "./active-skill-context.ts";

const summary: AgentRuntimeMessage = {
  id: "summary",
  role: "assistant",
  parts: [{ type: "text", text: "Summary" }],
  timestamp: 1,
};
const call: AgentRuntimeMessage = {
  id: "call",
  role: "assistant",
  parts: [
    { type: "text", text: "discard" },
    { type: "tool-call", toolName: "load_skill", toolCallId: "load", args: { skillId: "plan" } },
  ],
  timestamp: 2,
};
const result: AgentRuntimeMessage = {
  id: "result",
  role: "tool",
  parts: [
    {
      type: "tool-result",
      toolName: "load_skill",
      toolCallId: "load",
      result: { skillId: "plan", instructions: "Prepare a plan" },
    },
  ],
  timestamp: 3,
};

function restore(messages: AgentRuntimeMessage[]) {
  return restoreActiveSkillPair({
    messages,
    tailStartIndex: messages.length,
    summaryMessage: summary,
    retainedMessages: [],
    usableBudget: 4096,
  });
}

describe("active skill history compaction", () => {
  it("does not join an orphaned result to a previous user turn", () => {
    const user: AgentRuntimeMessage = { ...summary, id: "next", role: "user" };
    assertEquals(restore([call, user, result]), { messages: [summary] });
    assertEquals(restore([result]), { messages: [summary] });
  });
  it("passes unrelated parts in the same turn and preserves the exact matching pair", () => {
    const other: AgentRuntimeMessage = { ...summary, id: "other" };
    const { messages } = restore([
      call,
      other,
      { ...result, id: "intermediate", parts: [] },
      result,
    ]);
    assertEquals(messages.map((message) => message.id), [
      "summary",
      "active_skill_context:call",
      "active_skill_context:result",
    ]);
    assertEquals(messages[1]!.parts.length, 1);
    assertStrictEquals(messages[1]!.parts[0], call.parts[1]);
    assertStrictEquals(messages[2]!.parts[0], result.parts[0]);
  });
});
