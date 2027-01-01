import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getMessageMetadataSchema } from "#veryfront/chat/types.ts";
import type { ChatUiMessageChunk } from "#veryfront/chat/protocol.ts";
import {
  createAgUiChatUiChunkEncoder,
  createAgUiChatUiTrackedResponse,
  getAgUiChatUiMessageChunkMetadata,
  getAgUiChatUiMessageUsageMetadata,
  normalizeChatUiMessageChunkToAgUiRuntimeEvent,
} from "#veryfront/agent/ag-ui/chat-ui-chunk-encoder.ts";

const customerUsd = {
  costUsd: 0.0012,
  ...legacyCharges,
};

const providerCosts = {
  providerInputCostUsd: 0.0004,
  providerOutputCostUsd: 0.0005,
  providerCostUsd: 0.0009,
};

describe("agent/ag-ui-chat-ui-chunk-encoder", () => {
  it("extracts usage and total token metadata", () => {
    assertEquals(
      getAgUiChatUiMessageUsageMetadata({
        usage: {
          inputTokens: 12,
          outputTokens: 8,
          cachedInputTokens: 4,
          cacheCreationInputTokens: 6,
          cacheReadInputTokens: 4,
          reasoningTokens: 2,
        },
      }),
      {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        cachedInputTokens: 4,
        cacheCreationInputTokens: 6,
        cacheReadInputTokens: 4,
        reasoningTokens: 2,
      },
    );

    assertEquals(
      getAgUiChatUiMessageUsageMetadata({
        usage: {
          outputTokens: 8,
        },
      }),
      {
        inputTokens: undefined,
        outputTokens: 8,
        totalTokens: 8,
        cachedInputTokens: undefined,
        cacheCreationInputTokens: undefined,
        cacheReadInputTokens: undefined,
        reasoningTokens: undefined,
      },
    );

    assertEquals(getAgUiChatUiMessageUsageMetadata(undefined), {
      inputTokens: undefined,
      outputTokens: undefined,
      totalTokens: undefined,
      cachedInputTokens: undefined,
      cacheCreationInputTokens: undefined,
      cacheReadInputTokens: undefined,
      reasoningTokens: undefined,
    });
  });

  it("carries the one-hour cache-write share into RunFinished metadata only when reported", () => {
    const finishChunk = (usage: Record<string, number>): ChatUiMessageChunk => ({
      type: "finish",
      finishReason: "stop",
      messageMetadata: { modelId: "custom/model", usage },
    });

    const reported = getAgUiChatUiMessageChunkMetadata(
      finishChunk({
        inputTokens: 12,
        cacheCreationInputTokens: 1000,
        cacheCreation1hInputTokens: 600,
      }),
    );
    assertEquals(reported?.cacheCreationInputTokens, 1000);
    assertEquals(reported?.cacheCreation1hInputTokens, 600);

    const unreported = getAgUiChatUiMessageChunkMetadata(
      finishChunk({ inputTokens: 12, cacheCreationInputTokens: 1000 }),
    );
    assertEquals(unreported?.cacheCreationInputTokens, 1000);
    assertEquals("cacheCreation1hInputTokens" in (unreported ?? {}), false);
  });

  it("extracts model, provider, usage, and finish reason from chat chunks", () => {
    const finishChunk: ChatUiMessageChunk = {
      type: "finish",
      finishReason: "stop",
      messageMetadata: {
        modelId: "custom/model",
        usage: {
          inputTokens: 2,
          outputTokens: 3,
          cachedInputTokens: 1,
          cacheCreationInputTokens: 2,
          cacheReadInputTokens: 1,
          reasoningTokens: 4,
        },
        billableInputTokens: 2,
        billableOutputTokens: 3,
        ...customerUsd,
        ...providerCosts,
        costCredits: 0.25,
        costSource: "gateway",
        billingMode: "deferred",
        usageCaptureStatus: "complete",
      },
    };

    assertEquals(
      getAgUiChatUiMessageChunkMetadata(finishChunk, {
        resolveProvider: (modelId) => modelId === "custom/model" ? "custom-provider" : undefined,
      }),
      {
        provider: "custom-provider",
        model: "custom/model",
        inputTokens: 2,
        outputTokens: 3,
        totalTokens: 5,
        cachedInputTokens: 1,
        cacheCreationInputTokens: 2,
        cacheReadInputTokens: 1,
        reasoningTokens: 4,
        billableInputTokens: 2,
        billableOutputTokens: 3,
        ...providerCosts,
        costCredits: 0.25,
        costSource: "gateway",
        billingMode: "deferred",
        usageCaptureStatus: "complete",
        finishReason: "stop",
      },
    );
  });

  it("ignores customer USD as the only metadata on an update", () => {
    assertEquals(
      getAgUiChatUiMessageChunkMetadata({
        type: "message-metadata",
        messageMetadata: JSON.parse(JSON.stringify(customerUsd)),
      }),
      null,
    );
  });

  it("keeps credits and internal provider costs on normalized chat events", () => {
    const expected = { costCredits: 0, ...providerCosts };
    const messageMetadata = { ...customerUsd, ...expected };
    assertEquals(getMessageMetadataSchema().parse(messageMetadata), expected);
    for (const type of ["start", "message-metadata", "finish"] as const) {
      const event = normalizeChatUiMessageChunkToAgUiRuntimeEvent({ type, messageMetadata });
      assertEquals(event.messageMetadata, expected);
    }
    assertEquals(messageMetadata, { ...customerUsd, ...expected });
  });

  it("excludes customer USD supplied by the completed response", () => {
    const encoder = createAgUiChatUiChunkEncoder({ timing: { nowMs: null, epochMs: null } });
    encoder.encode({ type: "text-delta", id: "msg-1", delta: "hello" });
    const events = encoder.finalize({
      text: "hello",
      messages: [],
      toolCalls: [],
      status: "completed",
      usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5, ...customerUsd },
      metadata: { ...customerUsd, ...providerCosts, costCredits: 0.25 },
    });
    assertEquals(
      events.at(-1),
      {
        event: "RunFinished",
        payload: {
          metadata: {
            inputTokens: 2,
            outputTokens: 3,
            totalTokens: 5,
            ...providerCosts,
            costCredits: 0.25,
          },
        },
      },
    );
  });

  it("returns null when a non-finish chunk has no metadata", () => {
    assertEquals(
      getAgUiChatUiMessageChunkMetadata({ type: "text-delta", id: "msg-1", delta: "hello" }),
      null,
    );
  });

  it("normalizes chat chunks into AG-UI runtime events", () => {
    assertEquals(
      normalizeChatUiMessageChunkToAgUiRuntimeEvent({
        type: "start",
        messageId: "msg-1",
        messageMetadata: { modelId: "model-a" },
      }),
      {
        type: "message-start",
        messageId: "msg-1",
        messageMetadata: { modelId: "model-a" },
      },
    );

    assertEquals(normalizeChatUiMessageChunkToAgUiRuntimeEvent({ type: "start-step" }), {
      type: "step-start",
    });
    assertEquals(normalizeChatUiMessageChunkToAgUiRuntimeEvent({ type: "finish-step" }), {
      type: "step-end",
    });
    assertEquals(
      normalizeChatUiMessageChunkToAgUiRuntimeEvent({ type: "error", errorText: "boom" }),
      {
        type: "error",
        error: "boom",
      },
    );
  });

  it("creates an encoder for chat UI chunks", () => {
    const encoder = createAgUiChatUiChunkEncoder({
      timing: { nowMs: null, epochMs: null },
      modelId: "custom/model",
      resolveProvider: (modelId) => modelId === "custom/model" ? "custom-provider" : undefined,
    });

    const encodedStart = encoder.encode({
      type: "start",
      messageId: "msg-1",
      messageMetadata: {
        modelId: "custom/model",
        usage: {
          inputTokens: 1,
        },
      },
    });

    assertEquals(encodedStart, []);

    assertEquals(encoder.encode({ type: "text-delta", id: "msg-1", delta: "hello" }), [
      {
        event: "TextMessageStart",
        payload: {
          messageId: "msg-1",
          contentId: "text:0",
          role: "assistant",
        },
      },
      {
        event: "TextMessageContent",
        payload: {
          messageId: "msg-1",
          contentId: "text:0",
          delta: "hello",
        },
      },
    ]);

    assertEquals(
      encoder.finalize({
        text: "hello",
        messages: [{
          id: "msg-1",
          role: "assistant",
          parts: [{ type: "text", text: "hello" }],
        }],
        toolCalls: [],
        status: "completed",
      }),
      [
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
              provider: "custom-provider",
              model: "custom/model",
              inputTokens: 1,
              totalTokens: 1,
            },
          },
        },
      ],
    );
  });

  it("encodes source documents as native citation events", () => {
    const encoder = createAgUiChatUiChunkEncoder({ timing: { nowMs: null, epochMs: null } });
    const sourceDocument: ChatUiMessageChunk = {
      type: "source-document",
      sourceId: "knowledge/knowledge-ingest-20260723131451088-source.md",
      mediaType: "text/markdown",
      title: "knowledge/knowledge-ingest-20260723131451088-source.md",
      filename: "knowledge/knowledge-ingest-20260723131451088-source.md",
    };

    assertEquals(encoder.encode(sourceDocument), [{
      event: "DocumentCited",
      payload: {
        sourceId: "knowledge/knowledge-ingest-20260723131451088-source.md",
        mediaType: "text/markdown",
        title: "knowledge/knowledge-ingest-20260723131451088-source.md",
        filename: "knowledge/knowledge-ingest-20260723131451088-source.md",
      },
    }]);
  });

  it("encodes source URLs as native URL citation events", () => {
    const encoder = createAgUiChatUiChunkEncoder({ timing: { nowMs: null, epochMs: null } });
    const sourceUrl: ChatUiMessageChunk = {
      type: "source-url",
      sourceId: "web-1",
      url: "https://example.com/reference",
      title: "Reference",
    };

    assertEquals(encoder.encode(sourceUrl), [{
      event: "UrlCited",
      payload: {
        sourceId: "web-1",
        url: "https://example.com/reference",
        title: "Reference",
      },
    }]);
  });

  it("encodes files as native file attachment events", () => {
    const encoder = createAgUiChatUiChunkEncoder({ timing: { nowMs: null, epochMs: null } });
    const file: ChatUiMessageChunk = {
      type: "file",
      url: "https://cdn.example.com/report.pdf",
      mediaType: "application/pdf",
    };

    assertEquals(encoder.encode(file), [{
      event: "FileAttached",
      payload: {
        url: "https://cdn.example.com/report.pdf",
        mediaType: "application/pdf",
      },
    }]);
  });

  it("creates a tracked response for chat UI chunks", async () => {
    const response = createAgUiChatUiTrackedResponse({
      agUiInput: {
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messages: [],
        tools: [],
        context: [],
      },
      agentId: "agent-1",
      modelId: "custom/model",
      resolveProvider: (modelId) => modelId === "custom/model" ? "custom-provider" : undefined,
      execution: {
        agentUIStream: {
          async *[Symbol.asyncIterator]() {
            yield {
              type: "start",
              messageId: "msg-1",
              messageMetadata: { modelId: "custom/model" },
            };
            yield {
              type: "text-delta",
              id: "msg-1",
              delta: "hello",
            };
            yield {
              type: "finish",
              finishReason: "stop",
              messageMetadata: {
                modelId: "custom/model",
                usage: {
                  inputTokens: 2,
                  outputTokens: 3,
                  cachedInputTokens: 1,
                  cacheCreationInputTokens: 2,
                  cacheReadInputTokens: 1,
                  reasoningTokens: 4,
                },
                ...customerUsd,
                ...providerCosts,
                costCredits: 0.25,
              },
            };
          },
        },
        fail: async () => {},
        waitForFinish: async () => {},
      },
    });

    const text = await response.text();
    assertStringIncludes(text, "event: RunStarted");
    assertStringIncludes(text, "event: TextMessageContent");
    assertStringIncludes(text, '"model":"custom/model"');
    assertStringIncludes(text, '"provider":"custom-provider"');
    assertStringIncludes(text, '"costCredits":0.25');
    for (const key of Object.keys(customerUsd)) {
      assertEquals(text.includes(`"${key}"`), false, key);
    }
    assertStringIncludes(text, '"providerCostUsd":0.0009');
    assertStringIncludes(text, '"inputTokens":2');
    assertStringIncludes(text, '"outputTokens":3');
    assertStringIncludes(text, '"totalTokens":5');
    assertStringIncludes(text, '"cachedInputTokens":1');
    assertStringIncludes(text, '"cacheCreationInputTokens":2');
    assertStringIncludes(text, '"cacheReadInputTokens":1');
    assertStringIncludes(text, '"reasoningTokens":4');
    assertStringIncludes(text, '"finishReason":"stop"');
  });
});
