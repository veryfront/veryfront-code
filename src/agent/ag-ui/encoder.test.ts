import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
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
  buildAgUiFinalizeResponse,
  createAgUiEncoderState,
  finalizeAgUiEvents,
  mapRuntimeStreamEventToAgUiEvents,
  stampAgUiEventTiming,
} from "./encoder.ts";
import {
  getConversationRunEventJsonByteLength,
  MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
  normalizeConversationRunEvent,
} from "../conversation/run-event-normalization.ts";

function requireStepId(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected stepId");
  assertMatch(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  return value;
}

describe("agent/ag-ui-encoder", () => {
  it("rejects unrepresentable observed tool inputs instead of recording empty arguments", () => {
    assertThrows(() =>
      mapRuntimeStreamEventToAgUiEvents(createAgUiEncoderState(), {
        type: "tool-input-available",
        toolCallId: "tool-invalid",
        toolName: "lookup",
        input: { value: 1n },
      }), TypeError);
  });

  it("preserves size-compliant tool inputs above the default private structural budget", () => {
    const input = new Array(100_001).fill(0);
    const events = mapRuntimeStreamEventToAgUiEvents(createAgUiEncoderState(), {
      type: "tool-input-available",
      toolCallId: "tool-many-cells",
      toolName: "lookup",
      input,
    });
    const args = events.find((event) => event.event === "ToolCallArgs");
    assertEquals(JSON.stringify(input).length < 240 * 1024, true);
    assertEquals(args?.payload.delta, JSON.stringify(input));
  });

  it("maps text, reasoning, step, and tool lifecycle events into AG-UI payloads", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-start",
        messageId: "assistant-1",
      }),
      [],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-start",
        id: "reasoning-1",
      }),
      [{
        event: "ReasoningMessageStart",
        payload: {
          messageId: "assistant-1:reasoning:0",
          contentId: "reasoning-1",
          role: "reasoning",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-delta",
        id: "reasoning-1",
        delta: "Thinking",
      }),
      [{
        event: "ReasoningMessageContent",
        payload: {
          messageId: "assistant-1:reasoning:0",
          contentId: "reasoning-1",
          delta: "Thinking",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, { type: "reasoning-end", id: "reasoning-1" }),
      [{
        event: "ReasoningMessageEnd",
        payload: { messageId: "assistant-1:reasoning:0", contentId: "reasoning-1" },
      }],
    );
    const stepStart = mapRuntimeStreamEventToAgUiEvents(state, { type: "step-start" });
    assertEquals(stepStart[0]?.event, "StepStarted");
    assertEquals(stepStart[0]?.payload.stepName, "step-1");
    const stepId = requireStepId(stepStart[0]?.payload.stepId);
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", delta: "hello" }),
      [
        {
          event: "TextMessageStart",
          payload: { messageId: "assistant-1", contentId: "text:0", role: "assistant" },
        },
        {
          event: "TextMessageContent",
          payload: { messageId: "assistant-1", contentId: "text:0", delta: "hello" },
        },
      ],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-start",
        toolCallId: "tool-1",
        toolName: "web_search",
      }),
      [
        {
          event: "TextMessageEnd",
          payload: { messageId: "assistant-1", contentId: "text:0" },
        },
        {
          event: "ToolCallStart",
          payload: {
            toolCallId: "tool-1",
            toolCallName: "web_search",
            parentMessageId: "assistant-1",
          },
        },
      ],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-available",
        toolCallId: "tool-1",
        toolName: "web_search",
        input: { query: "Veryfront" },
      }),
      [
        {
          event: "ToolCallArgs",
          payload: { toolCallId: "tool-1", delta: '{"query":"Veryfront"}' },
        },
        {
          event: "ToolCallEnd",
          payload: { toolCallId: "tool-1" },
        },
      ],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-available",
        toolCallId: "tool-1",
        output: { ok: true },
      }),
      [{
        event: "ToolCallResult",
        payload: { toolCallId: "tool-1", content: { ok: true }, isError: false },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, { type: "step-end" }),
      [{ event: "StepFinished", payload: { stepName: "step-1", stepId } }],
    );
  });

  it("omits stepId on orphan finish events and keeps reset states distinct", () => {
    const orphan = createAgUiEncoderState({ nowMs: null, epochMs: null });
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(orphan, { type: "step-end" }),
      [{ event: "StepFinished", payload: { stepName: "step-1" } }],
    );

    const first = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const second = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const firstStart = mapRuntimeStreamEventToAgUiEvents(first, { type: "step-start" })[0];
    const secondStart = mapRuntimeStreamEventToAgUiEvents(second, { type: "step-start" })[0];
    assertNotEquals(
      requireStepId(firstStart?.payload.stepId),
      requireStepId(secondStart?.payload.stepId),
      "reset encoders must not reuse deterministic step ids",
    );
  });

  it("stamps run-relative elapsedMs on encoded events by default", () => {
    let now = 1_000;
    const state = createAgUiEncoderState({ nowMs: () => now });

    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-start",
      messageId: "assistant-1",
    });
    now = 1_025;
    const first = mapRuntimeStreamEventToAgUiEvents(state, { type: "start-step" });
    now = 1_400;
    const second = mapRuntimeStreamEventToAgUiEvents(state, { type: "finish-step" });

    assertEquals(first[0]?.payload.elapsedMs, 25, "elapsed is measured from state creation");
    assertEquals(second[0]?.payload.elapsedMs, 400, "elapsed accrues across events");
    assertEquals(
      first[0]?.payload.stepName,
      "step-1",
      "stamping must not disturb the existing payload",
    );
  });

  it("stamps an absolute emittedAt independent of the elapsed anchor", () => {
    // emittedAt is the durable primitive: elapsedMs is measured from this
    // encoder's construction, so reading it needs to know which encoder made
    // it, while emittedAt means the same thing everywhere. Both are stamped
    // because a wall clock can step backwards and the monotonic one cannot.
    const state = createAgUiEncoderState({
      nowMs: () => 5_000,
      epochMs: () => 1_786_000_000_123,
    });
    const events = mapRuntimeStreamEventToAgUiEvents(state, { type: "start-step" });

    assertEquals(
      events[0]?.payload.emittedAt,
      1_786_000_000_123,
      "emittedAt must be the wall clock in epoch milliseconds, not an offset",
    );
    assertEquals(
      events[0]?.payload.elapsedMs,
      0,
      "elapsedMs stays anchored to encoder construction",
    );
  });

  it("keeps emittedAt usable when the elapsed clock is opted out", () => {
    // The two clocks are independent; losing one must not silently lose the
    // other, which is the failure shape this whole field went through.
    const state = createAgUiEncoderState({
      nowMs: null,
      epochMs: () => 1_786_000_000_456,
    });
    const events = mapRuntimeStreamEventToAgUiEvents(state, { type: "start-step" });

    assertEquals(events[0]?.payload.emittedAt, 1_786_000_000_456);
    assertEquals("elapsedMs" in (events[0]?.payload ?? {}), false);
  });

  it("preserves valid supplied timing and rejects invalid present timing", () => {
    const state = createAgUiEncoderState({
      nowMs: () => Number.NaN,
      epochMs: () => -1,
    });
    const supplied = stampAgUiEventTiming(state, [{
      event: "Custom",
      payload: { elapsedMs: 12.5, emittedAt: 1_786_866_357_364 },
    }]);
    assertEquals(supplied[0]?.payload.elapsedMs, 12.5);
    assertEquals(supplied[0]?.payload.emittedAt, 1_786_866_357_364);

    assertThrows(
      () =>
        stampAgUiEventTiming(state, [{
          event: "Custom",
          payload: { elapsedMs: Number.POSITIVE_INFINITY, emittedAt: 1_786_866_357_364 },
        }]),
      TypeError,
      "elapsedMs must be a finite non-negative number",
    );
    assertThrows(
      () =>
        stampAgUiEventTiming(state, [{
          event: "Custom",
          payload: { elapsedMs: 0, emittedAt: -1 },
        }]),
      TypeError,
      "emittedAt must be a non-negative integer",
    );
  });

  it("rejects timing generated by invalid clocks", () => {
    const invalidElapsed = createAgUiEncoderState({
      nowMs: (() => {
        let reads = 0;
        return () => reads++ === 0 ? 0 : Number.NaN;
      })(),
      epochMs: null,
    });
    assertThrows(
      () => mapRuntimeStreamEventToAgUiEvents(invalidElapsed, { type: "start-step" }),
      TypeError,
      "elapsedMs must be a finite non-negative number",
    );

    const invalidEpoch = createAgUiEncoderState({ nowMs: null, epochMs: () => -1 });
    assertThrows(
      () => mapRuntimeStreamEventToAgUiEvents(invalidEpoch, { type: "start-step" }),
      TypeError,
      "emittedAt must be a non-negative integer",
    );
  });

  it("clocks the state unless a caller explicitly opts out", () => {
    // Three production composition roots build this state. An opt-in clock only
    // has to be missed at one of them to lose elapsedMs for every hosted run,
    // so the default itself is the thing worth pinning.
    const clocked = createAgUiEncoderState();
    const events = mapRuntimeStreamEventToAgUiEvents(clocked, { type: "start-step" });
    assertEquals(
      typeof events[0]?.payload.elapsedMs,
      "number",
      "the default state must stamp elapsedMs",
    );

    const optedOut = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const bare = mapRuntimeStreamEventToAgUiEvents(optedOut, { type: "start-step" });
    assertEquals(
      "elapsedMs" in (bare[0]?.payload ?? {}),
      false,
      "an explicit opt-out must leave payloads untouched",
    );
  });

  it("stamps AG-UI's own timestamp onto the frames that end a run", () => {
    // veryfront-issue-inbox#5773: the platform records when the runtime
    // finished a run from the terminal frame's `timestamp` (then `emittedAt`),
    // and falls back to the time its executor read the frame. Without a stamp
    // from the runtime, every millisecond of stream backlog between the two is
    // charged to the runtime in the Runs panel's completion delay.
    const state = createAgUiEncoderState({
      nowMs: () => 5_000,
      epochMs: () => 1_786_000_000_123,
    });
    const [finished] = stampAgUiEventTiming(state, [{
      event: "RunFinished",
      payload: { metadata: {} },
    }]);
    assertEquals(
      finished?.payload.timestamp,
      1_786_000_000_123,
      "RunFinished must carry the emit time as AG-UI's timestamp",
    );
    assertEquals(
      finished?.payload.timestamp,
      finished?.payload.emittedAt,
      "both stamps read the same clock, so they must agree on when the run ended",
    );

    const [errored] = stampAgUiEventTiming(state, [{
      event: "RunError",
      payload: { code: "EMPTY_ASSISTANT_OUTPUT", message: "no output" },
    }]);
    assertEquals(errored?.payload.timestamp, 1_786_000_000_123, "RunError ends a run too");

    // Only the terminal frames pay for the third stamp: text deltas are the
    // highest-volume frames on the wire and a reader needs no run-end time
    // from them.
    const [step] = stampAgUiEventTiming(state, [{
      event: "StepStarted",
      payload: { stepName: "step-1" },
    }]);
    assertEquals("timestamp" in (step?.payload ?? {}), false);
  });

  it("keeps the original emit time when forwarding a delayed terminal frame", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: () => 1_786_000_005_000 });
    const [delayed, fresh] = stampAgUiEventTiming(state, [
      { event: "RunFinished", payload: { metadata: {}, emittedAt: 1_786_000_000_000 } },
      { event: "RunError", payload: { message: "no output" } },
    ]);
    assertEquals(delayed?.payload.timestamp, 1_786_000_000_000);
    assertEquals(fresh?.payload.timestamp, 1_786_000_005_000);

    const [forwarded] = stampAgUiEventTiming(state, [{
      event: "RunError",
      payload: { message: "no output", emittedAt: 1_786_000_000_000 },
    }]);
    assertEquals(forwarded?.payload.timestamp, 1_786_000_000_000);
  });

  it("preserves a supplied terminal timestamp and rejects an invalid one", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: () => 1_786_000_000_123 });
    const [supplied] = stampAgUiEventTiming(state, [{
      event: "RunFinished",
      payload: { metadata: {}, timestamp: 1_786_866_357_364 },
    }]);
    assertEquals(
      supplied?.payload.timestamp,
      1_786_866_357_364,
      "a frame that already knows its emit time keeps it",
    );

    assertThrows(
      () =>
        stampAgUiEventTiming(state, [{
          event: "RunFinished",
          payload: { metadata: {}, timestamp: -1 },
        }]),
      TypeError,
      "timestamp must be a non-negative integer",
    );
  });

  it("stamps the finalized terminal frame through the production encoder root", () => {
    // finalizeAgUiEvents is what every hosted run ends through, so the stamp
    // has to survive that path and not just a direct stampAgUiEventTiming call.
    const before = Date.now();
    const events = finalizeAgUiEvents(createAgUiEncoderState(), null);
    const after = Date.now();
    const terminal = events.find((event) =>
      event.event === "RunFinished" || event.event === "RunError"
    );
    assertExists(terminal);
    const timestamp = terminal.payload.timestamp;
    assertEquals(typeof timestamp, "number", "the terminal frame must carry a timestamp");
    assertEquals(
      typeof timestamp === "number" && timestamp >= before && timestamp <= after,
      true,
      `the stamp must be the emit time, got ${String(timestamp)} outside [${before}, ${after}]`,
    );
  });

  it("maps custom data events and tool fallback error events", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "data-message-metadata",
        data: { status: "running" },
      }),
      [{
        event: "Custom",
        payload: { name: "message-metadata", value: { status: "running" } },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "data-veryfront.runtime_context",
        data: { runStartedAtUtc: "2026-07-19T07:30:00.000Z" },
      }),
      [{
        event: "RuntimeEventRecorded",
        payload: {
          runtime: "veryfront",
          kind: "runtime_context",
          value: { runStartedAtUtc: "2026-07-19T07:30:00.000Z" },
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "data-tool-call-status",
        data: { toolCallId: "tool-1", toolCallName: "create_file", status: "pending_input" },
      }),
      [{
        event: "ToolCallStatusChanged",
        payload: {
          toolCallId: "tool-1",
          status: "pending_input",
          toolCallName: "create_file",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-error",
        toolCallId: "tool-2",
        input: { url: "https://example.com" },
        errorText: "invalid url",
      }),
      [
        {
          event: "ToolCallArgs",
          payload: { toolCallId: "tool-2", delta: '{"url":"https://example.com"}' },
        },
        {
          event: "ToolCallEnd",
          payload: { toolCallId: "tool-2" },
        },
        {
          event: "ToolCallResult",
          payload: { toolCallId: "tool-2", content: { error: "invalid url" }, isError: true },
        },
      ],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-denied",
        toolCallId: "tool-3",
      }),
      [{
        event: "ToolCallResult",
        payload: { toolCallId: "tool-3", content: { error: "Tool output denied" }, isError: true },
      }],
    );
  });

  it("uses the active message owner for live references instead of record-supplied IDs", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, { type: "message-start", messageId: "message-owner" });
    const references = [
      { type: "source-url", sourceId: "source-url", url: "https://example.test/reference" },
      {
        type: "source-document",
        sourceId: "source-document",
        mediaType: "text/plain",
        title: "Notes",
      },
      { type: "file", mediaType: "text/plain", url: "https://example.test/output.txt" },
    ] as const;
    for (const reference of references) {
      const events = mapRuntimeStreamEventToAgUiEvents(state, {
        ...reference,
        parentMessageId: "forged-parent",
        messageId: "forged-message",
      });
      assertEquals(events.length, 1);
      assertEquals(events[0]?.payload.parentMessageId, "message-owner");
      assertEquals(events[0]?.payload.messageId, undefined);
    }
  });

  it("emits native frames for citations, attachments, and lifecycle names", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "source-url",
        sourceId: "web-1",
        url: "https://example.com/reference",
        title: "Reference",
      }),
      [{
        event: "UrlCited",
        payload: {
          sourceId: "web-1",
          url: "https://example.com/reference",
          title: "Reference",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "source-document",
        sourceId: "knowledge/report.md",
        mediaType: "text/markdown",
        title: "Report",
        filename: "knowledge/report.md",
      }),
      [{
        event: "DocumentCited",
        payload: {
          sourceId: "knowledge/report.md",
          mediaType: "text/markdown",
          title: "Report",
          filename: "knowledge/report.md",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "file",
        url: "https://cdn.example.com/report.pdf",
        mediaType: "application/pdf",
        filename: "report.pdf",
      }),
      [{
        event: "FileAttached",
        payload: {
          url: "https://cdn.example.com/report.pdf",
          mediaType: "application/pdf",
          filename: "report.pdf",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "data-veryfront.input_request.lifecycle",
        data: {
          action: "created",
          inputRequest: { id: "8f2f1f52-0f2a-4a3a-9b0f-0f2a4a3a9b0f", status: "open" },
        },
      }),
      [{
        event: "InputRequestCreated",
        payload: {
          inputRequest: { id: "8f2f1f52-0f2a-4a3a-9b0f-0f2a4a3a9b0f", status: "open" },
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "data-veryfront.invoke_agent.lifecycle",
        data: {
          toolCallId: "toolu_child_1",
          childRunId: "run_child_1",
          status: "running",
        },
      }),
      [{
        event: "ChildRunStatusChanged",
        payload: {
          toolCallId: "toolu_child_1",
          childRunId: "run_child_1",
          status: "running",
        },
      }],
    );
  });

  it("keeps state chunks and unknown data names custom", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "data-state-delta",
        data: [{ op: "replace", path: "/a", value: 1 }],
      }),
      [{
        event: "Custom",
        payload: {
          name: "state-delta",
          value: [{ op: "replace", path: "/a", value: 1 }],
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, { type: "data-foo", data: { a: 1 } }),
      [{ event: "Custom", payload: { name: "foo", value: { a: 1 } } }],
    );
  });

  it("forwards declared tool display labels onto ToolCallStart", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-start",
        toolCallId: "tool-display",
        toolName: "veryfront__search_knowledge",
        display: { running: "Searching the book", done: "Searched the book" },
      }),
      [{
        event: "ToolCallStart",
        payload: {
          toolCallId: "tool-display",
          toolCallName: "veryfront__search_knowledge",
          display: { running: "Searching the book", done: "Searched the book" },
        },
      }],
    );
  });

  it("omits tool display labels that are not own string data", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-start",
        toolCallId: "tool-bad-display",
        toolName: "search",
        display: { running: "", done: 7 },
      }),
      [{
        event: "ToolCallStart",
        payload: { toolCallId: "tool-bad-display", toolCallName: "search" },
      }],
    );
  });

  it("keeps provider-executed tools open until the provider returns a result", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-start",
        toolCallId: "tool-provider",
        toolName: "web_search",
      }),
      [{
        event: "ToolCallStart",
        payload: { toolCallId: "tool-provider", toolCallName: "web_search" },
      }],
    );

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-available",
        toolCallId: "tool-provider",
        output: { partial: true },
        providerExecuted: true,
        preliminary: true,
      }),
      [],
    );

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-available",
        toolCallId: "tool-provider",
        toolName: "web_search",
        input: { query: "Swedish tax residency" },
        providerExecuted: true,
      }),
      [
        {
          event: "ToolCallArgs",
          payload: {
            toolCallId: "tool-provider",
            delta: '{"query":"Swedish tax residency"}',
          },
        },
        {
          event: "ToolCallEnd",
          payload: { toolCallId: "tool-provider" },
        },
      ],
    );

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-available",
        toolCallId: "tool-provider",
        output: { type: "web_search_result", answer: "resident" },
        providerExecuted: true,
      }),
      [{
        event: "ToolCallResult",
        payload: {
          toolCallId: "tool-provider",
          content: { type: "web_search_result", answer: "resident" },
          isError: false,
        },
      }],
    );
  });

  it("flags an error-shaped tool output as an error result", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-available",
        toolCallId: "tool-1",
        output: { error: "tool_error", message: "Requested entity was not found" },
      }),
      [{
        event: "ToolCallResult",
        payload: {
          toolCallId: "tool-1",
          content: { error: "tool_error", message: "Requested entity was not found" },
          isError: true,
        },
      }],
    );
  });

  it("keeps the provider verdict on a provider-executed result and classifies forwarded ones", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const output = { error: "result metadata", answer: 42 };

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-available",
        toolCallId: "tool-1",
        output,
        providerExecuted: true,
      }),
      [{
        event: "ToolCallResult",
        payload: { toolCallId: "tool-1", content: output, isError: false },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-available",
        toolCallId: "tool-2",
        output,
      }),
      [{
        event: "ToolCallResult",
        payload: { toolCallId: "tool-2", content: output, isError: true },
      }],
    );
  });

  it("flags provider error and serialized error outputs as error results", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const providerError = { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" };
    const serializedError = '{"error":"tool_error","message":"Requested entity was not found"}';

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-available",
        toolCallId: "tool-1",
        output: providerError,
      }),
      [{
        event: "ToolCallResult",
        payload: { toolCallId: "tool-1", content: providerError, isError: true },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-output-available",
        toolCallId: "tool-2",
        output: serializedError,
      }),
      [{
        event: "ToolCallResult",
        payload: { toolCallId: "tool-2", content: serializedError, isError: true },
      }],
    );
  });

  it("closes open text before orphan tool-input-delta is forwarded", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-start",
        messageId: "assistant-orphan",
      }),
      [],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "text-delta",
        delta: "Now I have enough material to write the file.",
      }),
      [
        {
          event: "TextMessageStart",
          payload: { messageId: "assistant-orphan", contentId: "text:0", role: "assistant" },
        },
        {
          event: "TextMessageContent",
          payload: {
            messageId: "assistant-orphan",
            contentId: "text:0",
            delta: "Now I have enough material to write the file.",
          },
        },
      ],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-delta",
        toolCallId: "tool-orphan",
        inputTextDelta: '{"path":"research/ai-ontologies.md"',
      }),
      [
        {
          event: "TextMessageEnd",
          payload: { messageId: "assistant-orphan", contentId: "text:0" },
        },
        {
          event: "ToolCallArgs",
          payload: { toolCallId: "tool-orphan", delta: '{"path":"research/ai-ontologies.md"' },
        },
      ],
    );
  });

  it("closes open reasoning before orphan tool-input-delta is forwarded", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-start",
        messageId: "assistant-orphan-reasoning",
      }),
      [],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-start",
        id: "reasoning-orphan",
      }),
      [{
        event: "ReasoningMessageStart",
        payload: {
          messageId: "assistant-orphan-reasoning:reasoning:0",
          contentId: "reasoning-orphan",
          role: "reasoning",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-delta",
        id: "reasoning-orphan",
        delta: "I should gather one more source before calling the tool.",
      }),
      [{
        event: "ReasoningMessageContent",
        payload: {
          messageId: "assistant-orphan-reasoning:reasoning:0",
          contentId: "reasoning-orphan",
          delta: "I should gather one more source before calling the tool.",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-delta",
        toolCallId: "tool-orphan-reasoning",
        inputTextDelta: '{"query":"ai ontologies"}',
      }),
      [
        {
          event: "ReasoningMessageEnd",
          payload: {
            messageId: "assistant-orphan-reasoning:reasoning:0",
            contentId: "reasoning-orphan",
          },
        },
        {
          event: "ToolCallArgs",
          payload: {
            toolCallId: "tool-orphan-reasoning",
            delta: '{"query":"ai ontologies"}',
          },
        },
      ],
    );
  });

  it("closes reasoning when non-reasoning events interrupt it", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-start",
        messageId: "assistant-3",
      }),
      [],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-start",
        id: "reasoning-1",
      }),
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
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-delta",
        id: "reasoning-1",
        delta: "thinking",
      }),
      [{
        event: "ReasoningMessageContent",
        payload: {
          messageId: "assistant-3:reasoning:0",
          contentId: "reasoning-1",
          delta: "thinking",
        },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "tool-input-start",
        toolCallId: "tool-4",
        toolName: "web_search",
      }),
      [
        {
          event: "ReasoningMessageEnd",
          payload: { messageId: "assistant-3:reasoning:0", contentId: "reasoning-1" },
        },
        {
          event: "ToolCallStart",
          payload: {
            toolCallId: "tool-4",
            toolCallName: "web_search",
            parentMessageId: "assistant-3",
          },
        },
      ],
    );
  });

  it("preserves text block identity as contentId under the assistant message", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-start",
        messageId: "assistant-1",
      }),
      [],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "text-start",
        id: "block-1",
      }),
      [{
        event: "TextMessageStart",
        payload: { messageId: "assistant-1", contentId: "block-1", role: "assistant" },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "text-delta",
        id: "block-1",
        delta: "hello",
      }),
      [{
        event: "TextMessageContent",
        payload: { messageId: "assistant-1", contentId: "block-1", delta: "hello" },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "text-end",
        id: "block-1",
      }),
      [{
        event: "TextMessageEnd",
        payload: { messageId: "assistant-1", contentId: "block-1" },
      }],
    );
  });

  it("starts a new AG-UI text block when the runtime text block id changes", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-start",
      messageId: "assistant-1",
    });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "text-delta",
      id: "block-1",
      delta: "first",
    });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "text-delta",
        id: "block-2",
        delta: "second",
      }),
      [
        {
          event: "TextMessageEnd",
          payload: { messageId: "assistant-1", contentId: "block-1" },
        },
        {
          event: "TextMessageStart",
          payload: { messageId: "assistant-1", contentId: "block-2", role: "assistant" },
        },
        {
          event: "TextMessageContent",
          payload: { messageId: "assistant-1", contentId: "block-2", delta: "second" },
        },
      ],
    );
  });

  it("finalizes metadata and emits terminal errors for empty output", () => {
    const visibleState = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(visibleState, {
      type: "message-start",
      messageId: "assistant-2",
    });
    mapRuntimeStreamEventToAgUiEvents(visibleState, {
      type: "text-start",
      id: "text-1",
    });

    assertEquals(
      finalizeAgUiEvents(visibleState, {
        text: "done",
        messages: [],
        toolCalls: [],
        status: "completed",
        usage: {
          promptTokens: 12,
          completionTokens: 8,
          totalTokens: 20,
          cachedInputTokens: 4,
          cacheCreationInputTokens: 6,
          cacheReadInputTokens: 4,
          reasoningTokens: 2,
          billableInputTokens: 12,
          billableOutputTokens: 10,
          costUsd: 0.002,
          providerInputCostUsd: 0.0004,
          providerOutputCostUsd: 0.0006,
          providerCostUsd: 0.001,
          ...legacyCharges,
          costCredits: 2,
          costSource: "gateway",
          billingMode: "deferred",
          usageCaptureStatus: "complete",
        },
        metadata: {
          finishReason: "stop",
          costUsd: 0.004,
          ...legacyCharges,
        },
      }),
      [
        {
          event: "TextMessageEnd",
          payload: { messageId: "assistant-2", contentId: "text-1" },
        },
        {
          event: "RunFinished",
          payload: {
            metadata: {
              inputTokens: 12,
              outputTokens: 8,
              totalTokens: 20,
              cachedInputTokens: 4,
              cacheCreationInputTokens: 6,
              cacheReadInputTokens: 4,
              billableInputTokens: 12,
              billableOutputTokens: 10,
              providerInputCostUsd: 0.0004,
              providerOutputCostUsd: 0.0006,
              providerCostUsd: 0.001,
              costCredits: 2,
              costSource: "gateway",
              billingMode: "deferred",
              reasoningTokens: 2,
              finishReason: "stop",
              usageCaptureStatus: "complete",
            },
          },
        },
      ],
    );

    const reasoningState = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(reasoningState, {
      type: "message-start",
      messageId: "assistant-4",
    });
    mapRuntimeStreamEventToAgUiEvents(reasoningState, {
      type: "reasoning-start",
      id: "reasoning-2",
    });
    mapRuntimeStreamEventToAgUiEvents(reasoningState, {
      type: "reasoning-delta",
      id: "reasoning-2",
      delta: "Thinking",
    });

    assertEquals(
      finalizeAgUiEvents(reasoningState, {
        text: "done",
        messages: [],
        toolCalls: [],
        status: "completed",
        usage: {
          promptTokens: 2,
          completionTokens: 1,
          totalTokens: 3,
        },
        metadata: {
          finishReason: "stop",
        },
      }),
      [
        {
          event: "ReasoningMessageEnd",
          payload: { messageId: "assistant-4:reasoning:0", contentId: "reasoning-2" },
        },
        {
          event: "RunFinished",
          payload: {
            metadata: {
              inputTokens: 2,
              outputTokens: 1,
              totalTokens: 3,
              finishReason: "stop",
            },
          },
        },
      ],
    );

    const emptyState = createAgUiEncoderState({ nowMs: null, epochMs: null });
    assertEquals(
      finalizeAgUiEvents(emptyState, null),
      [{
        event: "RunError",
        payload: {
          code: "EMPTY_ASSISTANT_OUTPUT",
          message: "Agent run produced no assistant-visible output",
        },
      }],
    );
  });

  it("streams tool activity without treating it as visible assistant output", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    for (const active of [true, false]) {
      assertEquals(
        mapRuntimeStreamEventToAgUiEvents(state, {
          type: "data-veryfront.tool_input_activity",
          data: { active },
        }),
        [{
          event: "RuntimeEventRecorded",
          payload: { runtime: "veryfront", kind: "tool_input_activity", value: { active } },
        }],
      );
    }
    assertEquals(finalizeAgUiEvents(state, null), [{
      event: "RunError",
      payload: {
        code: "EMPTY_ASSISTANT_OUTPUT",
        message: "Agent run produced no assistant-visible output",
      },
    }]);
  });

  it("does not complete a bookkeeping-only runtime context stream", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "data-veryfront.runtime_context",
      data: { runStartedAtUtc: "2026-10-06T08:00:21.000Z" },
    });
    assertEquals(finalizeAgUiEvents(state, null), [{
      event: "RunError",
      payload: {
        code: "EMPTY_ASSISTANT_OUTPUT",
        message: "Agent run produced no assistant-visible output",
      },
    }]);
  });

  it("preserves fitting structured output after reducing an oversized finish reason", () => {
    const marker = {
      captureStatus: "partial",
      reasons: ["array_truncated"],
      value: [...Array.from({ length: 100 }, (_, index) => index), "[truncated 50 items]"],
    };
    for (
      const fixture of [
        { object: { answer: 42 }, objectEncoding: undefined },
        { object: marker, objectEncoding: "snapshot" },
      ]
    ) {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "done" });
      const events = mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-finish",
        finishReason: "\u0000".repeat(MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES),
        totalUsage: { inputTokens: 2, outputTokens: 3 },
        ...fixture,
      });
      const value = events[0]?.payload.value as Record<string, unknown>;
      assertEquals(value.finishReason, {
        captureStatus: "partial",
        field: "finishReason",
        reasons: ["serialized_budget_exhausted"],
      });
      assertEquals(value.object, fixture.object);
      assertEquals(value.totalUsage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
      const [normalized] = normalizeConversationRunEvent({
        type: "RUNTIME_EVENT_RECORDED",
        ...events[0]?.payload,
      });
      if (!normalized) throw new Error("Expected durable finish metadata");
      assertEquals(
        getConversationRunEventJsonByteLength(normalized) <=
          MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
        true,
      );
      assertEquals(
        finalizeAgUiEvents(state, null).find((event) => event.event === "RunFinished")?.payload
          .result,
        fixture.object,
      );
    }
  });

  it("restores structured output when finish metadata fits alone but leaves no object budget", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const [small] = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      finishReason: "r",
    });
    const [sized] = normalizeConversationRunEvent({
      type: "RUNTIME_EVENT_RECORDED",
      ...small?.payload,
      elapsedMs: Number.MAX_VALUE,
      emittedAt: Number.MAX_VALUE,
    });
    if (!sized) throw new Error("Expected finish metadata record");
    const reason = "r".repeat(
      MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES - getConversationRunEventJsonByteLength(sized) + 1 -
        16,
    );
    mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "done" });
    const [event] = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      finishReason: reason,
      object: { answer: 42 },
    });
    const value = event?.payload.value as Record<string, unknown>;
    assertEquals(value.finishReason, {
      captureStatus: "partial",
      field: "finishReason",
      reasons: ["serialized_budget_exhausted"],
    });
    assertEquals(value.object, { answer: 42 });
    assertEquals(
      finalizeAgUiEvents(state, null).find((entry) => entry.event === "RunFinished")?.payload
        .result,
      { answer: 42 },
    );
  });

  it("keeps oversized message-finish result metadata durable without losing usage", () => {
    const state = createAgUiEncoderState({
      nowMs: () => 100,
      epochMs: () => Number.MAX_VALUE,
    });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      finishReason: "stop",
      totalUsage: {
        inputTokens: 2,
        outputTokens: 3,
        reasoningTokens: 1,
        usageCaptureStatus: "complete",
      },
      object: {
        answer: "preserved",
        padding: '\\"\n😀'.repeat(MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES / 4),
      },
    });
    const event = events[0];
    if (!event) throw new Error("Expected message-finish metadata event");

    const [normalized] = normalizeConversationRunEvent({
      type: "RUNTIME_EVENT_RECORDED",
      ...event.payload,
    });
    if (!normalized) throw new Error("Expected normalized durable metadata event");
    const value = normalized.value as Record<string, unknown>;
    const object = value.object as { captureStatus?: unknown; value?: Record<string, unknown> };
    const objectValue = object.value ?? {};

    assertEquals(normalized.type, "RUNTIME_EVENT_RECORDED");
    assertEquals(normalized.kind, "message_finish_metadata");
    assertEquals(normalized.elapsedMs, 0);
    assertEquals(normalized.emittedAt, Number.MAX_VALUE);
    assertEquals(value.finishReason, "stop");
    assertEquals(value.totalUsage, {
      inputTokens: 2,
      outputTokens: 3,
      totalTokens: 5,
      reasoningTokens: 1,
      usageCaptureStatus: "complete",
    });
    assertEquals(object.captureStatus, "partial");
    assertEquals(objectValue.answer, "preserved");
    assertEquals(String(objectValue.padding).includes("[truncated]"), true);
    assertEquals(
      getConversationRunEventJsonByteLength(normalized) <= MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
      true,
    );
  });

  it("records message-finish metadata without completing bookkeeping-only output", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-finish",
        finishReason: "stop",
        totalUsage: {
          inputTokens: 2,
          outputTokens: 3,
          reasoningTokens: 1,
          costUsd: 0.002,
          ...legacyCharges,
          providerInputCostUsd: 0.0004,
          providerOutputCostUsd: 0.0006,
          providerCostUsd: 0.001,
          costCredits: 2,
          usageCaptureStatus: "complete",
        },
        object: { answer: 42 },
      }),
      [{
        event: "RuntimeEventRecorded",
        payload: {
          runtime: "veryfront",
          kind: "message_finish_metadata",
          value: {
            finishReason: "stop",
            totalUsage: {
              inputTokens: 2,
              outputTokens: 3,
              totalTokens: 5,
              reasoningTokens: 1,
              providerInputCostUsd: 0.0004,
              providerOutputCostUsd: 0.0006,
              providerCostUsd: 0.001,
              costCredits: 2,
              usageCaptureStatus: "complete",
            },
            object: { answer: 42 },
          },
        },
      }],
    );
    assertEquals(state.metadata.finishReason, "stop");
    assertEquals(state.metadata.inputTokens, 2);
    assertEquals(state.metadata.outputTokens, 3);
    assertEquals(state.metadata.totalTokens, 5);
    assertEquals(state.metadata.reasoningTokens, 1);
    assertEquals(
      finalizeAgUiEvents(state, null),
      [{
        event: "RunError",
        payload: {
          code: "EMPTY_ASSISTANT_OUTPUT",
          message: "Agent run produced no assistant-visible output",
        },
      }],
    );
  });

  it("distinguishes an explicit undefined finish object from absent structured output", () => {
    for (
      const event of [{ type: "message-finish", object: undefined }, { type: "message-finish" }]
    ) {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      mapRuntimeStreamEventToAgUiEvents(state, event);
      mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "done" });
      const finished = finalizeAgUiEvents(state, null).find((entry) =>
        entry.event === "RunFinished"
      );
      if (Object.hasOwn(event, "object")) {
        assertEquals(finished?.payload.result, {
          captureStatus: "unsupported",
          reasons: ["unsupported_undefined"],
          value: "[unsupported undefined]",
        });
      } else {
        assertEquals(Object.hasOwn(finished?.payload ?? {}, "result"), false);
      }
    }
  });

  it("reports the message-finish object snapshot as the RunFinished result", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "{}" });
    const marker = {
      captureStatus: "unsupported",
      reasons: ["unsupported_bigint"],
      value: "[unsupported bigint]",
    };
    mapRuntimeStreamEventToAgUiEvents(state, { type: "message-finish", object: marker });

    const events = finalizeAgUiEvents(
      state,
      {
        text: "{}",
        messages: [],
        toolCalls: [],
        status: "completed",
        // The caller-visible value JSON cannot represent.
        object: 12n,
      } as unknown as Parameters<typeof finalizeAgUiEvents>[1],
    );
    const finished = events.find((event) => event.event === "RunFinished");

    assertEquals((finished?.payload as { result?: unknown }).result, marker);
    JSON.stringify(finished?.payload);
  });

  for (
    const fixture of [
      { name: "bigint", object: 12n, reason: "unsupported_bigint", value: "[unsupported bigint]" },
      {
        name: "Date",
        object: new Date(0),
        reason: "unsupported_object",
        value: "[unsupported object]",
      },
      {
        name: "undefined",
        object: undefined,
        reason: "unsupported_undefined",
        value: "[unsupported undefined]",
      },
    ]
  ) {
    it(`snapshots the final-response ${fixture.name} fallback without a message-finish object`, () => {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "{}" });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "message-finish", finishReason: "stop" });
      const response = {
        text: "{}",
        messages: [],
        toolCalls: [],
        status: "completed" as const,
        object: fixture.object,
      };
      const events = finalizeAgUiEvents(state, response);
      const finished = events.filter((event) => event.event === "RunFinished");
      assertEquals(finished.length, 1);
      assertEquals(finished[0]?.payload.result, {
        captureStatus: "unsupported",
        reasons: [fixture.reason],
        value: fixture.value,
      });
      const serialized = JSON.stringify(finished[0]?.payload);
      assertEquals(JSON.parse(serialized).result, finished[0]?.payload.result);
      assertEquals(response.object, fixture.object);
    });
  }

  it("preserves authored JSON objects that resemble capture envelopes", () => {
    const object = { captureStatus: "partial", reasons: ["retry", "retry"], value: 42 };
    for (const withFinish of [false, true]) {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "{}" });
      if (withFinish) mapRuntimeStreamEventToAgUiEvents(state, { type: "message-finish", object });
      const events = finalizeAgUiEvents(state, {
        text: "{}",
        messages: [],
        toolCalls: [],
        status: "completed",
        object,
      });
      const finished = events.find((event) => event.event === "RunFinished");
      assertEquals(finished?.payload.result, object);
      assertEquals(JSON.parse(JSON.stringify(finished?.payload.result)), object);
      assertEquals(object.reasons, ["retry", "retry"]);
    }
  });

  it("uses a data-only final response as the RunFinished result", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "done" });
    const finished = finalizeAgUiEvents(state, {
      text: "done",
      data: { answer: 42 },
      messages: [],
      toolCalls: [],
      status: "completed",
    }).find((event) => event.event === "RunFinished");

    assertEquals(finished?.payload.result, { answer: 42 });
  });

  it("preserves authored envelope fields when their value requires a snapshot", () => {
    for (
      const fixture of [
        {
          value: 12n,
          reasons: ["unsupported_bigint", "unsupported_property"],
          snapshot: "[unsupported bigint]",
        },
        {
          value: Array.from({ length: 150 }, (_, index) => index),
          reasons: ["array_truncated"],
          snapshot: [...Array.from({ length: 100 }, (_, index) => index), "[truncated 50 items]"],
        },
      ]
    ) {
      const object = {
        captureStatus: "unsupported",
        reasons: ["retry", "retry"],
        value: fixture.value,
      };
      for (const withFinish of [false, true]) {
        const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
        mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "{}" });
        if (withFinish) {
          mapRuntimeStreamEventToAgUiEvents(state, { type: "message-finish", object });
        }
        const finished = finalizeAgUiEvents(state, {
          text: "{}",
          messages: [],
          toolCalls: [],
          status: "completed",
          object,
        }).find((event) => event.event === "RunFinished");
        assertEquals(finished?.payload.result, {
          captureStatus: "partial",
          reasons: fixture.reasons,
          value: {
            captureStatus: "unsupported",
            reasons: ["retry", "retry"],
            value: fixture.snapshot,
          },
        });
        JSON.stringify(finished?.payload);
        assertEquals(object.reasons, ["retry", "retry"]);
      }
    }
  });

  it("preserves JSON data when an explicit snapshot declaration has an invalid envelope", () => {
    const hiddenStatus = { captureStatus: "partial", reasons: ["retry"], value: 42 };
    Object.defineProperty(hiddenStatus, "captureStatus", { enumerable: false });
    const nullPrototype = Object.assign(Object.create(null), {
      captureStatus: "partial",
      reasons: ["retry"],
      value: 42,
    });
    for (
      const object of [
        null,
        42,
        [],
        hiddenStatus,
        nullPrototype,
        { captureStatus: "unknown", reasons: ["retry"], value: 42 },
        { captureStatus: "partial", reasons: [], value: 42 },
        { captureStatus: "partial", reasons: ["x".repeat(129)], value: 42 },
        { captureStatus: "partial", reasons: [42], value: 42 },
        { captureStatus: "partial", reasons: null, value: 42 },
        { captureStatus: "partial", reasons: ["retry"], value: 42, extra: "keep" },
      ]
    ) {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "done" });
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-finish",
        objectEncoding: "snapshot",
        object,
      });
      const result = finalizeAgUiEvents(state, null).find((event) => event.event === "RunFinished")
        ?.payload.result;
      assertEquals(result, JSON.parse(JSON.stringify(object)));
    }
  });

  it("does not invoke accessors while validating a declared snapshot envelope", () => {
    let reads = 0;
    const reasons = ["retry"];
    Object.defineProperty(reasons, 0, {
      enumerable: true,
      get() {
        reads++;
        throw new Error("reason accessor must not run");
      },
    });
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "done" });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      objectEncoding: "snapshot",
      object: { captureStatus: "partial", reasons, value: 42 },
    });
    assertEquals(reads, 0);
    assertEquals(
      finalizeAgUiEvents(state, null).find((event) => event.event === "RunFinished")?.payload
        .result,
      {
        captureStatus: "partial",
        reasons: ["accessor_property"],
        value: { captureStatus: "partial", reasons: ["[unsupported accessor]"], value: 42 },
      },
    );
  });

  it("re-budgets declared snapshots without mutating the producer's capture reasons", () => {
    const object = {
      captureStatus: "partial",
      reasons: ["array_truncated"],
      value: { answer: 42, padding: "x".repeat(2 * 1024 * 1024) },
    };
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "done" });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      objectEncoding: "snapshot",
      object,
    });
    const snapshot = (events[0]?.payload.value as {
      object: {
        captureStatus: string;
        reasons: string[];
        value: { answer: number; padding: string };
      };
    }).object;
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals(snapshot.reasons.includes("array_truncated"), true);
    assertEquals(snapshot.reasons.includes("string_truncated"), true);
    assertEquals(snapshot.value.answer, 42);
    assertEquals(snapshot.value.padding.endsWith("… [truncated]"), true);
    assertEquals(object.reasons, ["array_truncated"]);
    assertEquals(object.value.padding.length, 2 * 1024 * 1024);
    const [normalized] = normalizeConversationRunEvent({
      type: "RUNTIME_EVENT_RECORDED",
      ...events[0]?.payload,
    });
    if (!normalized) throw new Error("Expected durable finish metadata");
    assertEquals(
      getConversationRunEventJsonByteLength(normalized) <= MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
      true,
    );
    assertEquals(
      finalizeAgUiEvents(state, null).find((event) => event.event === "RunFinished")?.payload
        .result,
      snapshot,
    );
  });

  it("rejects malformed omission markers in declared array snapshots without reading accessors", () => {
    const inputs: unknown[][] = [
      "authored data",
      null,
      "[truncated 0 items]",
      "[truncated -1 items]",
      "[truncated 1.5 items]",
      "[truncated 1a items]",
      "[truncated  items]",
      "[truncated 5 wrong]",
    ].map((tail) => [...Array.from({ length: 100 }, (_, index) => index), tail]);
    const sparse: unknown[] = Array.from({ length: 100 }, (_, index) => index);
    sparse.length = 101;
    inputs.push(sparse);
    const accessor: unknown[] = Array.from({ length: 100 }, (_, index) => index);
    let reads = 0;
    Object.defineProperty(accessor, 100, {
      enumerable: true,
      get() {
        reads++;
        throw new Error("tail accessor must not run");
      },
    });
    inputs.push(accessor);
    for (const input of inputs) {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "done" });
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-finish",
        objectEncoding: "snapshot",
        object: { captureStatus: "partial", reasons: ["array_truncated"], value: input },
      });
      const result = finalizeAgUiEvents(state, null).find((event) => event.event === "RunFinished")
        ?.payload.result;
      assertEquals(result, {
        captureStatus: "partial",
        reasons: ["array_truncated"],
        value: [...Array.from({ length: 100 }, (_, index) => index), "[truncated 1 items]"],
      });
    }
    assertEquals(reads, 0);
  });

  it("records unsupported markers for reflection failures in finish snapshots and fallbacks", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (
      const object of [
        revoked.proxy,
        new Proxy({}, {
          getPrototypeOf() {
            throw new Error("prototype reflection failed");
          },
        }),
        new Proxy({}, {
          ownKeys() {
            throw new Error("key reflection failed");
          },
        }),
        new Proxy({ answer: 42 }, {
          getOwnPropertyDescriptor() {
            throw new Error("descriptor reflection failed");
          },
        }),
      ]
    ) {
      for (const mode of ["fallback", "value", "snapshot"]) {
        const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
        mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "{}" });
        if (mode !== "fallback") {
          mapRuntimeStreamEventToAgUiEvents(state, {
            type: "message-finish",
            object,
            ...(mode === "snapshot" ? { objectEncoding: "snapshot" } : {}),
          });
        }
        const events = finalizeAgUiEvents(state, {
          text: "{}",
          messages: [],
          toolCalls: [],
          status: "completed",
          object,
        });
        const finished = events.filter((event) => event.event === "RunFinished");
        assertEquals(finished.length, 1);
        assertEquals(events.some((event) => event.event === "RunError"), false);
        assertEquals(finished[0]?.payload.result, {
          captureStatus: "unsupported",
          reasons: ["unsupported_object"],
          value: "[unsupported object]",
        });
        JSON.stringify(finished[0]?.payload);
      }
    }
  });

  it("bounds the final-response fallback to the durable metadata budget", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "{}" });
    const events = finalizeAgUiEvents(state, {
      text: "{}",
      messages: [],
      toolCalls: [],
      status: "completed",
      object: {
        answer: "preserved",
        padding: '\\"\n😀'.repeat(MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES / 4),
      },
    });
    const result = events.find((event) => event.event === "RunFinished")?.payload.result;
    assertEquals((result as { captureStatus?: unknown })?.captureStatus, "partial");
    const [normalized] = normalizeConversationRunEvent({
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "message_finish_metadata",
      value: { object: result },
    });
    if (!normalized) throw new Error("Expected normalized fallback metadata");
    assertEquals(
      getConversationRunEventJsonByteLength(normalized) <= MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
      true,
    );
    assertEquals((normalized.value as { object?: unknown }).object, result);
  });

  it("keeps the normal array limit for authored or accessor-backed extra entries", () => {
    for (
      const tail of [
        "authored data",
        "[truncated 50 items]",
        "[truncated 0 items]",
        "[truncated -1 items]",
        "[truncated 1.5 items]",
        12n,
      ]
    ) {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      const input: unknown[] = [...Array.from({ length: 100 }, (_, index) => index), tail];
      const events = mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-finish",
        object: input,
      });
      const object = (events[0]?.payload.value as {
        object: { captureStatus: string; reasons: string[]; value: unknown[] };
      }).object;
      assertEquals(object.captureStatus, "partial");
      assertEquals(object.reasons, ["array_truncated"]);
      assertEquals(object.value.length, 101);
      assertEquals(object.value[100], "[truncated 1 items]");
    }
    const input: unknown[] = Array.from({ length: 100 }, (_, index) => index);
    let reads = 0;
    Object.defineProperty(input, 100, {
      enumerable: true,
      get() {
        reads++;
        throw new Error("extra accessor must not run");
      },
    });
    const events = mapRuntimeStreamEventToAgUiEvents(
      createAgUiEncoderState({ nowMs: null, epochMs: null }),
      { type: "message-finish", object: input },
    );
    assertEquals(reads, 0);
    assertEquals((events[0]?.payload.value as { object: { reasons: string[] } }).object.reasons, [
      "array_truncated",
    ]);
  });

  it("preserves a parsed null in the final-response fallback", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, { type: "text-delta", id: "text-1", delta: "null" });
    const events = finalizeAgUiEvents(state, {
      text: "null",
      messages: [],
      toolCalls: [],
      status: "completed",
      object: null,
    });
    const finished = events.find((event) => event.event === "RunFinished");
    assertEquals(finished?.payload.result, null);
  });

  it("records message-finish finishReason without an object", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-finish",
        finishReason: "stop",
      }),
      [{
        event: "RuntimeEventRecorded",
        payload: {
          runtime: "veryfront",
          kind: "message_finish_metadata",
          value: { finishReason: "stop" },
        },
      }],
    );
    assertEquals(state.metadata.finishReason, "stop");
  });

  it("rejects conflicting structured aliases at the shared finish boundary", () => {
    assertThrows(() =>
      mapRuntimeStreamEventToAgUiEvents(createAgUiEncoderState(), {
        type: "message-finish",
        data: { answer: 42 },
        object: { answer: 41 },
      })
    );
  });

  it("records oversized finishReason as partial metadata without failing", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      finishReason: "x".repeat(1_048_577),
    });
    const value = events[0]?.payload.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(value.finishReason, {
      captureStatus: "partial",
      field: "finishReason",
      reasons: ["string_truncated"],
    });
    assertEquals(state.metadata.finishReason, undefined);
  });

  it("records escaped oversized finishReason as partial metadata without failing", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      finishReason: "\u0000".repeat(800_000),
    });
    const value = events[0]?.payload.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(value.finishReason, {
      captureStatus: "partial",
      field: "finishReason",
      reasons: ["serialized_budget_exhausted"],
    });
    assertEquals(state.metadata.finishReason, undefined);
  });

  it("marks non-plain parsed outputs unsupported instead of capturing an empty object", () => {
    class ParsedResult {}
    for (const object of [new Date(0), new Map(), new ParsedResult()]) {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      const events = mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-finish",
        object,
      });
      assertEquals(events[0]?.payload.value, {
        object: {
          captureStatus: "unsupported",
          reasons: ["unsupported_object"],
          value: "[unsupported object]",
        },
      });
    }
  });

  it("records oversized message-finish objects as partial metadata without failing", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      finishReason: "stop",
      object: { answer: "x".repeat(1_048_577) },
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const object = value.object as Record<string, unknown>;
    const partial = object.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(object.captureStatus, "partial");
    assertEquals(object.reasons, ["string_truncated"]);
    assertEquals(typeof partial.answer, "string");
    assertEquals((partial.answer as string).length < 1_048_577, true);
    assertEquals(value.finishReason, "stop");
  });

  it("records cyclic message-finish objects as partial metadata without failing", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const cyclic: Record<string, unknown> = { label: "cycle" };
    cyclic.self = cyclic;

    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object: cyclic,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const object = value.object as Record<string, unknown>;
    const partial = object.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(object.captureStatus, "partial");
    assertEquals(object.reasons, ["circular"]);
    assertEquals(partial.label, "cycle");
    assertEquals(partial.self, "[circular]");
  });

  it("preserves literal __proto__ keys in message-finish object metadata", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const source = JSON.parse('{"__proto__":{"fixture":true}}');
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object: source,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const object = value.object as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals((object.__proto__ as Record<string, unknown>).fixture, true);
  });

  it("records aggregate-budget message-finish objects as partial metadata", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const object: Record<string, string> = {};
    for (let index = 0; index < 100; index++) {
      object[`field${index}`] = "x".repeat(20_000);
    }

    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const snapshot = value.object as Record<string, unknown>;
    const partial = snapshot.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals((snapshot.reasons as string[]).includes("string_truncated"), true);
    assertEquals(
      Object.values(partial).some((entry) => entry === "[truncated message-finish object budget]"),
      true,
    );
  });

  it("does not hang when multibyte truncation cannot fit a prefix", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object: {
        a: "x".repeat(1_048_560),
        b: "😀".repeat(20),
      },
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const snapshot = value.object as Record<string, unknown>;
    const partial = snapshot.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals((snapshot.reasons as string[]).includes("string_truncated"), true);
    assertEquals(
      Object.values(partial).some((entry) => String(entry).includes("[truncated]")),
      true,
    );
    assertEquals(
      getConversationRunEventJsonByteLength({
        type: "RUNTIME_EVENT_RECORDED",
        ...events[0]?.payload,
      }) <=
        MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
      true,
    );
  });

  it("skips oversized message-finish object keys before native validation", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const object: Record<string, unknown> = { kept: true };
    object["x".repeat(16 * 1024 + 1)] = "oversized";

    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const snapshot = value.object as Record<string, unknown>;
    const partial = snapshot.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals(snapshot.reasons, ["object_key_unsupported"]);
    assertEquals(partial.kept, true);
    assertEquals(Object.keys(partial).length, 1);
  });

  it("records escaped-string snapshots as partial metadata before native validation", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object: { answer: "\u0000".repeat(800_000) },
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const snapshot = value.object as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals(snapshot.reasons, ["string_truncated"]);
    assertEquals(
      getConversationRunEventJsonByteLength({
        type: "RUNTIME_EVENT_RECORDED",
        ...events[0]?.payload,
      }) <=
        MAX_CONVERSATION_RUN_EVENT_PAYLOAD_BYTES,
      true,
    );
  });

  it("records structurally large key snapshots as partial metadata before native validation", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const object = Array.from({ length: 10 }, () => {
      const entry: Record<string, number> = {};
      for (let index = 0; index < 100; index++) {
        entry[`${index}-${"k".repeat(5_000)}`] = index;
      }
      return entry;
    });

    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const snapshot = value.object as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals(snapshot.reasons, ["serialized_budget_exhausted"]);
  });

  it("keeps exactly one hundred eligible message-finish properties complete", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const object: Record<string, number> = {};
    for (let index = 0; index < 100; index++) object[`key${index}`] = index;

    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(value.object, object);
  });

  it("marks message-finish objects partial when a 101st eligible property is omitted", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const object: Record<string, number> = {};
    for (let index = 0; index < 101; index++) object[`key${index}`] = index;

    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const snapshot = value.object as Record<string, unknown>;
    const partial = snapshot.value as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals(snapshot.reasons, ["object_keys_truncated"]);
    assertEquals(Object.keys(partial).length, 100);
  });

  it("records aggregate-wide message-finish objects as partial metadata", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const object = Array.from(
      { length: 100 },
      () => Array.from({ length: 100 }, () => Array.from({ length: 11 }, () => 0)),
    );

    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const snapshot = value.object as Record<string, unknown>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals((snapshot.reasons as string[]).includes("aggregate_budget_exhausted"), true);
  });

  it("preserves repeated message-finish object references without marking them circular", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const shared = { value: 1 };
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object: { a: shared, b: shared },
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const object = value.object as Record<string, Record<string, unknown>>;

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(object, { a: { value: 1 }, b: { value: 1 } });
  });

  it("does not invoke array accessors while recording message-finish objects", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const object: unknown[] = [];
    let getterCalls = 0;
    Object.defineProperty(object, "0", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("array accessor invoked");
      },
    });

    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-finish",
      object,
    });
    const value = events[0]?.payload.value as Record<string, unknown>;
    const snapshot = value.object as Record<string, unknown>;
    const partial = snapshot.value as unknown[];

    assertEquals(events[0]?.event, "RuntimeEventRecorded");
    assertEquals(getterCalls, 0);
    assertEquals(snapshot.captureStatus, "partial");
    assertEquals(snapshot.reasons, ["accessor_property"]);
    assertEquals(partial[0], "[unsupported accessor]");
  });

  it("does not treat step lifecycle events as assistant-visible output", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    const stepStart = mapRuntimeStreamEventToAgUiEvents(state, { type: "step-start" });
    assertEquals(stepStart[0]?.event, "StepStarted");
    assertEquals(stepStart[0]?.payload.stepName, "step-1");
    const stepId = requireStepId(stepStart[0]?.payload.stepId);
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, { type: "step-end" }),
      [{ event: "StepFinished", payload: { stepName: "step-1", stepId } }],
    );

    assertEquals(
      finalizeAgUiEvents(state, null),
      [{
        event: "RunError",
        payload: {
          code: "EMPTY_ASSISTANT_OUTPUT",
          message: "Agent run produced no assistant-visible output",
        },
      }],
    );
  });

  it("reports the one-hour cache-write share in RunFinished only when usage carries it", () => {
    const finish = (usage: Record<string, number>) => {
      const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "message-start", messageId: "a-1" });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "text-start", id: "t-1" });
      const events = finalizeAgUiEvents(state, {
        text: "done",
        messages: [],
        toolCalls: [],
        status: "completed",
        usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20, ...usage },
      });
      return events.find((event) => event.event === "RunFinished")?.payload as {
        metadata: Record<string, unknown>;
      };
    };

    const reported = finish({ cacheCreationInputTokens: 1000, cacheCreation1hInputTokens: 600 });
    assertEquals(reported.metadata.cacheCreationInputTokens, 1000);
    assertEquals(reported.metadata.cacheCreation1hInputTokens, 600);

    const unreported = finish({ cacheCreationInputTokens: 1000 });
    assertEquals(unreported.metadata.cacheCreationInputTokens, 1000);
    assertEquals("cacheCreation1hInputTokens" in unreported.metadata, false);
  });

  it("preserves a runtime terminal error code in RunError", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "error",
        error: "Purchase additional credits or select a lower-cost model.",
        code: "INSUFFICIENT_CREDITS",
      }),
      [{
        event: "RunError",
        payload: {
          code: "INSUFFICIENT_CREDITS",
          message: "Purchase additional credits or select a lower-cost model.",
        },
      }],
    );
  });
});

describe("buildAgUiFinalizeResponse", () => {
  it("returns null when metadata is empty", () => {
    assertEquals(buildAgUiFinalizeResponse({}), null);
  });

  it("maps finishReason and usage into an AgentResponse", () => {
    assertEquals(
      buildAgUiFinalizeResponse({
        finishReason: "stop",
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 2,
        cacheCreationInputTokens: 3,
        cacheReadInputTokens: 2,
        reasoningTokens: 1,
        billableInputTokens: 10,
        billableOutputTokens: 5,
        costUsd: 0.05,
        providerInputCostUsd: 0.008,
        providerOutputCostUsd: 0.012,
        providerCostUsd: 0.02,
        ...legacyCharges,
        costCredits: 2,
        costSource: "gateway",
        billingMode: "direct",
        usageCaptureStatus: "complete",
      }),
      {
        text: "",
        messages: [],
        toolCalls: [],
        status: "completed",
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          cachedInputTokens: 2,
          cacheCreationInputTokens: 3,
          cacheReadInputTokens: 2,
          reasoningTokens: 1,
          billableInputTokens: 10,
          billableOutputTokens: 5,
          providerInputCostUsd: 0.008,
          providerOutputCostUsd: 0.012,
          providerCostUsd: 0.02,
          costCredits: 2,
          costSource: "gateway",
          billingMode: "direct",
          usageCaptureStatus: "complete",
        },
        metadata: {
          cachedInputTokens: 2,
          cacheCreationInputTokens: 3,
          cacheReadInputTokens: 2,
          billableInputTokens: 10,
          billableOutputTokens: 5,
          providerInputCostUsd: 0.008,
          providerOutputCostUsd: 0.012,
          providerCostUsd: 0.02,
          costCredits: 2,
          costSource: "gateway",
          billingMode: "direct",
          finishReason: "stop",
          reasoningTokens: 1,
          usageCaptureStatus: "complete",
        },
      },
    );
  });

  it("respects an explicit total token count when provided", () => {
    assertEquals(
      buildAgUiFinalizeResponse({
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 99,
      }),
      {
        text: "",
        messages: [],
        toolCalls: [],
        status: "completed",
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 99,
        },
      },
    );
  });

  // Providers restart part ids at `reasoning-0` in every step, so composing the
  // AG-UI id from the part id alone collides across a multi-step run: every
  // reasoning block in the run comes out as `<messageId>:reasoning:reasoning-0`.
  it("gives each reasoning span a distinct messageId when a provider reuses part ids", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-start",
      messageId: "assistant-multistep",
    });

    const startedMessageIds: string[] = [];
    for (const stepName of ["step-1", "step-2", "step-3"]) {
      mapRuntimeStreamEventToAgUiEvents(state, { type: "start-step", stepName });

      const started = mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-start",
        id: "reasoning-0",
      });
      const startEvent = started.find((entry) => entry.event === "ReasoningMessageStart");
      startedMessageIds.push(startEvent?.payload.messageId as string);

      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-delta",
        id: "reasoning-0",
        delta: `thinking in ${stepName}`,
      });
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-end",
        id: "reasoning-0",
      });
      mapRuntimeStreamEventToAgUiEvents(state, { type: "finish-step", stepName });
    }

    assertEquals(
      new Set(startedMessageIds).size,
      startedMessageIds.length,
      `each reasoning span needs its own messageId, got ${JSON.stringify(startedMessageIds)}`,
    );
  });

  it("does not add a reasoning contentId after a span opened without one", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-start",
      messageId: "assistant-late-reasoning-id",
    });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, { type: "reasoning-start" }),
      [{
        event: "ReasoningMessageStart",
        payload: { messageId: "assistant-late-reasoning-id:reasoning:0", role: "reasoning" },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-delta",
        id: "late-producer-id",
        delta: "late",
      }),
      [{
        event: "ReasoningMessageContent",
        payload: { messageId: "assistant-late-reasoning-id:reasoning:0", delta: "late" },
      }],
    );
    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-end",
        id: "late-producer-id",
      }),
      [{
        event: "ReasoningMessageEnd",
        payload: { messageId: "assistant-late-reasoning-id:reasoning:0" },
      }],
    );
  });

  it("keeps delta and end on the messageId opened by their reasoning span", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-start",
      messageId: "assistant-span-identity",
    });

    const collected: { first: string[]; second: string[] } = { first: [], second: [] };
    for (const slot of ["first", "second"] as const) {
      const ids = collected[slot];
      for (
        const event of [
          { type: "reasoning-start", id: "reasoning-0" },
          { type: "reasoning-delta", id: "reasoning-0", delta: "a" },
          { type: "reasoning-delta", id: "reasoning-0", delta: "b" },
          { type: "reasoning-end", id: "reasoning-0" },
        ]
      ) {
        for (const encoded of mapRuntimeStreamEventToAgUiEvents(state, event)) {
          if (encoded.event.startsWith("ReasoningMessage")) {
            ids.push(encoded.payload.messageId as string);
          }
        }
      }
    }

    assertEquals(
      new Set(collected.first).size,
      1,
      `first span must use one messageId throughout, got ${JSON.stringify(collected.first)}`,
    );
    assertEquals(
      new Set(collected.second).size,
      1,
      `second span must use one messageId throughout, got ${JSON.stringify(collected.second)}`,
    );
    assertEquals(
      collected.first[0] === collected.second[0],
      false,
      "the two spans must not share a messageId",
    );
  });

  it("drops a reasoning end that closes no open span", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "message-start",
      messageId: "assistant-unmatched-end",
    });

    assertEquals(
      mapRuntimeStreamEventToAgUiEvents(state, { type: "reasoning-end", id: "reasoning-0" }),
      [],
      "an end with no span open must not emit a ReasoningMessageEnd",
    );

    // The dropped end must not consume an ordinal: the next real span is still 0.
    const started = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "reasoning-start",
      id: "reasoning-0",
    });
    assertEquals(started, [{
      event: "ReasoningMessageStart",
      payload: {
        messageId: "assistant-unmatched-end:reasoning:0",
        contentId: "reasoning-0",
        role: "reasoning",
      },
    }]);
  });
});

describe("agent/ag-ui-encoder tool-input lifecycle", () => {
  // Raised in review on #3737. A truncated local tool call terminalizes as
  // `tool-input-start` (+ any partial deltas) followed by `tool-output-error`.
  // Unlike `tool-input-available` and `tool-input-error`, the output-error
  // branch never closed the input, so AG-UI clients saw ToolCallStart and
  // ToolCallResult with no ToolCallEnd and an input lifecycle left open.
  it("closes an open tool input before emitting its output error", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "tool-input-start",
      toolCallId: "truncated-1",
      toolName: "search",
    });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "tool-output-error",
      toolCallId: "truncated-1",
      errorText: "interrupted",
    });

    const names = events.map((entry) => entry.event);
    assertEquals(names, ["ToolCallEnd", "ToolCallResult"]);
    assertEquals(
      events[0],
      { event: "ToolCallEnd", payload: { toolCallId: "truncated-1" } },
    );
  });

  it("tolerates a state object built without the tracker", () => {
    // `AgUiEncoderState` is re-exported from `veryfront/agent`, so a
    // consumer may hold a state object built against the shape this type had
    // before `openToolCallIds` existed. A required field would crash on the
    // first `tool-input-start`; `reasoningSpanIndex` is optional for the same
    // reason.
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    delete (state as { openToolCallIds?: Set<string> }).openToolCallIds;

    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "tool-input-start",
      toolCallId: "legacy-1",
      toolName: "search",
    });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "tool-output-error",
      toolCallId: "legacy-1",
      errorText: "interrupted",
    });

    assertEquals(events.map((entry) => entry.event), ["ToolCallEnd", "ToolCallResult"]);
  });

  it("does not close a tool input that was already completed", () => {
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });

    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "tool-input-start",
      toolCallId: "settled-1",
      toolName: "search",
    });
    mapRuntimeStreamEventToAgUiEvents(state, {
      type: "tool-input-available",
      toolCallId: "settled-1",
      toolName: "search",
      input: { q: "veryfront" },
    });
    const events = mapRuntimeStreamEventToAgUiEvents(state, {
      type: "tool-output-error",
      toolCallId: "settled-1",
      errorText: "upstream 500",
    });

    // Exactly one ToolCallEnd per call: the input-available branch already
    // emitted it, so a normal tool failure must not emit a second.
    assertEquals(events.map((entry) => entry.event), ["ToolCallResult"]);
  });

  it("never carries reasoning signatures or redacted data into AG-UI payloads", () => {
    // Signed reasoning blocks are replayed through the private provider replay
    // channel; the AG-UI transcript boundary must
    // stay signature-free so signed material cannot reach display text.
    const state = createAgUiEncoderState({ nowMs: null, epochMs: null });
    const signature = "sig-secret-3c2b1a";
    const redactedData = "redacted-secret-4d5e6f";

    const events = [
      ...mapRuntimeStreamEventToAgUiEvents(state, {
        type: "message-start",
        messageId: "assistant-signed",
      }),
      ...mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-start",
        id: "reasoning-signed",
      }),
      ...mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-delta",
        id: "reasoning-signed",
        delta: "",
      }),
      ...mapRuntimeStreamEventToAgUiEvents(state, {
        type: "reasoning-end",
        id: "reasoning-signed",
        signature,
        redactedData,
      }),
    ];

    assertEquals(
      events.map((entry) => entry.event),
      ["ReasoningMessageStart", "ReasoningMessageContent", "ReasoningMessageEnd"],
      "reasoning lifecycle only",
    );
    const serialized = JSON.stringify(events);
    assertEquals(serialized.includes(signature), false, "signature never leaves the runtime");
    assertEquals(
      serialized.includes(redactedData),
      false,
      "redacted data never leaves the runtime",
    );
    assertEquals(
      events.at(-1),
      {
        event: "ReasoningMessageEnd",
        payload: { messageId: "assistant-signed:reasoning:0", contentId: "reasoning-signed" },
      },
      "reasoning end carries only its message anchor and public content id",
    );
  });
});
