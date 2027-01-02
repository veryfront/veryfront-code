import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertMatch,
  assertNotEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { StreamLifecycleFrame } from "#veryfront/agent/streaming/lifecycle/index.ts";
import fixture from "../conversation/fixtures/legacy-content-after-end.json" with {
  type: "json",
};
import { readConversationRunLifecycleFrames } from "../conversation/legacy-run-read-adapter.ts";
import { createLifecycleAgUiAdapter } from "#veryfront/agent/ag-ui/lifecycle-adapter.ts";

function frames(
  entries: readonly {
    class?: StreamLifecycleFrame["class"];
    event: unknown;
  }[],
): StreamLifecycleFrame[] {
  return entries.map((entry, index) => ({
    class: entry.class ?? "semantic",
    event: entry.event,
    sequence: index + 1,
    elapsedMs: index,
  } as StreamLifecycleFrame));
}

function frame(
  entry: { class?: StreamLifecycleFrame["class"]; event: unknown },
): StreamLifecycleFrame {
  const [result] = frames([entry]);
  assertExists(result);
  return result;
}

function requireStepId(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected stepId");
  assertMatch(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  return value;
}

describe("lifecycle AG-UI adapter", () => {
  it("forwards the rejected tool input error to the client", () => {
    const adapter = createLifecycleAgUiAdapter({ messageId: "message-1" });
    const errorText = "Expected a JSON object";
    const events = adapter.encode(frame({
      event: {
        type: "tool_input_rejected",
        reason: "malformed",
        toolCallId: "call_1",
        toolName: "lookup",
        errorText,
      },
    }));
    assertEquals(events.at(-1)?.payload.content, { error: errorText });
  });

  it("emits producer-owned step ids only for matched lifecycle steps", () => {
    const adapter = createLifecycleAgUiAdapter({ messageId: "message-steps" });
    const orphan = adapter.encode(frame({ event: { type: "step_finish" } }));
    assertEquals(orphan, [{ event: "StepFinished", payload: { stepName: "step-1" } }]);

    const firstStart = adapter.encode(frame({ event: { type: "step_start" } }))[0];
    assertEquals(firstStart?.event, "StepStarted");
    assertEquals(firstStart?.payload.stepName, "step-1");
    const firstStepId = requireStepId(firstStart?.payload.stepId);
    assertEquals(
      adapter.encode(frame({ event: { type: "step_finish" } })),
      [{ event: "StepFinished", payload: { stepName: "step-1", stepId: firstStepId } }],
    );

    const secondStart = adapter.encode(frame({ event: { type: "step_start" } }))[0];
    const secondStepId = requireStepId(secondStart?.payload.stepId);
    assertNotEquals(secondStepId, firstStepId, "repeated lifecycle steps need distinct ids");
    assertEquals(
      adapter.encode(frame({ event: { type: "step_finish" } })),
      [{ event: "StepFinished", payload: { stepName: "step-2", stepId: secondStepId } }],
    );
  });

  it("assigns stable text identities when protocol events omit IDs", () => {
    const adapter = createLifecycleAgUiAdapter({
      messageId: "message-1",
    });
    const events = frames([
      { event: { type: "text_start" } },
      { event: { type: "text_content", delta: "first" } },
      { event: { type: "text_end" } },
      { event: { type: "text_start" } },
      { event: { type: "text_content", delta: "second" } },
      { event: { type: "text_end" } },
    ]).flatMap((frame) => adapter.encode(frame));

    assertEquals(
      events.map((entry) => entry.payload.contentId),
      ["text:0", "text:0", "text:0", "text:1", "text:1", "text:1"],
    );
  });

  // Same defect as encoder: providers restart part ids at `reasoning-0`
  // every step, so composing the run-global id from the part id alone collides.
  it("gives each reasoning span a distinct messageId when a provider reuses part ids", () => {
    const adapter = createLifecycleAgUiAdapter({
      messageId: "message-multistep",
    });
    const events = frames([
      { event: { type: "step_start" } },
      { event: { type: "reasoning_start", id: "reasoning-0" } },
      { event: { type: "reasoning_content", id: "reasoning-0", delta: "step one" } },
      { event: { type: "reasoning_end", id: "reasoning-0" } },
      { event: { type: "step_finish" } },
      { event: { type: "step_start" } },
      { event: { type: "reasoning_start", id: "reasoning-0" } },
      { event: { type: "reasoning_content", id: "reasoning-0", delta: "step two" } },
      { event: { type: "reasoning_end", id: "reasoning-0" } },
      { event: { type: "step_finish" } },
    ]).flatMap((frame) => adapter.encode(frame));

    const starts = events
      .filter((entry) => entry.event === "ReasoningMessageStart")
      .map((entry) => entry.payload.messageId as string);

    assertEquals(starts.length, 2, "both reasoning spans should start");
    assertEquals(
      new Set(starts).size,
      2,
      `each reasoning span needs its own messageId, got ${JSON.stringify(starts)}`,
    );

    // Content and end must stay on the id their own span opened.
    const perSpan = events
      .filter((entry) => entry.event.startsWith("ReasoningMessage"))
      .map((entry) => entry.payload.messageId as string);
    assertEquals(
      perSpan,
      [starts[0], starts[0], starts[0], starts[1], starts[1], starts[1]],
      "each span's start, content and end must share one messageId",
    );
    assertEquals(
      events.filter((entry) => entry.event.startsWith("ReasoningMessage"))
        .map((entry) => entry.payload.contentId),
      Array.from({ length: 6 }, () => "reasoning-0"),
      "part IDs remain exact while ordinal message IDs distinguish repeated spans",
    );
  });

  it("preserves durable reasoning content IDs through the v2 reader and AG-UI replay", () => {
    const storedEvents = [
      { type: "REASONING_MESSAGE_START", contentId: "durable:reasoning:0" },
      {
        type: "REASONING_MESSAGE_CONTENT",
        contentId: "durable:reasoning:0",
        delta: "first",
      },
      { type: "REASONING_MESSAGE_END", contentId: "durable:reasoning:0" },
      { type: "REASONING_MESSAGE_START", contentId: "durable:reasoning:%1" },
      {
        type: "REASONING_MESSAGE_CONTENT",
        contentId: "durable:reasoning:%1",
        delta: "second",
      },
      { type: "REASONING_MESSAGE_END", contentId: "durable:reasoning:%1" },
    ].map((event, index) => ({
      ...event,
      stream_protocol_version: 2,
      logical_sequence: index + 1,
      idempotency_key: `reasoning:${index + 1}`,
    }));
    const read = readConversationRunLifecycleFrames({
      streamProtocolVersion: 2,
      events: storedEvents,
    });
    assertEquals(read.status, "ok");
    if (read.status !== "ok") return;

    const adapter = createLifecycleAgUiAdapter({ messageId: "replay-message" });
    const events = read.frames.flatMap((entry) => adapter.encode(entry));
    assertEquals(events.map((entry) => entry.event), [
      "ReasoningMessageStart",
      "ReasoningMessageContent",
      "ReasoningMessageEnd",
      "ReasoningMessageStart",
      "ReasoningMessageContent",
      "ReasoningMessageEnd",
    ]);
    assertEquals(
      events.map((entry) => entry.payload.contentId),
      storedEvents.map((entry) => entry.contentId),
      "replay must forward each exact stored contentId on start, content, and end",
    );
    assertEquals(events.map((entry) => entry.payload.messageId), [
      "replay-message:reasoning:0",
      "replay-message:reasoning:0",
      "replay-message:reasoning:0",
      "replay-message:reasoning:1",
      "replay-message:reasoning:1",
      "replay-message:reasoning:1",
    ]);
  });

  it("projects a balanced canonical sequence with matched identities", () => {
    const adapter = createLifecycleAgUiAdapter({
      messageId: "message-1",
    });
    const events = frames([
      { event: { type: "step_start" } },
      { event: { type: "reasoning_start", id: "r1" } },
      { event: { type: "reasoning_content", id: "r1", delta: "thinking" } },
      { event: { type: "reasoning_end", id: "r1" } },
      { event: { type: "text_start", id: "text:0" } },
      { event: { type: "text_content", id: "text:0", delta: "answer" } },
      { event: { type: "text_end", id: "text:0" } },
      {
        event: {
          type: "tool_input_start",
          toolCallId: "local-1",
          toolName: "create_file",
        },
      },
      {
        event: {
          type: "tool_input_content",
          toolCallId: "local-1",
          delta: '{"path":"a.md"}',
        },
      },
      {
        event: {
          type: "tool_input_ready",
          toolCallId: "local-1",
          toolName: "create_file",
          input: { path: "a.md" },
        },
      },
      {
        event: {
          type: "provider_tool_result",
          toolCallId: "native-1",
          toolName: "web_search",
          output: { ok: true },
          isError: false,
          providerExecuted: true,
        },
      },
      {
        event: {
          type: "usage",
          usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        },
      },
      { event: { type: "step_finish", finishReason: "tool-calls" } },
    ]).flatMap((frame) => adapter.encode(frame));

    assertEquals(events.map((entry) => entry.event), [
      "StepStarted",
      "ReasoningMessageStart",
      "ReasoningMessageContent",
      "ReasoningMessageEnd",
      "TextMessageStart",
      "TextMessageContent",
      "TextMessageEnd",
      "ToolCallStart",
      "ToolCallArgs",
      "ToolCallEnd",
      "ToolCallResult",
      "StepFinished",
    ]);
    const starts = events.filter((entry) =>
      entry.event.endsWith("Start") && entry.event !== "ToolCallStart" &&
      entry.event !== "StepStarted"
    );
    for (const start of starts) {
      const endName = start.event.replace("Start", "End");
      const matching = events.filter((entry) =>
        entry.event === endName &&
        entry.payload.messageId === start.payload.messageId &&
        entry.payload.contentId === start.payload.contentId
      );
      assertEquals(matching.length, 1, start.event);
    }
  });

  it("emits only the final provider result after ready and preliminary output", () => {
    const adapter = createLifecycleAgUiAdapter({ messageId: "message-provider" });
    const events = frames([
      {
        event: {
          type: "tool_input_start",
          toolCallId: "provider-1",
          toolName: "web_fetch",
          providerExecuted: true,
        },
      },
      {
        event: {
          type: "tool_input_ready",
          toolCallId: "provider-1",
          toolName: "web_fetch",
          input: { url: "https://docs.example/page" },
          providerExecuted: true,
        },
      },
      {
        event: {
          type: "provider_tool_start",
          toolCallId: "provider-1",
          toolName: "web_fetch",
          providerExecuted: true,
        },
      },
      {
        event: {
          type: "provider_tool_result",
          toolCallId: "provider-1",
          toolName: "web_fetch",
          output: { partial: true },
          isError: false,
          providerExecuted: true,
          preliminary: true,
        },
      },
      {
        event: {
          type: "provider_tool_result",
          toolCallId: "provider-1",
          toolName: "web_fetch",
          output: { content: "final" },
          isError: false,
          providerExecuted: true,
          preliminary: false,
        },
      },
    ]).flatMap((frame) => adapter.encode(frame));

    assertEquals(
      events.map((event) => event.event),
      [
        "ToolCallStart",
        "ToolCallArgs",
        "ToolCallEnd",
        "ToolCallResult",
      ],
      "only preliminary === true suppresses a result, so an explicit preliminary: false must still emit ToolCallResult",
    );
    assertEquals(
      events.at(-1)?.payload,
      {
        toolCallId: "provider-1",
        content: { content: "final" },
        isError: false,
      },
      "the final provider result must reach the client with an explicit isError flag, even when it carries preliminary: false",
    );
  });

  it("keeps a tool-handoff attempt open and finishes only on run completion", () => {
    const adapter = createLifecycleAgUiAdapter({
      messageId: "message-1",
    });
    for (
      const frame of frames([
        { event: { type: "text_start", id: "text:0" } },
        { event: { type: "text_content", id: "text:0", delta: "working" } },
        { event: { type: "text_end", id: "text:0" } },
      ])
    ) {
      adapter.encode(frame);
    }
    const handoff = adapter.finalize({
      outcome: {
        status: "tool_handoff",
        finishReason: "tool-calls",
        toolCalls: [],
        snapshot: {
          phase: "tool_handoff",
          accumulatedText: "working",
          reasoning: [],
          tools: [],
          finishReason: "tool-calls",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          hasStreamOutput: true,
          hasSemanticProgress: true,
        },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        elapsedMs: 10,
        phase: "tool_handoff",
      },
    });
    assertEquals(handoff, []);

    const completed = adapter.finalize({ terminalStatus: "completed" });
    assertEquals(completed.map((entry) => entry.event), ["RunFinished"]);
  });

  it("renders the immutable legacy fixture as one balanced message", () => {
    const read = readConversationRunLifecycleFrames({
      streamProtocolVersion: 1,
      events: fixture.events,
    });
    assertEquals(read.status, "ok");
    if (read.status !== "ok") return;

    const adapter = createLifecycleAgUiAdapter({
      messageId: "legacy-message",
    });
    const agUiEvents = [
      ...read.frames.flatMap((frame) => adapter.encode(frame)),
      ...adapter.finalize({ terminalStatus: "completed" }),
    ];
    assertEquals(
      agUiEvents.filter((entry) => entry.event === "TextMessageContent")
        .map((entry) => entry.payload.delta).join(""),
      "firstsecond",
    );
    assertEquals(
      new Set(
        agUiEvents.filter((entry) => entry.event.startsWith("TextMessage"))
          .map((entry) => entry.payload.messageId),
      ),
      new Set(["legacy-message"]),
    );
    assertEquals(
      new Set(
        agUiEvents.filter((entry) => entry.event === "TextMessageStart")
          .map((entry) => entry.payload.contentId),
      ).size,
      2,
    );
    assertEquals(
      agUiEvents.filter((entry) => entry.event === "TextMessageStart")
        .length,
      agUiEvents.filter((entry) => entry.event === "TextMessageEnd").length,
    );
    assertEquals(
      agUiEvents.filter((entry) => entry.event === "RunFinished").length,
      1,
    );
  });

  it("reports empty completion and cancellation with typed run errors", () => {
    const empty = createLifecycleAgUiAdapter({ messageId: "m" });
    assertEquals(empty.finalize({ terminalStatus: "completed" }), [{
      event: "RunError",
      payload: {
        code: "EMPTY_ASSISTANT_OUTPUT",
        message: "Agent run produced no assistant-visible output",
      },
    }]);
    assertEquals(empty.finalize({ terminalStatus: "completed" }), []);

    const cancelled = createLifecycleAgUiAdapter({ messageId: "m" });
    assertEquals(cancelled.finalize({ terminalStatus: "cancelled" }), [{
      event: "RunError",
      payload: { code: "STREAM_CANCELLED", message: "Stream was cancelled" },
    }]);
  });

  it("reports failed outcomes with the public error code and message", () => {
    const adapter = createLifecycleAgUiAdapter({ messageId: "message-failed" });

    const failedOutcome = adapter.finalize({
      outcome: {
        status: "failed",
        error: {
          code: "PROVIDER_STREAM_ERROR",
          phase: "streaming",
          source: "provider",
          retryable: false,
          publicMessage: "The model provider stopped responding",
          diagnosticId: "diag-1",
        },
        snapshot: {
          phase: "failed",
          accumulatedText: "",
          reasoning: [],
          tools: [],
          finishReason: "other",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          hasStreamOutput: false,
          hasSemanticProgress: false,
        },
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        elapsedMs: 10,
        phase: "failed",
      },
    });

    assertEquals(
      failedOutcome,
      [{
        event: "RunError",
        payload: {
          code: "PROVIDER_STREAM_ERROR",
          message: "The model provider stopped responding",
        },
      }],
      "a failed outcome must surface its public error code and sanitized public message",
    );

    const failed = createLifecycleAgUiAdapter({ messageId: "message-terminal-failed" });
    assertEquals(
      failed.finalize({ terminalStatus: "failed" }),
      [{
        event: "RunError",
        payload: { code: "RUN_FAILED", message: "Agent run failed" },
      }],
      "a failed terminal status must emit RUN_FAILED, never a success terminal",
    );
    assertEquals(
      failed.finalize({ terminalStatus: "failed" }),
      [],
      "the terminal-error latch must suppress a second finalize",
    );
  });

  it("carries merged usage and billing metadata on RunFinished", () => {
    const adapter = createLifecycleAgUiAdapter({ messageId: "message-usage" });
    for (
      const frame of frames([
        { event: { type: "text_start" } },
        { event: { type: "text_content", delta: "done" } },
        { event: { type: "text_end" } },
        {
          event: {
            type: "usage",
            usage: {
              inputTokens: 12,
              outputTokens: 8,
              totalTokens: 20,
              costUsd: 0.002,
              ...legacyCharges,
              providerCostUsd: 0.002,
              providerInputCostUsd: 0.0005,
              providerOutputCostUsd: 0.0015,
              costCredits: 2,
              billingMode: "deferred",
              usageCaptureStatus: "complete",
              cacheCreationInputTokens: 5,
              cacheCreation1hInputTokens: 3,
            },
          },
        },
      ])
    ) {
      adapter.encode(frame);
    }

    const finished = adapter.finalize({ terminalStatus: "completed" });

    assertEquals(finished[0]?.event, "RunFinished", "a completed run must emit RunFinished");
    assertEquals(
      finished[0]?.payload.metadata,
      {
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        providerCostUsd: 0.002,
        providerInputCostUsd: 0.0005,
        providerOutputCostUsd: 0.0015,
        costCredits: 2,
        billingMode: "deferred",
        usageCaptureStatus: "complete",
        cacheCreationInputTokens: 5,
        cacheCreation1hInputTokens: 3,
      },
      "RunFinished metadata must carry the merged usage including billing fields",
    );
  });

  it("drops a reasoning end that closes no open span", () => {
    const adapter = createLifecycleAgUiAdapter({
      messageId: "message-unmatched-end",
    });
    const events = frames([
      { event: { type: "reasoning_end", id: "reasoning-0" } },
    ]).flatMap((frame) => adapter.encode(frame));

    assertEquals(
      events.filter((entry) => entry.event === "ReasoningMessageEnd"),
      [],
      "an end with no span open must not emit a ReasoningMessageEnd",
    );

    // The dropped end must not consume an ordinal: the next real span is still 0.
    const started = frames([
      { event: { type: "reasoning_start", id: "reasoning-0" } },
    ]).flatMap((frame) => adapter.encode(frame));
    assertEquals(started, [{
      event: "ReasoningMessageStart",
      payload: {
        messageId: "message-unmatched-end:reasoning:0",
        contentId: "reasoning-0",
        role: "reasoning",
      },
    }]);
  });

  it("opens a reasoning span visibly when a delta arrives with none open", () => {
    const adapter = createLifecycleAgUiAdapter({
      messageId: "message-orphan-delta",
    });
    const events = frames([
      { event: { type: "reasoning_content", id: "reasoning-0", delta: "thinking" } },
      { event: { type: "reasoning_end", id: "reasoning-0" } },
    ]).flatMap((frame) => adapter.encode(frame));

    assertEquals(events, [
      {
        event: "ReasoningMessageStart",
        payload: {
          messageId: "message-orphan-delta:reasoning:0",
          contentId: "reasoning-0",
          role: "reasoning",
        },
      },
      {
        event: "ReasoningMessageContent",
        payload: {
          messageId: "message-orphan-delta:reasoning:0",
          contentId: "reasoning-0",
          delta: "thinking",
        },
      },
      {
        event: "ReasoningMessageEnd",
        payload: { messageId: "message-orphan-delta:reasoning:0", contentId: "reasoning-0" },
      },
    ]);
  });

  it("emits native frames for tool status and custom lifecycle names", () => {
    const adapter = createLifecycleAgUiAdapter({ messageId: "assistant-1" });

    assertEquals(
      adapter.encode({
        class: "telemetry",
        sequence: 1,
        elapsedMs: 0,
        event: {
          type: "tool_input_status",
          toolCallId: "tool-1",
          toolCallName: "create_file",
          status: "pending_input",
        },
      }),
      [{
        event: "ToolCallStatusChanged",
        payload: {
          toolCallId: "tool-1",
          status: "pending_input",
          toolCallName: "create_file",
          parentMessageId: "assistant-1",
        },
      }],
    );

    assertEquals(
      adapter.encode({
        class: "semantic",
        sequence: 2,
        elapsedMs: 1,
        event: {
          type: "custom",
          name: "source-url",
          data: { type: "source-url", sourceId: "web-1", url: "https://example.com/a" },
        },
      }),
      [{
        event: "UrlCited",
        payload: {
          sourceId: "web-1",
          url: "https://example.com/a",
          parentMessageId: "assistant-1",
        },
      }],
    );

    assertEquals(
      adapter.encode({
        class: "semantic",
        sequence: 3,
        elapsedMs: 2,
        event: { type: "custom", name: "state-delta", data: { ops: [] } },
      }),
      [{ event: "Custom", payload: { name: "state-delta", value: { ops: [] } } }],
    );
  });
});
