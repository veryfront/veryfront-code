import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createAgUiChunkEncoder } from "#veryfront/agent/ag-ui/chunk-encoder.ts";

describe("agent/ag-ui-chunk-encoder", () => {
  it("exposes its state as the response timing anchor", () => {
    const encoder = createAgUiChunkEncoder({
      getRuntimeEvents: () => [],
      timing: { nowMs: null, epochMs: null },
    });

    assertEquals(encoder.timingState, encoder.state);
  });

  it("merges chunk metadata into the finalize response", () => {
    const encoder = createAgUiChunkEncoder<{
      id: string;
      usage?: { inputTokens?: number; outputTokens?: number };
      finishReason?: string;
    }>({
      timing: { nowMs: null, epochMs: null },
      getRuntimeEvents: (chunk) => [
        { type: "message-start", messageId: chunk.id },
        { type: "text-delta", id: chunk.id, delta: "hello" },
      ],
      getMetadataFromChunk: (chunk) => ({
        inputTokens: chunk.usage?.inputTokens,
        outputTokens: chunk.usage?.outputTokens,
        finishReason: chunk.finishReason,
      }),
      initialMetadata: {
        provider: "openai",
        model: "openai/gpt-5.4",
      },
    });

    encoder.encode({
      id: "msg-1",
      usage: { inputTokens: 2, outputTokens: 3 },
      finishReason: "stop",
    });

    assertEquals(encoder.finalize(null), [
      {
        event: "TextMessageEnd",
        payload: {
          messageId: "msg-1",
          contentId: "text:0",
        },
      },
      {
        event: "RunFinished",
        payload: {
          metadata: {
            provider: "openai",
            model: "openai/gpt-5.4",
            inputTokens: 2,
            outputTokens: 3,
            finishReason: "stop",
          },
        },
      },
    ]);
  });

  it("keeps internal provider costs and customer credits while omitting customer USD", () => {
    const customerUsd = {
      costUsd: 1,
      veryfrontInputChargeUsd: 0.2,
      veryfrontOutputChargeUsd: 0.3,
      veryfrontChargeUsd: 0.5,
      veryfrontBilledUsd: 1,
    };
    const providerCosts = {
      providerInputCostUsd: 0.1,
      providerOutputCostUsd: 0.2,
      providerCostUsd: 0.3,
    };
    const encoder = createAgUiChunkEncoder<"text" | "finish">({
      timing: { nowMs: null, epochMs: null },
      initialMetadata: { ...customerUsd, model: "custom/model" },
      getMetadataFromChunk: (chunk) =>
        chunk === "text" ? { ...customerUsd, ...providerCosts, costCredits: 5 } : null,
      getRuntimeEvents: (chunk) =>
        chunk === "text"
          ? [{ type: "text-delta", id: "msg-1", delta: "hello" }]
          : [{ type: "message-finish", totalUsage: { ...customerUsd, costCredits: 0 } }],
    });

    assertEquals(encoder.state.metadata, { model: "custom/model" });
    encoder.encode("text");
    assertEquals(encoder.state.metadata, {
      model: "custom/model",
      ...providerCosts,
      costCredits: 5,
    });
    const events = encoder.encode("finish");
    assertEquals(events.at(-1)?.payload.value, { totalUsage: { costCredits: 0 } });
    assertEquals(encoder.finalize(null).at(-1), {
      event: "RunFinished",
      payload: { metadata: { model: "custom/model", ...providerCosts, costCredits: 0 } },
    });
  });

  it("preserves runtime-event tool input enrichment through chunk mapping", () => {
    const encoder = createAgUiChunkEncoder<{
      kind: "input" | "output";
      toolCallId: string;
      input?: unknown;
      output?: unknown;
    }>({
      timing: { nowMs: null, epochMs: null },
      getRuntimeEvents: (chunk) =>
        chunk.kind === "input"
          ? [{
            type: "tool-input-available",
            toolCallId: chunk.toolCallId,
            toolName: "search_docs",
            input: chunk.input,
          }]
          : [{
            type: "tool-output-available",
            toolCallId: chunk.toolCallId,
            output: chunk.output,
          }],
    });

    assertEquals(
      encoder.encode({
        kind: "input",
        toolCallId: "tool-1",
        input: { query: "ag-ui" },
      }),
      [
        {
          event: "ToolCallArgs",
          payload: {
            toolCallId: "tool-1",
            delta: '{"query":"ag-ui"}',
          },
        },
        {
          event: "ToolCallEnd",
          payload: {
            toolCallId: "tool-1",
          },
        },
      ],
    );

    assertEquals(
      encoder.encode({
        kind: "output",
        toolCallId: "tool-1",
        output: { ok: true },
      }),
      [{
        event: "ToolCallResult",
        payload: {
          toolCallId: "tool-1",
          input: { query: "ag-ui" },
          content: { ok: true },
          isError: false,
        },
      }],
    );
  });
});
