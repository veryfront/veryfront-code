import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertMatch, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createStreamTransformState,
  finalizeRunEvents,
  formatAgUiEvent,
  mapRuntimeEventToAgUi,
  parseSseJsonEvents,
} from "./ag-ui-sse.ts";
import { createAgUiChatEventDecoderState, decodeAgUiSseChunk } from "#veryfront/chat/ag-ui.ts";

function requireStepId(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected stepId");
  assertMatch(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  return value;
}

describe("internal-agents/ag-ui-sse", () => {
  const CANONICAL_TOOL_CALL_ID = "tool-call-1";
  const CANONICAL_TOOL_NAME = "web_search";
  const CANONICAL_TOOL_ARGS = '{"query":"Veryfront"}';
  const CANONICAL_TOOL_RESULT = { ok: true, result: "Veryfront search result" };

  it("parses complete SSE data frames and preserves incomplete remainder", () => {
    const parsed = parseSseJsonEvents(
      'data: {"type":"text-delta","id":"text-1","delta":"hello"}\n\n' +
        'data: {"type":"step-end"}\n\n' +
        'data: {"type":"message-start"',
    );

    assertEquals(parsed.events, [
      { type: "text-delta", id: "text-1", delta: "hello" },
      { type: "step-end" },
    ]);
    assertEquals(parsed.remainder, 'data: {"type":"message-start"');
  });

  it("skips malformed SSE payloads and continues parsing", () => {
    const parsed = parseSseJsonEvents(
      'data: {"type":"text-delta","id":"text-1","delta":"hello"}\n\n' +
        'data: {"type":"broken"\n\n' +
        'data: {"type":"step-end"}\n\n',
    );

    assertEquals(parsed.events, [
      { type: "text-delta", id: "text-1", delta: "hello" },
      { type: "step-end" },
    ]);
    assertEquals(parsed.remainder, "");
  });

  it("maps runtime tool and text events to AG-UI wire events", () => {
    const state = createStreamTransformState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "message-start", messageId: "assistant-1" }),
      [],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "text-start", id: "text-1" }),
      [{
        event: "TextMessageStart",
        payload: { messageId: "assistant-1", contentId: "text-1", role: "assistant" },
      }],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "text-delta", id: "text-1", delta: "hello" }),
      [{
        event: "TextMessageContent",
        payload: { messageId: "assistant-1", contentId: "text-1", delta: "hello" },
      }],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "tool-input-start",
        toolCallId: "tool-1",
        toolName: "studio_focus_component",
      }),
      [
        {
          event: "TextMessageEnd",
          payload: { messageId: "assistant-1", contentId: "text-1" },
        },
        {
          event: "ToolCallStart",
          payload: {
            toolCallId: "tool-1",
            toolCallName: "studio_focus_component",
            parentMessageId: "assistant-1",
          },
        },
      ],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "tool-output-error",
        toolCallId: "tool-1",
        errorText: "boom",
      }),
      // `tool-1` opened with `tool-input-start` above and never reached a
      // terminal input event, so its input is closed here before the result.
      // This expectation previously omitted `ToolCallEnd`, which left the
      // client holding an open tool-input lifecycle for the whole run (#3737).
      [
        { event: "ToolCallEnd", payload: { toolCallId: "tool-1" } },
        {
          event: "ToolCallResult",
          payload: { toolCallId: "tool-1", content: { error: "boom" }, isError: true },
        },
      ],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "error", error: "Runtime failed" }),
      [{ event: "RunError", payload: { message: "Runtime failed" } }],
    );
  });

  it("covers implicit text start, tool transitions, steps, metadata, and terminal errors", () => {
    const state = createStreamTransformState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "message-start", id: "assistant-2" }),
      [],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "text-delta", delta: "hello" }),
      [
        {
          event: "TextMessageStart",
          payload: { messageId: "assistant-2", contentId: "text:0", role: "assistant" },
        },
        {
          event: "TextMessageContent",
          payload: { messageId: "assistant-2", contentId: "text:0", delta: "hello" },
        },
      ],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "text-end" }),
      [{ event: "TextMessageEnd", payload: { messageId: "assistant-2", contentId: "text:0" } }],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "tool-input-delta",
        toolCallId: "tool-2",
        inputTextDelta: '{"path":"app/page.tsx"}',
      }),
      [{
        event: "ToolCallArgs",
        payload: { toolCallId: "tool-2", delta: '{"path":"app/page.tsx"}' },
      }],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "tool-input-available", toolCallId: "tool-2" }),
      [{ event: "ToolCallEnd", payload: { toolCallId: "tool-2" } }],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "tool-output-available",
        toolCallId: "tool-2",
        output: { ok: true },
      }),
      [{
        event: "ToolCallResult",
        payload: { toolCallId: "tool-2", content: { ok: true }, isError: false },
      }],
    );
    const stepStart = mapRuntimeEventToAgUi(state, { type: "step-start" });
    assertEquals(stepStart[0]?.event, "StepStarted");
    assertEquals(stepStart[0]?.payload.stepName, "step-1");
    const stepId = requireStepId(stepStart[0]?.payload.stepId);
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "step-end" }),
      [{ event: "StepFinished", payload: { stepName: "step-1", stepId } }],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "data",
        data: { model: "anthropic/claude-sonnet-4-6" },
      }),
      [],
    );
    assertEquals(state.metadata, {
      model: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
    });
    assertEquals(mapRuntimeEventToAgUi(state, { type: "unknown-event" }), []);
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "error", error: 123 }),
      [{ event: "RunError", payload: { message: "Agent run failed" } }],
    );
    assertEquals(finalizeRunEvents(state, null), []);
  });

  it("maps consumer-facing custom, tool fallback, and tool error events", () => {
    const state = createStreamTransformState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "data-message-metadata",
        data: {
          status: "running",
        },
      }),
      [{
        event: "Custom",
        payload: {
          name: "message-metadata",
          value: {
            status: "running",
          },
        },
      }],
    );

    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "tool-input-available",
        toolCallId: "tool-3",
        toolName: "web_search",
        input: { query: "Veryfront" },
      }),
      [
        {
          event: "ToolCallArgs",
          payload: { toolCallId: "tool-3", delta: '{"query":"Veryfront"}' },
        },
        {
          event: "ToolCallEnd",
          payload: { toolCallId: "tool-3" },
        },
      ],
    );

    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "tool-input-error",
        toolCallId: "tool-4",
        toolName: "web_fetch",
        input: { url: "https://example.com" },
        errorText: "invalid url",
      }),
      [
        {
          event: "ToolCallArgs",
          payload: { toolCallId: "tool-4", delta: '{"url":"https://example.com"}' },
        },
        {
          event: "ToolCallEnd",
          payload: { toolCallId: "tool-4" },
        },
        {
          event: "ToolCallResult",
          payload: {
            toolCallId: "tool-4",
            content: { error: "invalid url" },
            isError: true,
          },
        },
      ],
    );

    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "tool-output-denied",
        toolCallId: "tool-5",
      }),
      [{
        event: "ToolCallResult",
        payload: {
          toolCallId: "tool-5",
          content: { error: "Tool output denied" },
          isError: true,
        },
      }],
    );
  });

  it("maps runtime reasoning events to AG-UI reasoning message events", () => {
    const state = createStreamTransformState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "message-start", messageId: "assistant-3" }),
      [],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "reasoning-start", id: "reasoning-1" }),
      [{
        event: "ReasoningMessageStart",
        payload: {
          messageId: "assistant-3:reasoning:0",
          contentId: "reasoning-1",
          role: "reasoning",
        },
      }],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, {
        type: "reasoning-delta",
        id: "reasoning-1",
        delta: "thinking...",
      }),
      [{
        event: "ReasoningMessageContent",
        payload: {
          messageId: "assistant-3:reasoning:0",
          contentId: "reasoning-1",
          delta: "thinking...",
        },
      }],
    );
    assertEquals(
      mapRuntimeEventToAgUi(state, { type: "reasoning-end", id: "reasoning-1" }),
      [{
        event: "ReasoningMessageEnd",
        payload: { messageId: "assistant-3:reasoning:0", contentId: "reasoning-1" },
      }],
    );
  });

  it("preserves runtime reasoning ids through AG-UI formatting and public decoding", () => {
    const state = createStreamTransformState({ nowMs: null, epochMs: null });
    const decoderState = createAgUiChatEventDecoderState();

    mapRuntimeEventToAgUi(state, { type: "message-start", messageId: "assistant-runtime" });
    const encoded = [
      { type: "reasoning-start", id: "producer-segment-a" } as const,
      { type: "reasoning-delta", id: "producer-segment-a", delta: "First" } as const,
      { type: "reasoning-end", id: "producer-segment-a" } as const,
      { type: "reasoning-start", id: "producer-segment-b" } as const,
      { type: "reasoning-delta", id: "producer-segment-b", delta: "Second" } as const,
      { type: "reasoning-end", id: "producer-segment-b" } as const,
    ].flatMap((event) => mapRuntimeEventToAgUi(state, event));
    const sse = encoded.map((entry) =>
      new TextDecoder().decode(
        formatAgUiEvent(entry.event, entry.payload),
      )
    ).join("");

    const decoded = decodeAgUiSseChunk(decoderState, sse).events.flatMap((entry) =>
      entry.chatEvents
    );

    assertEquals(decoded, [
      {
        type: "reasoning-start",
        id: "agui-reasoning:assistant-runtime%3Areasoning%3A0:producer-segment-a",
      },
      {
        type: "reasoning-delta",
        id: "agui-reasoning:assistant-runtime%3Areasoning%3A0:producer-segment-a",
        delta: "First",
      },
      {
        type: "reasoning-end",
        id: "agui-reasoning:assistant-runtime%3Areasoning%3A0:producer-segment-a",
      },
      {
        type: "reasoning-start",
        id: "agui-reasoning:assistant-runtime%3Areasoning%3A1:producer-segment-b",
      },
      {
        type: "reasoning-delta",
        id: "agui-reasoning:assistant-runtime%3Areasoning%3A1:producer-segment-b",
        delta: "Second",
      },
      {
        type: "reasoning-end",
        id: "agui-reasoning:assistant-runtime%3Areasoning%3A1:producer-segment-b",
      },
    ]);
  });

  it("finalizes open assistant text with usage metadata", () => {
    const state = createStreamTransformState({ nowMs: null, epochMs: null });
    mapRuntimeEventToAgUi(state, { type: "message-start", messageId: "assistant-1" });
    mapRuntimeEventToAgUi(state, { type: "text-start", id: "text-1" });

    assertEquals(
      finalizeRunEvents(state, {
        text: "Done.",
        messages: [],
        toolCalls: [],
        status: "completed",
        usage: {
          promptTokens: 3,
          completionTokens: 5,
          totalTokens: 8,
        },
        metadata: {
          finishReason: "stop",
        },
      }),
      [
        {
          event: "TextMessageEnd",
          payload: { messageId: "assistant-1", contentId: "text-1" },
        },
        {
          event: "RunFinished",
          payload: {
            metadata: {
              inputTokens: 3,
              outputTokens: 5,
              totalTokens: 8,
              finishReason: "stop",
            },
          },
        },
      ],
    );
  });

  it("fails closed when the runtime completed without assistant-visible output", () => {
    const state = createStreamTransformState({ nowMs: null, epochMs: null });

    assertEquals(
      finalizeRunEvents(state, {
        text: "",
        messages: [],
        toolCalls: [],
        status: "completed",
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        },
        metadata: {
          finishReason: "stop",
        },
      }),
      [
        {
          event: "RunError",
          payload: {
            code: "EMPTY_ASSISTANT_OUTPUT",
            message: "Agent run produced no assistant-visible output",
          },
        },
      ],
    );
  });

  it("formats AG-UI events as SSE frames", () => {
    const payload = formatAgUiEvent("RunStarted", {
      runId: "run_1",
      threadId: "thread-1",
      agentId: "assistant-1",
      emittedAt: 8,
    });

    assertEquals(
      new TextDecoder().decode(payload),
      'event: RunStarted\ndata: {"runId":"run_1","threadId":"thread-1","agentId":"assistant-1","emittedAt":8}\n\n',
    );
  });

  it("keeps legacy reasoning frames valid and rejects invalid segment ids", () => {
    const payloads = [
      { event: "ReasoningMessageStart", fields: { role: "reasoning" } },
      { event: "ReasoningMessageContent", fields: { delta: "Thinking" } },
      { event: "ReasoningMessageEnd", fields: {} },
    ];
    for (const { event, fields } of payloads) {
      const legacy = { messageId: "message-a", ...fields, emittedAt: 0 };
      assertEquals(
        new TextDecoder().decode(formatAgUiEvent(event, legacy)),
        `event: ${event}\ndata: ${JSON.stringify(legacy)}\n\n`,
      );
      for (const contentId of ["", 42]) {
        assertThrows(() => formatAgUiEvent(event, { ...legacy, contentId }));
      }
    }
  });

  it("declares RuntimeEventRecorded in the payload allow-list with extra fields intact", () => {
    // The eighth native wire name (see native-run-events.ts's P12 decision):
    // an API-catalog diagnostics record with no fixed shape beyond
    // runtime/kind/value, so this allow-list entry is `.passthrough()`-ed
    // like its seven siblings rather than declaring extra fields.
    const payload = new TextDecoder().decode(
      formatAgUiEvent("RuntimeEventRecorded", {
        runtime: "veryfront",
        kind: "runtime_context",
        value: { currentTimeUtc: "2026-09-09T00:00:00.000Z" },
        emittedAt: 8,
      }),
    );

    assertEquals(
      payload,
      'event: RuntimeEventRecorded\ndata: {"runtime":"veryfront","kind":"runtime_context",' +
        '"value":{"currentTimeUtc":"2026-09-09T00:00:00.000Z"},"emittedAt":8}\n\n',
    );
  });

  it("declares the seven native run event names in the payload allow-list with extra fields intact", () => {
    // M3: the seven native wire names used to have no schema entry, so they
    // took formatAgUiEvent's unvalidated pass-through branch instead of this
    // allow-list. Nothing was dropped by that, but the next person to add a
    // partial schema entry for one of them would reintroduce the elapsedMs
    // bug this file's allow-list exists to prevent. Each entry is
    // `.passthrough()`-ed, so an extension field a builder attaches (like
    // ToolCallStatusChanged's `result`) must still reach the wire.
    const payload = new TextDecoder().decode(
      formatAgUiEvent("ToolCallStatusChanged", {
        toolCallId: "tool-1",
        status: "completed",
        toolCallName: "web_search",
        result: { ok: true },
        emittedAt: 8,
      }),
    );

    assertEquals(
      payload,
      'event: ToolCallStatusChanged\ndata: {"toolCallId":"tool-1","status":"completed",' +
        '"toolCallName":"web_search","emittedAt":8,"result":{"ok":true}}\n\n',
    );
  });

  it("does not throw when a ToolCallStatusChanged frame omits toolCallName", () => {
    // N2: the API catalog declares toolCallName a required `nullableString`,
    // and buildToolCallStatusChangedEvent always writes it as a string or
    // null today, so a frame missing it entirely is unreachable from this
    // producer. But this allow-list's job is to validate, not to newly
    // reject what the unvalidated pass-through it replaces never rejected
    // either -- a required-key throw here is uncaught by some callers and
    // aborts the whole run stream over one missing field, worse than the
    // dropped-field failure mode this file exists to prevent. Optional
    // keeps a frame without it reaching the wire instead.
    const payload = new TextDecoder().decode(
      formatAgUiEvent("ToolCallStatusChanged", {
        toolCallId: "tool-1",
        status: "completed",
        emittedAt: 8,
      }),
    );

    assertEquals(
      payload,
      'event: ToolCallStatusChanged\ndata: {"toolCallId":"tool-1","status":"completed",' +
        '"emittedAt":8}\n\n',
    );
  });

  it("carries a tool result's canonical content field through the payload allow-list", () => {
    // `content` is the canonical tool result field. The allow-list returns only
    // declared keys, so an undeclared `content` would be dropped before the wire.
    const payload = new TextDecoder().decode(
      formatAgUiEvent("ToolCallResult", {
        toolCallId: "tool-1",
        content: '{"ok":true}',
        isError: true,
        emittedAt: 8,
      }),
    );

    assertEquals(
      payload,
      'event: ToolCallResult\ndata: {"toolCallId":"tool-1","content":"{\\"ok\\":true}",' +
        '"isError":true,"emittedAt":8}\n\n',
    );
  });

  it("carries a declared tool display label through the payload allow-list to the wire", () => {
    // The encoder resolves a tool's declared labels server-side and stamps them
    // on ToolCallStart; the browser has no second source for them. The
    // allow-list returns only declared keys, so an undeclared `display` is
    // dropped here and every call falls back to the inferred verb table.
    const payload = new TextDecoder().decode(
      formatAgUiEvent("ToolCallStart", {
        toolCallId: CANONICAL_TOOL_CALL_ID,
        toolCallName: CANONICAL_TOOL_NAME,
        display: { running: "Searching the book", done: "Searched the book" },
        emittedAt: 8,
      }),
    );

    assertEquals(
      payload,
      `event: ToolCallStart\ndata: {"toolCallId":"${CANONICAL_TOOL_CALL_ID}",` +
        `"toolCallName":"${CANONICAL_TOOL_NAME}","display":{"running":"Searching the book",` +
        '"done":"Searched the book"},"emittedAt":8}\n\n',
    );
  });

  it("drops a malformed display label instead of aborting the run stream", () => {
    // This gate is the last one before the wire and some callers do not catch
    // it, so a label that is not plain bounded text is left out rather than
    // thrown on -- the same trade this file makes for a missing toolCallName.
    const payload = new TextDecoder().decode(
      formatAgUiEvent("ToolCallStart", {
        toolCallId: CANONICAL_TOOL_CALL_ID,
        toolCallName: CANONICAL_TOOL_NAME,
        display: { running: 42, done: "x".repeat(513), failed: "   " },
        emittedAt: 8,
      }),
    );

    assertEquals(
      payload,
      `event: ToolCallStart\ndata: {"toolCallId":"${CANONICAL_TOOL_CALL_ID}",` +
        `"toolCallName":"${CANONICAL_TOOL_NAME}","emittedAt":8}\n\n`,
    );
  });

  it("keeps a declared tool display label from the encoder to the public decoder", () => {
    // The whole deployed path in one assertion: the runtime resolves the
    // labels, the encoder stamps them, this allow-list lets them onto the SSE,
    // and the browser's decoder hands them to the chat UI as a tool part.
    const state = createStreamTransformState({ nowMs: null, epochMs: null });
    const decoderState = createAgUiChatEventDecoderState();

    mapRuntimeEventToAgUi(state, { type: "message-start", messageId: "assistant-runtime" });
    const sse = mapRuntimeEventToAgUi(state, {
      type: "tool-input-start",
      toolCallId: CANONICAL_TOOL_CALL_ID,
      toolName: CANONICAL_TOOL_NAME,
      display: { running: "Searching the book", done: "Searched the book" },
    })
      .map((entry) => new TextDecoder().decode(formatAgUiEvent(entry.event, entry.payload)))
      .join("");

    const decoded = decodeAgUiSseChunk(decoderState, sse).events.flatMap((entry) =>
      entry.chatEvents
    );

    assertEquals(
      decoded.filter((event) => event.type === "tool-input-start"),
      [{
        type: "tool-input-start",
        toolCallId: CANONICAL_TOOL_CALL_ID,
        toolName: CANONICAL_TOOL_NAME,
        display: { running: "Searching the book", done: "Searched the book" },
        providerExecuted: true,
      }],
    );
  });

  it("carries elapsedMs through to the wire without widening the allow-list", () => {
    // These payload schemas are an allow-list and `parse` returns only what
    // they declare, so a stamped field missing from a schema is dropped
    // silently between the encoder and the wire. That is how elapsedMs went
    // missing through two releases after it was already being stamped, so
    // both halves are pinned: the field survives, and nothing else does.
    const stamped = new TextDecoder().decode(
      formatAgUiEvent("StepStarted", { stepName: "step-1", stepId: "step-exact", elapsedMs: 42 }),
    );
    assertEquals(
      stamped.includes('"elapsedMs":42'),
      true,
      `elapsedMs must reach the wire, got ${JSON.stringify(stamped)}`,
    );
    assertEquals(
      stamped.includes('"stepId":"step-exact"'),
      true,
      `stepId must reach the wire, got ${JSON.stringify(stamped)}`,
    );
    assertEquals(
      /"emittedAt":\d+/.test(stamped),
      true,
      `every frame must carry an absolute emittedAt even when none is supplied, got ${
        JSON.stringify(stamped)
      }`,
    );

    const sanitized = new TextDecoder().decode(
      formatAgUiEvent("StepStarted", { stepName: "step-1", emittedAt: -1, elapsedMs: -5 }),
    );
    assertEquals(
      /"emittedAt":[1-9]\d*/.test(sanitized),
      true,
      `an invalid emittedAt must be replaced with a real timestamp, got ${
        JSON.stringify(sanitized)
      }`,
    );
    assertEquals(
      sanitized.includes("elapsedMs"),
      false,
      `a negative elapsedMs must be dropped rather than sent, got ${JSON.stringify(sanitized)}`,
    );

    const withEmittedAt = new TextDecoder().decode(
      formatAgUiEvent("StepStarted", { stepName: "step-1", emittedAt: 1_786_000_000_123 }),
    );
    assertEquals(
      withEmittedAt.includes('"emittedAt":1786000000123'),
      true,
      `emittedAt must reach the wire, got ${JSON.stringify(withEmittedAt)}`,
    );

    const leaked = new TextDecoder().decode(
      formatAgUiEvent("StepStarted", { stepName: "step-1", unexpected: "x" }),
    );
    assertEquals(
      leaked.includes("unexpected"),
      false,
      `the allow-list must still drop undeclared fields, got ${JSON.stringify(leaked)}`,
    );
  });

  it("stamps elapsedMs end to end from the runtime encoder root", () => {
    const state = createStreamTransformState();
    mapRuntimeEventToAgUi(state, { type: "message-start", messageId: "assistant-1" });
    const events = mapRuntimeEventToAgUi(state, { type: "start-step" });
    const frame = new TextDecoder().decode(
      formatAgUiEvent(events[0]!.event, events[0]!.payload),
    );
    assertEquals(
      /"elapsedMs":\d+/.test(frame),
      true,
      `the production encoder root must emit elapsedMs, got ${JSON.stringify(frame)}`,
    );
  });

  it("sends AG-UI's timestamp on the frames that end a run", () => {
    // veryfront-issue-inbox#5773. The payload allow-list returns only what it
    // declares, so a stamp the encoder writes is dropped here unless the schema
    // names it -- which is how elapsedMs went missing through two releases.
    // Both halves are pinned: the encoder's stamp survives, and a terminal
    // frame composed without an encoder (a handler's catch path) still gets one.
    const supplied = new TextDecoder().decode(
      formatAgUiEvent("RunFinished", { metadata: {}, timestamp: 1_786_000_000_123 }),
    );
    assertEquals(
      supplied.includes('"timestamp":1786000000123'),
      true,
      `the encoder's emit time must reach the wire, got ${JSON.stringify(supplied)}`,
    );

    const before = Date.now();
    const unstamped = new TextDecoder().decode(
      formatAgUiEvent("RunError", { code: "STREAM_ERROR", message: "Stream failed" }),
    );
    const after = Date.now();
    const timestamp = Number(/"timestamp":(\d+)/.exec(unstamped)?.[1]);
    assertEquals(
      Number.isInteger(timestamp) && timestamp >= before && timestamp <= after,
      true,
      `an unstamped terminal frame must be stamped at send time, got ${
        JSON.stringify(unstamped)
      } outside [${before}, ${after}]`,
    );

    const nonTerminal = new TextDecoder().decode(
      formatAgUiEvent("StepStarted", { stepName: "step-1", timestamp: 1_786_000_000_123 }),
    );
    assertEquals(
      nonTerminal.includes("timestamp"),
      false,
      `only terminal frames carry timestamp, got ${JSON.stringify(nonTerminal)}`,
    );
  });

  it("accepts extension event tokens without weakening SSE framing", () => {
    const payload = formatAgUiEvent("Done.custom-v1", { ok: true, emittedAt: 8 });

    assertEquals(
      new TextDecoder().decode(payload),
      'event: Done.custom-v1\ndata: {"ok":true,"emittedAt":8}\n\n',
    );
  });

  it("rejects event names that could inject or corrupt SSE frames", () => {
    for (
      const event of [
        "",
        "RunError\n",
        "RunError\r",
        "RunError\ndata: forged",
        "RunError\r\n\r\nevent: Forged",
        "RunError\u0000Forged",
        "Run Error",
        `A${"b".repeat(128)}`,
      ]
    ) {
      assertThrows(
        () => formatAgUiEvent(event, { message: "original" }),
        TypeError,
        "AG-UI event names",
      );
    }
  });

  it("preserves extended usage metadata in RunFinished frames", () => {
    const payload = formatAgUiEvent("RunFinished", {
      metadata: {
        provider: "veryfront-cloud",
        model: "anthropic/claude-sonnet-4-6",
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        cachedInputTokens: 4,
        cacheCreationInputTokens: 6,
        cacheReadInputTokens: 4,
        reasoningTokens: 2,
        billableInputTokens: 10,
        billableOutputTokens: 7,
        costUsd: 0.002,
        providerInputCostUsd: 0.001,
        providerOutputCostUsd: 0.0005,
        providerCostUsd: 0.0015,
        veryfrontInputChargeUsd: 0.0012,
        veryfrontOutputChargeUsd: 0.0007,
        veryfrontChargeUsd: 0.0019,
        veryfrontBilledUsd: 0.002,
        costCredits: 2,
        costSource: "gateway",
        billingMode: "deferred",
        usageCaptureStatus: "complete",
        finishReason: "stop",
      },
      emittedAt: 8,
    });

    assertEquals(
      new TextDecoder().decode(payload),
      'event: RunFinished\ndata: {"metadata":{"provider":"veryfront-cloud","model":"anthropic/claude-sonnet-4-6","inputTokens":12,"outputTokens":8,"totalTokens":20,"cachedInputTokens":4,"cacheCreationInputTokens":6,"cacheReadInputTokens":4,"reasoningTokens":2,"billableInputTokens":10,"billableOutputTokens":7,"costUsd":0.002,"providerInputCostUsd":0.001,"providerOutputCostUsd":0.0005,"providerCostUsd":0.0015,"veryfrontInputChargeUsd":0.0012,"veryfrontOutputChargeUsd":0.0007,"veryfrontChargeUsd":0.0019,"veryfrontBilledUsd":0.002,"costCredits":2,"costSource":"gateway","billingMode":"deferred","usageCaptureStatus":"complete","finishReason":"stop"},"timestamp":8,"emittedAt":8}\n\n',
    );
  });

  it("keeps the one-hour cache-write share in RunFinished frames", () => {
    const payload = formatAgUiEvent("RunFinished", {
      metadata: {
        inputTokens: 12,
        cacheCreationInputTokens: 1000,
        cacheCreation1hInputTokens: 600,
      },
      emittedAt: 8,
    });

    assertEquals(
      new TextDecoder().decode(payload),
      'event: RunFinished\ndata: {"metadata":{"inputTokens":12,"cacheCreationInputTokens":1000,' +
        '"cacheCreation1hInputTokens":600},"timestamp":8,"emittedAt":8}\n\n',
    );
  });

  it("preserves text content ids when formatting AG-UI events", () => {
    const payload = formatAgUiEvent("TextMessageContent", {
      messageId: "assistant-1",
      contentId: "block-1",
      delta: "hello",
      emittedAt: 8,
    });

    assertEquals(
      new TextDecoder().decode(payload),
      'event: TextMessageContent\ndata: {"messageId":"assistant-1","contentId":"block-1","delta":"hello","emittedAt":8}\n\n',
    );
  });

  it("matches the canonical assistant text and tool trace used across repos", () => {
    const state = createStreamTransformState({ nowMs: null, epochMs: null });

    const mappedEvents = [
      { type: "message-start", messageId: "assistant-msg-1" },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "Let me check." },
      { type: "text-end", id: "text-1" },
      {
        type: "tool-input-start",
        toolCallId: CANONICAL_TOOL_CALL_ID,
        toolName: CANONICAL_TOOL_NAME,
      },
      {
        type: "tool-input-delta",
        toolCallId: CANONICAL_TOOL_CALL_ID,
        inputTextDelta: CANONICAL_TOOL_ARGS,
      },
      {
        type: "tool-input-available",
        toolCallId: CANONICAL_TOOL_CALL_ID,
      },
      {
        type: "tool-output-available",
        toolCallId: CANONICAL_TOOL_CALL_ID,
        output: CANONICAL_TOOL_RESULT,
      },
    ].flatMap((event) => mapRuntimeEventToAgUi(state, event));

    const finalizedEvents = finalizeRunEvents(state, {
      text: "Let me check.",
      messages: [],
      toolCalls: [],
      status: "completed",
      usage: {
        promptTokens: 3,
        completionTokens: 5,
        totalTokens: 8,
      },
      metadata: {
        finishReason: "stop",
      },
    });

    assertEquals([...mappedEvents, ...finalizedEvents], [
      {
        event: "TextMessageStart",
        payload: { messageId: "assistant-msg-1", contentId: "text-1", role: "assistant" },
      },
      {
        event: "TextMessageContent",
        payload: { messageId: "assistant-msg-1", contentId: "text-1", delta: "Let me check." },
      },
      {
        event: "TextMessageEnd",
        payload: { messageId: "assistant-msg-1", contentId: "text-1" },
      },
      {
        event: "ToolCallStart",
        payload: {
          toolCallId: CANONICAL_TOOL_CALL_ID,
          toolCallName: CANONICAL_TOOL_NAME,
          parentMessageId: "assistant-msg-1",
        },
      },
      {
        event: "ToolCallArgs",
        payload: {
          toolCallId: CANONICAL_TOOL_CALL_ID,
          delta: CANONICAL_TOOL_ARGS,
        },
      },
      {
        event: "ToolCallEnd",
        payload: { toolCallId: CANONICAL_TOOL_CALL_ID },
      },
      {
        event: "ToolCallResult",
        payload: {
          toolCallId: CANONICAL_TOOL_CALL_ID,
          content: CANONICAL_TOOL_RESULT,
          isError: false,
        },
      },
      {
        event: "RunFinished",
        payload: {
          metadata: {
            inputTokens: 3,
            outputTokens: 5,
            totalTokens: 8,
            finishReason: "stop",
          },
        },
      },
    ]);
  });
});
