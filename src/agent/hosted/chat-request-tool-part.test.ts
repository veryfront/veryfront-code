import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getHostedChatUiToolIdentity } from "./chat-request-tool-part.ts";

describe("hosted chat tool identity", () => {
  it("prefers an explicit replay name and falls back to the static tool suffix", () => {
    const part = { type: "tool-lookup", toolCallId: "call" };
    assertEquals(getHostedChatUiToolIdentity(part), { toolCallId: "call", toolName: "lookup" });
    for (const type of ["dynamic-tool", "tool-lookup"]) {
      assertEquals(getHostedChatUiToolIdentity({ ...part, type, toolName: "search" }), {
        toolCallId: "call",
        toolName: "search",
      });
    }
  });
  it("requires a typed part with a nonempty call id and name", () => {
    for (
      const part of [
        null,
        [],
        { toolCallId: "call", toolName: "lookup" },
        { type: "tool-", toolCallId: "call" },
        { type: "tool-lookup", toolCallId: 1 },
        { type: "dynamic-tool", toolCallId: "call" },
      ]
    ) {
      assertEquals(getHostedChatUiToolIdentity(part), null);
    }
  });
});
