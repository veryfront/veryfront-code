import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildChatStreamChunkMessageMetadata,
  dedupeChatUiMessageChunks,
  extractChatMessageMetadata,
  normalizeChatMessageMetadata,
  normalizeChatUiMessageChunk,
  normalizeChatUiMessageStream,
} from "./chat-ui-message-helpers.ts";
import { getMessageMetadataSchema } from "./types.ts";

describe("chat/chat-ui-message-helpers", () => {
  async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
    const items: T[] = [];
    for await (const item of stream) {
      items.push(item);
    }
    return items;
  }

  async function* toStream<T>(chunks: T[]): AsyncIterable<T> {
    for (const chunk of chunks) {
      yield chunk;
    }
  }

  it("normalizes hosted message metadata usage and known fields", () => {
    assertEquals(
      normalizeChatMessageMetadata({
        createdAt: "2026-04-23T00:00:00Z",
        agentId: "agent-1",
        agentName: "Support Agent",
        agent_avatar_url: "https://cdn.example.com/agents/support.svg",
        modelId: "openai/gpt-5.4",
        runId: "run-1",
        usage: {
          inputTokens: 10,
          outputTokens: 20,
          reasoningTokens: 5,
          cachedInputTokens: 3,
          cacheCreationInputTokens: 7,
          cacheReadInputTokens: 3,
          ignored: true,
        },
        unknown: true,
      }),
      {
        createdAt: "2026-04-23T00:00:00Z",
        agentId: "agent-1",
        agentName: "Support Agent",
        agentAvatarUrl: "https://cdn.example.com/agents/support.svg",
        modelId: "openai/gpt-5.4",
        runId: "run-1",
        usage: {
          inputTokens: 10,
          outputTokens: 20,
          reasoningTokens: 5,
          cachedInputTokens: 3,
          cacheCreationInputTokens: 7,
          cacheReadInputTokens: 3,
        },
      },
    );
  });

  it("preserves valid child-run audit metadata while dropping unknown fields", () => {
    assertEquals(
      normalizeChatMessageMetadata({
        childRunAudit: {
          status: "failed",
          description: "Delegate could not finish",
          steps: 3,
          durationMs: 1250,
          toolCalls: [{
            toolName: "web_search",
            toolCallId: "call-1",
            input: { query: "status" },
            ignored: true,
          }],
          toolResults: [{
            toolName: "web_search",
            toolCallId: "call-1",
            input: { query: "status" },
            output: { error: "timeout" },
            ignored: true,
          }],
          terminalErrorCode: "TIMEOUT",
          terminalErrorMessage: "Timed out",
          ignored: true,
        },
      }),
      {
        childRunAudit: {
          status: "failed",
          description: "Delegate could not finish",
          steps: 3,
          durationMs: 1250,
          toolCalls: [{
            toolName: "web_search",
            toolCallId: "call-1",
            input: { query: "status" },
          }],
          toolResults: [{
            toolName: "web_search",
            toolCallId: "call-1",
            input: { query: "status" },
            output: { error: "timeout" },
          }],
          terminalErrorCode: "TIMEOUT",
          terminalErrorMessage: "Timed out",
        },
      },
    );
  });

  it("drops non-finite, fractional, and negative usage metadata", () => {
    assertEquals(
      normalizeChatMessageMetadata({
        usage: {
          inputTokens: 10,
          outputTokens: -1,
          reasoningTokens: 1.5,
          cachedInputTokens: Number.NaN,
          cacheReadInputTokens: Number.POSITIVE_INFINITY,
        },
        costUsd: 0.25,
        providerCostUsd: -1,
        costCredits: Number.POSITIVE_INFINITY,
        childRunAudit: {
          status: "completed",
          steps: -1,
          durationMs: Number.NaN,
        },
      }),
      {
        usage: { inputTokens: 10 },
        childRunAudit: { status: "completed" },
      },
    );
  });

  it("keeps credits and provider costs without adding deprecated USD fields", () => {
    const billing = {
      costCredits: 0.25,
      providerInputCostUsd: 0.001,
      providerOutputCostUsd: 0.0005,
      providerCostUsd: 0.0015,
    };
    const normalized = normalizeChatMessageMetadata({ ...billing });
    assertEquals(normalized, billing);
    assertEquals(getMessageMetadataSchema().parse(normalized), billing);
  });

  it("reads old chat metadata and still rejects unrelated unknown fields", () => {
    const saved = { ...legacyCharges, costUsd: 0.1, costCredits: 4, providerCostUsd: 0.02 };
    const schema = getMessageMetadataSchema();
    assertEquals(schema.parse(saved), { costCredits: 4, providerCostUsd: 0.02 });
    assertEquals(schema.safeParse({ ...saved, unexpected: 1 }).success, false);
  });

  it("drops deprecated Veryfront USD charges but keeps credits, source, and provider costs", () => {
    assertEquals(
      normalizeChatMessageMetadata({
        billableInputTokens: 10,
        billableOutputTokens: 7,
        costUsd: 0.0025,
        providerInputCostUsd: 0.001,
        providerOutputCostUsd: 0.0005,
        providerCostUsd: 0.0015,
        ...legacyCharges,
        costCredits: 19,
        costSource: "gateway",
        billingMode: "deferred",
        usageCaptureStatus: "complete",
      }),
      {
        billableInputTokens: 10,
        billableOutputTokens: 7,
        providerInputCostUsd: 0.001,
        providerOutputCostUsd: 0.0005,
        providerCostUsd: 0.0015,
        costCredits: 19,
        costSource: "gateway",
        billingMode: "deferred",
        usageCaptureStatus: "complete",
      },
    );
  });

  it("drops invalid billing enum members and token counts", () => {
    assertEquals(
      normalizeChatMessageMetadata({
        billingMode: "bogus",
        usageCaptureStatus: "bogus",
        costSource: "bogus",
        billableInputTokens: 1.5,
        billableOutputTokens: -1,
      }),
      {},
      "invalid enum members and fractional or negative token counts must be dropped",
    );
  });

  it("returns undefined when extracting empty metadata", () => {
    assertEquals(extractChatMessageMetadata(null), undefined);
    assertEquals(extractChatMessageMetadata({ ignored: true }), undefined);
  });

  it("builds stream chunk metadata from finish usage", () => {
    assertEquals(
      buildChatStreamChunkMessageMetadata({
        agentId: "agent-1",
        agentName: "Support Agent",
        agentAvatarUrl: "https://cdn.example.com/agents/support.svg",
        modelId: "openai/gpt-5.4",
        runId: "run-1",
        streamingMessageId: "msg-1",
        part: {
          type: "finish",
          totalUsage: {
            inputTokens: 4,
            outputTokens: 6,
            inputTokenDetails: {
              cacheWriteTokens: 2,
              cacheReadTokens: 3,
            },
            outputTokenDetails: {
              reasoningTokens: 1,
            },
            costCredits: 0.123,
            costSource: "gateway",
            ...legacyCharges,
          },
        },
      }),
      {
        agentId: "agent-1",
        agentName: "Support Agent",
        agentAvatarUrl: "https://cdn.example.com/agents/support.svg",
        modelId: "openai/gpt-5.4",
        runId: "run-1",
        streamingMessageId: "msg-1",
        usage: {
          inputTokens: 4,
          outputTokens: 6,
          reasoningTokens: 1,
          cachedInputTokens: 3,
          cacheCreationInputTokens: 2,
          cacheReadInputTokens: 3,
        },
        costCredits: 0.123,
        costSource: "gateway",
      },
    );
  });

  it("carries the one-hour cache-write share from finish usage into message usage", () => {
    const metadata = buildChatStreamChunkMessageMetadata({
      agentId: "agent-1",
      modelId: "anthropic/claude-sonnet-4-6",
      part: {
        type: "finish",
        totalUsage: {
          inputTokens: 4,
          outputTokens: 6,
          inputTokenDetails: { cacheWriteTokens: 1000 },
          cacheCreation1hInputTokens: 600,
        },
      },
    });
    assertEquals(metadata?.usage?.cacheCreationInputTokens, 1000);
    assertEquals(metadata?.usage?.cacheCreation1hInputTokens, 600);

    const unreported = buildChatStreamChunkMessageMetadata({
      agentId: "agent-1",
      modelId: "anthropic/claude-sonnet-4-6",
      part: {
        type: "finish",
        totalUsage: { inputTokens: 4, inputTokenDetails: { cacheWriteTokens: 1000 } },
      },
    });
    assertEquals(unreported?.usage?.cacheCreationInputTokens, 1000);
    assertEquals("cacheCreation1hInputTokens" in (unreported?.usage ?? {}), false);
  });

  it("keeps the one-hour cache-write share only beside a valid total, capped at it", () => {
    const shareFor = (totalUsage: Record<string, unknown>) =>
      buildChatStreamChunkMessageMetadata({
        agentId: "agent-1",
        modelId: "anthropic/claude-sonnet-4-6",
        part: { type: "finish", totalUsage: { inputTokens: 4, ...totalUsage } },
      })?.usage?.cacheCreation1hInputTokens;

    assertEquals(shareFor({ cacheCreation1hInputTokens: 600 }), undefined);
    assertEquals(
      shareFor({ inputTokenDetails: { cacheWriteTokens: 1.5 }, cacheCreation1hInputTokens: 1 }),
      undefined,
    );
    assertEquals(
      shareFor({ cacheCreationInputTokens: -1, cacheCreation1hInputTokens: 1 }),
      undefined,
    );
    assertEquals(
      shareFor({ cacheCreationInputTokens: 1000, cacheCreation1hInputTokens: 1.5 }),
      undefined,
    );
    assertEquals(
      shareFor({ cacheCreationInputTokens: 500, cacheCreation1hInputTokens: 600 }),
      500,
    );
  });

  it("normalizes lifecycle UI chunks onto canonical message metadata", () => {
    assertEquals(
      normalizeChatUiMessageChunk({
        type: "start",
        messageId: "msg-1",
        messageMetadata: {
          createdAt: "2026-04-23T00:00:00Z",
          usage: { inputTokens: 1 },
        },
      }),
      {
        type: "start",
        messageId: "msg-1",
        messageMetadata: {
          createdAt: "2026-04-23T00:00:00Z",
          usage: { inputTokens: 1 },
        },
      },
    );

    assertEquals(
      normalizeChatUiMessageChunk({
        type: "message-metadata",
        messageMetadata: { modelId: "openai/gpt-5.4", invalid: true },
      }),
      {
        type: "message-metadata",
        messageMetadata: { modelId: "openai/gpt-5.4" },
      },
    );
  });

  it("dedupes replayed text chunks without losing new content", async () => {
    const result = await collect(dedupeChatUiMessageChunks(toStream([
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Hello" },
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Hello" },
      { type: "text-delta", id: "msg-1", delta: " world" },
      { type: "text-end", id: "msg-1" },
    ])));

    assertEquals(result, [
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Hello" },
      { type: "text-delta", id: "msg-1", delta: " world" },
      { type: "text-end", id: "msg-1" },
    ]);
  });

  it("starts a replacement segment when replayed text diverges", async () => {
    const result = await collect(dedupeChatUiMessageChunks(toStream([
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Created the assistant." },
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Created the " },
      { type: "text-delta", id: "msg-1", delta: "workflow." },
      { type: "text-end", id: "msg-1" },
    ])));

    assertEquals(result, [
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Created the assistant." },
      { type: "text-end", id: "msg-1" },
      { type: "text-start", id: "msg-1:replacement:1" },
      { type: "text-delta", id: "msg-1:replacement:1", delta: "Created the workflow." },
      { type: "text-end", id: "msg-1:replacement:1" },
    ]);
  });

  it("keeps content-addressed replacement chunks on one block identity", async () => {
    const result = await collect(dedupeChatUiMessageChunks(toStream([
      { type: "text-start", id: "msg-1", contentId: "text-0" },
      {
        type: "text-delta",
        id: "msg-1",
        contentId: "text-0",
        delta: "Created the assistant.",
      },
      { type: "text-start", id: "msg-1", contentId: "text-0" },
      { type: "text-delta", id: "msg-1", contentId: "text-0", delta: "Created the " },
      { type: "text-delta", id: "msg-1", contentId: "text-0", delta: "workflow." },
      { type: "text-end", id: "msg-1", contentId: "text-0" },
    ])));

    assertEquals(result, [
      { type: "text-start", id: "msg-1", contentId: "text-0" },
      {
        type: "text-delta",
        id: "msg-1",
        contentId: "text-0",
        delta: "Created the assistant.",
      },
      { type: "text-end", id: "msg-1", contentId: "text-0" },
      { type: "text-start", id: "msg-1", contentId: "text-0:replacement:1" },
      {
        type: "text-delta",
        id: "msg-1",
        contentId: "text-0:replacement:1",
        delta: "Created the workflow.",
      },
      { type: "text-end", id: "msg-1", contentId: "text-0:replacement:1" },
    ]);
  });

  it("starts a complete replacement after a closed segment is extended", async () => {
    const result = await collect(dedupeChatUiMessageChunks(toStream([
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Created the assistant." },
      { type: "text-end", id: "msg-1" },
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Created the assistant. It is ready." },
      { type: "text-end", id: "msg-1" },
    ])));

    assertEquals(result, [
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Created the assistant." },
      { type: "text-end", id: "msg-1" },
      { type: "text-start", id: "msg-1:replacement:1" },
      {
        type: "text-delta",
        id: "msg-1:replacement:1",
        delta: "Created the assistant. It is ready.",
      },
      { type: "text-end", id: "msg-1:replacement:1" },
    ]);
  });

  it("preserves reasoning end metadata on a divergent replacement", async () => {
    const result = await collect(dedupeChatUiMessageChunks(toStream([
      { type: "reasoning-start", id: "reasoning-1" },
      { type: "reasoning-delta", id: "reasoning-1", delta: "Plan A" },
      { type: "reasoning-start", id: "reasoning-1" },
      { type: "reasoning-delta", id: "reasoning-1", delta: "Plan B" },
      { type: "reasoning-end", id: "reasoning-1", signature: "signed" },
    ])));

    assertEquals(result, [
      { type: "reasoning-start", id: "reasoning-1" },
      { type: "reasoning-delta", id: "reasoning-1", delta: "Plan A" },
      { type: "reasoning-end", id: "reasoning-1" },
      { type: "reasoning-start", id: "reasoning-1:replacement:1" },
      { type: "reasoning-delta", id: "reasoning-1:replacement:1", delta: "Plan B" },
      { type: "reasoning-end", id: "reasoning-1:replacement:1", signature: "signed" },
    ]);
  });

  it("normalizes a hosted UI stream with metadata and replay dedupe", async () => {
    const result = await collect(normalizeChatUiMessageStream(toStream([
      { type: "start", messageId: "msg-1", messageMetadata: { agentId: "agent-1" } },
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Hello" },
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Hello" },
      { type: "text-delta", id: "msg-1", delta: " world" },
      { type: "text-end", id: "msg-1" },
      { type: "finish", finishReason: "stop", messageMetadata: { usage: { inputTokens: 1 } } },
    ])));

    assertEquals(result, [
      { type: "start", messageId: "msg-1", messageMetadata: { agentId: "agent-1" } },
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "Hello" },
      { type: "text-delta", id: "msg-1", delta: " world" },
      { type: "text-end", id: "msg-1" },
      { type: "finish", finishReason: "stop", messageMetadata: { usage: { inputTokens: 1 } } },
    ]);
  });
});
