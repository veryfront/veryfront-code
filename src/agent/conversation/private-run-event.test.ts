import { buildEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import { MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES } from "./run-event-limits.ts";
import { VeryfrontError } from "#veryfront/errors";
import { assertEquals, assertInstanceOf } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  DurableRunEventPersistenceError,
  isPrivateConversationRunEvent,
} from "./private-run-event.ts";

describe("agent/conversation/private-run-event", () => {
  it("recognizes only well-shaped private provider replay checkpoint events", () => {
    const checkpoint = {
      type: "AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED",
      version: 1,
      messageId: "assistant-message-1",
      provider: "anthropic",
      providerBlocks: [{
        type: "provider-block",
        provider: "anthropic",
        block: { type: "thinking", thinking: "", signature: "test-signature" },
      }],
      providerBlockPositions: [0],
      providerMessageBlockCounts: [1],
      totalPartCount: 1,
      elapsedMs: 42,
      emittedAt: 1_786_866_357_364,
    };

    assertEquals(isPrivateConversationRunEvent(checkpoint), true);
    assertEquals(
      isPrivateConversationRunEvent({
        ...checkpoint,
        providerBlocks: [{
          ...checkpoint.providerBlocks[0],
          provider: "openai-responses",
        }],
      }),
      false,
    );
  });

  it("still classifies the pre-rename spellings as private, so they can never reach a public append", () => {
    // Read compatibility: an older producer may still hand this boundary the
    // spelling used before the past-tense rename. Treating it as public would
    // leak model context into the public event sequence.
    assertEquals(
      isPrivateConversationRunEvent({ type: "AGENT_RUN_MODEL_CALL_CONTEXT", messages: [] }),
      true,
    );
    assertEquals(
      isPrivateConversationRunEvent({
        type: "AGENT_RUN_PROVIDER_REPLAY_CHECKPOINT",
        version: 1,
        messageId: "assistant-message-1",
        provider: "anthropic",
        providerBlocks: [{
          type: "provider-block",
          provider: "anthropic",
          block: { type: "thinking", thinking: "", signature: "test-signature" },
        }],
        providerBlockPositions: [0],
        totalPartCount: 1,
      }),
      true,
    );
  });

  it("accepts strict assistant replay metadata only on assistant messages", () => {
    const event = (role: string, providerMetadata: unknown) => ({
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      messages: [{ role, content: [{ type: "text", text: "Continue" }], providerMetadata }],
    });
    assertEquals(
      isPrivateConversationRunEvent(
        event("assistant", {
          anthropic: {
            rawAssistantMessages: [[{
              type: "tool_use",
              id: "child",
              name: "invoke_agent",
              input: { value: null, enabled: false, count: 0 },
            }]],
          },
        }),
      ),
      true,
    );
    for (
      const metadata of [null, [], "invalid", 1, { value: NaN }, { value: () => 1 }, { value: 1n }]
    ) {
      assertEquals(isPrivateConversationRunEvent(event("assistant", metadata)), false);
    }
    for (const role of ["user", "tool", "system"]) {
      assertEquals(isPrivateConversationRunEvent(event(role, {})), false);
    }
    let reads = 0;
    const withGetter = event("assistant", {});
    Object.defineProperty(withGetter.messages[0], "providerMetadata", {
      enumerable: true,
      get() {
        reads += 1;
        return {};
      },
    });
    assertEquals(isPrivateConversationRunEvent(withGetter), false);
    assertEquals(reads, 0);
  });

  it("validates exact embedding captures without generation messages or metadata", () => {
    const embedding = buildEmbeddingCallDescriptor(
      "google",
      "gemini-embedding-001",
      JSON.stringify({ content: { parts: [{ text: "Synthetic document" }] } }),
    );
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      kind: "embedding",
      modelCallId: "11111111-1111-4111-8111-111111111111",
      model: { id: embedding.model, modelProvider: embedding.provider },
      embedding,
      elapsedMs: 42,
      emittedAt: 1_786_866_357_364,
    };
    assertEquals(isPrivateConversationRunEvent(event), true);
    for (
      const invalid of [
        { ...event, modelCallId: "caller-selected" },
        { ...event, kind: "generation" },
        { ...event, messages: [] },
        { ...event, tools: [] },
        { ...event, request: {} },
        { ...event, model: { ...event.model, id: "other" } },
        { ...event, model: { ...event.model, modelProvider: "openai" } },
        { ...event, model: { ...event.model, extra: true } },
        { ...event, embedding: { ...embedding, requestSha256: "f".repeat(64) } },
        { ...event, embedding: { ...embedding, extra: true } },
        { ...event, type: "AGENT_RUN_MODEL_CALL_CONTEXT" },
        { ...event, extra: true },
        { ...event, [Symbol("hidden")]: true },
        { ...event, elapsedMs: -1 },
      ]
    ) assertEquals(isPrivateConversationRunEvent(invalid), false);
    let reads = 0;
    const accessor = Object.defineProperty({ ...event }, "embedding", {
      enumerable: true,
      get() {
        reads++;
        return embedding;
      },
    });
    assertEquals(isPrivateConversationRunEvent(accessor), false);
    assertEquals(reads, 0);
  });

  it("refuses an oversized embedding capture without changing its body", () => {
    const embedding = buildEmbeddingCallDescriptor(
      "google",
      "gemini-embedding-001",
      JSON.stringify({
        content: { parts: [{ text: "x".repeat(MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES) }] },
      }),
    );
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      kind: "embedding",
      modelCallId: "11111111-1111-4111-8111-111111111111",
      model: { id: embedding.model, modelProvider: embedding.provider },
      embedding,
    };
    assertEquals(isPrivateConversationRunEvent(event), false);
    assertEquals(event.embedding, embedding);
  });

  it("recognizes only well-shaped private model-call context events", () => {
    assertEquals(
      isPrivateConversationRunEvent({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        modelCallId: "11111111-1111-4111-8111-111111111111",
        messages: [],
      }),
      true,
    );
    assertEquals(
      isPrivateConversationRunEvent({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        messages: [],
      }),
      true,
    );
    assertEquals(
      isPrivateConversationRunEvent({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        model: { id: "veryfront-cloud/anthropic/claude-sonnet-4-6", modelProvider: "anthropic" },
        request: {
          maxOutputTokens: 4096,
          reasoning: { enabled: true, budgetTokens: 2048 },
          responseFormat: {
            type: "json_schema",
            name: "result",
            schema: { type: "object", properties: { answer: { type: "string" } } },
            strict: true,
          },
        },
        messages: [],
        tools: [],
        elapsedMs: 42,
        emittedAt: 1_786_866_357_364,
      }),
      true,
    );
    assertEquals(
      isPrivateConversationRunEvent({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        messages: [{
          role: "system",
          content: "Cache safely.",
          providerOptions: {
            anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
          },
        }],
      }),
      true,
    );

    for (
      const value of [
        [],
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          modelCallId: "caller-selected",
          messages: [],
        },
        Object.defineProperty(
          { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", messages: [] },
          "modelCallId",
          { enumerable: true, get: () => "11111111-1111-4111-8111-111111111111" },
        ),
        { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" },
        { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", messages: {} },
        { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", messages: [], tools: {} },
        { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", messages: [], model: { id: 1 } },
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [],
          model: { id: "x", provider: "anthropic" },
        },
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [],
          request: { reasoning: { arbitrary: true } },
        },
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [],
          request: { responseFormat: { type: "json_schema", name: "result" } },
        },
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [{
            role: "system",
            content: "Do not persist provider secrets.",
            providerOptions: {
              anthropic: {
                cacheControl: { type: "ephemeral" },
                apiKey: "secret",
              },
            },
          }],
        },
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [{
            role: "system",
            content: "Reject unsupported cache policy.",
            providerOptions: {
              anthropic: { cacheControl: { type: "ephemeral", ttl: "2h" } },
            },
          }],
        },
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [{
            role: "assistant",
            content: [{
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "lookup",
              input: undefined,
            }],
          }],
        },
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [{
            role: "tool",
            content: [{
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "lookup",
              output: { type: "json", value: undefined },
            }],
          }],
        },
        {
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [],
          tools: [{
            type: "function",
            name: "lookup",
            inputSchema: undefined,
          }],
        },
        { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", messages: [], emittedAt: 1.5 },
        { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", messages: [], contextId: "legacy" },
        { type: "TEXT_MESSAGE_CONTENT", messages: [] },
      ]
    ) {
      assertEquals(isPrivateConversationRunEvent(value), false);
    }
  });

  it("does not invoke accessors while checking private event shape", () => {
    let reads = 0;
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      messages: [],
    };
    Object.defineProperty(event, "tools", {
      enumerable: true,
      get() {
        reads += 1;
        return [];
      },
    });

    assertEquals(isPrivateConversationRunEvent(event), false);
    assertEquals(reads, 0);
  });

  it("requires reasoning effort to be a literal allowed string", () => {
    let coercions = 0;
    const effort = {
      toString() {
        coercions += 1;
        return "high";
      },
    };

    assertEquals(
      isPrivateConversationRunEvent({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        messages: [],
        request: { reasoning: { effort } },
      }),
      false,
    );
    assertEquals(coercions, 0);
  });

  it("uses the registered VeryfrontError slug for persistence failures", () => {
    const error = new DurableRunEventPersistenceError("mirror unavailable");

    assertInstanceOf(error, DurableRunEventPersistenceError);
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "durable-run-event-persistence-failed");
    assertEquals(error.category, "AGENT");
    assertEquals(error.detail, "mirror unavailable");
  });
});

it("private model request validates parallel tool control strictly", () => {
  const event = { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", messages: [] };
  for (const value of [false, true]) {
    assertEquals(
      isPrivateConversationRunEvent({ ...event, request: { parallelToolCalls: value } }),
      true,
    );
  }
  for (const value of ["false", 0, null, {}, []]) {
    assertEquals(
      isPrivateConversationRunEvent({ ...event, request: { parallelToolCalls: value } }),
      false,
    );
  }
  assertEquals(
    isPrivateConversationRunEvent({
      ...event,
      request: { parallelToolCalls: false, unknown: true },
    }),
    false,
  );
});

it("private model request accepts only a no-tool or a named tool choice", () => {
  const event = { type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED", messages: [] };
  for (const value of ["none", { type: "tool", toolName: "veryfront__search_knowledge" }]) {
    assertEquals(
      isPrivateConversationRunEvent({ ...event, request: { toolChoice: value } }),
      true,
    );
  }
  for (
    const value of [
      "required",
      "auto",
      "NONE",
      { type: "none" },
      null,
      {},
      { type: "tool" },
      { type: "tool", toolName: "" },
      { type: "tool", toolName: 1 },
      { type: "tool", toolName: "lookup", extra: true },
      { type: "function", toolName: "lookup" },
    ]
  ) {
    assertEquals(
      isPrivateConversationRunEvent({ ...event, request: { toolChoice: value } }),
      false,
    );
  }
});

it("validates complete native provider records as bounded JSON objects", () => {
  const event = {
    type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
    messages: [],
    request: { providerOptions: { arbitrary: { nested: [null, true, 2, "value"] } } },
  };
  assertEquals(isPrivateConversationRunEvent(event), true);
  for (
    const providerOptions of [{ arbitrary: [] }, { arbitrary: null }, {
      arbitrary: { bad: undefined },
    }, { arbitrary: { bad: NaN } }]
  ) {
    assertEquals(isPrivateConversationRunEvent({ ...event, request: { providerOptions } }), false);
  }
  let reads = 0;
  const request = Object.defineProperty({}, "providerOptions", {
    enumerable: true,
    get() {
      reads++;
      return {};
    },
  });
  assertEquals(isPrivateConversationRunEvent({ ...event, request }), false);
  assertEquals(reads, 0);
});
