import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ChatUiMessageChunk } from "../../chat/protocol.ts";
import type { ConversationRunEventQueueController } from "./durable.ts";
import { type ConversationRunEvent, ConversationRunEventEncoder } from "./run-events.ts";
import {
  createConversationRunChunkMirror,
  createHostedConversationRunChunkMirror,
  type HostedConversationRunChunkMirrorTraceAttributes,
} from "./run-chunk-mirror.ts";
import { createDurableRunEventSink } from "../hosted/durable-run-event-sink.ts";
import { bindRuntimeObservation } from "#veryfront/runtime/runtime-observation-carrier.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import { sendSSE } from "../runtime/sse-utils.ts";
import { waitForQueuedToolResults } from "#veryfront/runtime/tool-result-mirror-barrier.ts";

type ConversationRunEventQueueFlushResult = Awaited<
  ReturnType<ConversationRunEventQueueController["flush"]>
>;
type ConversationRunEventQueueSnapshot = ReturnType<
  ConversationRunEventQueueController["getSnapshot"]
>;

function createQueueController(): ConversationRunEventQueueController & {
  enqueued: unknown[];
  disabled: boolean;
} {
  const enqueued: unknown[] = [];
  return {
    enqueued,
    disabled: false,
    enqueue(events: unknown[]) {
      enqueued.push(...events);
    },
    async flush(): Promise<ConversationRunEventQueueFlushResult> {
      enqueued.length = 0;
      return {
        outcome: "flushed",
        latestEventId: 0,
        latestExternalEventSequence: 0,
        pendingEventCount: 0,
        consecutiveFailures: 0,
        disabled: this.disabled,
      };
    },
    getSnapshot(): ConversationRunEventQueueSnapshot {
      return {
        latestEventId: 0,
        latestExternalEventSequence: 0,
        pendingEventCount: enqueued.length,
        consecutiveFailures: 0,
        disabled: this.disabled,
      };
    },
  };
}

const terminalResults: ChatUiMessageChunk[] = [
  { type: "tool-output-available", toolCallId: "local-result", output: { value: "observed" } },
  { type: "tool-output-error", toolCallId: "local-result", errorText: "reader failed" },
  { type: "tool-output-denied", toolCallId: "local-result" },
  {
    type: "tool-input-error",
    toolCallId: "local-result",
    toolName: "local_reader",
    input: {},
    errorText: "invalid input",
  },
];

for (const chunk of terminalResults) {
  Deno.test(`captures model input after its queued ${chunk.type} reaches the mirror`, async () => {
    const prepared: string[] = [];
    const mirror = createConversationRunChunkMirror({
      queueController: createQueueController(),
      runtimeObservations: true,
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
      onChunkPrepared: ({ events }) => {
        prepared.push(...events.map((event) => event.type));
      },
      onExternalEventsPrepared: ({ events }) => {
        prepared.push(...events.map((event) => event.type));
      },
    });
    const sink = createDurableRunEventSink({ mirror });
    runWithMandatoryRunEventSink(sink, () => {
      new ReadableStream({
        start(controller) {
          sendSSE(controller, new TextEncoder(), { type: "message-start", messageId: "root" });
          sendSSE(controller, new TextEncoder(), { ...chunk });
          controller.close();
        },
      });
    });
    let captureError: unknown;
    const capture = Promise.resolve(sink({
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      messages: [{
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "local-result",
          toolName: "local_reader",
          output: { type: "json", value: { value: "observed" } },
        }],
      }],
    })).catch((error: unknown) => {
      captureError = error;
    });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assertEquals(prepared, [], "context must wait for the queued public result");
      await mirror.handleChunk(chunk);
      await capture;
      assertEquals(captureError, undefined);
      assertEquals(
        prepared.indexOf("TOOL_CALL_RESULT") <
          prepared.indexOf("AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"),
        true,
      );
    } finally {
      mirror.dispose();
      await capture;
    }
  });
}

const RETRY_LOG_MESSAGE = "Durable run mirror flush failed; queued for retry";

describe("hosted result capture barrier", () => {
  it("does not release a queued result when the run event queue rejects it", async () => {
    const queueController = createQueueController();
    queueController.enqueue = () => {
      throw new Error("queue refused result");
    };
    const mirror = createConversationRunChunkMirror({
      queueController,
      runtimeObservations: true,
    });
    const sink = createDurableRunEventSink({ mirror });
    const result = {
      type: "tool-output-available" as const,
      toolCallId: "rejected-result",
      output: { value: "observed" },
    };
    runWithMandatoryRunEventSink(sink, () => {
      new ReadableStream({
        start(controller) {
          sendSSE(controller, new TextEncoder(), { type: "message-start", messageId: "root" });
          sendSSE(controller, new TextEncoder(), result);
          controller.close();
        },
      });
    });
    const abort = new AbortController();
    const wait = waitForQueuedToolResults(mirror, [{
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: result.toolCallId,
        toolName: "reader",
        output: { type: "json", value: result.output },
      }],
    }], abort.signal);
    let released = false;
    void wait.then(() => {
      released = true;
    }, () => {});
    try {
      await assertRejects(() => mirror.handleChunk(result), Error, "queue refused result");
      await Promise.resolve();
      assertEquals(released, false);
      const rejection = assertRejects(() => wait, Error, "capture cancelled");
      abort.abort(new Error("capture cancelled"));
      await rejection;
      assertEquals(released, false);
    } finally {
      mirror.dispose();
    }
  });

  it("does not wait for preliminary results or failed stream writes", async () => {
    const mirror = createConversationRunChunkMirror({
      queueController: createQueueController(),
      runtimeObservations: true,
    });
    const sink = createDurableRunEventSink({ mirror, timeoutMs: 50 });
    runWithMandatoryRunEventSink(sink, () => {
      new ReadableStream({
        start(controller) {
          sendSSE(controller, new TextEncoder(), { type: "message-start", messageId: "root" });
          sendSSE(controller, new TextEncoder(), {
            type: "tool-output-available",
            toolCallId: "preview",
            preliminary: true,
            output: {},
          });
          controller.close();
          sendSSE(controller, new TextEncoder(), {
            type: "tool-output-available",
            toolCallId: "closed",
            output: {},
          });
        },
      });
    });
    try {
      await sink({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        messages: [{
          role: "tool",
          content: ["preview", "closed"].map((toolCallId) => ({
            type: "tool-result",
            toolCallId,
            toolName: "reader",
            output: { type: "json", value: {} },
          })),
        }],
      });
    } finally {
      mirror.dispose();
    }
  });

  it("times out without persisting context when its queued result cannot be mirrored", async () => {
    const events: string[] = [];
    const mirror = createConversationRunChunkMirror({
      queueController: createQueueController(),
      runtimeObservations: true,
      onExternalEventsPrepared: ({ events: prepared }) => {
        events.push(...prepared.map((event) => event.type));
      },
    });
    const sink = createDurableRunEventSink({ mirror, timeoutMs: 10 });
    runWithMandatoryRunEventSink(sink, () => {
      new ReadableStream({
        start(controller) {
          sendSSE(controller, new TextEncoder(), { type: "message-start", messageId: "root" });
          sendSSE(controller, new TextEncoder(), {
            type: "tool-output-error",
            toolCallId: "unconsumed",
            errorText: "reader failed",
          });
          controller.close();
        },
      });
    });
    try {
      await assertRejects(async () =>
        await sink({
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [{
            role: "tool",
            content: [{
              type: "tool-result",
              toolCallId: "unconsumed",
              toolName: "reader",
              output: { type: "json", value: { error: "reader failed" } },
            }],
          }],
        })
      );
      assertEquals(events, []);
    } finally {
      mirror.dispose();
    }
  });
});

describe("agent/conversation-run-chunk-mirror", () => {
  it("prepares UI chunks into durable events and enqueues them", async () => {
    const queueController = createQueueController();
    const preparedTypes: string[] = [];
    const legacyEncoder = new ConversationRunEventEncoder();
    Object.defineProperty(legacyEncoder, "getTimingAnchor", { value: undefined });
    const mirror = createConversationRunChunkMirror({
      queueController,
      // Encoders created before timing-anchor introspection remain accepted.
      encoder: legacyEncoder,
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
      onChunkPrepared: ({ events }) => {
        preparedTypes.push(...events.map((event) => event.type));
      },
    });

    await mirror.handleChunk({ type: "text-delta", id: "m1", delta: "hello" });

    assertEquals(preparedTypes, ["TEXT_MESSAGE_CONTENT"]);
    assertEquals(queueController.enqueued, [
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", contentId: "text:0", delta: "hello" },
    ]);
    mirror.dispose();
  });

  it("binds trusted runtime observations to exact prepared event indexes", async () => {
    const stepId = "11111111-1111-4111-8111-111111111111";
    const messageSpanId = "22222222-2222-4222-8222-222222222222";
    const enqueued: Array<{ events: unknown[]; options: unknown }> = [];
    const queueController: ConversationRunEventQueueController = {
      enqueue(events, options) {
        enqueued.push({ events, options });
      },
      async flush(): Promise<ConversationRunEventQueueFlushResult> {
        return {
          outcome: "flushed",
          latestEventId: 0,
          latestExternalEventSequence: 0,
          pendingEventCount: 0,
          consecutiveFailures: 0,
          disabled: false,
        };
      },
      getSnapshot(): ConversationRunEventQueueSnapshot {
        return {
          latestEventId: 0,
          latestExternalEventSequence: 0,
          pendingEventCount: 0,
          consecutiveFailures: 0,
          disabled: false,
        };
      },
    };
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder: new ConversationRunEventEncoder(),
      runtimeObservations: true,
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
    });
    const start = { type: "start-step" as const };
    bindRuntimeObservation(start, { version: 1, kind: "step_started", stepId });
    const delta = { type: "text-delta" as const, id: "outer-message", delta: "hello" };
    bindRuntimeObservation(delta, { version: 1, kind: "step_message", stepId, messageSpanId });

    await mirror.handleChunk(start);
    await mirror.handleChunk(delta);

    assertEquals(enqueued[0], {
      events: [{ type: "STEP_STARTED", stepName: "step-1", stepId }],
      options: {
        runtimeObservations: [{
          observation: { version: 1, kind: "step_started", stepId },
          eventIndex: 0,
        }],
      },
    });
    assertEquals(enqueued[1], {
      events: [{
        type: "TEXT_MESSAGE_CONTENT",
        messageId: "outer-message",
        contentId: "text:0",
        delta: "hello",
      }],
      options: {
        runtimeObservations: [{
          observation: { version: 1, kind: "step_message", stepId, messageSpanId },
          eventIndex: 0,
        }],
      },
    });
    mirror.dispose();
  });

  it("normalizes oversized observed message chunks before assigning runtime sidecars", async () => {
    const stepId = "11111111-1111-4111-8111-111111111111";
    const textSpanId = "22222222-2222-4222-8222-222222222222";
    const reasoningSpanId = "33333333-3333-4333-8333-333333333333";
    const enqueued: Array<
      { events: unknown[]; options: { runtimeObservations?: unknown[] } | undefined }
    > = [];
    const queueController: ConversationRunEventQueueController = {
      enqueue(events, options) {
        enqueued.push({ events, options });
      },
      async flush(): Promise<ConversationRunEventQueueFlushResult> {
        return {
          outcome: "flushed",
          latestEventId: 0,
          latestExternalEventSequence: 0,
          pendingEventCount: 0,
          consecutiveFailures: 0,
          disabled: false,
        };
      },
      getSnapshot(): ConversationRunEventQueueSnapshot {
        return {
          latestEventId: 0,
          latestExternalEventSequence: 0,
          pendingEventCount: 0,
          consecutiveFailures: 0,
          disabled: false,
        };
      },
    };
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder: new ConversationRunEventEncoder(),
      runtimeObservations: true,
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
    });
    const text = {
      type: "text-delta" as const,
      id: "outer-message",
      delta: "x".repeat(250 * 1024),
    };
    bindRuntimeObservation(text, {
      version: 1,
      kind: "step_message",
      stepId,
      messageSpanId: textSpanId,
    });
    const reasoning = {
      type: "reasoning-delta" as const,
      id: "reasoning",
      delta: "y".repeat(250 * 1024),
    };
    bindRuntimeObservation(reasoning, {
      version: 1,
      kind: "step_message",
      stepId,
      messageSpanId: reasoningSpanId,
    });

    await mirror.handleChunk(text);
    await mirror.handleChunk(reasoning);

    for (const [entryIndex, expectedSpanId] of [textSpanId, reasoningSpanId].entries()) {
      const entry = enqueued[entryIndex];
      assertEquals((entry?.events.length ?? 0) > 1, true);
      assertEquals(entry?.options?.runtimeObservations?.length, entry?.events.length);
      assertEquals(
        entry?.options?.runtimeObservations,
        entry?.events.map((_event, eventIndex) => ({
          observation: { version: 1, kind: "step_message", stepId, messageSpanId: expectedSpanId },
          eventIndex,
        })),
      );
    }
    mirror.dispose();
  });

  // The other mirror tests pin an unclocked encoder so their exact-event
  // assertions stay deterministic, which leaves the default unproven. This
  // covers it: omitting `encoder` must yield durable events that carry producer timing.
  it("installs a clock on the encoder it creates by default", async () => {
    const queueController = createQueueController();
    const prepared: ConversationRunEvent[] = [];
    const mirror = createConversationRunChunkMirror({
      queueController,
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
      onChunkPrepared: ({ events }) => {
        prepared.push(...events);
      },
    });

    await mirror.handleChunk({ type: "text-delta", id: "m1", delta: "hello" });

    const elapsedMs = prepared[0]?.elapsedMs;
    assertEquals(typeof elapsedMs, "number", "the default encoder must stamp elapsedMs");
    assertEquals(
      typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0,
      true,
      `elapsed must be a finite, nonnegative reading, got ${String(elapsedMs)}`,
    );
    const emittedAt = prepared[0]?.emittedAt;
    assertEquals(
      typeof emittedAt === "number" && Number.isInteger(emittedAt) && emittedAt > 0,
      true,
      `emittedAt must be a positive epoch timestamp, got ${String(emittedAt)}`,
    );
    mirror.dispose();
  });

  it("shares a custom encoder anchor with the private durable event sink", async () => {
    const queueController = createQueueController();
    let now = 100;
    let epoch = 1_000;
    const encoder = new ConversationRunEventEncoder({
      nowMs: () => now,
      epochMs: () => epoch,
    });
    const publicEvents: ConversationRunEvent[] = [];
    const privateEvents: ConversationRunEvent[] = [];
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder,
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
      onChunkPrepared: ({ events }) => {
        publicEvents.push(...events);
      },
      onExternalEventsPrepared: ({ events }) => {
        privateEvents.push(...events);
      },
    });
    now = 142;
    epoch = 1_042;

    await mirror.handleChunk({ type: "text-delta", id: "m1", delta: "hello" });
    await createDurableRunEventSink({ mirror })({
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      messages: [],
    });

    assertEquals(
      publicEvents.map(({ elapsedMs, emittedAt }) => ({ elapsedMs, emittedAt })),
      [{ elapsedMs: 42, emittedAt: 1_042 }],
    );
    assertEquals(
      privateEvents.map(({ elapsedMs, emittedAt }) => ({ elapsedMs, emittedAt })),
      [{ elapsedMs: 42, emittedAt: 1_042 }],
    );
    mirror.dispose();
  });

  it("normalizes external events before enqueueing", async () => {
    const queueController = createQueueController();
    const prepared: ConversationRunEvent[][] = [];
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder: new ConversationRunEventEncoder(),
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
      onExternalEventsPrepared: ({ events }) => {
        prepared.push(events);
      },
    });

    await mirror.appendEvents([
      { type: "TEXT_MESSAGE_CONTENT", delta: "" },
      { type: "TEXT_MESSAGE_CONTENT", delta: "persisted" },
    ]);

    assertEquals(prepared, [[
      { type: "TEXT_MESSAGE_CONTENT", delta: "" },
      { type: "TEXT_MESSAGE_CONTENT", delta: "persisted" },
    ]]);
    assertEquals(queueController.enqueued, [
      { type: "TEXT_MESSAGE_CONTENT", delta: "" },
      { type: "TEXT_MESSAGE_CONTENT", delta: "persisted" },
    ]);
    mirror.dispose();
  });

  it("stamps missing external checkpoint timing and preserves supplied timing", async () => {
    const queueController = createQueueController();
    let now = 100;
    const encoder = new ConversationRunEventEncoder({
      nowMs: () => now,
      epochMs: () => 1_786_866_357_364,
    });
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder,
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
    });
    now = 142;

    await mirror.appendEvents([
      { type: "CONTEXT_COMPACTION", compactedMessageCount: 2 } as never,
      { type: "TOOL_EXPOSURE_CHECKPOINT", elapsedMs: 7, emittedAt: 8 } as never,
    ]);

    assertEquals(
      queueController.enqueued.map((event) => {
        const timed = event as { elapsedMs?: number; emittedAt?: number };
        return { elapsedMs: timed.elapsedMs, emittedAt: timed.emittedAt };
      }),
      [
        { elapsedMs: 42, emittedAt: 1_786_866_357_364 },
        { elapsedMs: 7, emittedAt: 8 },
      ],
    );
    mirror.dispose();
  });

  it("preserves timing across custom external event preparation", async () => {
    const queueController = createQueueController();
    let now = 100;
    let epoch = 1_000;
    const callbackInputTiming: Array<{ elapsedMs?: number; emittedAt?: number }> = [];
    const encoder = new ConversationRunEventEncoder({
      nowMs: () => now,
      epochMs: () => epoch,
    });
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder,
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
      prepareExternalEvents: ({ events }) => {
        callbackInputTiming.push(...events.map((event) => {
          const timed = event as { elapsedMs?: number; emittedAt?: number };
          return { elapsedMs: timed.elapsedMs, emittedAt: timed.emittedAt };
        }));
        now = 160;
        epoch = 2_000;
        return [
          ...events,
          { type: "CONTEXT_COMPACTION", compactedMessageCount: 1 } as never,
        ];
      },
    });
    now = 142;
    epoch = 1_042;

    await mirror.appendEvents([
      { type: "TOOL_EXPOSURE_CHECKPOINT" } as never,
    ]);

    assertEquals(callbackInputTiming, [{ elapsedMs: 42, emittedAt: 1_042 }]);
    assertEquals(
      queueController.enqueued.map((event) => {
        const timed = event as { elapsedMs?: number; emittedAt?: number };
        return { elapsedMs: timed.elapsedMs, emittedAt: timed.emittedAt };
      }),
      [
        { elapsedMs: 42, emittedAt: 1_042 },
        { elapsedMs: 60, emittedAt: 2_000 },
      ],
    );
    mirror.dispose();
  });

  it("allows hosts to wrap chunk and external event preparation", async () => {
    const queueController = createQueueController();
    const preparedMarkers: string[] = [];
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder: new ConversationRunEventEncoder(),
      immediateFlushEventCount: 99,
      flushDelayMs: 10_000,
      prepareChunkEvents: ({ defaultPrepare }) => {
        preparedMarkers.push("chunk:start");
        const events = defaultPrepare();
        preparedMarkers.push(`chunk:${events.length}`);
        return events;
      },
      prepareExternalEvents: async ({ defaultPrepare }) => {
        preparedMarkers.push("external:start");
        const events = defaultPrepare();
        preparedMarkers.push(`external:${events.length}`);
        return events;
      },
    });

    await mirror.handleChunk({ type: "text-delta", id: "m1", delta: "hello" });
    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "persisted" }]);

    assertEquals(preparedMarkers, ["chunk:start", "chunk:1", "external:start", "external:1"]);
    assertEquals(queueController.enqueued, [
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", contentId: "text:0", delta: "hello" },
      { type: "TEXT_MESSAGE_CONTENT", delta: "persisted" },
    ]);
    mirror.dispose();
  });

  it("does not enqueue when the underlying mirror is disabled", async () => {
    const queueController = createQueueController();
    queueController.disabled = true;
    const mirror = createConversationRunChunkMirror({ queueController });

    const chunk: ChatUiMessageChunk = { type: "text-delta", id: "m1", delta: "ignored" };
    await mirror.handleChunk(chunk);
    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "ignored" }]);

    assertEquals(queueController.enqueued, []);
  });

  it("creates an API-backed hosted mirror with standard trace and debug instrumentation", async () => {
    const traceOperations: string[] = [];
    const traceAttributes: HostedConversationRunChunkMirrorTraceAttributes[] = [];
    const debugMessages: Array<{ message: string; metadata: Record<string, unknown> }> = [];
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "conversation-1",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 10,
      latestExternalEventSequence: 20,
      instrumentation: {
        trace: async (operationName, operation) => {
          traceOperations.push(operationName);
          return await operation();
        },
        setTraceAttributes: (attributes) => {
          traceAttributes.push(attributes);
        },
        debug: (message, metadata) => {
          debugMessages.push({ message, metadata });
        },
      },
    });

    await mirror.handleChunk({ type: "text-delta", id: "m1", delta: "hello" });
    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "persisted" }]);
    mirror.dispose();

    assertEquals(traceOperations, ["durable.mirrorChunk", "durable.mirrorAppendEvents"]);
    assertEquals(traceAttributes, [
      {
        "conversation.id": "conversation-1",
        "run.id": "10000000-0000-4000-8000-000000000005",
        "stream.ui_chunk.type": "text-delta",
        "durable.event_count": 1,
      },
      {
        "conversation.id": "conversation-1",
        "run.id": "10000000-0000-4000-8000-000000000005",
        "durable.event_count": 1,
      },
    ]);
    assertEquals(debugMessages, [
      {
        message: "Durable run mirror processed UI chunk",
        metadata: {
          conversationId: "conversation-1",
          runId: "10000000-0000-4000-8000-000000000005",
          chunkType: "text-delta",
          durableEventTypes: ["TEXT_MESSAGE_CONTENT"],
          durableEventCount: 1,
        },
      },
      {
        message: "Durable run mirror queued external events",
        metadata: {
          conversationId: "conversation-1",
          runId: "10000000-0000-4000-8000-000000000005",
          durableEventTypes: ["TEXT_MESSAGE_CONTENT"],
          durableEventCount: 1,
        },
      },
    ]);
  });

  it("warns when a hosted mirror starts a high-backlog flush", async () => {
    const originalFetch = globalThis.fetch;
    const warnings: Array<{ message: string; metadata: Record<string, unknown> }> = [];
    try {
      globalThis.fetch = (() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              latestEventId: 3,
              latestExternalEventSequence: 3,
              appendedCount: 3,
              run: {
                runId: "10000000-0000-4000-8000-000000000005",
                conversationId: "11111111-1111-4111-8111-111111111111",
                latestEventId: 3,
                latestExternalEventSequence: 3,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )) as typeof fetch;
      const mirror = createHostedConversationRunChunkMirror({
        authToken: "token",
        apiUrl: "https://api.example.test",
        conversationId: "11111111-1111-4111-8111-111111111111",
        runId: "10000000-0000-4000-8000-000000000005",
        latestEventId: 0,
        batchSize: 3,
        highBacklogEventCount: 2,
        instrumentation: {
          warn: (message, metadata) => {
            warnings.push({ message, metadata });
          },
        },
      });

      await mirror.appendEvents([
        { type: "TEXT_MESSAGE_CONTENT", delta: "a" },
        { type: "TEXT_MESSAGE_CONTENT", delta: "b" },
        { type: "TEXT_MESSAGE_CONTENT", delta: "c" },
      ]);
      await mirror.flush();

      assertEquals(warnings, [{
        message: "Durable run mirror backlog is high",
        metadata: {
          conversationId: "11111111-1111-4111-8111-111111111111",
          runId: "10000000-0000-4000-8000-000000000005",
          pendingEventCount: 3,
          consecutiveFailures: 0,
          threshold: 2,
        },
      }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("forwards hosted queue flush ownership before an automatic append request", async () => {
    const calls: string[] = [];
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 0,
      batchSize: 1,
      runQueueFlush: async (operation) => {
        calls.push("owner");
        return await operation();
      },
      fetch: () => {
        calls.push("fetch");
        return Promise.resolve(Response.json({
          latest_event_id: 1,
          latest_external_event_sequence: 1,
          appended_count: 1,
          run: {
            run_id: "10000000-0000-4000-8000-000000000005",
            conversation_id: "11111111-1111-4111-8111-111111111111",
            latest_event_id: 1,
            latest_external_event_sequence: 1,
          },
        }));
      },
    });

    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "owned" }]);
    await mirror.flush();

    assertEquals(calls, ["owner", "fetch"]);
    mirror.dispose();
  });

  // VERYFRONT-AGENT-3: every retry_scheduled flush logged at error level, so a
  // degraded append endpoint emitted a Sentry error per ~5s retry per run. The
  // per-attempt log must stay at warn and escalate to error only once the
  // failure streak signals the condition is not self-healing.
  it("warns on early retry attempts and escalates to error at the failure threshold", async () => {
    const logs: Array<{ level: "warn" | "error"; message: string; consecutiveFailures: unknown }> =
      [];
    const failingFetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ detail: "upstream unavailable" }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        ),
      )) as typeof fetch;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 0,
      fetch: failingFetch,
      instrumentation: {
        warn: (message, metadata) => {
          logs.push({ level: "warn", message, consecutiveFailures: metadata.consecutiveFailures });
        },
        error: (message, metadata) => {
          logs.push({ level: "error", message, consecutiveFailures: metadata.consecutiveFailures });
        },
      },
    });

    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "persisted" }]);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await mirror.flush();
    }
    mirror.dispose();

    assertEquals(logs, [
      { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 1 },
      { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 2 },
      { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 3 },
      { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 4 },
      { level: "error", message: RETRY_LOG_MESSAGE, consecutiveFailures: 5 },
    ]);
  });

  it("records a terminal auth rejection instead of retrying forever", async () => {
    const originalFetch = globalThis.fetch;
    const errors: Array<{ message: string; metadata: Record<string, unknown> }> = [];
    try {
      globalThis.fetch = (() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ detail: "Invalid authentication token" }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          ),
        )) as typeof fetch;
      const mirror = createHostedConversationRunChunkMirror({
        authToken: "expired-token",
        apiUrl: "https://api.example.test",
        conversationId: "11111111-1111-4111-8111-111111111111",
        runId: "10000000-0000-4000-8000-000000000005",
        latestEventId: 10,
        latestExternalEventSequence: 20,
        instrumentation: {
          error: (message, metadata) => {
            errors.push({ message, metadata });
          },
        },
      });

      await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "persisted" }]);
      const snapshot = await mirror.flush();
      mirror.dispose();

      assertEquals(snapshot.disabled, true);
      assertEquals(snapshot.pendingEventCount, 0);
      assertEquals(snapshot.hasRetryTimer, false);
      assertEquals(errors, [{
        message: "Disabling durable run mirroring after permanent append authentication rejection",
        metadata: {
          conversationId: "11111111-1111-4111-8111-111111111111",
          runId: "10000000-0000-4000-8000-000000000005",
          latestEventId: 10,
          latestExternalEventSequence: 20,
        },
      }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  // Deleting a project cancels its in-flight runs, so
  // the next append is rejected with `Cannot append external events to a terminal
  // run`. That is a clean stop: warn once, record the reason finalization keys on,
  // and never log at error level.
  it("stops cleanly with a run_terminal reason when the run is already terminal", async () => {
    const logs: Array<{ level: "warn" | "error"; message: string }> = [];
    const terminalRunFetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ detail: "Cannot append external events to a terminal run" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
      )) as typeof fetch;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 0,
      fetch: terminalRunFetch,
      instrumentation: {
        warn: (message) => {
          logs.push({ level: "warn", message });
        },
        error: (message) => {
          logs.push({ level: "error", message });
        },
      },
    });

    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "persisted" }]);
    const snapshot = await mirror.flush();
    mirror.dispose();

    assertEquals(snapshot.disabled, true);
    assertEquals(snapshot.disableReason, "run_terminal");
    assertEquals(snapshot.pendingEventCount, 0);
    assertEquals(snapshot.hasRetryTimer, false);
    assertEquals(logs, [{
      level: "warn",
      message: "Stopping durable run mirroring because the run is already terminal",
    }]);
  });

  // When a run parks or is handed to a newer worker, the API fences the old worker's
  // trailing append with a 403 naming a superseded execution generation. That is an expected
  // hand-off: warn once with its own reason and never log the bad-credential error.
  it("stops with a superseded_generation reason when a newer generation owns the run", async () => {
    const logs: Array<{ level: "warn" | "error"; message: string; metadata?: unknown }> = [];
    const supersededFetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            detail: "Worker event credential belongs to a superseded execution generation",
            slug: "authorization-denied",
          }),
          { status: 403, headers: { "Content-Type": "application/problem+json" } },
        ),
      )) as typeof fetch;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 10,
      latestExternalEventSequence: 20,
      fetch: supersededFetch,
      instrumentation: {
        warn: (message, metadata) => {
          logs.push({ level: "warn", message, metadata });
        },
        error: (message, metadata) => {
          logs.push({ level: "error", message, metadata });
        },
      },
    });

    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "persisted" }]);
    const snapshot = await mirror.flush();
    mirror.dispose();

    assertEquals(snapshot.disabled, true);
    assertEquals(snapshot.disableReason, "superseded_generation");
    assertEquals(snapshot.pendingEventCount, 0);
    assertEquals(snapshot.hasRetryTimer, false);
    assertEquals(logs, [{
      level: "warn",
      message:
        "Stopping durable run mirroring because the API no longer accepts this worker's execution generation",
      metadata: {
        conversationId: "11111111-1111-4111-8111-111111111111",
        runId: "10000000-0000-4000-8000-000000000005",
        latestEventId: 10,
        latestExternalEventSequence: 20,
      },
    }]);
  });

  it("persists an oversized model-call response schema as a non-receipted audit fallback", async () => {
    const appendedRequests: unknown[] = [];
    const schemaEnumValue = "x".repeat(11 * 1024 * 1024);
    const appendFetch = (async (_input, init) => {
      const bodyInit = init && typeof init === "object" && "body" in init ? init.body : undefined;
      const body = typeof bodyInit === "string" ? JSON.parse(bodyInit) : undefined;
      appendedRequests.push(body);
      return Response.json({
        run_id: "10000000-0000-4000-8000-000000000005",
        latest_event_id: 11,
        latest_external_event_sequence: 21,
        appended_count: 1,
      });
    }) as typeof fetch;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 10,
      latestExternalEventSequence: 20,
      fetch: appendFetch,
    });
    const sink = createDurableRunEventSink({ mirror });
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" as const,
      modelCallId: "33333333-3333-4333-8333-333333333333",
      model: { id: "gpt-test", modelProvider: "openai" },
      request: {
        temperature: 0.2,
        responseFormat: {
          type: "json_schema" as const,
          name: "large_result",
          description: "d".repeat(4 * 1024 * 1024),
          strict: true,
          schema: {
            type: "object",
            properties: { answer: { type: "string", enum: [schemaEnumValue] } },
            required: ["answer"],
            additionalProperties: false,
          },
        },
      },
      messages: [{
        role: "user" as const,
        content: [{ type: "text" as const, text: "Return JSON" }],
      }],
    };

    await assertRejects(
      async () => {
        await sink(event);
      },
      Error,
      "Run event append request exceeds the supported payload size",
    );
    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "after" }]);
    const snapshot = await mirror.flush();
    mirror.dispose();

    assertEquals(snapshot.disabled, false);
    assertEquals(appendedRequests.length, 2);
    const firstRequest = appendedRequests[0] as { events?: Array<Record<string, unknown>> };
    const firstEvent = firstRequest.events?.[0];
    assertEquals(firstEvent?.modelCallId, undefined);
    assertEquals(firstEvent?.request, { temperature: 0.2 });
    const messages = firstEvent?.messages as Array<{ content?: unknown }> | undefined;
    assertEquals(messages?.length, 2);
    assertEquals(
      typeof messages?.[0]?.content === "string" &&
        messages[0].content.includes("response schema omitted"),
      true,
    );
    assertEquals(event.request.responseFormat.schema.properties.answer.enum[0], schemaEnumValue);
    assertEquals(event.modelCallId, "33333333-3333-4333-8333-333333333333");
    const secondRequest = appendedRequests[1] as { events?: Array<Record<string, unknown>> };
    assertEquals(secondRequest.events?.[0]?.type, "TEXT_MESSAGE_CONTENT");
    assertEquals(secondRequest.events?.[0]?.delta, "after");
  });

  it("persists oversized model-call request controls without a response format as a non-receipted audit fallback", async () => {
    const appendedRequests: unknown[] = [];
    const schemaEnumValue = "x".repeat(11 * 1024 * 1024);
    const appendFetch = (async (_input, init) => {
      const bodyInit = init && typeof init === "object" && "body" in init ? init.body : undefined;
      const body = typeof bodyInit === "string" ? JSON.parse(bodyInit) : undefined;
      appendedRequests.push(body);
      return Response.json({
        run_id: "10000000-0000-4000-8000-000000000005",
        latest_event_id: 11,
        latest_external_event_sequence: 21,
        appended_count: 1,
      });
    }) as typeof fetch;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 10,
      latestExternalEventSequence: 20,
      fetch: appendFetch,
    });
    const sink = createDurableRunEventSink({ mirror });
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" as const,
      modelCallId: "33333333-3333-4333-8333-333333333333",
      model: { id: "gpt-test", modelProvider: "openai" },
      request: { stopSequences: [schemaEnumValue], temperature: 0.2 },
      messages: [{
        role: "user" as const,
        content: [{ type: "text" as const, text: "Return JSON" }],
      }],
    };

    await assertRejects(
      async () => {
        await sink(event);
      },
      Error,
      "Run event append request exceeds the supported payload size",
    );
    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "after" }]);
    const snapshot = await mirror.flush();
    mirror.dispose();

    assertEquals(snapshot.disabled, false);
    assertEquals(appendedRequests.length, 2);
    const firstRequest = appendedRequests[0] as { events?: Array<Record<string, unknown>> };
    const firstEvent = firstRequest.events?.[0];
    assertEquals(firstEvent?.modelCallId, undefined);
    assertEquals(firstEvent?.request, undefined);
    const messages = firstEvent?.messages as Array<{ content?: unknown }> | undefined;
    assertEquals(messages?.length, 2);
    assertEquals(
      typeof messages?.[0]?.content === "string" &&
        messages[0].content.includes("request controls omitted"),
      true,
    );
    assertEquals(event.request.stopSequences[0], schemaEnumValue);
    assertEquals(event.modelCallId, "33333333-3333-4333-8333-333333333333");
    const secondRequest = appendedRequests[1] as { events?: Array<Record<string, unknown>> };
    assertEquals(secondRequest.events?.[0]?.type, "TEXT_MESSAGE_CONTENT");
    assertEquals(secondRequest.events?.[0]?.delta, "after");
  });

  it("persists oversized model-call model identity metadata as a non-receipted audit fallback", async () => {
    const appendedRequests: unknown[] = [];
    const schemaEnumValue = "x".repeat(11 * 1024 * 1024);
    const appendFetch = (async (_input, init) => {
      const bodyInit = init && typeof init === "object" && "body" in init ? init.body : undefined;
      const body = typeof bodyInit === "string" ? JSON.parse(bodyInit) : undefined;
      appendedRequests.push(body);
      return Response.json({
        run_id: "10000000-0000-4000-8000-000000000005",
        latest_event_id: 11,
        latest_external_event_sequence: 21,
        appended_count: 1,
      });
    }) as typeof fetch;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 10,
      latestExternalEventSequence: 20,
      fetch: appendFetch,
    });
    const sink = createDurableRunEventSink({ mirror });
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" as const,
      modelCallId: "33333333-3333-4333-8333-333333333333",
      model: { id: schemaEnumValue, modelProvider: "openai" },
      request: {
        temperature: 0.2,
        responseFormat: {
          type: "json_schema" as const,
          name: "answer",
          schema: { type: "object" },
        },
      },
      messages: [{
        role: "user" as const,
        content: [{ type: "text" as const, text: "Return JSON" }],
      }],
    };

    await assertRejects(
      async () => {
        await sink(event);
      },
      Error,
      "Run event append request exceeds the supported payload size",
    );
    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "after" }]);
    const snapshot = await mirror.flush();
    mirror.dispose();

    assertEquals(snapshot.disabled, false);
    assertEquals(appendedRequests.length, 2);
    const firstRequest = appendedRequests[0] as { events?: Array<Record<string, unknown>> };
    const firstEvent = firstRequest.events?.[0];
    assertEquals(firstEvent?.modelCallId, undefined);
    assertEquals(firstEvent?.request, event.request);
    assertEquals(firstEvent?.model, undefined);
    const messages = firstEvent?.messages as Array<{ content?: unknown }> | undefined;
    assertEquals(messages?.length, 2);
    assertEquals(
      typeof messages?.[0]?.content === "string" &&
        messages[0].content.includes("model metadata omitted"),
      true,
    );
    assertEquals(event.model.id, schemaEnumValue);
    assertEquals(event.modelCallId, "33333333-3333-4333-8333-333333333333");
    const secondRequest = appendedRequests[1] as { events?: Array<Record<string, unknown>> };
    assertEquals(secondRequest.events?.[0]?.type, "TEXT_MESSAGE_CONTENT");
    assertEquals(secondRequest.events?.[0]?.delta, "after");
  });

  it("records an oversized-event stop instead of disabling mirroring silently", async () => {
    const errors: Array<{ message: string; metadata: Record<string, unknown> }> = [];
    const oversizedEventFetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ detail: "Agent run event payload must be less than 256 KB" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
      )) as typeof fetch;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 10,
      latestExternalEventSequence: 20,
      fetch: oversizedEventFetch,
      instrumentation: {
        error: (message, metadata) => {
          errors.push({ message, metadata });
        },
      },
    });

    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "persisted" }]);
    const snapshot = await mirror.flush();
    mirror.dispose();

    assertEquals(snapshot.disabled, true, "an oversized event permanently stops mirroring");
    assertEquals(
      snapshot.disableReason,
      "payload_too_large",
      "an oversized event must record the payload_too_large stop reason",
    );
    assertEquals(snapshot.pendingEventCount, 0, "the rejected event is dropped, not retried");
    assertEquals(snapshot.hasRetryTimer, false, "a permanent rejection schedules no retry");
    assertEquals(
      errors,
      [{
        message: "Disabling durable run mirroring after an oversized event was rejected; " +
          "an event exceeded the durable payload limit despite normalization",
        metadata: {
          conversationId: "11111111-1111-4111-8111-111111111111",
          runId: "10000000-0000-4000-8000-000000000005",
          latestEventId: 10,
          latestExternalEventSequence: 20,
        },
      }],
      "an oversized-event stop must be reported at error level with the cursor metadata",
    );
  });

  // The threshold added for the first incident stopped the first four retries
  // from paging, but every attempt at or past the threshold still logged at
  // error level. Retry backoff caps at ~5s, so one persistent append outage
  // resumes emitting a Sentry error every ~5s per active run once the streak
  // reaches five. Escalation must fire once per failure streak; the remaining
  // attempts in the same streak stay at warn. A successful flush ends the
  // streak, so the next persistent outage must escalate again.
  it("escalates a persistent retry streak to error once, not on every attempt", async () => {
    const logs: Array<{ level: "warn" | "error"; message: string; consecutiveFailures: unknown }> =
      [];
    let failing = true;
    const flakyFetch = (() =>
      Promise.resolve(
        failing
          ? new Response(
            JSON.stringify({ detail: "upstream unavailable" }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          )
          : new Response(
            JSON.stringify({
              latestEventId: 1,
              latestExternalEventSequence: 1,
              appendedCount: 1,
              run: {
                runId: "10000000-0000-4000-8000-000000000005",
                conversationId: "11111111-1111-4111-8111-111111111111",
                latestEventId: 1,
                latestExternalEventSequence: 1,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      )) as typeof fetch;
    const mirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "11111111-1111-4111-8111-111111111111",
      runId: "10000000-0000-4000-8000-000000000005",
      latestEventId: 0,
      fetch: flakyFetch,
      instrumentation: {
        warn: (message, metadata) => {
          logs.push({ level: "warn", message, consecutiveFailures: metadata.consecutiveFailures });
        },
        error: (message, metadata) => {
          logs.push({ level: "error", message, consecutiveFailures: metadata.consecutiveFailures });
        },
      },
    });

    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "persisted" }]);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await mirror.flush();
    }

    failing = false;
    await mirror.flush();

    failing = true;
    await mirror.appendEvents([{ type: "TEXT_MESSAGE_CONTENT", delta: "queued again" }]);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await mirror.flush();
    }
    mirror.dispose();

    assertEquals(
      logs,
      [
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 1 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 2 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 3 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 4 },
        { level: "error", message: RETRY_LOG_MESSAGE, consecutiveFailures: 5 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 6 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 7 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 8 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 1 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 2 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 3 },
        { level: "warn", message: RETRY_LOG_MESSAGE, consecutiveFailures: 4 },
        { level: "error", message: RETRY_LOG_MESSAGE, consecutiveFailures: 5 },
      ],
      "a failure streak must escalate to error exactly once at the threshold; " +
        "later attempts in the same streak stay at warn, and a recovered flush " +
        "resets the streak so the next persistent outage escalates again",
    );
  });
});

Deno.test("producer flush waits for preparation and dispose prevents late enqueue", async () => {
  for (const dispose of [false, true]) {
    const queueController = createQueueController();
    const preparing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const mirror = createConversationRunChunkMirror({
      queueController,
      flushDelayMs: 10_000,
      prepareExternalEvents: async ({ defaultPrepare }) => {
        preparing.resolve();
        await release.promise;
        return defaultPrepare();
      },
    });
    const append = mirror.appendEvents([{
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "test",
      kind: "public",
      value: {},
    }]);
    await preparing.promise;
    let flushed = false;
    const flush = mirror.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    assertEquals(flushed, false);
    if (dispose) mirror.dispose();
    release.resolve();
    await Promise.all([append, flush]);
    assertEquals(queueController.enqueued.length, 0);
    mirror.dispose();
  }
});

Deno.test("preparation hooks refuse reentrant producers and flush without deadlock", async () => {
  for (const operation of ["append", "flush"]) {
    const queueController = createQueueController();
    const mirror = createConversationRunChunkMirror({
      queueController,
      onExternalEventsPrepared: async () => {
        await (operation === "flush" ? mirror.flush() : mirror.appendEvents([]));
      },
    });
    try {
      await assertRejects(
        () =>
          mirror.appendEvents([{
            type: "RUNTIME_EVENT_RECORDED",
            runtime: "test",
            kind: "public",
            value: {},
          }]),
        Error,
        "cannot reenter",
      );
      assertEquals(queueController.enqueued.length, 0);
    } finally {
      mirror.dispose();
    }
  }
});
