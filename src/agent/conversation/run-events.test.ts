import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertMatch,
  assertNotEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  ConversationRunEventEncoder,
  conversationRunEventTypes,
  encodeConversationRunEvents,
  normalizeEncodedConversationRunEvents,
  serializeConversationToolResultContent,
} from "./run-events.ts";
import {
  getConversationRunEventJsonByteLength,
  MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
} from "./run-event-normalization.ts";

function requireStepId(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected stepId");
  assertMatch(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  return value;
}

describe("agent/conversation-run-events", () => {
  it("keeps a transport-only manual pause out of durable events", () => {
    const encoder = new ConversationRunEventEncoder();
    encoder.encode({ type: "start", messageId: "msg-1" });
    assertEquals(encoder.encode({ type: "data-veryfront.manual_pause", data: {} }), []);
    assertEquals(encoder.encode({ type: "text-start", id: "text-1" }), [{
      type: "TEXT_MESSAGE_START",
      messageId: "msg-1",
      contentId: "text-1",
      role: "assistant",
    }]);
  });

  it("stores a textual rendering for tool output JSON cannot encode", () => {
    // `JSON.stringify` returns `undefined` rather than throwing for a top-level
    // function or symbol, so an unguarded encode would store no content at all.
    const fromFunction = serializeConversationToolResultContent(() => "hidden");
    assertEquals(
      typeof fromFunction.content,
      "string",
      "a function result must still store a string content value",
    );
    assertEquals(
      fromFunction.contentEncoding,
      "text",
      "an unencodable function result must be marked text so replay never decodes it",
    );

    const fromSymbol = serializeConversationToolResultContent(Symbol("tool"));
    assertEquals(
      fromSymbol.content,
      "Symbol(tool)",
      "a symbol result must store its textual rendering",
    );
    assertEquals(
      fromSymbol.contentEncoding,
      "text",
      "an unencodable symbol result must be marked text so replay never decodes it",
    );
  });

  it("captures active message ids from start events", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(encoder.encode({ type: "start", messageId: "msg-1" }), []);
    assertEquals(
      encoder.encode({ type: "tool-output-available", toolCallId: "tc-1", output: "ok" }),
      [{
        type: conversationRunEventTypes.toolCallResult,
        messageId: "msg-1:tool:tc-1",
        parentMessageId: "msg-1",
        toolCallId: "tc-1",
        content: "ok",
        role: "tool",
        isError: false,
      }],
    );
  });

  it("marks JSON-shaped string tool outputs as text in durable events", () => {
    const encoder = new ConversationRunEventEncoder();

    for (const output of ["null", "42", '{"ok":true}']) {
      assertEquals(
        encoder.encode({ type: "tool-output-available", toolCallId: "tc-1", output }),
        [{
          type: conversationRunEventTypes.toolCallResult,
          messageId: "tool:tc-1",
          toolCallId: "tc-1",
          content: output,
          contentEncoding: "text",
          role: "tool",
          isError: false,
        }],
      );
    }
  });

  it("keeps structured tool outputs in the legacy JSON durable representation", () => {
    const encoder = new ConversationRunEventEncoder();

    assertEquals(
      encoder.encode({
        type: "tool-output-available",
        toolCallId: "tc-1",
        output: { ok: true },
      }),
      [{
        type: conversationRunEventTypes.toolCallResult,
        messageId: "tool:tc-1",
        toolCallId: "tc-1",
        content: '{"ok":true}',
        role: "tool",
        isError: false,
      }],
    );
  });

  it("flags an error-shaped tool output as an error and a deferred OAuth action as a success", () => {
    // Child-fork and hosted mirror streams forward tool results as tool-output-available
    // without classifying them. The API never overrules an explicit flag, so the encoder
    // must judge the output itself rather than call every result a success.
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({
        type: "tool-output-available",
        toolCallId: "tc-1",
        output: { error: "tool_error", message: "Requested entity was not found" },
      })[0]?.isError,
      true,
    );
    assertEquals(
      encoder.encode({
        type: "tool-output-available",
        toolCallId: "tc-2",
        output: {
          error: "authentication_required",
          integration: "gmail",
          connectUrl: "https://example.com/connect",
        },
      })[0]?.isError,
      false,
    );
  });

  it("flags provider error and serialized error outputs as errors", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({
        type: "tool-output-available",
        toolCallId: "tc-1",
        output: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
      })[0]?.isError,
      true,
    );
    assertEquals(
      encoder.encode({
        type: "tool-output-available",
        toolCallId: "tc-2",
        output: '{"error":"tool_error","message":"Requested entity was not found"}',
      })[0]?.isError,
      true,
    );
  });

  it("keeps the provider verdict on a provider-executed result and classifies forwarded ones", () => {
    // The live adapter sends a failed provider result as tool-output-error, so a
    // provider-executed tool-output-available is a success whatever its data holds.
    const encoder = new ConversationRunEventEncoder();
    const output = { error: "result metadata", answer: 42 };
    assertEquals(
      encoder.encode({
        type: "tool-output-available",
        toolCallId: "tc-1",
        output,
        providerExecuted: true,
      })[0]?.isError,
      false,
    );
    assertEquals(
      encoder.encode({ type: "tool-output-available", toolCallId: "tc-2", output })[0]?.isError,
      true,
    );
    assertEquals(
      encoder.encode({
        type: "tool-output-available",
        toolCallId: "tc-3",
        output: '{"error":"not_found"}',
        providerExecuted: true,
      })[0]?.isError,
      false,
    );
  });

  it("encodes text and reasoning events", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({ type: "text-start", id: "msg-1" })[0]?.type,
      conversationRunEventTypes.textMessageStart,
    );
    assertEquals(
      encoder.encode({ type: "text-delta", id: "msg-1", delta: "hello" })[0]?.delta,
      "hello",
    );
    assertEquals(
      encoder.encode({ type: "reasoning-start", id: "r-1" })[0]?.type,
      conversationRunEventTypes.reasoningMessageStart,
    );
    assertEquals(
      encoder.encode({ type: "reasoning-delta", id: "r-1", delta: "think" })[0]?.type,
      conversationRunEventTypes.reasoningMessageContent,
    );
  });

  it("encodes model step lifecycle events for durable replay", () => {
    const encoder = new ConversationRunEventEncoder();

    const firstStart = encoder.encode({ type: "start-step" })[0];
    assertEquals(firstStart?.type, conversationRunEventTypes.stepStarted);
    assertEquals(firstStart?.stepName, "step-1");
    const firstStepId = requireStepId(firstStart?.stepId);

    assertEquals(encoder.encode({ type: "finish-step" }), [{
      type: conversationRunEventTypes.stepFinished,
      stepName: "step-1",
      stepId: firstStepId,
    }]);

    const secondStart = encoder.encode({ type: "start-step" })[0];
    assertEquals(secondStart?.type, conversationRunEventTypes.stepStarted);
    assertEquals(secondStart?.stepName, "step-2");
    const secondStepId = requireStepId(secondStart?.stepId);
    assertNotEquals(secondStepId, firstStepId, "each step occurrence needs a distinct id");

    assertEquals(encoder.encode({ type: "finish-step" }), [{
      type: conversationRunEventTypes.stepFinished,
      stepName: "step-2",
      stepId: secondStepId,
    }]);
  });

  it("encodes trusted runtime observations with supplied step identity", () => {
    const encoder = new ConversationRunEventEncoder();
    const stepId = "11111111-1111-4111-8111-111111111111";
    const messageSpanId = "22222222-2222-4222-8222-222222222222";

    assertEquals(
      encoder.encodeObserved(
        { type: "start-step" },
        { version: 1, kind: "step_started", stepId },
      ),
      [{ type: conversationRunEventTypes.stepStarted, stepName: "step-1", stepId }],
    );
    assertEquals(
      encoder.encodeObserved(
        { type: "text-delta", id: "outer-message", delta: "hello" },
        { version: 1, kind: "step_message", stepId, messageSpanId },
      ),
      [{
        type: conversationRunEventTypes.textMessageContent,
        messageId: "outer-message",
        contentId: "text:0",
        delta: "hello",
      }],
    );
    assertEquals(
      encoder.encodeObserved(
        { type: "finish-step" },
        { version: 1, kind: "step_ended", stepId },
      ),
      [{ type: conversationRunEventTypes.stepFinished, stepName: "step-1", stepId }],
    );
  });

  it("keeps delayed observed step ends attached to their original step names", () => {
    const encoder = new ConversationRunEventEncoder();
    const firstStepId = "11111111-1111-4111-8111-111111111111";
    const secondStepId = "22222222-2222-4222-8222-222222222222";
    const firstMessageSpanId = "33333333-3333-4333-8333-333333333333";
    const secondMessageSpanId = "44444444-4444-4444-8444-444444444444";

    assertEquals(
      encoder.encodeObserved(
        { type: "start-step" },
        { version: 1, kind: "step_started", stepId: firstStepId },
      ),
      [{ type: conversationRunEventTypes.stepStarted, stepName: "step-1", stepId: firstStepId }],
    );
    assertEquals(
      encoder.encodeObserved(
        { type: "text-delta", id: "outer-message", delta: "first" },
        {
          version: 1,
          kind: "step_message",
          stepId: firstStepId,
          messageSpanId: firstMessageSpanId,
        },
      ),
      [{
        type: conversationRunEventTypes.textMessageContent,
        messageId: "outer-message",
        contentId: "text:0",
        delta: "first",
      }],
    );
    assertEquals(
      encoder.encodeObserved(
        { type: "start-step" },
        { version: 1, kind: "step_started", stepId: secondStepId },
      ),
      [{ type: conversationRunEventTypes.stepStarted, stepName: "step-2", stepId: secondStepId }],
    );
    assertEquals(
      encoder.encodeObserved(
        { type: "text-delta", id: "outer-message", delta: "second" },
        {
          version: 1,
          kind: "step_message",
          stepId: secondStepId,
          messageSpanId: secondMessageSpanId,
        },
      ),
      [{
        type: conversationRunEventTypes.textMessageContent,
        messageId: "outer-message",
        contentId: "text:0",
        delta: "second",
      }],
    );

    assertEquals(
      encoder.encodeObserved(
        { type: "finish-step" },
        { version: 1, kind: "step_ended", stepId: firstStepId },
      ),
      [{ type: conversationRunEventTypes.stepFinished, stepName: "step-1", stepId: firstStepId }],
    );
    assertEquals(
      encoder.encodeObserved(
        { type: "finish-step" },
        { version: 1, kind: "step_ended", stepId: secondStepId },
      ),
      [{ type: conversationRunEventTypes.stepFinished, stepName: "step-2", stepId: secondStepId }],
    );
  });

  it("omits stepId on orphan finish events instead of inventing identity", () => {
    const encoder = new ConversationRunEventEncoder();

    assertEquals(encoder.encode({ type: "finish-step" }), [{
      type: conversationRunEventTypes.stepFinished,
      stepName: "step-1",
    }]);
  });

  it("encodes text block ids as content ids when a durable message id is active", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(encoder.encode({ type: "start", messageId: "assistant-1" }), []);
    assertEquals(encoder.encode({ type: "text-start", id: "block-1" }), [{
      type: conversationRunEventTypes.textMessageStart,
      messageId: "assistant-1",
      contentId: "block-1",
      role: "assistant",
    }]);
    assertEquals(encoder.encode({ type: "text-delta", id: "block-1", delta: "hello" }), [{
      type: conversationRunEventTypes.textMessageContent,
      messageId: "assistant-1",
      contentId: "block-1",
      delta: "hello",
    }]);
    assertEquals(encoder.encode({ type: "text-end", id: "block-1" }), [{
      type: conversationRunEventTypes.textMessageEnd,
      messageId: "assistant-1",
      contentId: "block-1",
    }]);
  });

  it("encodes reasoning segments as ordinal content ids under the active assistant message", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(encoder.encode({ type: "start", messageId: "assistant-1" }), []);
    assertEquals(encoder.encode({ type: "reasoning-start", id: "reasoning-1" }), [{
      type: conversationRunEventTypes.reasoningMessageStart,
      messageId: "assistant-1",
      contentId: "assistant-1:reasoning:0",
      role: "assistant",
    }]);
    assertEquals(encoder.encode({ type: "reasoning-delta", id: "reasoning-1", delta: "think" }), [{
      type: conversationRunEventTypes.reasoningMessageContent,
      messageId: "assistant-1",
      contentId: "assistant-1:reasoning:0",
      delta: "think",
    }]);
    assertEquals(encoder.encode({ type: "reasoning-end", id: "reasoning-1" }), [{
      type: conversationRunEventTypes.reasoningMessageEnd,
      messageId: "assistant-1",
      contentId: "assistant-1:reasoning:0",
    }]);
  });

  // Providers restart their block ids (`thinking-0`) every step, so the provider id
  // alone collides across a multi-step run. The ordinal is the span id veryfront-api
  // derives (`message:<id>:reasoning:<n>`) and the live AG-UI encoder emits.
  it("drops an orphan reasoning end without consuming an ordinal", () => {
    const encoder = new ConversationRunEventEncoder();
    encoder.encode({ type: "start", messageId: "assistant-1" });
    assertEquals(encoder.encode({ type: "reasoning-end", id: "thinking-0" }), []);
    assertEquals(
      encoder.encode({ type: "reasoning-start", id: "thinking-0" })[0]?.contentId,
      "assistant-1:reasoning:0",
    );
  });

  it("numbers reasoning segments across steps even when the provider id repeats", () => {
    const encoder = new ConversationRunEventEncoder();
    encoder.encode({ type: "start", messageId: "assistant-1" });
    const contentIds = [0, 1].flatMap(() => [
      ...encoder.encode({ type: "reasoning-start", id: "thinking-0" }),
      ...encoder.encode({ type: "reasoning-delta", id: "thinking-0", delta: "x" }),
      ...encoder.encode({ type: "reasoning-end", id: "thinking-0" }),
    ]).map((event) => event.contentId);
    assertEquals(contentIds, [
      "assistant-1:reasoning:0",
      "assistant-1:reasoning:0",
      "assistant-1:reasoning:0",
      "assistant-1:reasoning:1",
      "assistant-1:reasoning:1",
      "assistant-1:reasoning:1",
    ]);
  });

  it("encodes tool input availability with args when not previously streamed", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({
        type: "tool-input-available",
        toolCallId: "tc-1",
        toolName: "bash",
        input: { command: "ls" },
      }),
      [
        {
          type: conversationRunEventTypes.toolCallArgs,
          toolCallId: "tc-1",
          delta: '{"command":"ls"}',
        },
        { type: conversationRunEventTypes.toolCallEnd, toolCallId: "tc-1" },
      ],
    );
  });

  it("skips repeated args when input was already streamed", () => {
    const encoder = new ConversationRunEventEncoder();
    encoder.encode({ type: "tool-input-delta", toolCallId: "tc-1", inputTextDelta: '{"cmd"' });
    assertEquals(
      encoder.encode({
        type: "tool-input-available",
        toolCallId: "tc-1",
        toolName: "bash",
        input: { command: "ls" },
      }),
      [{ type: conversationRunEventTypes.toolCallEnd, toolCallId: "tc-1" }],
    );
  });

  it("encodes tool errors and denial as tool results", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({ type: "tool-output-error", toolCallId: "tc-1", errorText: "fail" })[0]
        ?.isError,
      true,
    );
    assertEquals(
      encoder.encode({ type: "tool-output-denied", toolCallId: "tc-1" })[0]?.content,
      "Tool output denied",
    );
  });

  it("encodes native data-* chunks as native durable records", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({
        type: "data-tool-call-status",
        data: { toolCallId: "tc-1", toolCallName: "create_file", status: "pending_input" },
      }),
      [
        {
          type: conversationRunEventTypes.toolCallStatusChanged,
          toolCallId: "tc-1",
          status: "pending_input",
          toolCallName: "create_file",
        },
      ],
    );
  });

  it("carries tool result, error, and argument fields through a native tool-call-status record", () => {
    // The legacy `Custom` wrapper passed the whole value through unchanged, and
    // src/eval/agent-service.ts's applyToolCallStatusEvent still reads these
    // fields off the native record when a standard tool result is absent.
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({
        type: "data-tool-call-status",
        data: {
          toolCallId: "tc-1",
          toolCallName: "write",
          status: "completed",
          arguments: { path: "file.txt" },
          result: { ok: false },
          error: { message: "write denied" },
          exitCode: 1,
        },
      }),
      [
        {
          type: conversationRunEventTypes.toolCallStatusChanged,
          toolCallId: "tc-1",
          status: "completed",
          toolCallName: "write",
          arguments: { path: "file.txt" },
          result: { ok: false },
          error: { message: "write denied" },
          exitCode: 1,
        },
      ],
    );
  });

  it("encodes native child-run lifecycle chunks as native durable records", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({
        type: "data-veryfront.invoke_agent.lifecycle",
        data: {
          toolCallId: "toolu_child_1",
          childRunId: "run_child_1",
          status: "running",
        },
      }),
      [
        {
          type: conversationRunEventTypes.childRunStatusChanged,
          toolCallId: "toolu_child_1",
          childRunId: "run_child_1",
          status: "running",
        },
      ],
    );
  });

  it("keeps provisional tool input activity anonymous in durable events", () => {
    const encoder = new ConversationRunEventEncoder();
    for (const active of [true, false]) {
      assertEquals(
        encoder.encode({
          type: "data-veryfront.tool_input_activity",
          data: { active, toolCallId: "pending", input: "private" },
        }),
        [{
          type: "RUNTIME_EVENT_RECORDED",
          runtime: "veryfront",
          kind: "tool_input_activity",
          value: { active },
        }],
      );
    }
  });

  it("encodes native runtime event chunks as native durable records", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({
        type: "data-veryfront.runtime_context",
        data: {
          currentTimeUtc: "2026-09-09T00:00:00.000Z",
          currentDateUtc: "2026-09-09",
          runStartedAtUtc: "2026-09-09T00:00:00.000Z",
        },
      }),
      [
        {
          type: conversationRunEventTypes.runtimeEventRecorded,
          runtime: "veryfront",
          kind: "runtime_context",
          value: {
            currentTimeUtc: "2026-09-09T00:00:00.000Z",
            currentDateUtc: "2026-09-09",
            runStartedAtUtc: "2026-09-09T00:00:00.000Z",
          },
        },
      ],
    );
  });

  it("keeps state chunks and unknown data names custom", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({ type: "data-state-delta", data: { ops: [] } }),
      [
        {
          type: conversationRunEventTypes.custom,
          name: "state-delta",
          value: { ops: [] },
        },
      ],
    );
    assertEquals(
      encoder.encode({ type: "data-foo", data: { a: 1 } }),
      [{ type: conversationRunEventTypes.custom, name: "foo", value: { a: 1 } }],
    );
  });

  it("encodes source documents as native document citations", () => {
    const encoder = new ConversationRunEventEncoder();
    const path = "knowledge/knowledge-ingest-20260723131451088-source.md";

    assertEquals(
      encoder.encode({
        type: "source-document",
        sourceId: path,
        mediaType: "text/markdown",
        title: path,
        filename: path,
      }),
      [{
        type: conversationRunEventTypes.documentCited,
        sourceId: path,
        mediaType: "text/markdown",
        title: path,
        filename: path,
      }],
    );
  });

  it("attaches active message ownership to native references", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(encoder.encode({ type: "start", messageId: "assistant-1" }), []);

    assertEquals(
      encoder.encode({
        type: "source-url",
        sourceId: "web-1",
        url: "https://example.com/reference",
      }),
      [{
        type: conversationRunEventTypes.urlCited,
        sourceId: "web-1",
        url: "https://example.com/reference",
        parentMessageId: "assistant-1",
      }],
    );
    assertEquals(
      encoder.encode({
        type: "file",
        url: "https://cdn.example.com/report.pdf",
        mediaType: "application/pdf",
      }),
      [{
        type: conversationRunEventTypes.fileAttached,
        url: "https://cdn.example.com/report.pdf",
        mediaType: "application/pdf",
        parentMessageId: "assistant-1",
      }],
    );
  });

  it("omits native reference ownership when no trusted message is active", () => {
    const encoder = new ConversationRunEventEncoder();

    assertEquals(
      encoder.encode({
        type: "data-source-url",
        data: {
          type: "source-url",
          sourceId: "web-1",
          url: "https://example.com/reference",
          parentMessageId: "forged-parent",
          messageId: "forged-message",
        },
      }),
      [{
        type: conversationRunEventTypes.urlCited,
        sourceId: "web-1",
        url: "https://example.com/reference",
      }],
    );
  });

  it("uses active trusted message ownership over hostile native reference records", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(encoder.encode({ type: "start", messageId: "assistant-1" }), []);

    assertEquals(
      encoder.encode({
        type: "data-source-document",
        data: {
          type: "source-document",
          sourceId: "doc-1",
          mediaType: "text/markdown",
          parentMessageId: "forged-parent",
          messageId: "forged-message",
        },
      }),
      [{
        type: conversationRunEventTypes.documentCited,
        sourceId: "doc-1",
        mediaType: "text/markdown",
        parentMessageId: "assistant-1",
      }],
    );
  });

  it("encodes source URLs as native URL citations", () => {
    const encoder = new ConversationRunEventEncoder();

    assertEquals(
      encoder.encode({
        type: "source-url",
        sourceId: "web-1",
        url: "https://example.com/reference",
        title: "Reference",
      }),
      [{
        type: conversationRunEventTypes.urlCited,
        sourceId: "web-1",
        url: "https://example.com/reference",
        title: "Reference",
      }],
    );
  });

  it("encodes files as native file attachments", () => {
    const encoder = new ConversationRunEventEncoder();

    assertEquals(
      encoder.encode({
        type: "file",
        url: "https://cdn.example.com/report.pdf",
        mediaType: "application/pdf",
        filename: "report.pdf",
      }),
      [{
        type: conversationRunEventTypes.fileAttached,
        url: "https://cdn.example.com/report.pdf",
        mediaType: "application/pdf",
        filename: "report.pdf",
      }],
    );
  });

  it("names the parent message on tool records inside an open message", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(encoder.encode({ type: "start", messageId: "assistant-1" }), []);
    assertEquals(
      encoder.encode({
        type: "data-tool-call-status",
        data: { toolCallId: "tc-1", toolCallName: "create_file", status: "streaming_input" },
      }),
      [
        {
          type: conversationRunEventTypes.toolCallStatusChanged,
          toolCallId: "tc-1",
          status: "streaming_input",
          toolCallName: "create_file",
          parentMessageId: "assistant-1",
        },
      ],
    );
    // The API derives tool spans from the rows it stores, and these are those
    // rows, so the start record names its turn too.
    assertEquals(
      encoder.encode({ type: "tool-input-start", toolCallId: "tc-1", toolName: "create_file" }),
      [
        {
          type: conversationRunEventTypes.toolCallStart,
          toolCallId: "tc-1",
          toolCallName: "create_file",
          parentMessageId: "assistant-1",
        },
      ],
    );
  });

  it("leaves a tool call start outside any message unchanged", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(
      encoder.encode({ type: "tool-input-start", toolCallId: "tc-1", toolName: "create_file" }),
      [
        {
          type: conversationRunEventTypes.toolCallStart,
          toolCallId: "tc-1",
          toolCallName: "create_file",
        },
      ],
    );
  });

  const terminalToolChunks = [
    {
      branch: "tool-input-error",
      chunk: {
        type: "tool-input-error",
        toolCallId: "tc-1",
        toolName: "create_file",
        input: { path: "a.ts" },
        errorText: "bad input",
      },
    },
    {
      branch: "tool-output-available",
      chunk: { type: "tool-output-available", toolCallId: "tc-1", output: "ok" },
    },
    {
      branch: "tool-output-error",
      chunk: { type: "tool-output-error", toolCallId: "tc-1", errorText: "fail" },
    },
    {
      branch: "tool-output-denied",
      chunk: { type: "tool-output-denied", toolCallId: "tc-1" },
    },
  ] as const;

  for (const { branch, chunk } of terminalToolChunks) {
    it(`names the parent message on a ${branch} tool result inside an open message`, () => {
      const encoder = new ConversationRunEventEncoder();
      assertEquals(encoder.encode({ type: "start", messageId: "assistant-1" }), []);
      const results = encoder.encode(chunk as never).filter((event) =>
        event.type === conversationRunEventTypes.toolCallResult
      );
      assertEquals(results.length, 1);
      // The API derives a tool result's turn from parentMessageId, so the result
      // states it the same way TOOL_CALL_START does. The synthetic message id
      // keeps its shape: consumers still key tool messages off it.
      assertEquals(results[0]?.parentMessageId, "assistant-1");
      assertEquals(results[0]?.messageId, "assistant-1:tool:tc-1");
    });

    it(`omits the parent message on a ${branch} tool result outside any message`, () => {
      const encoder = new ConversationRunEventEncoder();
      const results = encoder.encode(chunk as never).filter((event) =>
        event.type === conversationRunEventTypes.toolCallResult
      );
      assertEquals(results.length, 1);
      assertEquals(Object.hasOwn(results[0]!, "parentMessageId"), false);
      assertEquals(results[0]?.messageId, "tool:tc-1");
    });
  }

  it("gives an unresolved provider-executed tool call a durable terminal result", () => {
    // The reported incident read as TOOL_CALL_START + TOOL_CALL_END with no
    // TOOL_CALL_RESULT in the persisted run-event log, so the runs panel showed
    // a tool call that never finished.
    //
    // The stream handler synthesizes a terminal `tool-output-error` chunk for a
    // provider-executed call the provider never resolved. Chat-stream-handler
    // tests cover that it is emitted. This covers the other half of the chain:
    // that chunk must encode to a TOOL_CALL_RESULT, because the durable lane the
    // runs panel reads is fed by teeing these chunks into the run mirror. Change
    // this mapping and the live SSE card recovers while the runs panel silently
    // regresses to the original signature.
    const encoder = new ConversationRunEventEncoder();
    const toolCallId = "srvtoolu_provider_fetch";

    const types = [
      { type: "tool-input-start", toolCallId, toolName: "web_fetch", providerExecuted: true },
      { type: "tool-input-delta", toolCallId, inputTextDelta: '{"url":"https://example.com"}' },
      {
        type: "tool-input-available",
        toolCallId,
        toolName: "web_fetch",
        input: { url: "https://example.com" },
        providerExecuted: true,
      },
      {
        type: "tool-output-error",
        toolCallId,
        errorText:
          'Provider-executed tool "web_fetch" returned no result before the model turn ended.',
        providerExecuted: true,
      },
    ].flatMap((chunk) => encoder.encode(chunk as never)).map((event) => event.type);

    assertEquals(types, [
      conversationRunEventTypes.toolCallStart,
      conversationRunEventTypes.toolCallArgs,
      conversationRunEventTypes.toolCallEnd,
      conversationRunEventTypes.toolCallResult,
    ]);
  });

  it("persists one real terminal result for each parallel provider fetch", () => {
    const encoder = new ConversationRunEventEncoder();
    const calls = [
      ["fetch-skill", "https://docs.example/create-skill.md"],
      ["fetch-agent", "https://docs.example/create-agent.md"],
      ["fetch-schedule", "https://docs.example/schedule-agent.md"],
    ] as const;
    const durable = calls.flatMap(([toolCallId, url]) =>
      [
        { type: "tool-input-start", toolCallId, toolName: "web_fetch", providerExecuted: true },
        {
          type: "tool-input-available",
          toolCallId,
          toolName: "web_fetch",
          input: { url },
          providerExecuted: true,
        },
      ].flatMap((event) => encoder.encode(event as never))
    );

    durable.push(...encoder.encode({
      type: "tool-output-available",
      toolCallId: calls[0][0],
      output: { type: "web_fetch_result", url: calls[0][1], partial: true },
      providerExecuted: true,
      preliminary: true,
    }));
    for (const [toolCallId, url] of [...calls].reverse()) {
      durable.push(...encoder.encode({
        type: "tool-output-available",
        toolCallId,
        output: { type: "web_fetch_result", url, content: `content:${toolCallId}` },
        providerExecuted: true,
      }));
    }

    const starts = durable.filter((event) =>
      event.type === conversationRunEventTypes.toolCallStart
    );
    const results = durable.filter((event) =>
      event.type === conversationRunEventTypes.toolCallResult
    );
    assertEquals(starts.length, 3);
    assertEquals(results.length, 3);
    for (const [toolCallId, url] of calls) {
      const matching = results.filter((event) => event.toolCallId === toolCallId);
      assertEquals(matching.length, 1);
      assertEquals(
        matching[0]?.content,
        JSON.stringify({
          type: "web_fetch_result",
          url,
          content: `content:${toolCallId}`,
        }),
      );
    }
  });

  it("encodes and normalizes whole event lists", () => {
    const events = [
      { type: "text-start", id: "msg-1" },
      { type: "text-delta", id: "msg-1", delta: "x".repeat(300 * 1024) },
    ] as const;

    const encoded = encodeConversationRunEvents(events as never);
    assertEquals(encoded[0]?.type, conversationRunEventTypes.textMessageStart);
    const normalized = normalizeEncodedConversationRunEvents(events as never);
    assertEquals(normalized.length > encoded.length, true);
  });

  // These records are what lands in `agent_run_event`. Its `created_at` is the
  // row's insert time, so without a stamp taken here nothing downstream can say
  // when an event actually happened, and durations describe the writer instead
  // of the run.
  it("stamps elapsedMs from the run's own clock when one is supplied", () => {
    let now = 5_000;
    const encoder = new ConversationRunEventEncoder({ nowMs: () => now });
    encoder.encode({ type: "start", messageId: "msg-clock" });

    now = 5_400;
    const first = encoder.encode({ type: "text-delta", id: "text:0", delta: "hi" });

    now = 12_000;
    const later = encoder.encode({ type: "text-end", id: "text:0" });

    assertEquals(first[0]?.elapsedMs, 400, "elapsed is relative to encoder creation");
    assertEquals(later[0]?.elapsedMs, 7000, "a later event carries a later elapsed");
  });

  it("preserves valid supplied timing and rejects invalid present timing", () => {
    const encoder = new ConversationRunEventEncoder({
      nowMs: () => Number.NaN,
      epochMs: () => -1,
      startedMs: 0,
    });
    const supplied = encoder.stamp([{
      type: conversationRunEventTypes.custom,
      elapsedMs: 12.5,
      emittedAt: 1_786_866_357_364,
    }]);
    assertEquals(supplied[0]?.elapsedMs, 12.5);
    assertEquals(supplied[0]?.emittedAt, 1_786_866_357_364);

    assertThrows(
      () =>
        encoder.stamp([{
          type: conversationRunEventTypes.custom,
          elapsedMs: -1,
          emittedAt: 1_786_866_357_364,
        }]),
      TypeError,
      "elapsedMs must be a finite non-negative number",
    );
    assertThrows(
      () =>
        encoder.stamp([{
          type: conversationRunEventTypes.custom,
          elapsedMs: 0,
          emittedAt: 1.5,
        }]),
      TypeError,
      "emittedAt must be a non-negative integer",
    );
  });

  it("rejects timing generated by invalid clocks", () => {
    const invalidElapsed = new ConversationRunEventEncoder({
      nowMs: () => Number.NaN,
      startedMs: 0,
    });
    assertThrows(
      () => invalidElapsed.encode({ type: "text-delta", id: "text:0", delta: "hi" }),
      TypeError,
      "elapsedMs must be a finite non-negative number",
    );

    const invalidEpoch = new ConversationRunEventEncoder({ epochMs: () => -1 });
    assertThrows(
      () => invalidEpoch.encode({ type: "text-delta", id: "text:0", delta: "hi" }),
      TypeError,
      "emittedAt must be a non-negative integer",
    );
  });

  it("omits elapsedMs entirely when no clock is supplied", () => {
    const encoder = new ConversationRunEventEncoder();
    assertEquals(encoder.getTimingAnchor(), undefined, "legacy unclocked encoders stay unclocked");
    encoder.encode({ type: "start", messageId: "msg-no-clock" });
    const encoded = encoder.encode({ type: "text-delta", id: "text:0", delta: "hi" });

    assertEquals(
      Object.hasOwn(encoded[0] ?? {}, "elapsedMs"),
      false,
      "an unclocked encoder must emit exactly what it emitted before",
    );
  });

  // Normalization splits oversized events and rewrites others. A stamp that does
  // not survive it never reaches the API.
  it("carries elapsedMs through normalization onto every split part", () => {
    let now = 0;
    const encoder = new ConversationRunEventEncoder({ nowMs: () => now });
    now = 250;
    const events = [
      { type: "start", messageId: "msg-normalized" },
      { type: "text-start", id: "text:0" },
      {
        type: "text-delta",
        id: "text:0",
        delta: "x".repeat(MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES + 4096),
      },
    ];
    const normalized = normalizeEncodedConversationRunEvents(events as never, encoder);

    const contentParts = normalized.filter(
      (event) => event.type === conversationRunEventTypes.textMessageContent,
    );
    assertEquals(contentParts.length > 1, true, "the oversized delta should split");
    assertEquals(
      contentParts.every((event) => event.elapsedMs === 250),
      true,
      "every split part keeps the elapsed of the event it came from",
    );
  });

  it("keeps an oversized native file record valid by truncating its url, not its required fields", () => {
    // An inline `data:` url can push a FILE_ATTACHED record over the byte
    // budget. The generic summary drops `mediaType`, which the API catalog
    // requires, and fails append.
    const events = [{
      type: "file",
      url: "data:image/png;base64," + "A".repeat(250 * 1024),
      mediaType: "image/png",
    }];
    const [normalized] = normalizeEncodedConversationRunEvents(events as never);
    assertExists(normalized);

    assertEquals(normalized.type, conversationRunEventTypes.fileAttached);
    assertEquals(normalized.mediaType, "image/png");
    assertEquals(
      typeof normalized.url === "string" && (normalized.url as string).length < 250 * 1024,
      true,
      "the oversized url must be truncated",
    );
  });

  it("re-derives sourceId from the truncated url when a URL_CITED citation had none of its own", () => {
    // M1: buildUrlCitedEvent falls back to sourceId = url when the chunk has
    // no source id. If that url is the oversized value, truncating url alone
    // leaves sourceId mirroring the untouched oversized string, so the
    // record stays over the limit and degrades to the CUSTOM omission event
    // -- lossier than it needs to be.
    const oversizedUrl = "data:image/png;base64," + "A".repeat(250 * 1024);
    const events = [{ type: "source-url", url: oversizedUrl }];
    const [normalized] = normalizeEncodedConversationRunEvents(events as never);
    assertExists(normalized);

    assertEquals(
      normalized.type,
      conversationRunEventTypes.urlCited,
      "the citation must survive as URL_CITED, not degrade to the omission event",
    );
    assertEquals(
      typeof normalized.url === "string" && (normalized.url as string).length < 250 * 1024,
      true,
      "the oversized url must be truncated",
    );
    assertEquals(
      normalized.sourceId,
      normalized.url,
      "sourceId must be re-derived from the truncated url, not left mirroring the untruncated one",
    );
    assertEquals(
      getConversationRunEventJsonByteLength(normalized) <= MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
      true,
    );
  });

  it("does not attempt to truncate an oversized DOCUMENT_CITED citation's absent url field", () => {
    // M2: ChatSourceDocumentUiPart has no url field, so DOCUMENT_CITED always
    // falls to the always-valid omission event for an oversized record --
    // dropped from the url-truncation case rather than left to fail its
    // `typeof event.url === "string"` check, since the two behave
    // identically.
    const events = [{
      type: "source-document",
      sourceId: "doc-1",
      mediaType: "text/markdown",
      title: "A".repeat(250 * 1024),
    }];
    const [normalized] = normalizeEncodedConversationRunEvents(events as never);
    assertExists(normalized);

    assertEquals(normalized.type, conversationRunEventTypes.custom);
    assertEquals(
      getConversationRunEventJsonByteLength(normalized) <= MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
      true,
    );
  });
});

Deno.test("review denied fallback provider ownership survives version1 replay", async () => {
  const { readConversationRunLifecycleFrames } = await import("./legacy-run-read-adapter.ts");
  for (const ownership of [true, false]) {
    const encoder = new ConversationRunEventEncoder();
    const events = [
      ...encoder.encode({ type: "tool-input-start", toolCallId: "denied", toolName: "web_fetch" }),
      ...encoder.encode({
        type: "tool-input-available",
        toolCallId: "denied",
        toolName: "web_fetch",
        input: {},
      }),
      ...encoder.encode({
        type: "tool-output-denied",
        toolCallId: "denied",
        providerExecuted: ownership,
      }),
    ];
    assertEquals(
      events.find((event) => event.type === "TOOL_CALL_RESULT")?.providerExecuted,
      ownership,
    );
    const replay = readConversationRunLifecycleFrames({ streamProtocolVersion: 1, events });
    assertEquals(replay.status, "ok");
    if (replay.status === "ok") {
      assertEquals(
        replay.frames.some((frame) =>
          frame.class === "semantic" && frame.event.type === "provider_tool_result"
        ),
        ownership,
      );
    }
  }
});

Deno.test("explicit local input ownership survives encoding and normalization before a provider-marked result", async () => {
  const { readConversationRunLifecycleFrames } = await import("./legacy-run-read-adapter.ts");
  for (const outcome of ["success", "error", "denied"] as const) {
    for (
      const inputMarker of ["start", "end", "true-start-false-end", "false-start-true-end"] as const
    ) {
      const startOwnership = inputMarker === "start" || inputMarker === "false-start-true-end"
        ? false
        : inputMarker === "true-start-false-end"
        ? true
        : undefined;
      const endOwnership = inputMarker === "end" || inputMarker === "true-start-false-end"
        ? false
        : inputMarker === "false-start-true-end"
        ? true
        : undefined;
      const toolCallId = `${outcome}:${inputMarker}`;
      const events = normalizeEncodedConversationRunEvents([
        { type: "start", messageId: "assistant-message-1" },
        {
          type: "tool-input-start",
          toolCallId,
          toolName: "web_fetch",
          ...(startOwnership === undefined ? {} : { providerExecuted: startOwnership }),
        },
        {
          type: "tool-input-available",
          toolCallId,
          toolName: "web_fetch",
          input: {},
          ...(endOwnership === undefined ? {} : { providerExecuted: endOwnership }),
        },
        outcome === "success"
          ? { type: "tool-output-available", toolCallId, output: "found", providerExecuted: true }
          : outcome === "error"
          ? { type: "tool-output-error", toolCallId, errorText: "failure", providerExecuted: true }
          : { type: "tool-output-denied", toolCallId, providerExecuted: true },
      ]);
      const replay = readConversationRunLifecycleFrames({ streamProtocolVersion: 1, events });
      assertEquals(replay.status, "ok");
      if (replay.status === "ok") {
        assertEquals(
          replay.frames.filter((frame) =>
            frame.class === "semantic" &&
            frame.event.type === "provider_tool_result"
          ),
          [],
        );
        assertEquals(
          replay.frames.filter((frame) =>
            frame.class === "semantic" &&
            frame.event.type === "custom" && frame.event.name === "legacy-tool-result"
          ).length,
          1,
        );
      }
      assertEquals(
        events.find((event) => event.type === "TOOL_CALL_START")?.providerExecuted,
        startOwnership,
      );
      assertEquals(
        "providerExecuted" in events.find((event) => event.type === "TOOL_CALL_START")!,
        startOwnership !== undefined,
      );
      assertEquals(
        "providerExecuted" in events.find((event) => event.type === "TOOL_CALL_END")!,
        endOwnership !== undefined,
      );
      assertEquals(
        events.find((event) => event.type === "TOOL_CALL_END")?.providerExecuted,
        endOwnership,
      );
      assertEquals(
        events.find((event) => event.type === "TOOL_CALL_RESULT")?.providerExecuted,
        true,
      );
    }
    const toolCallId = `provider:${outcome}`;
    const positive = normalizeEncodedConversationRunEvents([
      { type: "tool-input-start", toolCallId, toolName: "web_fetch" },
      {
        type: "tool-input-available",
        toolCallId,
        toolName: "web_fetch",
        input: {},
        providerExecuted: true,
      },
      outcome === "success"
        ? { type: "tool-output-available", toolCallId, output: "found", providerExecuted: true }
        : outcome === "error"
        ? { type: "tool-output-error", toolCallId, errorText: "failure", providerExecuted: true }
        : { type: "tool-output-denied", toolCallId, providerExecuted: true },
    ]);
    assertEquals(
      "providerExecuted" in positive.find((event) => event.type === "TOOL_CALL_START")!,
      false,
    );
    const replay = readConversationRunLifecycleFrames({
      streamProtocolVersion: 1,
      events: positive,
    });
    assertEquals(replay.status, "ok");
    if (replay.status === "ok") {
      assertEquals(
        replay.frames.filter((frame) =>
          frame.class === "semantic" && frame.event.type === "provider_tool_result"
        ).length,
        1,
      );
    }
  }
});
