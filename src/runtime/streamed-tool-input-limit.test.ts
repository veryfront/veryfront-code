import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { ProviderOutputTruncatedError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import { createStreamedToolInputLimit } from "./streamed-tool-input-limit.ts";

function limit(requireFinish = false) {
  return createStreamedToolInputLimit(2, [
    { type: "function", name: "write", inputSchema: {} },
    { type: "provider", name: "search", id: "openai.search", args: {} },
  ], requireFinish);
}

const start = { type: "tool-input-start", id: "a", toolName: "write" } as const;
const delta = { type: "tool-input-delta", id: "a", delta: "abcd" } as const;

describe("streamed tool input ceiling", () => {
  it("reports activity from the first local fragment until the last pending input closes", () => {
    const check = limit();
    check(start);
    check({ ...delta, delta: "" });
    check({ ...delta, id: "unknown" });
    assertEquals(check.isWriting(), false);
    check(delta);
    assertEquals(check.isWriting(), true);
    check({ ...start, id: "b" });
    check({ type: "tool-input-end", id: "a" });
    assertEquals(check.isWriting(), true);
    check({ type: "tool-input-end", id: "b" });
    assertEquals(check.isWriting(), false);
  });

  it("counts UTF-8 bytes across concurrent local inputs and rejects both before dispatch", () => {
    const check = limit();
    check(start);
    check({ ...start, id: "b" });
    assertEquals(check(delta), undefined);
    const rejected = check({ ...delta, id: "b", delta: "🌊" });
    assertEquals(
      rejected?.map((part) => part.type === "tool-result" ? part.toolCallId : part.type),
      ["a", "b", "finish"],
    );
  });
  it("preserves reported usage on a length finish, excluding finalized calls", () => {
    const check = limit(true);
    check(start);
    check({ type: "tool-call", toolCallId: "a", toolName: "write", input: "{}" });
    check({ ...start, id: "b" });
    const result = check({
      type: "finish",
      finishReason: "length",
      totalUsage: { outputTokens: 2, costCredits: 0.1 },
    });
    assertEquals(result?.length, 2);
    assertEquals(result?.[0]?.type === "tool-result" && result[0].toolCallId, "b");
    assertEquals(result?.[1], {
      type: "finish",
      finishReason: "tool-calls",
      totalUsage: { outputTokens: 2, costCredits: 0.1 },
    });
  });
  it("never substitutes a local error for a native or unrecognized tool", () => {
    for (
      const input of [{ ...start, providerExecuted: true }, { ...start, toolName: "search" }, {
        ...start,
        toolName: "other",
      }]
    ) {
      const check = limit();
      check(input);
      assertEquals(check({ ...delta, delta: "12345678" }), undefined);
      assertEquals(check({ type: "finish", finishReason: "length" }), undefined);
    }
  });
  it("does not manufacture a required finish for an executable sibling", () => {
    const check = limit(true);
    check({ type: "tool-call", toolCallId: "b", toolName: "write", input: "{}" });
    check(start);
    assertThrows(() => check({ ...delta, delta: "12345678" }), ProviderOutputTruncatedError);
  });
  it("never cancels and replays a provider-owned sibling as a local batch", () => {
    const check = limit();
    check({ ...start, id: "b", toolName: "search" });
    check(start);
    assertThrows(() => check({ ...delta, delta: "12345678" }), ProviderOutputTruncatedError);
  });
});
