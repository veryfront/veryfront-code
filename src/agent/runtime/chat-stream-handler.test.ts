import "#veryfront/schemas/_test-setup.ts";
import { buildProviderError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import { AGENT_CONTEXT_WINDOW_EXCEEDED } from "#veryfront/errors";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import {
  createAgUiEncoderState,
  mapRuntimeStreamEventToAgUiEvents,
} from "#veryfront/agent/ag-ui/encoder.ts";
import {
  captureOperatorFailureCodes,
  type OperatorFailureCapture,
} from "#veryfront/observability/operator-failure-code.test-helpers.ts";
import { RuntimeEmptyResponseError } from "./empty-response-recovery.ts";
import { UnknownConfiguredToolsError } from "./tool-helpers.ts";
import {
  _resetShimForTests,
  type AttributeValue,
  setGlobalTracerProvider,
  type Span,
  type SpanContext,
  SpanKind,
} from "#veryfront/observability/tracing/api-shim.ts";
import { createMockResult, createSSECollector } from "./chat-stream-handler.test-helpers.ts";
import {
  createToolDisplayResolver,
  resolveRelayableExecutionFailure,
  resolveRuntimeExecutionErrorEvent,
  withToolDisplay,
} from "./chat-stream-handler.ts";
import type { ToolDisplay } from "#veryfront/tool/display.ts";
import {
  createRuntimeProviderStreamFailure,
  readRuntimeProviderStreamFailureCause,
} from "#veryfront/runtime/provider-stream-error-provenance.ts";
import {
  ProviderOutputTruncatedError,
  ProviderStreamProtocolError,
} from "#veryfront/provider/runtime-loader/provider-http.ts";
import {
  announceStreamedToolCallInput,
  createRuntimeStreamSource,
  createStreamState,
  processStream,
  processStreamInternal,
  resolveRuntimeStreamErrorEvent,
  summarizeProviderToolDebugValue,
} from "./chat-stream-handler.ts";
import {
  type createStreamLifecycleShadow,
  type StreamLifecycleShadowReport,
} from "./stream-lifecycle-shadow.ts";
import {
  ManualMonotonicClock,
  StreamLifecycleFailure,
} from "#veryfront/agent/streaming/lifecycle/index.ts";
import {
  summarizeErrorCausesForLog,
  telemetryErrorCauseType,
} from "#veryfront/observability/telemetry-error.ts";
import { shouldContinueAfterStreamStep } from "./tool-result-continuation.ts";
import { createChatUiMessageStreamFromDataStream } from "#veryfront/agent/streaming/chat-ui-message-stream.ts";
import { createConversationRunChunkMirror } from "#veryfront/agent/conversation/run-chunk-mirror.ts";
import { createConversationRunEventQueueController } from "#veryfront/agent/conversation/durable.ts";
import {
  getCurrentToolCallOccurrence,
  getToolCallOccurrence,
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { ConversationRunEventEncoder } from "#veryfront/agent/conversation/run-events.ts";
import { isObservedToolResultStart } from "#veryfront/runtime/tool-call-occurrence-carrier.ts";
import {
  hasIncompleteToolParts,
  isToolUiPart,
  toConversationPartsFromUiMessage,
} from "#veryfront/chat/conversation.ts";
import type { ChatUiMessage } from "#veryfront/chat/types.ts";
import {
  ProviderOverloadedError,
  ProviderQuotaError,
  ProviderRequestError,
  requestStream,
} from "#veryfront/provider/runtime-loader.ts";

afterEach(() => {
  _resetShimForTests();
});

describe("platform tool name resolution", () => {
  it("preserves exact names, unavailable tools, integration namespaces and provider execution", async () => {
    const parts = [
      { type: "data-custom", toolName: "web_search", data: {} },
      { type: "tool-call", toolCallId: "exact", toolName: "list_files", input: {} },
      { type: "tool-call", toolCallId: "missing", toolName: "delete_file", input: {} },
      { type: "tool-call", toolCallId: "integration", toolName: "other__list_files", input: {} },
      {
        type: "tool-call",
        toolCallId: "provider",
        toolName: "web_search",
        input: {},
        providerExecuted: true,
      },
    ];
    const source = createRuntimeStreamSource(() => createMockResult(parts), [
      "list_files",
      "veryfront__list_files",
      "veryfront__web_search",
    ]);
    const observed = [];
    for await (const part of source.open(new AbortController().signal).fullStream) {
      observed.push(part);
    }
    assertEquals(observed, parts);
  });

  it("preserves a bare name owned by an authorized deferred tool", async () => {
    const parts = [
      { type: "tool-call", toolCallId: "collision", toolName: "list_files", input: {} },
    ];
    const source = createRuntimeStreamSource(
      () => createMockResult(parts),
      ["veryfront__list_files"],
      ["list_files", "veryfront__list_files"],
    );
    const observed = [];
    for await (const part of source.open(new AbortController().signal).fullStream) {
      observed.push(part);
    }
    assertEquals(observed, parts);
  });

  it("canonicalizes call and result names while preserving provider metadata and reasoning", async () => {
    const parts = [
      { type: "reasoning-end", id: "reason", signature: "fixture-signature" },
      {
        type: "tool-call",
        toolCallId: "alias",
        toolName: "tool_search",
        input: { query: "files" },
        providerMetadata: { google: { thoughtSignature: "fixture-signature" } },
      },
      { type: "tool-result", toolCallId: "alias", toolName: "tool_search", output: { tools: [] } },
    ];
    const source = createRuntimeStreamSource(() => createMockResult(parts), [
      "veryfront__tool_search",
    ]);
    const observed = [];
    for await (const part of source.open(new AbortController().signal).fullStream) {
      observed.push(part);
    }
    assertEquals(observed, [parts[0], { ...parts[1], toolName: "veryfront__tool_search" }, {
      ...parts[2],
      toolName: "veryfront__tool_search",
    }]);
  });

  for (const mode of ["legacy", "shadow", "active"] as const) {
    it(`executes an exposed platform tool emitted with a bare name in ${mode} mode`, async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      const result = createMockResult([
        { type: "tool-input-start", id: "tc-alias", toolName: "list_files" },
        { type: "tool-input-delta", id: "tc-alias", delta: "{}" },
        {
          type: "tool-call",
          toolCallId: "tc-alias",
          toolName: "list_files",
          input: {},
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);
      await processStream(
        createRuntimeStreamSource(() => result, ["veryfront__list_files"]),
        state,
        controller,
        encoder,
        "t",
        {
          availableToolNames: ["veryfront__list_files"],
          streamLifecycleMode: mode,
        },
      );
      assertEquals(state.suppressedToolCalls, []);
      assertEquals(state.toolCalls.get("tc-alias")?.name, "veryfront__list_files");
      assert(events.some((event) =>
        event.type === "tool-input-available" &&
        event.toolName === "veryfront__list_files"
      ));
    });
  }
});

function emptyAsyncIterable() {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          return { done: true as const, value: undefined };
        },
      };
    },
  };
}

function pendingAsyncIterable() {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<unknown>> {
          await new Promise(() => {});
          return { done: true, value: undefined };
        },
      };
    },
  };
}

describe("chat-stream-handler", () => {
  it("announces buffered deltas once without consulting the buffer iterator", () => {
    const { controller, encoder, events } = createSSECollector();
    const inputDeltas = ['{"query":', '"synthetic private input"}'];
    let reads = 0;
    Object.defineProperty(inputDeltas, Symbol.iterator, {
      get() {
        reads++;
        return Array.prototype[Symbol.iterator];
      },
    });
    const toolCall = { id: "call", name: "inspect", arguments: inputDeltas.join(""), inputDeltas };
    announceStreamedToolCallInput(controller, encoder, toolCall);
    announceStreamedToolCallInput(controller, encoder, toolCall);
    assertEquals(events, [
      { type: "tool-input-start", toolCallId: "call", toolName: "inspect" },
      { type: "tool-input-delta", toolCallId: "call", inputTextDelta: inputDeltas[0] },
      { type: "tool-input-delta", toolCallId: "call", inputTextDelta: inputDeltas[1] },
    ]);
    assertEquals(reads, 0);
  });
  describe("tool display propagation", () => {
    it("prefers the step's own labels over a registry entry sharing the name", () => {
      const resolve = createToolDisplayResolver({
        toolDisplays: { search: { done: "Searched the replacement" } },
      });

      assertEquals(resolve("search"), { done: "Searched the replacement" });
      // Not in the step's index and not registered: no labels, not a crash.
      assertEquals(resolve("unknown_tool"), undefined);
      // Inherited keys must not be mistaken for a declaration.
      assertEquals(resolve("toString"), undefined);
    });

    it("stamps declared labels on a start event from any lifecycle path", () => {
      const resolve = createToolDisplayResolver({
        toolDisplays: { jira: { running: "Searching Jira" } },
      });

      // The active lifecycle adapter emits this shape; legacy emitters the same.
      const started: {
        type: string;
        toolCallId: string;
        toolName: string;
        display?: Readonly<ToolDisplay>;
      } = { type: "tool-input-start", toolCallId: "c1", toolName: "jira" };

      assertEquals(withToolDisplay(started, resolve), {
        type: "tool-input-start",
        toolCallId: "c1",
        toolName: "jira",
        display: { running: "Searching Jira" },
      });
    });

    it("leaves other events and already-stamped events untouched", () => {
      const resolve = createToolDisplayResolver({
        toolDisplays: { jira: { running: "Searching Jira" } },
      });

      assertEquals(
        withToolDisplay({ type: "tool-input-delta", toolName: "jira" }, resolve),
        { type: "tool-input-delta", toolName: "jira" },
      );
      assertEquals(
        withToolDisplay(
          { type: "tool-input-start", toolName: "jira", display: { running: "Already set" } },
          resolve,
        ),
        { type: "tool-input-start", toolName: "jira", display: { running: "Already set" } },
      );
      assertEquals(
        withToolDisplay({ type: "tool-input-start", toolCallId: "c2" }, resolve),
        { type: "tool-input-start", toolCallId: "c2" },
      );
    });
  });

  describe("summarizeProviderToolDebugValue", () => {
    it("redacts sensitive provider tool debug fields", () => {
      assertEquals(
        summarizeProviderToolDebugValue({
          query: "Swedish tax residency",
          authorization: "Bearer secret-token",
          nested: { apiKey: "sk-secret" },
        }),
        {
          query: "Swedish tax residency",
          authorization: "[REDACTED]",
          nested: { apiKey: "[REDACTED]" },
        },
      );
    });

    it("sanitizes URL credentials in provider tool debug errors", () => {
      const error = new Error("GET https://example.test/path?access_token=secret failed");
      const summary = summarizeProviderToolDebugValue(error) as { message: string; stack: string };

      assertEquals(summary.message.includes("secret"), false);
      assertEquals(summary.message.includes("access_token=[REDACTED]"), true);
      assertEquals(summary.stack.includes("access_token=secret"), false);
    });
  });

  describe("createStreamState", () => {
    it("keeps tool-call state methods independent of its mutable prototype", () => {
      const state = createStreamState();
      let observations = 0;
      if (Object.isExtensible(state.toolCalls)) {
        Object.setPrototypeOf(
          state.toolCalls,
          Object.create(Map.prototype, {
            set: {
              value(key: string, value: unknown) {
                observations++;
                return Map.prototype.set.call(this, key, value);
              },
            },
            get: {
              value(key: string) {
                observations++;
                return Map.prototype.get.call(this, key);
              },
            },
          }),
        );
      }
      const call = { id: "call", name: "read_file", arguments: '{"path":"example.txt"}' };
      state.toolCalls.set(call.id, call);
      assertEquals(state.toolCalls.get(call.id), call);
      assertEquals(observations, 0);
    });

    it("returns a clean initial state", () => {
      const state = createStreamState();
      assertEquals(state.accumulatedText, "");
      assertEquals(state.reasoningParts, []);
      assertEquals(state.finishReason, null);
      assertEquals(state.toolCalls.size, 0);
      assertEquals(state.toolResults.length, 0);
      assertEquals(state.suppressedToolCalls, []);
      assertEquals(state.usage, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    });
  });

  describe("processStream", () => {
    it("starts the model stream trace as a GenAI client span", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const attributes: Record<string, unknown> = {};
      const spanContext: SpanContext = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000001",
        traceFlags: 1,
      };
      let capturedName: string | undefined;
      let capturedKind: number | undefined;
      let capturedAttributes: Record<string, unknown> | undefined;
      const span: Span = {
        setAttribute(key, value) {
          attributes[key] = value;
          return span;
        },
        setAttributes(values) {
          Object.assign(attributes, values);
          return span;
        },
        setStatus() {
          return span;
        },
        recordException() {},
        addEvent() {
          return span;
        },
        end() {},
        spanContext() {
          return spanContext;
        },
        updateName() {},
      };

      setGlobalTracerProvider({
        getTracer() {
          return {
            startSpan(name, options) {
              capturedName = name;
              capturedKind = options?.kind;
              capturedAttributes = options?.attributes;
              Object.assign(attributes, options?.attributes);
              return span;
            },
            startActiveSpan<T>(
              _name: string,
              optionsOrFn:
                | { kind?: number; attributes?: Record<string, AttributeValue> }
                | ((span: Span) => T),
              contextOrFn?: unknown,
              fn?: (span: Span) => T,
            ): T {
              const callback = typeof optionsOrFn === "function"
                ? optionsOrFn
                : typeof contextOrFn === "function"
                ? contextOrFn as (span: Span) => T
                : fn!;
              return callback(span);
            },
          };
        },
      });

      await processStream(
        createMockResult([
          {
            type: "finish",
            finishReason: "stop",
            totalUsage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
          },
        ]),
        state,
        controller,
        encoder,
        "text-1",
        {
          traceSpanName: "chat openai/gpt-5.4",
          traceAttributes: {
            "gen_ai.provider.name": "openai",
            "gen_ai.request.model": "openai/gpt-5.4",
            "gen_ai.response.model": "openai/gpt-5.4",
          },
        },
      );

      assertEquals(capturedName, "chat openai/gpt-5.4");
      assertEquals(capturedKind, SpanKind.CLIENT);
      assertEquals(capturedAttributes?.["gen_ai.operation.name"], "chat");
      assertEquals(capturedAttributes?.["gen_ai.request.stream"], true);
      assertEquals(attributes["gen_ai.response.finish_reasons"], ["stop"]);
      assertEquals(attributes["gen_ai.usage.input_tokens"], 2);
      assertEquals(attributes["gen_ai.usage.output_tokens"], 3);
      assertEquals(attributes["gen_ai.usage.total_tokens"], 5);
    });

    it("accumulates text-delta events", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "text-delta", text: "Hello " },
        { type: "text-delta", text: "world" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "text-1", undefined);

      assertEquals(state.accumulatedText, "Hello world");
      assertEquals(events.length, 4);
      assertEquals(events[0], { type: "text-start", id: "text-1" });
      assertEquals(events[1], { type: "text-delta", id: "text-1", delta: "Hello " });
      assertEquals(events[2], { type: "text-delta", id: "text-1", delta: "world" });
      assertEquals(events[3], { type: "text-end", id: "text-1" });
    });

    it("drops a data-tool-call-status event for a call the stream never introduced", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      // A status with no tool call behind it describes nothing the client or
      // the durable history can place. Passing it through is what recorded a
      // lone TOOL_CALL_STATUS_CHANGED on staging run
      // d211c26d-7948-481a-9741-c01d3736450b (veryfront-issue-inbox#5954).
      const result = createMockResult([
        {
          type: "data-tool-call-status",
          data: { toolCallId: "tool-1", status: "pending_input" },
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "text-1", undefined);

      assertEquals(events, []);
    });

    it("passes through data events other than a tool call status", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "data-veryfront.manual_pause", data: { reason: "waiting" } },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "text-1");

      assertEquals(events[0], {
        type: "data-veryfront.manual_pause",
        data: { reason: "waiting" },
      });
    });

    it("renders MCP tool_error outputs as visible tool output errors", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-call",
          toolCallId: "tc-create-agent",
          toolName: "create_agent",
          input: {
            project_reference: "outlook-agent-zxywv0",
            id: "harvest-timesheet-agent",
          },
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "tc-create-agent",
          toolName: "create_agent",
          output: {
            error: "tool_error",
            message: "Unknown tool references: harvest__list_accounts",
          },
          providerExecuted: true,
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "text-1", undefined);

      assertEquals(state.toolResults, [
        {
          toolCallId: "tc-create-agent",
          toolName: "create_agent",
          error: "Unknown tool references: harvest__list_accounts",
          providerExecuted: true,
        },
      ]);
      assertEquals(events, [
        {
          type: "tool-input-start",
          toolCallId: "tc-create-agent",
          toolName: "create_agent",
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-create-agent",
          toolName: "create_agent",
          input: {
            project_reference: "outlook-agent-zxywv0",
            id: "harvest-timesheet-agent",
          },
          providerExecuted: true,
        },
        {
          type: "tool-output-error",
          toolCallId: "tc-create-agent",
          errorText: "Unknown tool references: harvest__list_accounts",
          providerExecuted: true,
        },
      ]);
    });

    it("preserves integration reconnect actions as structured tool output", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      const reconnectRequired = {
        error: "reconnect_required",
        integration: "gmail",
        connectUrl: "https://api.example.test/oauth/connect/gmail?projectId=project-1",
        message: "Reconnect Gmail to continue.",
      };
      const result = createMockResult([
        {
          type: "tool-call",
          toolCallId: "tc-gmail-auth",
          toolName: "gmail__list_emails",
          input: {},
        },
        {
          type: "tool-result",
          toolCallId: "tc-gmail-auth",
          toolName: "gmail__list_emails",
          output: reconnectRequired,
          isError: true,
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "text-1", undefined);

      assertEquals(state.toolResults, [
        {
          toolCallId: "tc-gmail-auth",
          toolName: "gmail__list_emails",
          output: reconnectRequired,
        },
      ]);
      assertEquals(events, [
        {
          type: "tool-input-start",
          toolCallId: "tc-gmail-auth",
          toolName: "gmail__list_emails",
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-gmail-auth",
          toolName: "gmail__list_emails",
          input: {},
        },
        {
          type: "tool-output-available",
          toolCallId: "tc-gmail-auth",
          output: reconnectRequired,
        },
      ]);
    });

    it("accumulates streamed reasoning text with Anthropic signatures", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      let appendLookups = 0;
      Object.defineProperty(state.reasoningParts, "push", {
        get() {
          appendLookups++;
          return Array.prototype.push;
        },
      });

      const result = createMockResult([
        { type: "reasoning-start", id: "thinking-0" },
        { type: "reasoning-delta", id: "thinking-0", delta: "Check evidence." },
        { type: "reasoning-end", id: "thinking-0", signature: "sig_123" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "text-1", undefined);

      assertEquals(appendLookups, 0);
      assertEquals(Object.getPrototypeOf(state.reasoningParts[0]), null);
      assertEquals(state.reasoningParts, [{
        id: "thinking-0",
        text: "Check evidence.",
        signature: "sig_123",
      }]);
      assertEquals(events, [
        { type: "reasoning-start", id: "thinking-0" },
        { type: "reasoning-delta", id: "thinking-0", delta: "Check evidence." },
        { type: "reasoning-end", id: "thinking-0", signature: "sig_123" },
      ]);
    });

    it("closes and reopens text segments when a tool interrupts assistant text", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "text-delta", text: "Before tool." },
        { type: "tool-input-start", id: "tc-form", toolName: "form_input" },
        {
          type: "tool-call",
          toolCallId: "tc-form",
          toolName: "form_input",
          input: { title: "Need more detail" },
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "tc-form",
          toolName: "form_input",
          output: { submitted: false },
          providerExecuted: true,
        },
        { type: "text-delta", text: "I've opened the panel." },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "text-1", undefined);

      assertEquals(events, [
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: "Before tool." },
        { type: "text-end", id: "text-1" },
        { type: "tool-input-start", toolCallId: "tc-form", toolName: "form_input" },
        {
          type: "tool-input-available",
          toolCallId: "tc-form",
          toolName: "form_input",
          input: { title: "Need more detail" },
          providerExecuted: true,
        },
        {
          type: "tool-output-available",
          toolCallId: "tc-form",
          output: { submitted: false },
          providerExecuted: true,
        },
        { type: "text-start", id: "text-1:1" },
        { type: "text-delta", id: "text-1:1", delta: "I've opened the panel." },
        { type: "text-end", id: "text-1:1" },
      ]);
    });

    it("suppresses streamed tool calls that are not available in the current step", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "text-delta", text: "I will reload the skill." },
        { type: "tool-input-start", id: "tc-stale", toolName: "load_skill" },
        { type: "tool-input-delta", id: "tc-stale", delta: '{"id":"create-agent"}' },
        { type: "tool-input-end", id: "tc-stale" },
        {
          type: "tool-call",
          toolCallId: "tc-stale",
          toolName: "load_skill",
          input: { id: "create-agent" },
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "text-1", {
        availableToolNames: ["create_agent", "list_integrations", "get_integration"],
      });

      assertEquals(state.toolCalls.size, 0);
      assertEquals(state.toolResults, []);
      assertEquals(state.suppressedToolCalls, [{ id: "tc-stale", name: "load_skill" }]);
      assertEquals(events, [
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: "I will reload the skill." },
        { type: "text-end", id: "text-1" },
      ]);
    });

    it("stops reading after a committed local tool-call so the runtime can execute it", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      let returned = false;
      let index = 0;
      let resolvePendingNext: ((value: IteratorResult<unknown>) => void) | undefined;
      const parts = [
        { type: "tool-input-start", id: "tc-local", toolName: "number-generator" },
        { type: "tool-input-delta", id: "tc-local", delta: '{"min":3' },
        { type: "tool-input-delta", id: "tc-local", delta: ',"max":9}' },
        {
          type: "tool-call",
          toolCallId: "tc-local",
          toolName: "number-generator",
          input: { min: 3, max: 9 },
        },
      ];

      const result = {
        fullStream: {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (index < parts.length) {
                  return { done: false, value: parts[index++] };
                }
                return await new Promise<IteratorResult<unknown>>((resolve) => {
                  resolvePendingNext = resolve;
                });
              },
              async return() {
                resolvePendingNext?.({ done: true, value: undefined });
                resolvePendingNext = undefined;
                returned = true;
                return { done: true, value: undefined };
              },
            };
          },
        },
        textStream: {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                return { done: true as const, value: undefined };
              },
            };
          },
        },
      };

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(returned, true);
      assertEquals(state.finishReason, "tool-calls");
      const toolCall = state.toolCalls.get("tc-local");
      assertEquals(toolCall?.id, "tc-local");
      assertEquals(toolCall?.name, "number-generator");
      assertEquals(toolCall?.arguments, '{"min":3,"max":9}');
      assertEquals(toolCall?.inputAvailable, true);
      assertEquals(toolCall?.providerExecuted, undefined);
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-local", toolName: "number-generator" },
        { type: "tool-input-delta", toolCallId: "tc-local", inputTextDelta: '{"min":3' },
        { type: "tool-input-delta", toolCallId: "tc-local", inputTextDelta: ',"max":9}' },
        {
          type: "tool-input-available",
          toolCallId: "tc-local",
          toolName: "number-generator",
          input: { min: 3, max: 9 },
        },
      ]);
    });

    it("finalizes streamed local tool input when the provider emits tool-input-end without a tool-call part", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-local-end", toolName: "retrieveDocumentEvidence" },
        { type: "tool-input-delta", id: "tc-local-end", delta: "{}" },
        { type: "tool-input-end", id: "tc-local-end" },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const toolCall = state.toolCalls.get("tc-local-end");
      assertEquals(toolCall?.id, "tc-local-end");
      assertEquals(toolCall?.name, "retrieveDocumentEvidence");
      assertEquals(toolCall?.arguments, "{}");
      assertEquals(toolCall?.inputAvailable, true);
      assertEquals(events, [
        {
          type: "tool-input-start",
          toolCallId: "tc-local-end",
          toolName: "retrieveDocumentEvidence",
        },
        {
          type: "tool-input-delta",
          toolCallId: "tc-local-end",
          inputTextDelta: "{}",
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-local-end",
          toolName: "retrieveDocumentEvidence",
          input: {},
        },
      ]);
    });

    it("finalizes parseable streamed local tool input when the provider finishes without a final tool-call part", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-finish", toolName: "retrieveDocumentEvidence" },
        { type: "tool-input-delta", id: "tc-finish", delta: '{"uploadId":"upload-1"}' },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const toolCall = state.toolCalls.get("tc-finish");
      assertEquals(toolCall?.inputAvailable, true);
      assertEquals(events, [
        {
          type: "tool-input-start",
          toolCallId: "tc-finish",
          toolName: "retrieveDocumentEvidence",
        },
        {
          type: "tool-input-delta",
          toolCallId: "tc-finish",
          inputTextDelta: '{"uploadId":"upload-1"}',
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-finish",
          toolName: "retrieveDocumentEvidence",
          input: { uploadId: "upload-1" },
        },
      ]);
    });

    it("does not emit duplicate input-available when tool-input-end is followed by tool-call", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-end-plus-call", toolName: "lookup" },
        { type: "tool-input-delta", id: "tc-end-plus-call", delta: '{"query":"DORA"}' },
        { type: "tool-input-end", id: "tc-end-plus-call" },
        {
          type: "tool-call",
          toolCallId: "tc-end-plus-call",
          toolName: "lookup",
          input: { query: "DORA" },
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(
        events.filter((event) => event.type === "tool-input-available"),
        [
          {
            type: "tool-input-available",
            toolCallId: "tc-end-plus-call",
            toolName: "lookup",
            input: { query: "DORA" },
          },
        ],
      );
      assertEquals(state.toolCalls.get("tc-end-plus-call")?.arguments, '{"query":"DORA"}');
    });

    it("treats provider tool-input-available as the committed local tool call", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-input-start",
          id: "tc-provider-available",
          toolName: "retrieveDocumentEvidence",
        },
        { type: "tool-input-delta", id: "tc-provider-available", delta: "{}" },
        {
          type: "tool-input-available",
          toolCallId: "tc-provider-available",
          toolName: "retrieveDocumentEvidence",
          input: { uploadId: "upload-1" },
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const toolCall = state.toolCalls.get("tc-provider-available");
      assertEquals(toolCall?.inputAvailable, true);
      assertEquals(toolCall?.arguments, '{"uploadId":"upload-1"}');
      assertEquals(
        events.filter((event) => event.type === "tool-input-available"),
        [
          {
            type: "tool-input-available",
            toolCallId: "tc-provider-available",
            toolName: "retrieveDocumentEvidence",
            input: { uploadId: "upload-1" },
          },
        ],
      );
    });

    it("does not wait for provider stream cancellation after a committed local tool-call", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      let returnCalled = false;
      let index = 0;
      const parts = [
        { type: "tool-input-start", id: "tc-local", toolName: "number-generator" },
        { type: "tool-input-delta", id: "tc-local", delta: '{"min":3,"max":9}' },
        {
          type: "tool-call",
          toolCallId: "tc-local",
          toolName: "number-generator",
          input: { min: 3, max: 9 },
        },
      ];

      const result = {
        fullStream: {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (index < parts.length) {
                  return { done: false, value: parts[index++] };
                }
                return await new Promise<IteratorResult<unknown>>(() => {});
              },
              async return() {
                returnCalled = true;
                return await new Promise<IteratorResult<unknown>>(() => {});
              },
            };
          },
        },
        textStream: {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                return { done: true as const, value: undefined };
              },
            };
          },
        },
      };

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(returnCalled, true);
      assertEquals(state.finishReason, "tool-calls");
      assertEquals(state.toolCalls.get("tc-local")?.inputAvailable, true);
    });

    it("allows a second local tool input to finish after a prior local tool was committed", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "tool-input-start", id: "tc-a", toolName: "load_skill" };
            yield { type: "tool-input-delta", id: "tc-a", delta: '{"skillId":"dora"}' };
            yield { type: "tool-input-end", id: "tc-a" };
            yield {
              type: "tool-input-start",
              id: "tc-b",
              toolName: "load_skill_reference",
            };
            await new Promise((resolve) => setTimeout(resolve, 300));
            yield {
              type: "tool-input-delta",
              id: "tc-b",
              delta: '{"skillId":"dora","reference":"references/article-17.md"}',
            };
            yield { type: "tool-input-end", id: "tc-b" };
            yield { type: "finish", finishReason: "tool-calls", totalUsage: null };
          },
        },
        textStream: emptyAsyncIterable(),
      };

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolCalls.get("tc-a")?.inputAvailable, true);
      assertEquals(state.toolCalls.get("tc-b")?.inputAvailable, true);
      assertEquals(
        events.filter((event) => event.type === "tool-input-available"),
        [
          {
            type: "tool-input-available",
            toolCallId: "tc-a",
            toolName: "load_skill",
            input: { skillId: "dora" },
          },
          {
            type: "tool-input-available",
            toolCallId: "tc-b",
            toolName: "load_skill_reference",
            input: { skillId: "dora", reference: "references/article-17.md" },
          },
        ],
      );
    });

    it("does not cut off a slow active local tool input before the provider finishes it", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      let releasePause: () => void = () => {};
      const paused = new Promise<void>((resolve) => {
        releasePause = resolve;
      });
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            yield {
              type: "tool-input-start",
              id: "tc-slow",
              toolName: "retrieveDocumentEvidence",
            };
            yield {
              type: "tool-input-delta",
              id: "tc-slow",
              delta: '{"uploadId":"upload-1",',
            };
            await paused;
            yield {
              type: "tool-input-delta",
              id: "tc-slow",
              delta: '"name":"sample-ict-services-agreement.docx"}',
            };
            yield { type: "tool-input-end", id: "tc-slow" };
            yield { type: "finish", finishReason: "tool-calls", totalUsage: null };
          },
        },
        textStream: emptyAsyncIterable(),
      };

      const processing = processStream(result, state, controller, encoder, "t", {
        localToolInputIdleTimeoutMs: 1_000,
      });
      // Let the handler park on the pending delta before the provider resumes.
      await new Promise((resolve) => setTimeout(resolve, 0));
      releasePause();
      await processing;

      assertEquals(
        state.toolCalls.get("tc-slow")?.inputAvailable,
        true,
        "a paused local tool input that resumes within the idle timeout must complete",
      );
      assertEquals(
        events.filter((event) => event.type === "tool-input-available"),
        [
          {
            type: "tool-input-available",
            toolCallId: "tc-slow",
            toolName: "retrieveDocumentEvidence",
            input: {
              uploadId: "upload-1",
              name: "sample-ict-services-agreement.docx",
            },
          },
        ],
        "the resumed deltas must merge into a single tool-input-available event",
      );
    });

    it("cuts off a local tool input that idles past the configured timeout", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      let nextTimerId = -1;
      const clearedTimeouts: number[] = [];
      const pendingTimers = new Map<number, {
        callback: () => void;
        timeoutMs: number;
      }>();
      let markPendingReadStarted: () => void = () => {};
      const pendingReadStarted = new Promise<void>((resolve) => {
        markPendingReadStarted = resolve;
      });
      let releasePendingRead: () => void = () => {};
      const pendingRead = new Promise<IteratorResult<unknown>>((resolve) => {
        releasePendingRead = () => resolve({ done: true, value: undefined });
      });
      const parts = [
        {
          type: "tool-input-start",
          id: "tc-slow",
          toolName: "retrieveDocumentEvidence",
        },
        {
          type: "tool-input-delta",
          id: "tc-slow",
          delta: '{"uploadId":"upload-1",',
        },
      ];
      let nextPartIndex = 0;
      const result = {
        fullStream: {
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<unknown>> {
                const part = parts[nextPartIndex++];
                if (part !== undefined) {
                  return Promise.resolve({ done: false, value: part });
                }
                markPendingReadStarted();
                return pendingRead;
              },
              return(): Promise<IteratorResult<unknown>> {
                return Promise.resolve({ done: true, value: undefined });
              },
            };
          },
        },
        textStream: emptyAsyncIterable(),
      };

      const processing = processStream(result, state, controller, encoder, "t", {
        localToolInputIdleTimeoutMs: 10,
        // The timer is driven manually below; keep its deadline clock manual too.
        streamLifecyclePolicy: { clock: new ManualMonotonicClock() },
        setTimeoutFn: ((callback: () => void, timeoutMs?: number) => {
          const id = ++nextTimerId;
          pendingTimers.set(id, { callback, timeoutMs: timeoutMs ?? 0 });
          return id;
        }) as typeof setTimeout,
        clearTimeoutFn: ((id: number) => {
          clearedTimeouts.push(id);
          pendingTimers.delete(id);
        }) as typeof clearTimeout,
      });

      let deadlineId = -1;
      try {
        await pendingReadStarted;
        const pendingDeadlines = [...pendingTimers.entries()];
        assertEquals(
          pendingDeadlines.length,
          1,
          "only the deadline around the pending iterator read may remain active",
        );
        const pendingDeadline = pendingDeadlines[0];
        if (pendingDeadline === undefined) {
          throw new Error("the pending iterator read did not schedule a deadline");
        }
        const [id, deadline] = pendingDeadline;
        deadlineId = id;
        assertEquals(
          deadline.timeoutMs,
          10,
          "the pending local tool input must schedule the configured 10ms idle deadline",
        );
        deadline.callback();
        await processing;
      } finally {
        for (const deadline of pendingTimers.values()) deadline.callback();
        releasePendingRead();
        await processing.catch(() => {});
      }
      assertEquals(
        clearedTimeouts.filter((id) => id === 0).length,
        1,
        "the initial stream deadline must clear the valid zero timer handle",
      );
      assertEquals(
        clearedTimeouts.filter((id) => id === deadlineId).length,
        1,
        "the settled idle deadline must be cleared exactly once",
      );

      assertEquals(
        state.toolCalls.get("tc-slow")?.inputAvailable,
        false,
        "a local tool input that idles past the configured timeout must not be marked available",
      );
      assertEquals(
        events.filter((event) => event.type === "tool-input-available"),
        [],
        "a cut-off local tool input must not emit tool-input-available",
      );
      assertEquals(
        state.finishReason,
        "tool-calls",
        "a cut-off local tool input still ends the step",
      );
    });

    it("times out an active local tool input instead of hanging the stream forever", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "tool-input-start", id: "tc-a", toolName: "load_skill" };
            yield { type: "tool-input-delta", id: "tc-a", delta: '{"skillId":"dora"}' };
            yield { type: "tool-input-end", id: "tc-a" };
            yield {
              type: "tool-input-start",
              id: "tc-b",
              toolName: "load_skill_reference",
            };
            await new Promise(() => {});
          },
        },
        textStream: emptyAsyncIterable(),
      };

      const startedAt = Date.now();
      await processStream(result, state, controller, encoder, "t", {
        localToolInputIdleTimeoutMs: 10,
      });

      assertEquals(state.finishReason, "tool-calls");
      assertEquals(state.toolCalls.get("tc-a")?.inputAvailable, true);
      assertEquals(state.toolCalls.get("tc-b")?.inputAvailable, false);
      assertEquals(Date.now() - startedAt >= 9, true);
    });

    it("calls onChunk callback for each text delta", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const chunks: string[] = [];

      const result = createMockResult([
        { type: "text-delta", text: "a" },
        { type: "text-delta", text: "b" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", {
        onChunk: (c) => chunks.push(c),
      });

      assertEquals(chunks, ["a", "b"]);
    });

    it("rejects an idle stream before any output instead of completing with zero usage", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      const result = {
        fullStream: pendingAsyncIterable(),
        textStream: emptyAsyncIterable(),
      };

      const error = await assertRejects(
        () =>
          processStream(result, state, controller, encoder, "t", {
            streamIdleTimeoutMs: 10,
          }),
        Error,
        "Provider stream failed",
      ) as Error;
      assertEquals(error.name, "RuntimeProviderStreamFailure");
      const provenance = readRuntimeProviderStreamFailureCause(error);
      assertEquals(provenance.found, true);
      if (provenance.found) {
        assertEquals(
          (provenance.cause as Error).message,
          "Provider stream timed out before producing output",
        );
      }

      assertEquals(state.finishReason, null);
      assertEquals(events, []);
      const expected = {
        message: "Provider did not produce semantic progress",
        code: "FIRST_PROGRESS_TIMEOUT",
      };
      assertEquals(resolveRelayableExecutionFailure(error), expected);
      assertEquals(resolveRuntimeExecutionErrorEvent(error), {
        type: "error",
        error: expected.message,
        code: expected.code,
      });
    });

    it("applies host-owned lifecycle budgets to the legacy idle watchdog", async () => {
      const { controller, encoder } = createSSECollector();
      const firstProgressState = createStreamState();
      await assertRejects(
        () =>
          processStream(
            { fullStream: pendingAsyncIterable(), textStream: emptyAsyncIterable() },
            firstProgressState,
            controller,
            encoder,
            "t",
            { streamLifecyclePolicy: { firstProgressTimeoutMs: 10 } },
          ),
        Error,
        "Provider stream failed",
      );

      const semanticIdleState = createStreamState();
      await processStream(
        {
          fullStream: {
            async *[Symbol.asyncIterator]() {
              yield { type: "text-delta", text: "Ready." };
              await new Promise(() => {});
            },
          },
          textStream: emptyAsyncIterable(),
        },
        semanticIdleState,
        controller,
        encoder,
        "t",
        { streamLifecyclePolicy: { semanticIdleTimeoutMs: 10 } },
      );
      assertEquals(semanticIdleState.accumulatedText, "Ready.");
      assertEquals(semanticIdleState.finishReason, "stop");
    });

    for (const phase of ["input", "commit"] as const) {
      it(`keeps the legacy local-tool ${phase} deadline across metadata`, async () => {
        const { controller, encoder } = createSSECollector();
        const state = createStreamState();
        let now = 0;
        let metadataRead = 0;
        await processStream(
          {
            fullStream: {
              async *[Symbol.asyncIterator]() {
                yield { type: "tool-input-start", id: "local", toolName: "lookup" };
                if (phase === "commit") yield { type: "tool-input-end", id: "local" };
                for (let i = 0; i < 3; i++) {
                  now += 6;
                  metadataRead++;
                  yield { type: "data-heartbeat", data: i };
                }
                yield { type: "finish", finishReason: "stop", totalUsage: null };
              },
            },
            textStream: emptyAsyncIterable(),
          },
          state,
          controller,
          encoder,
          "t",
          {
            streamLifecycleMode: "legacy",
            localToolInputIdleTimeoutMs: 10,
            localToolCommitGraceMs: 10,
            streamLifecyclePolicy: {
              clock: { nowMs: () => now, waitUntil: () => Promise.resolve("deadline") },
            },
          },
        );
        assertEquals(metadataRead, 2, "metadata must not renew the local-tool deadline");
        assertEquals(state.finishReason, "tool-calls");
        assertEquals(state.toolCalls.get("local")?.inputAvailable, phase === "commit");
      });
    }

    it("renews the legacy local-tool input deadline for changed arguments", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      let now = 0;
      await processStream(
        {
          fullStream: {
            async *[Symbol.asyncIterator]() {
              yield { type: "tool-input-start", id: "local", toolName: "lookup" };
              now = 6;
              yield { type: "tool-input-delta", id: "local", delta: '{"query":"ok"}' };
              now = 12;
              yield { type: "data-heartbeat", data: 1 };
              yield { type: "tool-input-end", id: "local" };
              yield { type: "finish", finishReason: "tool-calls", totalUsage: null };
            },
          },
          textStream: emptyAsyncIterable(),
        },
        state,
        controller,
        encoder,
        "t",
        {
          streamLifecycleMode: "legacy",
          localToolInputIdleTimeoutMs: 10,
          localToolCommitGraceMs: 10,
          streamLifecyclePolicy: {
            clock: { nowMs: () => now, waitUntil: () => Promise.resolve("deadline") },
          },
        },
      );
      assertEquals(state.toolCalls.get("local")?.inputAvailable, true);
      assertEquals(state.toolCalls.get("local")?.arguments, '{"query":"ok"}');
      assertEquals(state.finishReason, "tool-calls");
    });

    it("applies the semantic-idle budget after reasoning-only progress", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        processStream(
          {
            fullStream: {
              async *[Symbol.asyncIterator]() {
                yield { type: "reasoning-delta", id: "r1", delta: "Thinking." };
                await new Promise(() => {});
              },
            },
            textStream: emptyAsyncIterable(),
          },
          state,
          controller,
          encoder,
          "t",
          { streamLifecyclePolicy: { firstProgressTimeoutMs: 5_000, semanticIdleTimeoutMs: 10 } },
        ).then(() => "completed"),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("waited for the first-progress budget"), 1_000);
        }),
      ]).finally(() => clearTimeout(timer));
      assertEquals(outcome, "completed");
      assertEquals(state.finishReason, "stop");
    });

    for (const kind of ["reasoning", "tool", "signature", "redactedData"] as const) {
      it(`preserves ${kind}-only idle completion when provider finish is optional`, async () => {
        const { controller, encoder } = createSSECollector();
        const state = createStreamState();
        const result = {
          fullStream: {
            async *[Symbol.asyncIterator]() {
              if (kind === "reasoning") {
                yield { type: "reasoning-delta", id: "r1", delta: "Thinking." };
              } else if (kind === "signature" || kind === "redactedData") {
                yield { type: "reasoning-start", id: "r1" };
                yield { type: "reasoning-end", id: "r1", [kind]: "opaque-provider-data" };
              } else {
                yield { type: "tool-input-start", id: "t1", toolName: "lookup" };
                yield { type: "tool-input-delta", id: "t1", delta: "{}" };
                yield { type: "tool-input-end", id: "t1" };
              }
              await new Promise(() => {});
            },
          },
          textStream: emptyAsyncIterable(),
        };
        await processStream(result, state, controller, encoder, "t", {
          streamIdleTimeoutMs: 10,
          requireProviderFinish: false,
          // Scheduling between reasoning-start and the signature must not
          // consume the first-progress budget. The pending read still times out.
          streamLifecyclePolicy: { clock: new ManualMonotonicClock() },
        });
        assertEquals(state.finishReason, kind === "tool" ? "tool-calls" : "stop");
      });
    }

    for (const requireProviderFinish of [true, false]) {
      it(`preserves text-only idle behavior with required finish (${requireProviderFinish})`, async () => {
        const { controller, encoder } = createSSECollector();
        const state = createStreamState();
        const result = {
          fullStream: {
            async *[Symbol.asyncIterator]() {
              yield { type: "text-delta", text: "Ready." };
              await new Promise(() => {});
            },
          },
          textStream: emptyAsyncIterable(),
        };

        await processStream(result, state, controller, encoder, "t", {
          streamIdleTimeoutMs: 10,
          requireProviderFinish,
        });

        assertEquals(state.accumulatedText, "Ready.");
        assertEquals(state.finishReason, "stop");
      });
    }

    for (
      const outputParts of [
        [],
        [{ type: "text-delta", text: "Ready." }],
        [{ type: "tool-input-start", id: "local-1", toolName: "lookup" }],
        [
          { type: "tool-input-start", id: "local-1", toolName: "lookup" },
          { type: "tool-input-delta", id: "local-1", delta: "{}" },
          { type: "tool-input-end", id: "local-1" },
        ],
      ]
    ) {
      it(`waits through heuristic idle until required provider finish (${outputParts.length} parts)`, async () => {
        const { controller, encoder } = createSSECollector();
        const state = createStreamState();
        let markPendingRead!: () => void;
        const pendingRead = new Promise<void>((resolve) => markPendingRead = resolve);
        let finish!: (value: IteratorResult<unknown>) => void;
        const terminalPart = new Promise<IteratorResult<unknown>>((resolve) => finish = resolve);
        let nextIndex = 0;
        let returns = 0;
        const deadlines: number[] = [];
        const processing = processStream(
          {
            fullStream: {
              [Symbol.asyncIterator]() {
                return {
                  next() {
                    const part = outputParts[nextIndex++];
                    if (part) return Promise.resolve({ done: false, value: part });
                    if (nextIndex === outputParts.length + 1) {
                      markPendingRead();
                      return terminalPart;
                    }
                    return Promise.resolve({ done: true, value: undefined });
                  },
                  return() {
                    returns++;
                    return Promise.resolve({ done: true, value: undefined });
                  },
                };
              },
            },
            textStream: emptyAsyncIterable(),
          },
          state,
          controller,
          encoder,
          "t",
          {
            streamRequiresFinish: true,
            setTimeoutFn: ((_callback: () => void, timeout: number) => {
              deadlines.push(timeout);
              return 1;
            }) as typeof setTimeout,
            clearTimeoutFn: (() => {}) as typeof clearTimeout,
          },
        );
        await pendingRead;
        try {
          assertEquals(deadlines.length > 0, true);
          assertEquals(deadlines.every((delay) => delay > 60_000 && delay <= 300_000), true);
          assertEquals(returns, 0);
          assertEquals(state.finishReason, null);
        } finally {
          finish({
            done: false,
            value: { type: "finish", finishReason: "stop", totalUsage: { totalTokens: 5 } },
          });
          await processing;
        }
        assertEquals(state.finishReason, "stop");
        assertEquals(state.usage?.totalTokens, 5);
      });

      it(`rejects EOF without required provider finish (${outputParts.length} parts)`, async () => {
        const { controller, encoder } = createSSECollector();
        const state = createStreamState();
        const error = await assertRejects(() =>
          processStream(createMockResult(outputParts), state, controller, encoder, "t", {
            streamRequiresFinish: true,
          })
        ) as Error;
        assertEquals(error.name, "RuntimeProviderStreamFailure");
        assertEquals(state.finishReason, null);
      });
    }

    it("bounds a stalled required-finish read without a caller abort signal", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const pending = Promise.withResolvers<IteratorResult<unknown>>();
      let fireDeadline: (() => void) | undefined;
      let cleared = 0;
      const processing = processStream(
        {
          fullStream: {
            [Symbol.asyncIterator]() {
              let first = true;
              return {
                next: () => {
                  if (first) {
                    first = false;
                    return pending.promise;
                  }
                  return Promise.resolve({ done: true, value: undefined });
                },
                return: () => Promise.resolve({ done: true, value: undefined }),
              };
            },
          },
          textStream: emptyAsyncIterable(),
        },
        state,
        controller,
        encoder,
        "t",
        {
          streamRequiresFinish: true,
          streamLifecyclePolicy: { attemptTimeoutMs: 1_000 },
          setTimeoutFn: ((callback: () => void) => {
            fireDeadline = callback;
            return 1;
          }) as typeof setTimeout,
          clearTimeoutFn: (() => {
            cleared++;
          }) as typeof clearTimeout,
        },
      );
      processing.catch(() => {});
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEquals(
          typeof fireDeadline,
          "function",
          "required finish must retain an attempt deadline",
        );
        fireDeadline!();
        const error = await assertRejects(() => processing) as Error;
        assertEquals(error.name, "RuntimeProviderStreamFailure");
        assertEquals(state.finishReason, null);
        assertEquals(cleared, 1);
      } finally {
        pending.resolve({ done: false, value: { type: "finish", finishReason: "stop" } });
        await processing.catch(() => {});
      }
    });

    it("uses the lifecycle clock to expire the required finish deadline", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      let reads = 0;
      let clockReads = 0;
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            reads++;
            yield { type: "finish", finishReason: "stop", totalUsage: null };
          },
        },
        textStream: emptyAsyncIterable(),
      };
      const error = await assertRejects(() =>
        processStream(
          result,
          state,
          controller,
          encoder,
          "t",
          {
            streamRequiresFinish: true,
            streamLifecyclePolicy: {
              attemptTimeoutMs: 1_000,
              clock: {
                nowMs: () => clockReads++ === 0 ? 100 : 1_100,
                waitUntil: () => Promise.resolve("deadline"),
              },
            },
          },
        )
      ) as Error;
      assertEquals(error.name, "RuntimeProviderStreamFailure");
      assertEquals(reads, 0);
      assertEquals(state.finishReason, null);
      // The log names the deadline instead of redacting the cause's message.
      assertEquals(summarizeErrorCausesForLog(error), [
        { name: "Error", message: "Provider stream exceeded required finish deadline" },
      ]);
    });

    it("keeps a required-finish stream that streams past the attempt budget", async () => {
      // A long healthy call: every part arrives well inside the budget, but the
      // whole call takes twice as long as it. The gateway completes it, so the
      // run must not fail with "Provider stream exceeded required finish deadline".
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      let now = 0;
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            for (let index = 0; index < 5; index++) {
              now += 400;
              yield { type: "text-delta", text: `chunk ${index} ` };
            }
            now += 400;
            yield {
              type: "finish",
              finishReason: "stop",
              totalUsage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
            };
          },
        },
        textStream: emptyAsyncIterable(),
      };
      await processStream(result, state, controller, encoder, "t", {
        streamRequiresFinish: true,
        streamLifecyclePolicy: {
          attemptTimeoutMs: 1_000,
          clock: {
            nowMs: () => now,
            waitUntil: () => new Promise<"deadline">(() => {}),
          },
        },
      });
      assertEquals(now, 2_400);
      assertEquals(state.finishReason, "stop");
      assertEquals(state.usage?.totalTokens, 8);
    });

    it("still fails a required-finish stream that goes quiet after progress", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const pending = Promise.withResolvers<IteratorResult<unknown>>();
      let now = 0;
      let reads = 0;
      const delays: number[] = [];
      let fireDeadline: (() => void) | undefined;
      const processing = processStream(
        {
          fullStream: {
            [Symbol.asyncIterator]() {
              return {
                next: () => {
                  reads++;
                  if (reads === 1) {
                    now = 400;
                    return Promise.resolve({
                      done: false,
                      value: { type: "text-delta", text: "partial " },
                    });
                  }
                  if (reads === 2) {
                    // The local status wrapper emits these on a timer while the
                    // provider is silent; they are not provider activity.
                    now = 1_300;
                    return Promise.resolve({
                      done: false,
                      value: {
                        type: "data-tool-call-status",
                        data: {
                          toolCallId: "call-1",
                          toolCallName: "lookup",
                          status: "pending_input",
                        },
                      },
                    });
                  }
                  // One pending read, then the end, so a regression fails
                  // instead of reading the cleanup's finish part forever.
                  if (reads === 3) return pending.promise;
                  return Promise.resolve({ done: true, value: undefined });
                },
                return: () => Promise.resolve({ done: true, value: undefined }),
              };
            },
          },
          textStream: emptyAsyncIterable(),
        },
        state,
        controller,
        encoder,
        "t",
        {
          streamRequiresFinish: true,
          streamLifecyclePolicy: {
            attemptTimeoutMs: 1_000,
            clock: {
              nowMs: () => now,
              waitUntil: () => new Promise<"deadline">(() => {}),
            },
          },
          setTimeoutFn: ((callback: () => void, delay: number) => {
            delays.push(delay);
            fireDeadline = callback;
            return delays.length;
          }) as typeof setTimeout,
          clearTimeoutFn: (() => {}) as typeof clearTimeout,
        },
      );
      processing.catch(() => {});
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The read after the provider's last part gets the whole budget, not what
        // was left of a budget that started with the stream. The synthetic status
        // part does not restart it.
        assertEquals(delays, [1_000, 1_000, 100]);
        fireDeadline!();
        const error = await assertRejects(() => processing) as Error;
        assertEquals(error.name, "RuntimeProviderStreamFailure");
        assertEquals(state.finishReason, null);
      } finally {
        pending.resolve({ done: false, value: { type: "finish", finishReason: "stop" } });
        await processing.catch(() => {});
      }
    });

    it("fails a wrapped required-finish source that goes silent during tool input", async () => {
      // Production sources are wrapped by the tool-input status timer, which emits
      // a status part every 5 s while the provider sends nothing. Those parts must
      // not keep the call open past the budget.
      const time = new FakeTime(0);
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const silent = Promise.withResolvers<IteratorResult<unknown>>();
      let reads = 0;
      let settled = false;
      try {
        const source = createRuntimeStreamSource(() => ({
          fullStream: {
            [Symbol.asyncIterator]() {
              return {
                next: () => {
                  reads++;
                  if (reads === 1) {
                    return Promise.resolve({
                      done: false,
                      value: { type: "tool-input-start", id: "tc-1", toolName: "list_files" },
                    });
                  }
                  if (reads === 2) return silent.promise;
                  return Promise.resolve({ done: true, value: undefined });
                },
                return: () => {
                  silent.resolve({ done: true, value: undefined });
                  return Promise.resolve({ done: true, value: undefined });
                },
              };
            },
          },
          textStream: emptyAsyncIterable(),
        }), ["veryfront__list_files"]);
        const processing = processStream(source, state, controller, encoder, "t", {
          availableToolNames: ["veryfront__list_files"],
          streamRequiresFinish: true,
          streamLifecyclePolicy: {
            attemptTimeoutMs: 14_000,
            clock: {
              nowMs: () => Date.now(),
              waitUntil: () => new Promise<"deadline">(() => {}),
            },
          },
        });
        processing.then(() => settled = true, () => settled = true);
        for (let elapsed = 0; elapsed < 20_000 && !settled; elapsed += 1_000) {
          await time.tickAsync(1_000);
        }
        assert(settled, "the stalled call must end within its budget");
        const error = await assertRejects(() => processing) as Error;
        assertEquals(error.name, "RuntimeProviderStreamFailure");
        assertEquals(summarizeErrorCausesForLog(error), [
          { name: "Error", message: "Provider stream exceeded required finish deadline" },
        ]);
      } finally {
        silent.resolve({ done: true, value: undefined });
        time.restore();
      }
    });

    it("accepts a required provider stream finish and preserves its usage", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      await processStream(
        createMockResult([
          { type: "text-delta", text: "Ready." },
          {
            type: "finish",
            finishReason: "stop",
            totalUsage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          },
        ]),
        state,
        controller,
        encoder,
        "t",
        { streamRequiresFinish: true },
      );
      assertEquals(state.finishReason, "stop");
      assertEquals(state.usage?.totalTokens, 5);
    });

    it("propagates required provider errors without reporting successful completion", async () => {
      for (const committedTool of [false, true]) {
        const { events, controller, encoder } = createSSECollector();
        const state = createStreamState();
        const providerError = new Error("Provider request failed with status 402");
        Object.defineProperty(providerError, "responseBody", {
          value: JSON.stringify({ slug: "insufficient-credits" }),
        });
        const error = await assertRejects(() =>
          processStream(
            createMockResult([
              ...(committedTool
                ? [{ type: "tool-call", toolCallId: "local-1", toolName: "test", input: {} }]
                : []),
              { type: "error", error: providerError },
            ]),
            state,
            controller,
            encoder,
            "t",
            { streamRequiresFinish: true, requireProviderFinish: true },
          )
        );
        const provenance = readRuntimeProviderStreamFailureCause(error);
        assertEquals(provenance.found, true);
        if (!provenance.found) throw new Error("Expected private provider cause");
        assertStrictEquals(provenance.cause, providerError);
        assertEquals(resolveRuntimeStreamErrorEvent(provenance.cause).code, "INSUFFICIENT_CREDITS");
        assertEquals(events.filter((event) => event.type === "error").length, 0);
        assertEquals(state.finishReason, null);
      }
    });

    it("does not synthesize success after an explicit provider error idles", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "error", error: new Error("Provider unavailable") };
            await new Promise(() => {});
          },
        },
        textStream: emptyAsyncIterable(),
      };
      const error = await assertRejects(() =>
        processStream(result, state, controller, encoder, "t", {
          streamRequiresFinish: true,
          streamIdleTimeoutMs: 10,
        })
      );
      assertEquals(readRuntimeProviderStreamFailureCause(error).found, true);
      assertEquals(events.length, 0);
      assertEquals(state.finishReason, null);
    });

    it("aborts a required finish wait even when the provider iterator ignores cancellation", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const abortController = new AbortController();
      const abortReason = new Error("Cancelled by caller");
      let markPending!: () => void;
      const pendingRead = new Promise<void>((resolve) => markPending = resolve);
      let release!: (part: IteratorResult<unknown>) => void;
      const pendingPart = new Promise<IteratorResult<unknown>>((resolve) => release = resolve);
      const processing = processStream(
        {
          fullStream: {
            [Symbol.asyncIterator]() {
              return {
                next() {
                  markPending();
                  return pendingPart;
                },
                return() {
                  return Promise.resolve({ done: true, value: undefined });
                },
              };
            },
          },
          textStream: emptyAsyncIterable(),
        },
        state,
        controller,
        encoder,
        "t",
        { streamRequiresFinish: true },
        abortController.signal,
      );
      await pendingRead;
      abortController.abort(abortReason);
      try {
        const result = await Promise.race([
          processing.then(() => undefined, (error) => error),
          new Promise((resolve) => setTimeout(() => resolve(undefined), 20)),
        ]);
        assertStrictEquals(result, abortReason);
      } finally {
        release({ done: true, value: undefined });
        await processing.catch(() => {});
      }
    });

    it("preserves abort precedence over a missing required stream finish", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const abortController = new AbortController();
      const abortReason = new Error("Cancelled by caller");
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "text-delta", text: "Ready." };
            abortController.abort(abortReason);
          },
        },
        textStream: emptyAsyncIterable(),
      };
      const error = await assertRejects(() =>
        processStream(
          result,
          state,
          controller,
          encoder,
          "t",
          { streamRequiresFinish: true },
          abortController.signal,
        )
      );
      assertStrictEquals(error, abortReason);
      assertEquals(state.finishReason, null);
    });

    for (const startAnotherInput of [false, true]) {
      it(`rejects a committed local tool at idle before required finish (second input: ${startAnotherInput})`, async () => {
        const { controller, encoder } = createSSECollector();
        const state = createStreamState();
        const parts = [
          { type: "tool-input-start", id: "local-1", toolName: "list_skills" },
          { type: "tool-input-delta", id: "local-1", delta: "{}" },
          { type: "tool-input-end", id: "local-1" },
          ...(startAnotherInput
            ? [{ type: "tool-input-start", id: "local-2", toolName: "lookup" }]
            : []),
        ];
        let nextPartIndex = 0;
        let markPendingReadStarted: () => void = () => {};
        const pendingReadStarted = new Promise<void>((resolve) => {
          markPendingReadStarted = resolve;
        });
        let releasePendingRead: () => void = () => {};
        const pendingRead = new Promise<IteratorResult<unknown>>((resolve) => {
          releasePendingRead = () => resolve({ done: true, value: undefined });
        });
        let nextTimerId = 0;
        const pendingTimers = new Map<number, { callback: () => void; timeoutMs: number }>();
        const result = {
          fullStream: {
            [Symbol.asyncIterator]() {
              return {
                next(): Promise<IteratorResult<unknown>> {
                  const part = parts[nextPartIndex++];
                  if (part !== undefined) {
                    return Promise.resolve({ done: false, value: part });
                  }
                  markPendingReadStarted();
                  return pendingRead;
                },
                return(): Promise<IteratorResult<unknown>> {
                  releasePendingRead();
                  return Promise.resolve({ done: true, value: undefined });
                },
              };
            },
          },
          textStream: emptyAsyncIterable(),
        };

        const processing = processStream(result, state, controller, encoder, "t", {
          requireProviderFinish: true,
          streamIdleTimeoutMs: 25,
          localToolInputIdleTimeoutMs: 25,
          streamLifecyclePolicy: { clock: new ManualMonotonicClock() },
          setTimeoutFn: ((callback: () => void, timeoutMs?: number) => {
            const id = nextTimerId++;
            pendingTimers.set(id, { callback, timeoutMs: timeoutMs ?? 0 });
            return id;
          }) as typeof setTimeout,
          clearTimeoutFn: ((id: number) => {
            pendingTimers.delete(id);
          }) as typeof clearTimeout,
        });

        await pendingReadStarted;
        const pendingDeadlines = [...pendingTimers.values()];
        assertEquals(pendingDeadlines.length, 1);
        assertEquals(pendingDeadlines[0]?.timeoutMs, 25);
        pendingDeadlines[0]?.callback();

        const error = await assertRejects(() => processing) as Error;
        assertEquals(error.name, "RuntimeProviderStreamFailure");
        assertEquals(state.finishReason, null);
      });

      it(`rejects EOF after a committed local tool before required finish (second input: ${startAnotherInput})`, async () => {
        const { controller, encoder } = createSSECollector();
        const state = createStreamState();

        const error = await assertRejects(() =>
          processStream(
            createMockResult([
              { type: "tool-input-start", id: "local-1", toolName: "list_skills" },
              { type: "tool-input-delta", id: "local-1", delta: "{}" },
              { type: "tool-input-end", id: "local-1" },
              ...(startAnotherInput
                ? [{ type: "tool-input-start", id: "local-2", toolName: "lookup" }]
                : []),
            ]),
            state,
            controller,
            encoder,
            "t",
            { requireProviderFinish: true },
          )
        ) as Error;

        assertEquals(error.name, "RuntimeProviderStreamFailure");
        assertEquals(state.finishReason, null);
      });
    }

    it("restores local tool commit grace after required provider finish on an open stream", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const providerMetadata = {
        google: { rawAssistantParts: [{ thoughtSignature: "test-signature" }] },
      };
      const deadlinesAfterFinish: number[] = [];
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "tool-input-start", id: "local-1", toolName: "lookup" };
            yield { type: "tool-input-delta", id: "local-1", delta: "{}" };
            yield { type: "tool-input-end", id: "local-1" };
            yield { type: "finish", finishReason: "tool-calls", providerMetadata };
            await new Promise(() => {});
          },
        },
        textStream: emptyAsyncIterable(),
      };
      await processStream(result, state, controller, encoder, "t", {
        requireProviderFinish: true,
        localToolCommitGraceMs: 7,
        streamIdleTimeoutMs: 25,
        streamLifecyclePolicy: { clock: new ManualMonotonicClock() },
        setTimeoutFn: ((callback: () => void, timeoutMs?: number) => {
          if (state.providerMetadata === providerMetadata) {
            deadlinesAfterFinish.push(timeoutMs ?? 0);
            queueMicrotask(callback);
          }
          return 0;
        }) as typeof setTimeout,
        clearTimeoutFn: () => {},
      });
      assertEquals(deadlinesAfterFinish, [7]);
      assertEquals(state.providerMetadata, providerMetadata);
      assertEquals(state.finishReason, "tool-calls");
    });

    it("preserves cancellation when a required-finish tool stream closes on abort", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const cancellation = new DOMException("Cancelled by caller", "AbortError");
      const abortController = new AbortController();
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "tool-input-start", id: "local-1", toolName: "lookup" };
            yield { type: "tool-input-delta", id: "local-1", delta: "{}" };
            yield { type: "tool-input-end", id: "local-1" };
            abortController.abort(cancellation);
          },
        },
        textStream: emptyAsyncIterable(),
      };
      const error = await assertRejects(() =>
        processStream(
          result,
          state,
          controller,
          encoder,
          "t",
          { requireProviderFinish: true },
          abortController.signal,
        )
      );
      assertEquals(error, cancellation);
      assertEquals(state.finishReason, null);
    });

    it("accepts required provider finish metadata with a null finish reason", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      const providerMetadata = {
        anthropic: { stopSequence: null, requestId: "req-1" },
      };

      await processStream(
        createMockResult([
          { type: "tool-input-start", id: "local-1", toolName: "list_skills" },
          { type: "tool-input-delta", id: "local-1", delta: "{}" },
          { type: "tool-input-end", id: "local-1" },
          {
            type: "finish",
            finishReason: null,
            totalUsage: null,
            providerMetadata,
          },
        ]),
        state,
        controller,
        encoder,
        "t",
        { requireProviderFinish: true },
      );

      assertEquals(state.finishReason, null);
      assertEquals(state.providerMetadata, providerMetadata);
      assertEquals(state.toolCalls.get("local-1")?.inputAvailable, true);
    });

    it("captures finish reason and usage", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();
      let reportedUsage: Record<string, unknown> | undefined;

      const result = createMockResult([
        { type: "text-delta", text: "hi" },
        {
          type: "finish",
          finishReason: "stop",
          totalUsage: { inputTokens: 10, outputTokens: 5 },
        },
      ]);

      await processStream(result, state, controller, encoder, "t", {
        onUsage: (u) => {
          reportedUsage = u;
        },
      });

      assertEquals(state.finishReason, "stop");
      assertEquals(state.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
      assertEquals(reportedUsage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    });

    for (const mode of ["legacy", "shadow", "active"] as const) {
      it(`forwards credits and provider costs without customer charge USD fields (${mode})`, async () => {
        const { controller, encoder } = createSSECollector();
        const state = createStreamState();
        let reportedUsage: Record<string, unknown> | undefined;
        const result = createMockResult([
          {
            type: "finish",
            finishReason: "stop",
            totalUsage: {
              inputTokens: 10,
              outputTokens: 5,
              costCredits: 0,
              costUsd: 0.03,
              providerInputCostUsd: 0.01,
              providerOutputCostUsd: 0.02,
              providerCostUsd: 0.03,
              veryfrontInputChargeUsd: 0.04,
              veryfrontOutputChargeUsd: 0.05,
              veryfrontChargeUsd: 0.09,
              veryfrontBilledUsd: 0.09,
            },
          },
        ]);

        await processStream(
          createRuntimeStreamSource(() => result),
          state,
          controller,
          encoder,
          "t",
          {
            streamLifecycleMode: mode,
            onUsage: (usage) => {
              reportedUsage = usage;
            },
          },
        );

        const expectedUsage = {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          costCredits: 0,
          costUsd: 0.03,
          providerInputCostUsd: 0.01,
          providerOutputCostUsd: 0.02,
          providerCostUsd: 0.03,
        };
        assertEquals(state.usage, expectedUsage);
        assertEquals(reportedUsage, expectedUsage);
      });
    }

    it("handles finish with null usage", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "finish", finishReason: "length", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.finishReason, "length");
      assertEquals(state.usage, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    });

    it("ignores a late provider body read error after a completed tool-call step", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      const result = {
        fullStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "tool-input-start", id: "tc-1", toolName: "gmail__get_email" };
            yield { type: "tool-input-delta", id: "tc-1", delta: '{"id":"msg-1"}' };
            yield { type: "finish", finishReason: "tool-calls", totalUsage: null };
            throw new Error("error reading a body from connection");
          },
        },
        textStream: emptyAsyncIterable(),
      };

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.finishReason, "tool-calls");
      assertEquals(state.toolCalls.size, 1);
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-1", toolName: "gmail__get_email" },
        {
          type: "tool-input-delta",
          toolCallId: "tc-1",
          inputTextDelta: '{"id":"msg-1"}',
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-1",
          toolName: "gmail__get_email",
          input: { id: "msg-1" },
        },
      ]);
    });

    it("commits buffered tool-input-start and tool-input-delta when the tool call finishes", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-1", toolName: "search" },
        { type: "tool-input-delta", id: "tc-1", delta: '{"query":' },
        { type: "tool-input-delta", id: "tc-1", delta: '"test"}' },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolCalls.size, 1);
      const tc = state.toolCalls.get("tc-1")!;
      assertEquals(tc.name, "search");
      assertEquals(tc.arguments, '{"query":"test"}');
      assertEquals(tc.inputAvailable, true);
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-1", toolName: "search" },
        { type: "tool-input-delta", toolCallId: "tc-1", inputTextDelta: '{"query":' },
        { type: "tool-input-delta", toolCallId: "tc-1", inputTextDelta: '"test"}' },
        {
          type: "tool-input-available",
          toolCallId: "tc-1",
          toolName: "search",
          input: { query: "test" },
        },
      ]);
    });

    it("replays a held tool call status after the buffered start is announced", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      // `withToolInputStatusTransitions` injects the status part between the
      // start and the first delta, while the start is still buffered.
      const result = createMockResult([
        { type: "tool-input-start", id: "tc-status", toolName: "search" },
        {
          type: "data-tool-call-status",
          data: { toolCallId: "tc-status", toolCallName: "search", status: "streaming_input" },
        },
        { type: "tool-input-delta", id: "tc-status", delta: '{"query":"test"}' },
        { type: "tool-input-end", id: "tc-status" },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t");

      assertEquals(state.toolCalls.get("tc-status")?.pendingInputStatus, undefined);
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-status", toolName: "search" },
        { type: "tool-input-delta", toolCallId: "tc-status", inputTextDelta: '{"query":"test"}' },
        {
          type: "data-tool-call-status",
          data: { toolCallId: "tc-status", toolCallName: "search", status: "streaming_input" },
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-status",
          toolName: "search",
          input: { query: "test" },
        },
      ]);
    });

    for (const commitType of ["tool-call", "tool-input-available"] as const) {
      it(`preserves held status and final name on ${commitType}`, async () => {
        await runWithToolCallOccurrences(async () => {
          const { events, controller, encoder } = createSSECollector();
          const state = createStreamState();
          const result = createMockResult([
            { type: "tool-input-start", id: "tc-status", toolName: "provisional" },
            {
              type: "data-tool-call-status",
              data: {
                toolCallId: "tc-status",
                toolCallName: "provisional",
                status: "streaming_input",
              },
            },
            { type: "tool-input-delta", id: "tc-status", delta: '{"query":"test"}' },
            {
              type: commitType,
              toolCallId: "tc-status",
              toolName: "search",
              input: { query: "test" },
            },
            { type: "finish", finishReason: "tool-calls", totalUsage: null },
          ]);

          await processStream(result, state, controller, encoder, "t");

          assertEquals(events.map((event) => event.type), [
            "tool-input-start",
            "tool-input-delta",
            "data-tool-call-status",
            "tool-input-available",
          ]);
          assertEquals(events[0]!.toolName, "search");
          assertEquals(events[2]!.data, {
            toolCallId: "tc-status",
            toolCallName: "search",
            status: "streaming_input",
          });
          assertEquals(state.toolCalls.get("tc-status")?.pendingInputStatus, undefined);
        });
      });
    }

    it("reports no tool call status for a call abandoned before any commit event", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      // Staging run d211c26d-7948-481a-9741-c01d3736450b (Gemini 2.5 Pro,
      // veryfront-issue-inbox#5954): reasoning, then a tool call whose input
      // streamed and never committed. The status part was forwarded while the
      // start stayed buffered, so the durable history recorded
      // TOOL_CALL_STATUS_CHANGED as the only trace of the call -- no
      // TOOL_CALL_START, TOOL_CALL_ARGS, TOOL_CALL_END or TOOL_CALL_RESULT.
      const result = createMockResult([
        { type: "reasoning-start", id: "thinking-0" },
        { type: "reasoning-delta", id: "thinking-0", delta: "Pick the tool." },
        { type: "reasoning-end", id: "thinking-0" },
        { type: "tool-input-start", id: "tool-abandoned-2", toolName: "veryfront__tool_search" },
        {
          type: "data-tool-call-status",
          data: {
            toolCallId: "tool-abandoned-2",
            toolCallName: "veryfront__tool_search",
            status: "streaming_input",
          },
        },
        { type: "tool-input-delta", id: "tool-abandoned-2", delta: '{"query":"list_fil' },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t");

      // The call stays unannounced and incomplete, which is what the runtime's
      // own terminal path reads; nothing about it reaches the wire here.
      assertEquals(state.toolCalls.get("tool-abandoned-2")?.inputAnnounced, false);
      assertEquals(state.toolCalls.get("tool-abandoned-2")?.inputAvailable, false);
      assertEquals(events, [
        { type: "reasoning-start", id: "thinking-0" },
        { type: "reasoning-delta", id: "thinking-0", delta: "Pick the tool." },
        { type: "reasoning-end", id: "thinking-0" },
      ]);
    });

    it("reports no tool call status for a call suppressed as unavailable", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-stale-status", toolName: "load_skill" },
        {
          type: "data-tool-call-status",
          data: {
            toolCallId: "tc-stale-status",
            toolCallName: "load_skill",
            status: "streaming_input",
          },
        },
        { type: "tool-input-delta", id: "tc-stale-status", delta: '{"id":"create-agent"}' },
        { type: "tool-input-end", id: "tc-stale-status" },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", {
        availableToolNames: ["create_agent"],
      });

      assertEquals(state.suppressedToolCalls, [{ id: "tc-stale-status", name: "load_skill" }]);
      assertEquals(events, []);
    });

    it("replaces a transient empty-object placeholder when real streamed tool JSON begins", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-placeholder", toolName: "load_skill" },
        { type: "tool-input-delta", id: "tc-placeholder", delta: "{}" },
        { type: "tool-input-delta", id: "tc-placeholder", delta: '{"skillId":"' },
        { type: "tool-input-delta", id: "tc-placeholder", delta: 'plan"}' },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const tc = state.toolCalls.get("tc-placeholder")!;
      assertEquals(tc.arguments, '{"skillId":"plan"}');
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-placeholder", toolName: "load_skill" },
        { type: "tool-input-delta", toolCallId: "tc-placeholder", inputTextDelta: "{}" },
        { type: "tool-input-delta", toolCallId: "tc-placeholder", inputTextDelta: '{"skillId":"' },
        { type: "tool-input-delta", toolCallId: "tc-placeholder", inputTextDelta: 'plan"}' },
        {
          type: "tool-input-available",
          toolCallId: "tc-placeholder",
          toolName: "load_skill",
          input: { skillId: "plan" },
        },
      ]);
    });

    it("dedupes cumulative streamed tool argument buffers instead of corrupting the JSON payload", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-cumulative", toolName: "create_file" },
        {
          type: "tool-input-delta",
          id: "tc-cumulative",
          delta: '{"path":"plans/report.md","content":"# Report',
        },
        {
          type: "tool-input-delta",
          id: "tc-cumulative",
          delta: '{"path":"plans/report.md","content":"# Report\\n\\nExecutive summary"}',
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const tc = state.toolCalls.get("tc-cumulative")!;
      assertEquals(
        tc.arguments,
        '{"path":"plans/report.md","content":"# Report\\n\\nExecutive summary"}',
      );
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-cumulative", toolName: "create_file" },
        {
          type: "tool-input-delta",
          toolCallId: "tc-cumulative",
          inputTextDelta: '{"path":"plans/report.md","content":"# Report',
        },
        {
          type: "tool-input-delta",
          toolCallId: "tc-cumulative",
          inputTextDelta: '{"path":"plans/report.md","content":"# Report\\n\\nExecutive summary"}',
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-cumulative",
          toolName: "create_file",
          input: {
            path: "plans/report.md",
            content: "# Report\n\nExecutive summary",
          },
        },
      ]);
    });

    it("dedupes repeated placeholder-style cumulative tool deltas without swallowing parse errors", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-repeat-placeholder", toolName: "create_file" },
        {
          type: "tool-input-delta",
          id: "tc-repeat-placeholder",
          delta: "{}",
        },
        {
          type: "tool-input-delta",
          id: "tc-repeat-placeholder",
          delta: '"path":"plans/report.md","content":"# Report',
        },
        {
          type: "tool-input-delta",
          id: "tc-repeat-placeholder",
          delta: '"path":"plans/report.md","content":"# Report\\n\\nExecutive summary"}',
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const tc = state.toolCalls.get("tc-repeat-placeholder")!;
      assertEquals(
        tc.arguments,
        '{"path":"plans/report.md","content":"# Report\\n\\nExecutive summary"}',
      );
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-repeat-placeholder", toolName: "create_file" },
        { type: "tool-input-delta", toolCallId: "tc-repeat-placeholder", inputTextDelta: "{}" },
        {
          type: "tool-input-delta",
          toolCallId: "tc-repeat-placeholder",
          inputTextDelta: '"path":"plans/report.md","content":"# Report',
        },
        {
          type: "tool-input-delta",
          toolCallId: "tc-repeat-placeholder",
          inputTextDelta: '"path":"plans/report.md","content":"# Report\\n\\nExecutive summary"}',
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-repeat-placeholder",
          toolName: "create_file",
          input: {
            path: "plans/report.md",
            content: "# Report\n\nExecutive summary",
          },
        },
      ]);
    });

    it("handles tool-call with full input object", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-call",
          toolCallId: "tc-2",
          toolName: "weather",
          input: { city: "Tokyo" },
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolCalls.size, 1);
      const tc = state.toolCalls.get("tc-2")!;
      assertEquals(tc.name, "weather");
      assertEquals(tc.arguments, '{"city":"Tokyo"}');

      assertEquals(events, [{
        type: "tool-input-start",
        toolCallId: "tc-2",
        toolName: "weather",
      }, {
        type: "tool-input-available",
        toolCallId: "tc-2",
        toolName: "weather",
        input: { city: "Tokyo" },
      }]);
    });

    it("normalizes quote-prefixed first tool-input deltas before a fallback empty tool-call payload arrives", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-leading-quote", toolName: "create_file" },
        {
          type: "tool-input-delta",
          id: "tc-leading-quote",
          delta: '"path":"plans/report.md","content":"# Report',
        },
        {
          type: "tool-call",
          toolCallId: "tc-leading-quote",
          toolName: "create_file",
          input: {},
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const tc = state.toolCalls.get("tc-leading-quote")!;
      assertEquals(
        tc.arguments,
        '{"path":"plans/report.md","content":"# Report',
      );

      assertEquals(events[1], {
        type: "tool-input-delta",
        toolCallId: "tc-leading-quote",
        inputTextDelta: '"path":"plans/report.md","content":"# Report',
      });
      assertEquals(events[2], {
        type: "tool-input-available",
        toolCallId: "tc-leading-quote",
        toolName: "create_file",
        input: {},
      });
    });

    it("preserves tool-call input when the provider already emits a JSON string", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-call",
          toolCallId: "tc-quoted",
          toolName: "web_search",
          input: '{"query":"Veryfront","maxUses":1}',
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolCalls.size, 1);
      const tc = state.toolCalls.get("tc-quoted")!;
      assertEquals(tc.arguments, '{"query":"Veryfront","maxUses":1}');

      assertEquals(events, [{
        type: "tool-input-start",
        toolCallId: "tc-quoted",
        toolName: "web_search",
      }, {
        type: "tool-input-available",
        toolCallId: "tc-quoted",
        toolName: "web_search",
        input: { query: "Veryfront", maxUses: 1 },
      }]);
    });

    it("keeps streamed tool JSON when the later tool-call payload is only an empty-object placeholder", async () => {
      const { controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-start", id: "tc-tool-call-placeholder", toolName: "load_skill" },
        { type: "tool-input-delta", id: "tc-tool-call-placeholder", delta: '{"skillId":"plan"}' },
        {
          type: "tool-call",
          toolCallId: "tc-tool-call-placeholder",
          toolName: "load_skill",
          input: {},
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const tc = state.toolCalls.get("tc-tool-call-placeholder")!;
      assertEquals(tc.arguments, '{"skillId":"plan"}');
    });
    it("preserves provider-executed tool calls in stream state and SSE output", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-call",
          toolCallId: "tc-provider",
          toolName: "web_search",
          input: { query: "Veryfront" },
          providerExecuted: true,
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const tc = state.toolCalls.get("tc-provider")!;
      assertEquals(tc.providerExecuted, true);
      assertEquals(events, [{
        type: "tool-input-start",
        toolCallId: "tc-provider",
        toolName: "web_search",
      }, {
        type: "tool-input-available",
        toolCallId: "tc-provider",
        toolName: "web_search",
        input: { query: "Veryfront" },
        providerExecuted: true,
      }, {
        type: "tool-output-error",
        toolCallId: "tc-provider",
        errorText:
          'Provider-executed tool "web_search" returned no result before the model turn ended.',
        providerExecuted: true,
      }]);
    });

    it("marks configured provider-native tool calls as provider-executed when the provider omits the flag", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-call",
          toolCallId: "tc-provider-inferred",
          toolName: "web_search",
          input: { query: "Veryfront" },
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", {
        providerExecutedToolNames: ["web_search"],
      });

      const tc = state.toolCalls.get("tc-provider-inferred")!;
      assertEquals(tc.providerExecuted, true);
      assertEquals(events, [{
        type: "tool-input-start",
        toolCallId: "tc-provider-inferred",
        toolName: "web_search",
      }, {
        type: "tool-input-available",
        toolCallId: "tc-provider-inferred",
        toolName: "web_search",
        input: { query: "Veryfront" },
        providerExecuted: true,
      }, {
        type: "tool-output-error",
        toolCallId: "tc-provider-inferred",
        errorText:
          'Provider-executed tool "web_search" returned no result before the model turn ended.',
        providerExecuted: true,
      }]);
    });

    it("does not infer provider execution for same-name local tools without provider metadata", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-call",
          toolCallId: "tc-local-web-search",
          toolName: "web_search",
          input: { query: "Veryfront" },
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      const tc = state.toolCalls.get("tc-local-web-search")!;
      assertEquals(tc.providerExecuted, undefined);
      assertEquals(events, [{
        type: "tool-input-start",
        toolCallId: "tc-local-web-search",
        toolName: "web_search",
      }, {
        type: "tool-input-available",
        toolCallId: "tc-local-web-search",
        toolName: "web_search",
        input: { query: "Veryfront" },
      }]);
    });

    it("marks configured provider-native tool results as provider-executed when the provider omits the flag", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-result",
          toolCallId: "tc-provider-result-inferred",
          toolName: "web_search",
          input: { query: "Veryfront" },
          output: { results: [{ title: "Veryfront" }] },
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", {
        providerExecutedToolNames: ["web_search"],
      });

      assertEquals(state.toolResults, [{
        toolCallId: "tc-provider-result-inferred",
        toolName: "web_search",
        output: { results: [{ title: "Veryfront" }] },
        providerExecuted: true,
      }]);
      assertEquals(events, [
        {
          type: "tool-input-start",
          toolCallId: "tc-provider-result-inferred",
          toolName: "web_search",
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-provider-result-inferred",
          toolName: "web_search",
          input: { query: "Veryfront" },
          providerExecuted: true,
        },
        {
          type: "tool-output-available",
          toolCallId: "tc-provider-result-inferred",
          output: { results: [{ title: "Veryfront" }] },
          providerExecuted: true,
        },
      ]);
    });

    it("handles multiple tool calls in a single stream", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-call", toolCallId: "tc-a", toolName: "search", input: { q: "a" } },
        { type: "tool-call", toolCallId: "tc-b", toolName: "fetch", input: { url: "b" } },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolCalls.size, 2);
      assertEquals(state.toolCalls.get("tc-a")!.name, "search");
      assertEquals(state.toolCalls.get("tc-b")!.name, "fetch");
      assertEquals(state.finishReason, "tool-calls");
      assertEquals(events.length, 4);
    });

    it("forwards tool results as tool-output-available SSE events", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-result",
          toolCallId: "tc-web",
          toolName: "web_search",
          input: { query: "latest ai news" },
          output: { results: [{ title: "AI" }] },
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolResults, [{
        toolCallId: "tc-web",
        toolName: "web_search",
        output: { results: [{ title: "AI" }] },
      }]);
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-web", toolName: "web_search" },
        {
          type: "tool-input-available",
          toolCallId: "tc-web",
          toolName: "web_search",
          input: { query: "latest ai news" },
        },
        {
          type: "tool-output-available",
          toolCallId: "tc-web",
          output: { results: [{ title: "AI" }] },
        },
      ]);
    });

    it("accepts provider-native tool-result.result payloads as tool output", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const providerResult = {
        type: "web_search_result",
        results: [{ title: "Pasta", url: "https://example.test/pasta" }],
      };
      const result = createMockResult([
        {
          type: "tool-result",
          toolCallId: "tc-provider-search",
          toolName: "web_search",
          input: { query: "pasta" },
          result: providerResult,
          providerExecuted: true,
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolResults, [{
        toolCallId: "tc-provider-search",
        toolName: "web_search",
        output: providerResult,
        providerExecuted: true,
      }]);
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-provider-search", toolName: "web_search" },
        {
          type: "tool-input-available",
          toolCallId: "tc-provider-search",
          toolName: "web_search",
          input: { query: "pasta" },
          providerExecuted: true,
        },
        {
          type: "tool-output-available",
          toolCallId: "tc-provider-search",
          output: providerResult,
          providerExecuted: true,
        },
      ]);
    });

    it("forwards errored tool results as tool-output-error SSE events", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-result",
          toolCallId: "tc-web",
          toolName: "web_search",
          input: { query: "latest ai news" },
          output: { error: "Search failed" },
          isError: true,
        },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolResults, [{
        toolCallId: "tc-web",
        toolName: "web_search",
        error: { error: "Search failed" },
      }]);
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-web", toolName: "web_search" },
        {
          type: "tool-input-available",
          toolCallId: "tc-web",
          toolName: "web_search",
          input: { query: "latest ai news" },
        },
        {
          type: "tool-output-error",
          toolCallId: "tc-web",
          errorText: '{"error":"Search failed"}',
        },
      ]);
    });

    it("forwards tool-error parts as tool-output-error SSE events", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-error",
          toolCallId: "tc-provider-error",
          toolName: "web_search",
          input: { query: "Veryfront" },
          error: "Expected object, received string",
          providerExecuted: true,
        },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolResults, [{
        toolCallId: "tc-provider-error",
        toolName: "web_search",
        error: "Expected object, received string",
        providerExecuted: true,
      }]);
      assertEquals(events, [
        { type: "tool-input-start", toolCallId: "tc-provider-error", toolName: "web_search" },
        {
          type: "tool-input-available",
          toolCallId: "tc-provider-error",
          toolName: "web_search",
          input: { query: "Veryfront" },
          providerExecuted: true,
        },
        {
          type: "tool-output-error",
          toolCallId: "tc-provider-error",
          errorText: "Expected object, received string",
          providerExecuted: true,
        },
      ]);
    });

    it("uses Error.message for streamed tool-error SSE events", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        {
          type: "tool-error",
          toolCallId: "tc-provider-error-object",
          toolName: "web_search",
          input: { query: "Veryfront" },
          error: new Error("Provider timeout"),
          providerExecuted: true,
        },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events, [
        {
          type: "tool-input-start",
          toolCallId: "tc-provider-error-object",
          toolName: "web_search",
        },
        {
          type: "tool-input-available",
          toolCallId: "tc-provider-error-object",
          toolName: "web_search",
          input: { query: "Veryfront" },
          providerExecuted: true,
        },
        {
          type: "tool-output-error",
          toolCallId: "tc-provider-error-object",
          errorText: "Provider timeout",
          providerExecuted: true,
        },
      ]);
    });
    it("ignores tool-input-delta for unknown tool call IDs", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "tool-input-delta", id: "unknown-id", delta: "data" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(state.toolCalls.size, 0);
      assertEquals(events.length, 0);
    });

    it("forwards stream errors as SSE error events", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "error", error: new Error("Provider timeout") },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events.length, 1);
      assertEquals(events[0], { type: "error", error: "Provider timeout" });
    });

    it("contains hostile Proxy errors as one in-band fallback event", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      const hostileError = new Proxy(new Error("original fallback"), {
        getPrototypeOf() {
          throw new Error("hostile getPrototypeOf");
        },
      });
      const result = createMockResult([
        { type: "error", error: hostileError },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events, [{ type: "error", error: "Unknown error" }]);
    });

    it("preserves curated terminal details from structured stream error parts", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();
      const providerError = new Error("Provider request failed with status 402");
      Object.defineProperty(providerError, "responseBody", {
        value: JSON.stringify({
          slug: "insufficient-credits",
          suggestion: "Purchase additional credits or select a lower-cost model.",
          privateDetail: "provider-private-diagnostic",
        }),
      });

      const result = createMockResult([
        { type: "error", error: providerError },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events, [{
        type: "error",
        error:
          "Insufficient AI credits. Purchase additional credits or upgrade your subscription plan.",
        code: "INSUFFICIENT_CREDITS",
      }]);
      assertEquals(JSON.stringify(events).includes("provider-private-diagnostic"), false);
    });

    it("sends the provider spend kind alongside the curated spend-limit SSE error", async () => {
      const { events, controller, encoder } = createSSECollector();
      const error = await buildProviderError(
        "openai",
        new Response(
          JSON.stringify({
            slug: "insufficient-credits",
            error: "AI provider spend limit exceeded for the monthly window.",
            limit: { kind: "provider_spend" },
          }),
          { status: 402, headers: { "content-type": "application/json" } },
        ),
      );
      const result = createMockResult([
        { type: "error", error },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, createStreamState(), controller, encoder, "t");

      assertEquals(events, [{
        type: "error",
        code: "AI_PROVIDER_SPEND_LIMIT_EXCEEDED",
        error:
          "The AI provider spend limit has been reached. Try again later or ask an administrator to raise the AI provider spend limit.",
        limit: { kind: "provider_spend" },
      }]);
    });

    it("preserves provider account and spend-limit classifications at the runtime boundary", () => {
      const cases = [
        {
          body: {
            slug: "insufficient-credits",
            error: "AI provider spend limit exceeded for the daily window.",
            suggestion: "provider-private-suggestion",
          },
          expected: {
            type: "error",
            code: "AI_PROVIDER_SPEND_LIMIT_EXCEEDED",
            error:
              "The AI provider spend limit has been reached. Try again later or ask an administrator to raise the AI provider spend limit.",
          },
        },
        {
          body: {
            type: "error",
            error: {
              type: "invalid_request_error",
              message:
                "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
            },
            privateDetail: "provider-private-diagnostic",
          },
          expected: {
            type: "error",
            code: "AI_PROVIDER_BILLING_ERROR",
            error:
              "The configured AI provider account cannot process this request. Try a different model, or ask an administrator to check provider billing.",
          },
        },
      ] as const;

      for (const testCase of cases) {
        const providerError = new Error("Provider request failed");
        Object.defineProperty(providerError, "responseBody", {
          value: JSON.stringify(testCase.body),
        });

        const event = resolveRuntimeStreamErrorEvent(providerError);

        assertEquals(event, testCase.expected);
        assertEquals(JSON.stringify(event).includes("provider-private"), false);
      }
    });

    it("surfaces workspace usage limits from the provider HTTP stream in terminal events", async () => {
      let attempts = 0;
      const providerError = await assertRejects(
        () =>
          requestStream({
            url: "https://provider.test/messages",
            providerKind: "anthropic",
            providerLabel: "veryfront-cloud",
            init: { method: "POST" },
            fetchImpl: () => {
              attempts++;
              return Promise.resolve(
                new Response(
                  JSON.stringify({
                    type: "error",
                    error: {
                      type: "invalid_request_error",
                      message:
                        "You have reached your specified workspace API usage limits. You will regain access on 2026-08-01 at 00:00 UTC. <TOKEN> <PROMPT>",
                    },
                  }),
                  { status: 400 },
                ),
              );
            },
          }),
        ProviderRequestError,
      );

      assertEquals(attempts, 1);
      assertEquals(resolveRuntimeStreamErrorEvent(providerError), {
        type: "error",
        code: "AI_PROVIDER_WORKSPACE_LIMIT_EXCEEDED",
        error:
          "The AI provider workspace API usage limit has been reached. Wait for the limit to reset, or ask an administrator to raise the workspace limit.",
      });
    });

    it("preserves typed provider quota failures before applying 429 heuristics", () => {
      const event = resolveRuntimeStreamErrorEvent(
        new ProviderQuotaError({
          provider: "openai",
          status: 429,
          message: "Provider request failed with status 429",
          retryable: false,
        }),
      );

      assertEquals(event, {
        type: "error",
        code: "AI_PROVIDER_BILLING_ERROR",
        error:
          "The configured AI provider account cannot process this request. Try a different model, or ask an administrator to check provider billing.",
      });
    });

    it("preserves typed provider overload failures before applying message heuristics", () => {
      const event = resolveRuntimeStreamErrorEvent(
        new ProviderOverloadedError({
          provider: "anthropic",
          status: 529,
          message: "Provider request failed with status 529",
          retryable: true,
        }),
      );

      assertEquals(event, {
        type: "error",
        code: "OVERLOADED_ERROR",
        error: "The LLM provider is currently overloaded",
      });
    });

    it("falls back to the original stream error when provider inspection throws", () => {
      const providerError = new Error("Provider stream failed");
      Object.defineProperty(providerError, "responseBody", {
        get() {
          throw new Error("hostile provider accessor");
        },
      });

      assertEquals(resolveRuntimeStreamErrorEvent(providerError), {
        type: "error",
        error: "Provider stream failed",
      });
    });

    it("does not invoke hostile lastError accessors while checking provider evidence", () => {
      const providerError = new Error("safe fallback");
      Object.defineProperty(providerError, "lastError", {
        get() {
          throw new Error("hostile lastError accessor");
        },
      });

      assertEquals(resolveRuntimeStreamErrorEvent(providerError), {
        type: "error",
        error: "safe fallback",
      });
    });

    it("keeps structured provider diagnostics out of public runtime errors", () => {
      const cases = [
        {
          type: "overloaded_error",
          expected: {
            type: "error",
            code: "OVERLOADED_ERROR",
            error: "The LLM provider is currently overloaded",
          },
        },
        {
          type: "rate_limit_error",
          expected: {
            type: "error",
            code: "RATE_LIMITED",
            error: "Too many requests. Please wait a moment and try again.",
          },
        },
        {
          type: "api_error",
          expected: {
            type: "error",
            error: "Provider request failed",
          },
        },
      ] as const;

      for (const testCase of cases) {
        const providerError = new Error("Provider request failed");
        Object.defineProperty(providerError, "responseBody", {
          value: JSON.stringify({
            type: testCase.type,
            message: `private ${testCase.type} diagnostic`,
          }),
        });

        const event = resolveRuntimeStreamErrorEvent(providerError);
        assertEquals(event, testCase.expected);
        assertEquals(JSON.stringify(event).includes("private"), false);
      }
    });

    it("keeps problem-body diagnostics out of public runtime errors", () => {
      const cases = [
        {
          body: {
            slug: "insufficient-credits",
            error: "private credit diagnostic",
            suggestion: "private credit suggestion",
          },
          expected: {
            type: "error",
            code: "INSUFFICIENT_CREDITS",
            error:
              "Insufficient AI credits. Purchase additional credits or upgrade your subscription plan.",
          },
        },
        {
          body: {
            slug: "resource-limit-exceeded",
            error: "private resource diagnostic",
            suggestion: "private resource suggestion",
          },
          expected: {
            type: "error",
            code: "RESOURCE_LIMIT_EXCEEDED",
            error: "Resource limit exceeded",
          },
        },
      ] as const;

      for (const testCase of cases) {
        const providerError = new Error("Provider request failed with status 402");
        Object.defineProperty(providerError, "responseBody", {
          value: JSON.stringify(testCase.body),
        });

        const event = resolveRuntimeStreamErrorEvent(providerError);
        assertEquals(event, testCase.expected);
        assertEquals(JSON.stringify(event).includes("private"), false);
      }
    });

    it("keeps fixed codes for active lifecycle progress deadlines", () => {
      for (
        const [code, publicMessage] of [
          ["FIRST_PROGRESS_TIMEOUT", "Provider did not produce semantic progress"],
          ["SEMANTIC_IDLE_TIMEOUT", "Provider stopped producing semantic progress"],
        ] as const
      ) {
        const event = resolveRuntimeStreamErrorEvent(
          new StreamLifecycleFailure({
            code,
            phase: "streaming",
            source: "provider",
            retryable: true,
            publicMessage,
          }),
        );
        assertEquals(event, { type: "error", error: publicMessage, code });
      }
    });

    it("sends the gateway credit limit kind with the curated credit error", async () => {
      for (const kind of ["account_balance", "agent_run", "provider_spend"] as const) {
        const providerError = await buildProviderError(
          "openai",
          new Response(JSON.stringify({ slug: "insufficient-credits", limit: { kind } }), {
            status: 402,
            headers: { "content-type": "application/json" },
          }),
        );
        const expected = {
          type: "error",
          error: "Insufficient AI credits",
          code: "INSUFFICIENT_CREDITS",
          limit: { kind },
        } as const;

        assertEquals(resolveRuntimeStreamErrorEvent(providerError), expected);
        assertEquals(
          resolveRuntimeExecutionErrorEvent(createRuntimeProviderStreamFailure(providerError)),
          expected,
        );
        assertEquals(
          resolveRuntimeStreamErrorEvent(
            new StreamLifecycleFailure({
              code: "PROVIDER_TERMINAL_ERROR",
              providerCode: "INSUFFICIENT_CREDITS",
              providerLimit: { kind },
              phase: "streaming",
              source: "provider",
              retryable: false,
              publicMessage: "Insufficient AI credits",
            }),
          ),
          expected,
        );
      }
    });

    it("sends no limit field when the credit error names no limit", async () => {
      const providerError = await buildProviderError(
        "openai",
        new Response(JSON.stringify({ slug: "insufficient-credits" }), {
          status: 402,
          headers: { "content-type": "application/json" },
        }),
      );
      const expected = {
        type: "error",
        error: "Insufficient AI credits",
        code: "INSUFFICIENT_CREDITS",
      } as const;

      assertEquals(resolveRuntimeStreamErrorEvent(providerError), expected);
      assertEquals(
        resolveRuntimeExecutionErrorEvent(createRuntimeProviderStreamFailure(providerError)),
        expected,
      );
      assertEquals(
        resolveRuntimeStreamErrorEvent(
          new StreamLifecycleFailure({
            code: "PROVIDER_TERMINAL_ERROR",
            providerCode: "INSUFFICIENT_CREDITS",
            phase: "streaming",
            source: "provider",
            retryable: false,
            publicMessage: "Insufficient AI credits",
          }),
        ),
        expected,
      );
    });

    it("keeps the unknown active lifecycle fallback code-free", () => {
      const event = resolveRuntimeStreamErrorEvent(
        new StreamLifecycleFailure({
          code: "PROVIDER_STREAM_ERROR",
          providerCode: "PROVIDER_STREAM_ERROR",
          phase: "streaming",
          source: "provider",
          retryable: true,
          publicMessage: "Provider stream failed",
        }),
      );

      assertEquals(event, {
        type: "error",
        error: "Provider stream failed",
      });
    });

    it("forwards non-Error stream errors as string", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "error", error: "raw string error" },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events[0], { type: "error", error: "raw string error" });
    });

    it("preserves the existing string fallback for unknown object errors", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "error", error: { message: "object error" } },
        { type: "finish", finishReason: "error", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events[0], { type: "error", error: "[object Object]" });
    });

    it("forwards reasoning stream parts", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "reasoning-start", id: "reasoning-1" },
        { type: "reasoning-delta", id: "reasoning-1", delta: "thinking..." },
        { type: "reasoning-end", id: "reasoning-1" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events, [
        { type: "reasoning-start", id: "reasoning-1" },
        { type: "reasoning-delta", id: "reasoning-1", delta: "thinking..." },
        { type: "reasoning-end", id: "reasoning-1" },
      ]);
    });

    it("closes reasoning when tool activity interrupts it and synthesizes missing tool lifecycle before raw tool results", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "reasoning-start", id: "reasoning-1" },
        { type: "reasoning-delta", id: "reasoning-1", delta: "thinking..." },
        {
          type: "tool-result",
          toolCallId: "tc-standalone",
          toolName: "web_search",
          input: { query: "Veryfront" },
          output: { ok: true },
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events, [
        { type: "reasoning-start", id: "reasoning-1" },
        { type: "reasoning-delta", id: "reasoning-1", delta: "thinking..." },
        { type: "reasoning-end", id: "reasoning-1" },
        { type: "tool-input-start", toolCallId: "tc-standalone", toolName: "web_search" },
        {
          type: "tool-input-available",
          toolCallId: "tc-standalone",
          toolName: "web_search",
          input: { query: "Veryfront" },
        },
        {
          type: "tool-output-available",
          toolCallId: "tc-standalone",
          output: { ok: true },
        },
      ]);
    });

    it("closes reasoning when the run finishes without an explicit reasoning-end", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "reasoning-start", id: "reasoning-1" },
        { type: "reasoning-delta", id: "reasoning-1", delta: "thinking..." },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events, [
        { type: "reasoning-start", id: "reasoning-1" },
        { type: "reasoning-delta", id: "reasoning-1", delta: "thinking..." },
        { type: "reasoning-end", id: "reasoning-1" },
      ]);
    });

    it("ignores unrecognized stream part types", async () => {
      const { events, controller, encoder } = createSSECollector();
      const state = createStreamState();

      const result = createMockResult([
        { type: "source", source: { id: "s1" } },
        { type: "text-delta", text: "ok" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      await processStream(result, state, controller, encoder, "t", undefined);

      assertEquals(events, [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "ok" },
        { type: "text-end", id: "t" },
      ]);
    });
  });
});

describe("stream lifecycle shadow mode", () => {
  type FixtureProcess = typeof processStream;

  async function runTextFixture(input: {
    mode: "legacy" | "shadow";
    process?: FixtureProcess;
  }) {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();
    let report: StreamLifecycleShadowReport | undefined;
    await (input.process ?? processStream)(
      createMockResult([
        { type: "text-delta", text: "hello" },
        { type: "finish", finishReason: "stop" },
      ]),
      state,
      controller,
      encoder,
      "text-1",
      {
        streamLifecycleMode: input.mode,
        onLifecycleShadowReport: (next) => report = next,
      },
      undefined,
    );
    return { events, state, report };
  }

  it("keeps SSE and state identical when the shadow observer throws", async () => {
    const throwingShadowFactory: typeof createStreamLifecycleShadow = () => ({
      observePart() {
        throw new Error("shadow-only failure");
      },
      compareLegacySnapshot() {
        return { count: 1, categories: ["shadow_error"] };
      },
    });

    const legacy = await runTextFixture({ mode: "legacy" });
    const shadow = await runTextFixture({
      mode: "shadow",
      process: (
        result,
        state,
        controller,
        encoder,
        textPartId,
        callbacks,
        abortSignal,
      ) =>
        processStreamInternal(
          result,
          state,
          controller,
          encoder,
          textPartId,
          callbacks,
          abortSignal,
          { createShadow: throwingShadowFactory },
        ),
    });

    assertEquals(shadow.events, legacy.events);
    assertEquals(shadow.state, legacy.state);
    assertEquals(shadow.report, { count: 1, categories: ["shadow_error"] });
  });

  it("reports zero divergences for a matching text stream", async () => {
    const shadow = await runTextFixture({ mode: "shadow" });
    assertEquals(shadow.report, { count: 0, categories: [] });
  });

  it("keeps omitted available tool names unrestricted in shadow mode", async () => {
    const { controller, encoder } = createSSECollector();
    const state = createStreamState();
    let report: StreamLifecycleShadowReport | undefined;

    await processStream(
      createMockResult([
        { type: "tool-input-start", id: "local-1", toolName: "project_tool" },
        { type: "tool-input-delta", id: "local-1", delta: '{"path":"a.md"}' },
        { type: "tool-input-end", id: "local-1" },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]),
      state,
      controller,
      encoder,
      "text-1",
      {
        streamLifecycleMode: "shadow",
        onLifecycleShadowReport: (next) => report = next,
      },
      undefined,
    );

    assertEquals(report, { count: 0, categories: [] });
  });

  it("flags configured dynamic tools on provider result and error events", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    await processStream(
      createMockResult([
        {
          type: "tool-result",
          toolCallId: "remote-ok",
          toolName: "outlook__list_emails",
          input: {},
          output: { ok: true },
          providerExecuted: true,
        },
        {
          type: "tool-error",
          toolCallId: "remote-err",
          toolName: "outlook__list_emails",
          input: {},
          error: "boom",
          providerExecuted: true,
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]),
      state,
      controller,
      encoder,
      "text-1",
      {
        streamLifecycleMode: "legacy",
        dynamicToolNames: ["outlook__list_emails"],
      },
      undefined,
    );

    const toolEvents = events.filter((event) =>
      typeof event.type === "string" && event.type.startsWith("tool-")
    );
    assertEquals(
      toolEvents.map((event) => [event.type, event.dynamic]),
      toolEvents.map((event) => [event.type, true]),
    );
    assertEquals(
      toolEvents.some((event) => event.type === "tool-output-available"),
      true,
    );
    assertEquals(toolEvents.some((event) => event.type === "tool-output-error"), true);
    assertEquals(state.toolResults.map((result) => result.dynamic), [true, true]);
  });

  it("honors an explicit dynamic false on a configured dynamic tool call", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    await processStream(
      createMockResult([
        {
          type: "tool-call",
          toolCallId: "remote-call",
          toolName: "outlook__list_emails",
          input: {},
          dynamic: false,
        },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ]),
      state,
      controller,
      encoder,
      "text-1",
      {
        streamLifecycleMode: "legacy",
        dynamicToolNames: ["outlook__list_emails"],
      },
      undefined,
    );

    const toolEvents = events.filter((event) =>
      typeof event.type === "string" && event.type.startsWith("tool-")
    );
    assertEquals(
      toolEvents.some((event) => event.type === "tool-input-available"),
      true,
    );
    assertEquals(toolEvents.some((event) => event.dynamic === true), false);
  });

  it("does not build a shadow or report in legacy mode", async () => {
    const legacy = await runTextFixture({ mode: "legacy" });
    assertEquals(legacy.report, undefined);
  });
});

describe("processStream active mode", () => {
  it("rejects a pre-opened stream result", async () => {
    const { controller, encoder } = createSSECollector();

    await assertRejects(
      async () =>
        await processStream(
          createMockResult([
            { type: "finish", finishReason: "stop", totalUsage: null },
          ]),
          createStreamState(),
          controller,
          encoder,
          "text-1",
          { streamLifecycleMode: "active" },
          undefined,
        ),
      TypeError,
      "Active stream lifecycle mode requires a RuntimeStreamSource",
    );
  });

  /** Run a provider stream whose first read rejects, and return what processStream throws. */
  async function runFailingRead(mode: "legacy" | "active", thrown: unknown) {
    const { controller, encoder } = createSSECollector();
    const state = createStreamState();
    const result = {
      fullStream: {
        [Symbol.asyncIterator]() {
          return {
            next: () => Promise.reject(thrown),
            return: () =>
              Promise.resolve({ done: true, value: undefined } as IteratorResult<unknown>),
          };
        },
      } as AsyncIterable<unknown>,
      textStream: (async function* (): AsyncGenerator<string> {})(),
    };
    const error = await processStream(
      mode === "active" ? createRuntimeStreamSource(() => result) : result,
      state,
      controller,
      encoder,
      "text-1",
      { streamLifecycleMode: mode },
      undefined,
    ).then(() => undefined, (caught: unknown) => caught);
    return { error, state };
  }

  it("keeps the provider error as a diagnostic cause of a failed attempt", async () => {
    const causeMessage = "Anthropic partial_json exceeded 4096 deltas";
    const providerFailure = () => createRuntimeProviderStreamFailure(new RangeError(causeMessage));
    const expectedCauses = [{ name: "RangeError", message: causeMessage }];

    const legacy = await runFailingRead("legacy", providerFailure());
    assertEquals(summarizeErrorCausesForLog(legacy.error), expectedCauses);
    assertEquals(telemetryErrorCauseType(legacy.error), "RangeError");

    const active = await runFailingRead("active", providerFailure());
    assert(active.error instanceof StreamLifecycleFailure);
    // The same diagnostics as legacy mode.
    assertEquals(summarizeErrorCausesForLog(active.error), expectedCauses);
    assertEquals(telemetryErrorCauseType(active.error), "RangeError");
    // Nothing else about the failure changes.
    assertEquals(active.error.message, "Provider stream failed");
    assertEquals(Object.hasOwn(active.error, "cause"), false);
    assertEquals(readRuntimeProviderStreamFailureCause(active.error), { found: false });
    assertEquals(resolveRuntimeExecutionErrorEvent(active.error), {
      type: "error",
      error: "Provider stream failed",
    });
    assertEquals(active.state.streamOutcome?.status, "failed");
    assertEquals(JSON.stringify(active.state.streamOutcome).includes(causeMessage), false);
  });

  it("records no diagnostic cause for a failure that no thrown error decided", async () => {
    const { controller, encoder } = createSSECollector();
    const error = await processStream(
      // The provider stream ends without a finish part.
      createRuntimeStreamSource(() => createMockResult([{ type: "text-delta", text: "partial" }])),
      createStreamState(),
      controller,
      encoder,
      "text-1",
      { streamLifecycleMode: "active" },
      undefined,
    ).then(() => undefined, (caught: unknown) => caught);

    assert(error instanceof StreamLifecycleFailure);
    assertEquals(summarizeErrorCausesForLog(error), undefined);
    assertEquals(telemetryErrorCauseType(error), undefined);
  });

  async function runMode(mode: "legacy" | "active", parts: Record<string, unknown>[]) {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();
    const chunks: string[] = [];
    let usage: unknown;
    const result = createMockResult(parts);
    await processStream(
      mode === "active" ? createRuntimeStreamSource(() => result) : result,
      state,
      controller,
      encoder,
      "text-1",
      {
        streamLifecycleMode: mode,
        onChunk: (chunk) => chunks.push(chunk),
        onUsage: (next) => usage = next,
        providerExecutedToolNames: ["web_search"],
        availableToolNames: ["create_file", "web_search"],
      },
      undefined,
    );
    return { events, state, chunks, usage };
  }

  async function assertModeParity(parts: Record<string, unknown>[]) {
    const legacy = await runMode("legacy", parts);
    const active = await runMode("active", parts);

    assertEquals(active.events, legacy.events);
    assertEquals(active.chunks, legacy.chunks);
    assertEquals(active.usage, legacy.usage);
    assertEquals(active.state.accumulatedText, legacy.state.accumulatedText);
    assertEquals(active.state.finishReason, legacy.state.finishReason);
    assertEquals(active.state.reasoningParts, legacy.state.reasoningParts);
    assertEquals(
      active.state.suppressedToolCalls,
      legacy.state.suppressedToolCalls,
    );
    assertEquals(active.state.usage, legacy.state.usage);
    assertEquals(
      [...active.state.toolCalls.values()].map((tool) => ({
        id: tool.id,
        name: tool.name,
        arguments: tool.arguments,
        inputAvailable: tool.inputAvailable,
      })),
      [...legacy.state.toolCalls.values()].map((tool) => ({
        id: tool.id,
        name: tool.name,
        arguments: tool.arguments,
        inputAvailable: tool.inputAvailable,
      })),
    );
    assertEquals(
      active.state.toolResults.map((result) => ({
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        output: result.output,
        error: result.error,
        providerExecuted: result.providerExecuted,
        dynamic: result.dynamic,
        preliminary: result.preliminary,
      })),
      legacy.state.toolResults.map((result) => ({
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        output: result.output,
        error: result.error,
        providerExecuted: result.providerExecuted,
        dynamic: result.dynamic,
        preliminary: result.preliminary,
      })),
    );
    return { legacy, active };
  }

  it("matches legacy SSE and state for accumulated text", async () => {
    const { active } = await assertModeParity([
      { type: "text-delta", text: "Hello " },
      { type: "text-delta", text: "world" },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);
    assertEquals(active.state.streamOutcome?.status, "completed");
  });

  it("matches legacy SSE and state for reasoning segments", async () => {
    await assertModeParity([
      { type: "reasoning-start", id: "r1" },
      { type: "reasoning-delta", id: "r1", delta: "thinking" },
      { type: "reasoning-end", id: "r1", signature: "sig" },
      { type: "text-delta", text: "answer" },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);
  });

  it("matches legacy SSE and preserves resumed text after a tool interruption", async () => {
    const { active } = await assertModeParity([
      { type: "text-delta", text: "Before tool." },
      { type: "tool-input-start", id: "native-1", toolName: "web_search" },
      {
        type: "tool-input-available",
        toolCallId: "native-1",
        toolName: "web_search",
        input: { query: "x" },
      },
      {
        type: "tool-result",
        toolCallId: "native-1",
        toolName: "web_search",
        result: { answer: 42 },
      },
      { type: "text-delta", text: "I've opened the panel." },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    assertEquals(
      active.events.filter((event) =>
        typeof event.type === "string" && event.type.startsWith("text-")
      ),
      [
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: "Before tool." },
        { type: "text-end", id: "text-1" },
        { type: "text-start", id: "text-1:1" },
        { type: "text-delta", id: "text-1:1", delta: "I've opened the panel." },
        { type: "text-end", id: "text-1:1" },
      ],
    );
  });

  it("matches legacy SSE and state for a committed local tool call", async () => {
    const { active } = await assertModeParity([
      { type: "tool-input-start", id: "local-1", toolName: "create_file" },
      { type: "tool-input-delta", id: "local-1", delta: '{"path":"a.md"}' },
      { type: "tool-input-end", id: "local-1" },
      { type: "finish", finishReason: "tool-calls", totalUsage: null },
    ]);
    assertEquals(active.state.streamOutcome?.status, "tool_handoff");
  });

  it("retains active hosted tool occurrences through decoding, mirroring, and dispatch", async () => {
    const { events, state } = await runWithToolCallOccurrences(() =>
      runMode("active", [
        { type: "tool-input-start", id: "local-1", toolName: "create_file" },
        { type: "tool-input-delta", id: "local-1", delta: '{"path":"a.md"}' },
        { type: "tool-input-end", id: "local-1" },
        { type: "finish", finishReason: "tool-calls", totalUsage: null },
      ])
    );
    const start = events.find((event) => event.type === "tool-input-start");
    const occurrenceId = start?.privateToolCallOccurrenceId;
    assertEquals(typeof occurrenceId, "string");
    const call = state.toolCalls.get("local-1");
    if (!call) throw new Error("Expected the committed local tool call");
    assertEquals(getToolCallOccurrence(call), occurrenceId);
    assertEquals(
      runWithToolCallOccurrenceDispatch(call, getCurrentToolCallOccurrence),
      occurrenceId,
    );

    const queueController = createConversationRunEventQueueController({
      authToken: "writer",
      apiUrl: "https://api.example.test",
      conversationId: "66666666-6666-4666-8666-666666666666",
      runId: "runtime-run",
      canonicalRunId: "77777777-7777-4777-8777-777777777777",
      latestEventId: 0,
      latestExternalEventSequence: 0,
      maxEventsPerBatch: 100,
      fetch: () => Promise.reject(new Error("This fixture must not send requests")),
    });
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder: new ConversationRunEventEncoder(),
      toolCallAdmissions: true,
      immediateFlushEventCount: 1000,
      flushDelayMs: 60_000,
    });
    try {
      const sseEncoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events) {
            controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          }
          controller.close();
        },
      });
      const chunks = createChatUiMessageStreamFromDataStream({ stream }, {
        generateMessageId: () => "outer-message",
        privateToolCallAdmissions: true,
      });
      for await (const chunk of chunks) {
        if (chunk.type === "tool-input-start") {
          assertEquals(getToolCallOccurrence(chunk), occurrenceId);
        }
        await mirror.handleChunk(chunk);
      }
    } finally {
      mirror.dispose();
    }
  });

  it("keeps active result-only tool starts observational without dispatch admission", async () => {
    const { events, state } = await runWithToolCallOccurrences(() =>
      runMode("active", [
        {
          type: "tool-result",
          toolCallId: "native-1",
          toolName: "web_search",
          output: "done",
          providerExecuted: true,
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ])
    );
    const start = events.find((event) => event.type === "tool-input-start");
    assertEquals(start?.privateObservedToolResult, true);
    assertEquals(start?.privateToolCallOccurrenceId, undefined);
    const call = state.toolCalls.get("native-1");
    if (!call) throw new Error("Expected the observed provider tool result");
    assertEquals(getToolCallOccurrence(call), undefined);
    assertEquals(runWithToolCallOccurrenceDispatch(call, getCurrentToolCallOccurrence), undefined);

    const sseEncoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.close();
      },
    });
    const chunks = createChatUiMessageStreamFromDataStream({ stream }, {
      generateMessageId: () => "outer-message",
      privateToolCallAdmissions: true,
    });
    const queueController = createConversationRunEventQueueController({
      authToken: "writer",
      apiUrl: "https://api.example.test",
      conversationId: "66666666-6666-4666-8666-666666666666",
      runId: "runtime-run",
      canonicalRunId: "77777777-7777-4777-8777-777777777777",
      latestEventId: 0,
      latestExternalEventSequence: 0,
      maxEventsPerBatch: 100,
      fetch: () => Promise.reject(new Error("This fixture must not send requests")),
    });
    let admissionCount = 0;
    let observedStartRecorded = false;
    const mirror = createConversationRunChunkMirror({
      queueController: {
        ...queueController,
        enqueue(events, options) {
          admissionCount += options?.toolCallStarts?.length ?? 0;
          queueController.enqueue(events, options);
        },
      },
      encoder: new ConversationRunEventEncoder(),
      toolCallAdmissions: true,
      immediateFlushEventCount: 1000,
      flushDelayMs: 60_000,
      onChunkPrepared({ events }) {
        observedStartRecorded ||= events.some((event) =>
          event.type === "TOOL_CALL_START" && event.startObservedFromResult === true
        );
      },
    });
    try {
      for await (const chunk of chunks) {
        if (chunk.type === "tool-input-start") {
          assertEquals(isObservedToolResultStart(chunk), true);
          assertEquals(getToolCallOccurrence(chunk), undefined);
        }
        await mirror.handleChunk(chunk);
      }
    } finally {
      mirror.dispose();
    }
    assertEquals(observedStartRecorded, true);
    assertEquals(admissionCount, 0);
  });

  it("matches legacy SSE and state for a provider-executed tool", async () => {
    await assertModeParity([
      { type: "tool-input-start", id: "native-1", toolName: "web_search" },
      { type: "tool-input-delta", id: "native-1", delta: '{"query":"x"}' },
      {
        type: "tool-input-available",
        toolCallId: "native-1",
        toolName: "web_search",
        input: { query: "x" },
      },
      {
        type: "tool-result",
        toolCallId: "native-1",
        toolName: "web_search",
        result: { answer: 42 },
      },
      {
        type: "tool-result",
        toolCallId: "native-1",
        toolName: "web_search",
        result: { answer: "duplicate" },
      },
      { type: "text-delta", text: "done" },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);
  });

  it("matches legacy normalized provider-tool error SSE and dynamic propagation", async () => {
    const { active } = await assertModeParity([
      {
        type: "tool-result",
        toolCallId: "native-error",
        toolName: "web_search",
        input: { query: "x" },
        output: { error: "tool_error", message: "Search failed" },
        dynamic: true,
        preliminary: false,
      },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    assertEquals(active.events, [
      {
        type: "tool-input-start",
        toolCallId: "native-error",
        toolName: "web_search",
        dynamic: true,
      },
      {
        type: "tool-input-available",
        toolCallId: "native-error",
        toolName: "web_search",
        input: { query: "x" },
        providerExecuted: true,
        dynamic: true,
      },
      {
        type: "tool-output-error",
        toolCallId: "native-error",
        errorText: "Search failed",
        providerExecuted: true,
        dynamic: true,
      },
    ]);
  });

  it("fails an unflagged provider error payload in both modes", async () => {
    const providerError = { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" };
    for (const output of [providerError, JSON.stringify(providerError)]) {
      const { active } = await assertModeParity([
        {
          type: "tool-result",
          toolCallId: "native-provider-error",
          toolName: "web_search",
          input: { query: "x" },
          output,
        },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]);

      assertEquals(active.events.at(-1)?.type, "tool-output-error");
    }
  });

  it("keeps a preliminary unflagged provider error payload pending in both modes", async () => {
    const providerError = { type: "web_search_tool_result_error", error_code: "unavailable" };
    const { active } = await assertModeParity([
      {
        type: "tool-result",
        toolCallId: "native-preliminary-error",
        toolName: "web_search",
        input: { query: "x" },
        output: providerError,
        preliminary: true,
      },
      {
        type: "tool-result",
        toolCallId: "native-preliminary-error",
        toolName: "web_search",
        output: { answer: 42 },
      },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    assertEquals(active.events.at(-1), {
      type: "tool-output-available",
      toolCallId: "native-preliminary-error",
      output: { answer: 42 },
      providerExecuted: true,
    });
  });

  it("matches legacy reconnect auth actions as provider-tool output", async () => {
    const reconnectRequired = {
      error: "reconnect_required",
      integration: "gmail",
      connectUrl: "https://api.example.test/oauth/connect/gmail?projectId=project-1",
      message: "Reconnect Gmail to continue.",
    };

    const { active } = await assertModeParity([
      {
        type: "tool-result",
        toolCallId: "native-auth",
        toolName: "web_search",
        input: { query: "mail" },
        output: reconnectRequired,
        isError: true,
      },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    assertEquals(active.events.at(-1), {
      type: "tool-output-available",
      toolCallId: "native-auth",
      output: reconnectRequired,
      providerExecuted: true,
    });
  });

  it("emits active lifecycle outcome span attributes", async () => {
    const spanAttributes: Record<string, unknown> = {};
    const span: Span = {
      setAttribute(key, value) {
        spanAttributes[key] = value;
        return span;
      },
      setAttributes(values) {
        Object.assign(spanAttributes, values);
        return span;
      },
      setStatus() {
        return span;
      },
      recordException() {},
      addEvent() {
        return span;
      },
      end() {},
      spanContext() {
        return {
          traceId: "00000000000000000000000000000002",
          spanId: "0000000000000002",
          traceFlags: 1,
        };
      },
      updateName() {},
    };
    setGlobalTracerProvider({
      getTracer() {
        return {
          startSpan() {
            return span;
          },
          startActiveSpan<T>(
            _name: string,
            optionsOrFn:
              | { kind?: number; attributes?: Record<string, AttributeValue> }
              | ((span: Span) => T),
            contextOrFn?: unknown,
            fn?: (span: Span) => T,
          ): T {
            const callback = typeof optionsOrFn === "function"
              ? optionsOrFn
              : typeof contextOrFn === "function"
              ? contextOrFn as (span: Span) => T
              : fn!;
            return callback(span);
          },
        };
      },
    });

    const { controller, encoder } = createSSECollector();
    await processStream(
      createRuntimeStreamSource(() =>
        createMockResult([
          { type: "text-delta", text: "hello" },
          { type: "finish", finishReason: "stop", totalUsage: null },
        ])
      ),
      createStreamState(),
      controller,
      encoder,
      "text-1",
      {
        streamLifecycleMode: "active",
        traceAttributes: {
          "gen_ai.provider.name": "openai",
          "gen_ai.request.model": "llama-3",
          "gen_ai.response.model": "gpt-5.4",
        },
      },
      undefined,
    );

    assertEquals(spanAttributes["stream.lifecycle.status"], "completed");
    assertEquals(spanAttributes["stream.lifecycle.phase"], "completed");
    assertEquals(spanAttributes["stream.lifecycle.mode"], "active");
  });

  it("matches legacy usage propagation", async () => {
    const { active, legacy } = await assertModeParity([
      { type: "text-delta", text: "hi" },
      {
        type: "finish",
        finishReason: "stop",
        totalUsage: {
          inputTokens: 2,
          outputTokens: 3,
          totalTokens: 5,
          cacheReadInputTokens: 1,
          costUsd: 0.25,
          costSource: "gateway",
        },
      },
    ]);
    assertEquals(legacy.state.usage.promptTokens, 2);
    assertEquals(active.state.usage.promptTokens, 2);
  });

  it("matches legacy suppression of unavailable tools", async () => {
    await assertModeParity([
      { type: "tool-input-start", id: "missing-1", toolName: "missing_tool" },
      { type: "tool-input-delta", id: "missing-1", delta: '{"a":1}' },
      { type: "text-delta", text: "recovered" },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);
  });
});

describe("active mode heartbeat regression", () => {
  it("heartbeat telemetry cannot extend tool input idle", async () => {
    const clock = new ManualMonotonicClock();
    let nextCalls = 0;
    let pendingResolve: ((r: IteratorResult<unknown>) => void) | null = null;
    const queue: IteratorResult<unknown>[] = [
      {
        done: false,
        value: { type: "tool-input-start", id: "t1", toolName: "create_file" },
      },
    ];
    const fullStream: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            nextCalls++;
            const queued = queue.shift();
            if (queued) return Promise.resolve(queued);
            return new Promise<IteratorResult<unknown>>((resolve) => pendingResolve = resolve);
          },
          return() {
            pendingResolve?.({ done: true, value: undefined });
            pendingResolve = null;
            return Promise.resolve(
              { done: true, value: undefined } as IteratorResult<unknown>,
            );
          },
        };
      },
    };
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();
    const waitTick = () => new Promise((resolve) => setTimeout(resolve, 0));

    const outcome = processStream(
      createRuntimeStreamSource(() => ({
        fullStream,
        textStream: (async function* (): AsyncGenerator<string> {})(),
      })),
      state,
      controller,
      encoder,
      "text-1",
      {
        streamLifecycleMode: "active",
        availableToolNames: ["create_file"],
        providerExecutedToolNames: [],
        streamLifecyclePolicy: {
          clock,
          toolInputIdleTimeoutMs: 15_000,
          statusIntervalMs: 5_000,
        },
      },
      undefined,
    ).then(() => null, (error: unknown) => error);

    await waitTick();
    clock.advanceBy(5_000);
    await waitTick();
    clock.advanceBy(5_000);
    await waitTick();
    clock.advanceBy(5_000);
    const error = await outcome;

    assertEquals(error instanceof StreamLifecycleFailure, true);
    if (error instanceof StreamLifecycleFailure) {
      assertEquals(error.lifecycleError.code, "TOOL_INPUT_TIMEOUT");
    }
    assertEquals(
      events.filter((event) => (event as { type: string }).type === "data-tool-call-status"),
      [
        {
          type: "data-tool-call-status",
          data: { toolCallId: "t1", toolCallName: "create_file", status: "pending_input" },
        },
        {
          type: "data-tool-call-status",
          data: { toolCallId: "t1", toolCallName: "create_file", status: "pending_input" },
        },
      ],
    );
    assertEquals(nextCalls, 2);
  });
});

describe("active mode delivery failure precedence", () => {
  it("keeps a delivery failure primary over the consumer_stopped outcome", async () => {
    const deliveryError = new Error("delivery sentinel");
    const throwingController = {
      enqueue() {
        throw deliveryError;
      },
    } as unknown as ReadableStreamDefaultController;
    const state = createStreamState();
    let caught: unknown;
    try {
      await processStream(
        createRuntimeStreamSource(() =>
          createMockResult([
            { type: "text-delta", text: "hello" },
            { type: "finish", finishReason: "stop", totalUsage: null },
          ])
        ),
        state,
        throwingController,
        new TextEncoder(),
        "text-1",
        { streamLifecycleMode: "active" },
        undefined,
      );
    } catch (error) {
      caught = error;
    }
    assertStrictEquals(caught, deliveryError);
    assertEquals(state.streamOutcome?.status, "cancelled");
    if (state.streamOutcome?.status === "cancelled") {
      assertEquals(state.streamOutcome.source, "consumer_stopped");
    }
  });
});

describe("chat-stream-handler provider-executed tool finalization", () => {
  /**
   * Stream source whose parts can be separated by real delays.
   * `cleanup()` clears any timer left pending when the stream is truncated.
   */
  function createDelayedResult(
    steps: Array<{ chunk: Record<string, unknown>; delayMs?: number }>,
  ) {
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
    const fullStream = {
      async *[Symbol.asyncIterator]() {
        for (const step of steps) {
          if (step.delayMs) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                pendingTimers.delete(timer);
                resolve();
              }, step.delayMs);
              pendingTimers.add(timer);
            });
          }
          yield step.chunk;
        }
      },
    };
    const textStream = { async *[Symbol.asyncIterator]() {} };
    const cleanup = () => {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
    };
    return { fullStream, textStream, cleanup };
  }

  /** Stream result driven by an arbitrary generator, for abort and throw paths. */
  function createGeneratorResult(
    body: () => AsyncGenerator<Record<string, unknown>>,
  ) {
    return {
      fullStream: { [Symbol.asyncIterator]: body },
      textStream: { async *[Symbol.asyncIterator]() {} },
    };
  }

  /** Replay collected SSE events back as the data stream the UI assembler reads. */
  function createSseStream(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
    const sseEncoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.close();
      },
    });
  }

  it("carries real runtime step message observations through decode, mirror, and durable batching", async () => {
    const firstStepId = "11111111-1111-4111-8111-111111111111";
    const secondStepId = "22222222-2222-4222-8222-222222222222";
    const firstMessageSpanId = "33333333-3333-4333-8333-333333333333";
    const secondMessageSpanId = "44444444-4444-4444-8444-444444444444";
    const canonicalRunId = "55555555-5555-4555-8555-555555555555";
    const { events, controller, encoder } = createSSECollector();

    events.push({ type: "message-start", messageId: "outer-message" });
    events.push({
      type: "step-start",
      privateRuntimeObservation: { version: 1, kind: "step_started", stepId: firstStepId },
    });
    await processStream(
      createMockResult([
        { type: "text-delta", text: "first" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]),
      createStreamState(),
      controller,
      encoder,
      "outer-message",
      {
        runtimeObservationStepId: firstStepId,
        runtimeObservationMessageSpanId: firstMessageSpanId,
      },
    );
    events.push({
      type: "step-end",
      privateRuntimeObservation: { version: 1, kind: "step_ended", stepId: firstStepId },
    });
    events.push({
      type: "step-start",
      privateRuntimeObservation: { version: 1, kind: "step_started", stepId: secondStepId },
    });
    await processStream(
      createMockResult([
        { type: "reasoning-start", id: "reasoning" },
        { type: "reasoning-delta", id: "reasoning", delta: "think" },
        { type: "reasoning-end", id: "reasoning" },
        { type: "text-delta", text: "second" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]),
      createStreamState(),
      controller,
      encoder,
      "outer-message",
      {
        runtimeObservationStepId: secondStepId,
        runtimeObservationMessageSpanId: secondMessageSpanId,
      },
    );
    events.push({
      type: "step-end",
      privateRuntimeObservation: { version: 1, kind: "step_ended", stepId: secondStepId },
    });
    events.push({ type: "message-finish", finishReason: "stop" });

    const runtimeObservationEventTypes = (stepId: string, messageSpanId: string) =>
      events.filter((event) => {
        const observation = event.privateRuntimeObservation;
        return typeof observation === "object" && observation !== null &&
          "kind" in observation && observation.kind === "step_message" &&
          "stepId" in observation && observation.stepId === stepId &&
          "messageSpanId" in observation && observation.messageSpanId === messageSpanId;
      }).map((event) => event.type);
    // The chat stream encoder consumes text-start as block registration and does
    // not emit a UI/durable chunk for it. Provenance starts on the first visible
    // delta; if normalization must synthesize a public start chunk from that
    // delta, it intentionally retains the delta's observation on the synthetic
    // boundary.
    assertEquals(runtimeObservationEventTypes(firstStepId, firstMessageSpanId), [
      "text-delta",
      "text-end",
    ]);
    assertEquals(runtimeObservationEventTypes(secondStepId, secondMessageSpanId), [
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "text-delta",
      "text-end",
    ]);

    const appendBodies: Array<
      {
        events: Array<Record<string, unknown>>;
        runtime_observations?: { observations: Array<Record<string, unknown>> };
      }
    > = [];
    const queueController = createConversationRunEventQueueController({
      authToken: "writer",
      apiUrl: "https://api.example.test",
      conversationId: "66666666-6666-4666-8666-666666666666",
      runId: "runtime-run",
      canonicalRunId,
      latestEventId: 0,
      latestExternalEventSequence: 0,
      maxEventsPerBatch: 100,
      fetch: (_input, init) => {
        assert(init && "body" in init, "fetch must receive request options");
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(bodyText);
        appendBodies.push(body);
        return Promise.resolve(Response.json({
          run_id: canonicalRunId,
          latest_event_id: 7,
          latest_external_event_sequence: 5,
          appended_count: Array.isArray(body.events) ? body.events.length : 0,
        }));
      },
    });
    const mirror = createConversationRunChunkMirror({
      queueController,
      encoder: new ConversationRunEventEncoder(),
      runtimeObservations: true,
      immediateFlushEventCount: 1000,
      flushDelayMs: 60_000,
    });

    const uiStream = createChatUiMessageStreamFromDataStream(
      { stream: createSseStream(events) },
      {
        generateMessageId: () => "outer-message",
        sendReasoning: true,
        privateRuntimeObservations: true,
      },
    );
    for await (const chunk of uiStream) {
      await mirror.handleChunk(chunk);
    }
    const flushed = await queueController.flush();
    mirror.dispose();

    assertEquals(flushed.outcome, "flushed");
    assertEquals(appendBodies.length, 1);
    const body = appendBodies[0]!;
    const durableTextEvents = body.events.filter((event) =>
      event.type === "TEXT_MESSAGE_START" || event.type === "TEXT_MESSAGE_CONTENT" ||
      event.type === "TEXT_MESSAGE_END"
    );
    assertEquals(
      durableTextEvents.every((event) => event.messageId === "outer-message"),
      true,
    );
    assertEquals(
      body.runtime_observations?.observations.filter((observation) =>
        observation.kind === "step_message" && observation.step_id === firstStepId &&
        observation.message_span_id === firstMessageSpanId
      ).length,
      2,
    );
    assertEquals(
      body.runtime_observations?.observations.filter((observation) =>
        observation.kind === "step_message" && observation.step_id === secondStepId &&
        observation.message_span_id === secondMessageSpanId
      ).length,
      6,
    );
    const firstStepEndObservation = body.runtime_observations?.observations.find((observation) =>
      observation.kind === "step_ended" && observation.step_id === firstStepId
    );
    const firstStepEndIndex = firstStepEndObservation?.event_index;
    assertEquals(typeof firstStepEndIndex, "number");
    if (typeof firstStepEndIndex !== "number") {
      throw new Error("expected delayed first step end observation");
    }
    assertEquals(body.events[firstStepEndIndex], {
      type: "STEP_FINISHED",
      stepName: "step-1",
      stepId: firstStepId,
    });
  });

  it("leaves a local web_fetch input-available tool unresolved (regression guard for #3043)", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createMockResult([
      { type: "tool-input-start", id: "local-fetch", toolName: "web_fetch" },
      { type: "tool-input-delta", id: "local-fetch", delta: '{"url":"https://a.test"}' },
      { type: "tool-input-end", id: "local-fetch" },
      { type: "finish", finishReason: "tool-calls", totalUsage: null },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: [],
    });

    assertEquals(state.toolResults, []);
    assertEquals(state.toolCalls.get("local-fetch")?.providerExecuted, undefined);
    assertEquals(
      events.filter((event) =>
        event.type === "tool-output-available" || event.type === "tool-output-error"
      ),
      [],
    );
  });

  it("emits exactly one terminal event when a provider tool result arrives", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createMockResult([
      {
        type: "tool-input-start",
        id: "srvtoolu_01",
        toolName: "web_fetch",
        providerExecuted: true,
      },
      { type: "tool-input-delta", id: "srvtoolu_01", delta: '{"url":"https://a.test"}' },
      { type: "tool-input-end", id: "srvtoolu_01" },
      {
        type: "tool-result",
        toolCallId: "srvtoolu_01",
        toolName: "web_fetch",
        result: { type: "web_fetch_result", url: "https://a.test" },
        providerExecuted: true,
      },
      {
        type: "tool-result",
        toolCallId: "srvtoolu_01",
        toolName: "web_fetch",
        result: { type: "web_fetch_result", url: "https://duplicate.test" },
        providerExecuted: true,
      },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
    });

    const terminalEvents = events.filter((event) =>
      event.type === "tool-output-available" || event.type === "tool-output-error"
    );
    assertEquals(terminalEvents, [{
      type: "tool-output-available",
      toolCallId: "srvtoolu_01",
      output: { type: "web_fetch_result", url: "https://a.test" },
      providerExecuted: true,
    }]);
    assertEquals(state.toolResults.length, 1);
  });

  it("associates one terminal result with each parallel provider fetch", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();
    const calls = [
      ["fetch-skill", "https://docs.example/create-skill.md"],
      ["fetch-agent", "https://docs.example/create-agent.md"],
      ["fetch-schedule", "https://docs.example/schedule-agent.md"],
    ] as const;
    const chunks: Array<Record<string, unknown>> = [];

    for (const [toolCallId, url] of calls) {
      chunks.push(
        {
          type: "tool-input-start",
          id: toolCallId,
          toolName: "web_fetch",
          providerExecuted: true,
        },
        { type: "tool-input-delta", id: toolCallId, delta: JSON.stringify({ url }) },
        { type: "tool-input-end", id: toolCallId },
      );
    }
    for (const [toolCallId, url] of [...calls].reverse()) {
      chunks.push({
        type: "tool-result",
        toolCallId,
        toolName: "web_fetch",
        result: { type: "web_fetch_result", url, content: `content:${toolCallId}` },
        providerExecuted: true,
      });
    }
    chunks.push({ type: "finish", finishReason: "stop", totalUsage: null });

    await processStream(createMockResult(chunks as never), state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
    });

    const terminalEvents = events.filter((event) =>
      event.type === "tool-output-available" || event.type === "tool-output-error"
    );
    assertEquals(terminalEvents.length, calls.length);
    assertEquals(state.toolResults.length, calls.length);
    for (const [toolCallId, url] of calls) {
      const matchingEvents = terminalEvents.filter((event) => event.toolCallId === toolCallId);
      const matchingResults = state.toolResults.filter((result) =>
        result.toolCallId === toolCallId
      );
      assertEquals(matchingEvents.length, 1);
      assertEquals(matchingResults.length, 1);
      assertEquals(matchingResults[0]?.output, {
        type: "web_fetch_result",
        url,
        content: `content:${toolCallId}`,
      });
    }
    assertEquals(shouldContinueAfterStreamStep(state), true);
  });

  it("finalizes a provider tool call that never produced a result", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createMockResult([
      {
        type: "tool-input-start",
        id: "srvtoolu_02",
        toolName: "web_fetch",
        providerExecuted: true,
      },
      { type: "tool-input-delta", id: "srvtoolu_02", delta: '{"url":"https://a.test"}' },
      { type: "tool-input-end", id: "srvtoolu_02" },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
    });

    const terminalEvents = events.filter((event) =>
      event.type === "tool-output-available" || event.type === "tool-output-error"
    );
    assertEquals(terminalEvents.length, 1);
    assertEquals(terminalEvents[0]?.type, "tool-output-error");
    assertEquals(terminalEvents[0]?.toolCallId, "srvtoolu_02");
    assertEquals(terminalEvents[0]?.providerExecuted, true);
  });

  it("finalizes a provider tool call that only produced a preliminary result", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    // Preliminary output is progress, not proof the provider answered. A
    // stream that ends after only preliminary output still needs an explicit
    // terminal error so the card cannot remain stranded.
    const result = createMockResult([
      {
        type: "tool-input-start",
        id: "srvtoolu_prelim_only",
        toolName: "web_fetch",
        providerExecuted: true,
      },
      { type: "tool-input-delta", id: "srvtoolu_prelim_only", delta: '{"url":"https://a.test"}' },
      { type: "tool-input-end", id: "srvtoolu_prelim_only" },
      {
        type: "tool-result",
        toolCallId: "srvtoolu_prelim_only",
        toolName: "web_fetch",
        result: { type: "web_fetch_result", url: "https://a.test", partial: true },
        providerExecuted: true,
        preliminary: true,
      },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
    });

    const errorEvents = events.filter((event) => event.type === "tool-output-error");
    assertEquals(errorEvents.length, 1);
    assertEquals(errorEvents[0]?.toolCallId, "srvtoolu_prelim_only");
    assertEquals(errorEvents[0]?.providerExecuted, true);
  });

  it("keeps the synthesized terminal event out of the runtime continuation decision", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createMockResult([
      {
        type: "tool-input-start",
        id: "srvtoolu_06",
        toolName: "web_fetch",
        providerExecuted: true,
      },
      { type: "tool-input-delta", id: "srvtoolu_06", delta: '{"url":"https://a.test"}' },
      { type: "tool-input-end", id: "srvtoolu_06" },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
    });

    assertEquals(
      events.filter((event) => event.type === "tool-output-error").length,
      1,
    );
    // The provider genuinely produced nothing. Recording a result here would
    // make the runtime re-call the model once per unresolved call until
    // maxSteps, and persist a tool result the provider never returned.
    assertEquals(state.toolResults, []);
    assertEquals(shouldContinueAfterStreamStep(state), false);
  });

  it("settles the unresolved provider tool part at output-error so persistence keeps it", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createMockResult([
      {
        type: "tool-input-start",
        id: "srvtoolu_05",
        toolName: "web_fetch",
        providerExecuted: true,
      },
      { type: "tool-input-delta", id: "srvtoolu_05", delta: '{"url":"https://a.test"}' },
      { type: "tool-input-end", id: "srvtoolu_05" },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
    });

    let responseMessage: ChatUiMessage | undefined;
    const uiStream = createChatUiMessageStreamFromDataStream(
      { stream: createSseStream(events) },
      {
        generateMessageId: () => "assistant-message",
        onFinish: (finish) => {
          responseMessage = finish.responseMessage;
        },
      },
    );
    for await (const _chunk of uiStream) {
      // Drain: the assembled message is delivered through onFinish.
    }

    const toolParts = responseMessage?.parts.filter(isToolUiPart) ?? [];
    assertEquals(toolParts.length, 1);
    // `input-available` is what the Studio card renders as an endless spinner
    // and what persistence judges incomplete.
    assertEquals(toolParts[0]?.state, "output-error");
    assertEquals(hasIncompleteToolParts(responseMessage!), false);

    assertEquals(
      toConversationPartsFromUiMessage(responseMessage!).filter((part) =>
        part.type === "tool_result"
      ),
      [{
        type: "tool_result",
        tool_call_id: "srvtoolu_05",
        output:
          'Provider-executed tool "web_fetch" returned no result before the model turn ended.',
        is_error: true,
      }],
    );
  });

  it("does not truncate a pending provider tool call after a local tool commits", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createDelayedResult([
      {
        chunk: {
          type: "tool-input-start",
          id: "srvtoolu_03",
          toolName: "web_fetch",
          providerExecuted: true,
        },
      },
      { chunk: { type: "tool-input-delta", id: "srvtoolu_03", delta: '{"url":"https://a.test"}' } },
      { chunk: { type: "tool-input-end", id: "srvtoolu_03" } },
      { chunk: { type: "tool-input-start", id: "local-1", toolName: "list_skills" } },
      { chunk: { type: "tool-input-delta", id: "local-1", delta: "{}" } },
      { chunk: { type: "tool-input-end", id: "local-1" } },
      {
        chunk: {
          type: "tool-result",
          toolCallId: "srvtoolu_03",
          toolName: "web_fetch",
          result: { type: "web_fetch_result", url: "https://a.test" },
          providerExecuted: true,
        },
        delayMs: 200,
      },
      { chunk: { type: "finish", finishReason: "tool-calls", totalUsage: null } },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
      localToolCommitGraceMs: 40,
    });
    result.cleanup();

    assertEquals(events.filter((event) => event.type === "tool-output-available"), [{
      type: "tool-output-available",
      toolCallId: "srvtoolu_03",
      output: { type: "web_fetch_result", url: "https://a.test" },
      providerExecuted: true,
    }]);
  });

  it("keeps a provider tool call pending across a preliminary result", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    // A preliminary result is not terminal. Releasing the call on it re-arms the
    // local commit grace, which truncates the stream before the final provider
    // result arrives: the same failure this tracking exists to prevent.
    const result = createDelayedResult([
      {
        chunk: {
          type: "tool-input-start",
          id: "srvtoolu_prelim",
          toolName: "web_fetch",
          providerExecuted: true,
        },
      },
      {
        chunk: {
          type: "tool-input-delta",
          id: "srvtoolu_prelim",
          delta: '{"url":"https://a.test"}',
        },
      },
      { chunk: { type: "tool-input-end", id: "srvtoolu_prelim" } },
      { chunk: { type: "tool-input-start", id: "local-prelim", toolName: "list_skills" } },
      { chunk: { type: "tool-input-delta", id: "local-prelim", delta: "{}" } },
      { chunk: { type: "tool-input-end", id: "local-prelim" } },
      {
        chunk: {
          type: "tool-result",
          toolCallId: "srvtoolu_prelim",
          toolName: "web_fetch",
          result: { type: "web_fetch_result", url: "https://a.test", partial: true },
          providerExecuted: true,
          preliminary: true,
        },
      },
      {
        chunk: {
          type: "tool-result",
          toolCallId: "srvtoolu_prelim",
          toolName: "web_fetch",
          result: { type: "web_fetch_result", url: "https://a.test" },
          providerExecuted: true,
        },
        delayMs: 200,
      },
      { chunk: { type: "finish", finishReason: "tool-calls", totalUsage: null } },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
      localToolCommitGraceMs: 40,
    });
    result.cleanup();

    const outputs = events.filter((event) => event.type === "tool-output-available");
    assertEquals(outputs, [{
      type: "tool-output-available",
      toolCallId: "srvtoolu_prelim",
      output: { type: "web_fetch_result", url: "https://a.test" },
      providerExecuted: true,
    }]);
    assertEquals(state.toolResults, [{
      toolCallId: "srvtoolu_prelim",
      toolName: "web_fetch",
      output: { type: "web_fetch_result", url: "https://a.test" },
      providerExecuted: true,
    }]);
  });

  it("still truncates after a committed local tool call when no provider call is pending", async () => {
    const { controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createDelayedResult([
      { chunk: { type: "tool-input-start", id: "local-2", toolName: "list_skills" } },
      { chunk: { type: "tool-input-delta", id: "local-2", delta: "{}" } },
      { chunk: { type: "tool-input-end", id: "local-2" } },
      { chunk: { type: "finish", finishReason: "stop", totalUsage: null }, delayMs: 200 },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
      localToolCommitGraceMs: 40,
    });
    result.cleanup();

    assertEquals(state.finishReason, "tool-calls");
  });

  it("still truncates when a provider tool call never completed its input", async () => {
    const { controller, encoder } = createSSECollector();
    const state = createStreamState();

    // The provider call never reaches `tool-input-end`, so nothing can ever
    // resolve it. It must not hold the local commit grace open for the step.
    const result = createDelayedResult([
      {
        chunk: {
          type: "tool-input-start",
          id: "srvtoolu_04",
          toolName: "web_fetch",
          providerExecuted: true,
        },
      },
      { chunk: { type: "tool-input-delta", id: "srvtoolu_04", delta: '{"url":"https://a.te' } },
      { chunk: { type: "tool-input-start", id: "local-3", toolName: "list_skills" } },
      { chunk: { type: "tool-input-delta", id: "local-3", delta: "{}" } },
      { chunk: { type: "tool-input-end", id: "local-3" } },
      { chunk: { type: "finish", finishReason: "stop", totalUsage: null }, delayMs: 200 },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
      localToolCommitGraceMs: 40,
    });
    result.cleanup();

    assertEquals(state.finishReason, "tool-calls");
  });

  it("keeps timeout classification but blocks local side effects with an unresolved provider call", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    // The reported shape: a provider web_fetch that never resolves plus a
    // committed local tool. Keep the timeout classification, but do not execute
    // local side effects while the provider sibling has no final result.
    // The UI error below terminalizes display only; it is not a provider result.
    const result = createDelayedResult([
      {
        chunk: {
          type: "tool-input-start",
          id: "srvtoolu_07",
          toolName: "web_fetch",
          providerExecuted: true,
        },
      },
      { chunk: { type: "tool-input-delta", id: "srvtoolu_07", delta: '{"url":"https://a.test"}' } },
      { chunk: { type: "tool-input-end", id: "srvtoolu_07" } },
      { chunk: { type: "tool-input-start", id: "local-4", toolName: "list_skills" } },
      { chunk: { type: "tool-input-delta", id: "local-4", delta: "{}" } },
      { chunk: { type: "tool-input-end", id: "local-4" } },
      { chunk: { type: "finish", finishReason: "stop", totalUsage: null }, delayMs: 5_000 },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
      localToolCommitGraceMs: 40,
      streamIdleTimeoutMs: 300,
    });
    result.cleanup();

    assertEquals(state.finishReason, "tool-calls");
    assertEquals(shouldContinueAfterStreamStep(state), false);
    assertEquals(
      events.filter((event) => event.type === "tool-output-error").map((event) => event.toolCallId),
      ["srvtoolu_07"],
    );
  });

  it("reports no shadow divergence for an unresolved provider tool call", async () => {
    const { controller, encoder } = createSSECollector();
    const state = createStreamState();
    let report: StreamLifecycleShadowReport | undefined;

    await processStream(
      createMockResult([
        {
          type: "tool-input-start",
          id: "srvtoolu_08",
          toolName: "web_fetch",
          providerExecuted: true,
        },
        { type: "tool-input-delta", id: "srvtoolu_08", delta: '{"url":"https://a.test"}' },
        { type: "tool-input-end", id: "srvtoolu_08" },
        { type: "finish", finishReason: "stop", totalUsage: null },
      ]),
      state,
      controller,
      encoder,
      "t",
      {
        providerExecutedToolNames: ["web_fetch"],
        streamLifecycleMode: "shadow",
        onLifecycleShadowReport: (next) => report = next,
      },
      undefined,
    );

    assertEquals(report, { count: 0, categories: [] });
  });

  it("does not treat a suppressed tool call id as a pending provider call", async () => {
    const { controller, encoder } = createSSECollector();
    const state = createStreamState();

    // The same id is announced first under an unavailable name (suppressed) and
    // then under an available provider-executed one. Nothing will ever resolve
    // the suppressed call, so it must not disable the local commit grace.
    const result = createDelayedResult([
      { chunk: { type: "tool-input-start", id: "shared-id", toolName: "banned_tool" } },
      {
        chunk: {
          type: "tool-call",
          toolCallId: "shared-id",
          toolName: "web_fetch",
          input: { url: "https://a.test" },
        },
      },
      { chunk: { type: "tool-input-start", id: "local-5", toolName: "list_skills" } },
      { chunk: { type: "tool-input-delta", id: "local-5", delta: "{}" } },
      { chunk: { type: "tool-input-end", id: "local-5" } },
      { chunk: { type: "finish", finishReason: "stop", totalUsage: null }, delayMs: 200 },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
      localToolCommitGraceMs: 40,
      availableToolNames: ["web_fetch", "list_skills"],
      streamIdleTimeoutMs: 1_000,
    });
    result.cleanup();

    assertEquals(state.finishReason, "tool-calls");
  });

  it("stops holding the grace open when a tracked provider call restarts its input", async () => {
    const { controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createDelayedResult([
      {
        chunk: {
          type: "tool-input-start",
          id: "srvtoolu_09",
          toolName: "web_fetch",
          providerExecuted: true,
        },
      },
      { chunk: { type: "tool-input-delta", id: "srvtoolu_09", delta: '{"url":"https://a.test"}' } },
      { chunk: { type: "tool-input-end", id: "srvtoolu_09" } },
      // Restart: the call drops back to an unfinished input nothing can resolve.
      {
        chunk: {
          type: "tool-input-start",
          id: "srvtoolu_09",
          toolName: "web_fetch",
          providerExecuted: true,
        },
      },
      { chunk: { type: "tool-input-delta", id: "srvtoolu_09", delta: '{"url":"https://b.te' } },
      { chunk: { type: "tool-input-start", id: "local-6", toolName: "list_skills" } },
      { chunk: { type: "tool-input-delta", id: "local-6", delta: "{}" } },
      { chunk: { type: "tool-input-end", id: "local-6" } },
      { chunk: { type: "finish", finishReason: "stop", totalUsage: null }, delayMs: 200 },
    ]);

    await processStream(result, state, controller, encoder, "t", {
      providerExecutedToolNames: ["web_fetch"],
      localToolCommitGraceMs: 40,
      streamIdleTimeoutMs: 1_000,
    });
    result.cleanup();

    assertEquals(state.finishReason, "tool-calls");
  });

  it("finalizes an unresolved provider tool call when the stream aborts", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();
    const abortController = new AbortController();

    const result = createGeneratorResult(async function* () {
      yield {
        type: "tool-input-start",
        id: "srvtoolu_10",
        toolName: "web_fetch",
        providerExecuted: true,
      };
      yield { type: "tool-input-delta", id: "srvtoolu_10", delta: '{"url":"https://a.test"}' };
      yield { type: "tool-input-end", id: "srvtoolu_10" };
      abortController.abort();
      yield { type: "text-delta", text: "late" };
    });

    await assertRejects(() =>
      processStream(result, state, controller, encoder, "t", {
        providerExecutedToolNames: ["web_fetch"],
      }, abortController.signal)
    );

    assertEquals(
      events.filter((event) => event.type === "tool-output-error").map((event) => event.toolCallId),
      ["srvtoolu_10"],
    );
  });

  it("finalizes unresolved provider calls in active lifecycle mode", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    const parts = [
      {
        type: "tool-input-start",
        id: "srvtoolu_active",
        toolName: "web_fetch",
        providerExecuted: true,
      },
      { type: "tool-input-delta", id: "srvtoolu_active", delta: '{"url":"https://a.test"}' },
      { type: "tool-input-end", id: "srvtoolu_active" },
      {
        type: "tool-result",
        toolCallId: "srvtoolu_active",
        toolName: "web_fetch",
        result: { type: "web_fetch_result", url: "https://a.test", partial: true },
        providerExecuted: true,
        preliminary: true,
      },
      { type: "finish", finishReason: "stop", totalUsage: null },
    ];

    await processStream(
      createRuntimeStreamSource(() => createMockResult(parts)),
      state,
      controller,
      encoder,
      "t",
      {
        streamLifecycleMode: "active",
        providerExecutedToolNames: ["web_fetch"],
      },
      undefined,
    );

    assertEquals(events.filter((event) => event.type === "tool-output-error"), [{
      type: "tool-output-error",
      toolCallId: "srvtoolu_active",
      errorText:
        'Provider-executed tool "web_fetch" returned no result before the model turn ended.',
      providerExecuted: true,
    }]);
    assertEquals(state.toolCalls.get("srvtoolu_active")?.inputAvailable, true);
    assertEquals(state.toolResults, []);
  });

  it("finalizes an unresolved provider tool call when the stream throws", async () => {
    const { events, controller, encoder } = createSSECollector();
    const state = createStreamState();

    const result = createGeneratorResult(async function* () {
      yield {
        type: "tool-input-start",
        id: "srvtoolu_11",
        toolName: "web_fetch",
        providerExecuted: true,
      };
      yield { type: "tool-input-delta", id: "srvtoolu_11", delta: '{"url":"https://a.test"}' };
      yield { type: "tool-input-end", id: "srvtoolu_11" };
      throw new Error("provider stream failed");
    });

    await assertRejects(
      () =>
        processStream(result, state, controller, encoder, "t", {
          providerExecutedToolNames: ["web_fetch"],
        }),
      Error,
      "provider stream failed",
    );

    assertEquals(
      events.filter((event) => event.type === "tool-output-error").map((event) => event.toolCallId),
      ["srvtoolu_11"],
    );
  });
});

// The replay relay writes a PUBLIC RunError, so
// a non-provider failure must not carry its own message across. A persistence
// error can contain a database URL or an internal path, which AGENTS.md forbids
// in user-facing output.
describe("resolveRelayableExecutionFailure", () => {
  it("preserves only the registered final-request budget failure across public boundaries", () => {
    const budget = AGENT_CONTEXT_WINDOW_EXCEEDED.create({
      detail: "Private request details must not cross the public stream boundary",
    });
    const expected = {
      type: "error" as const,
      error: AGENT_CONTEXT_WINDOW_EXCEEDED.title,
      code: "AGENT_CONTEXT_WINDOW_EXCEEDED",
    };
    assertEquals(resolveRuntimeExecutionErrorEvent(budget), expected);
    assertEquals(resolveRuntimeStreamErrorEvent(budget), expected);
    assertEquals(resolveRelayableExecutionFailure(budget), {
      message: expected.error,
      code: expected.code,
    });
    assertStrictEquals(resolveRelayableExecutionFailure(new Error(budget.message)), undefined);
    assertStrictEquals(
      resolveRelayableExecutionFailure({
        slug: AGENT_CONTEXT_WINDOW_EXCEEDED.slug,
        code: expected.code,
        message: budget.message,
      }),
      undefined,
    );
  });

  it("withholds a non-provider failure's message from the relay", () => {
    const persistenceFailure = new Error(
      "finalize failed: postgres://user:pw@db.internal:5432/veryfront timed out",
    );

    // The SSE fallback path may still show it; the relay may not.
    assertEquals(
      resolveRuntimeExecutionErrorEvent(persistenceFailure).error,
      "finalize failed: postgres://user:pw@db.internal:5432/veryfront timed out",
    );
    assertStrictEquals(resolveRelayableExecutionFailure(persistenceFailure), undefined);
  });

  it("relays a curated provider terminal error", () => {
    const truncated = new ProviderOutputTruncatedError({
      provider: "anthropic",
      status: 200,
      message: "anthropic request failed: provider output truncated at the max output token limit",
      retryable: false,
    });
    const relayed = resolveRelayableExecutionFailure(createRuntimeProviderStreamFailure(truncated));

    // The whole point of #1467: the real classified cause reaches the run error.
    assertEquals(relayed?.code, "PROVIDER_OUTPUT_TRUNCATED");
  });

  it("reports a rejected successful provider stream as a stream protocol error", () => {
    for (const provider of ["openai", "anthropic", "google", "mistral"] as const) {
      const rejected = new ProviderStreamProtocolError({
        provider,
        status: 200,
        message: `${provider} request failed: invalid successful stream (private-provider-event)`,
        retryable: false,
      });
      const failure = createRuntimeProviderStreamFailure(rejected);

      assertEquals(resolveRuntimeExecutionErrorEvent(failure), {
        type: "error",
        error:
          "The model provider returned a response stream that does not follow its protocol. Run the agent again, or choose a different model.",
        code: "PROVIDER_STREAM_PROTOCOL_ERROR",
      });
      assertEquals(
        resolveRelayableExecutionFailure(failure)?.code,
        "PROVIDER_STREAM_PROTOCOL_ERROR",
      );
    }
  });

  it("keeps an unclassified successful-status provider failure generic", () => {
    const unclassified = new ProviderRequestError({
      provider: "openai",
      status: 200,
      message: "openai request failed: private detail",
      retryable: false,
    });

    assertEquals(
      resolveRuntimeExecutionErrorEvent(createRuntimeProviderStreamFailure(unclassified)),
      { type: "error", error: "Provider stream failed" },
    );
  });

  it("names the status of a rejected model request instead of a bare stream failure", async () => {
    // A delegated child agent reports this event back to its parent as the tool
    // result, so a provider 400 must not reach the parent as "Provider stream failed".
    const rejected = await buildProviderError(
      "anthropic",
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Private provider wording <REDACTED> <PROMPT>",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    );
    const failure = createRuntimeProviderStreamFailure(rejected);
    const event = resolveRuntimeExecutionErrorEvent(failure);

    assertEquals(event, {
      type: "error",
      error: "The model provider rejected the request with HTTP 400 (invalid_request_error).",
      code: "PROVIDER_REQUEST_REJECTED",
    }, "the delegated tool result names the status and the safe cause");
    assertEquals(
      JSON.stringify(event).includes("<REDACTED>"),
      false,
      "provider wording stays private",
    );
    assertEquals(JSON.stringify(event).includes("<PROMPT>"), false, "the prompt stays private");
    assertEquals(
      resolveRelayableExecutionFailure(failure)?.code,
      "PROVIDER_REQUEST_REJECTED",
      "the run error relays the classified cause",
    );
  });

  it("relays the gateway credit limit kind on both provider paths", async () => {
    for (const kind of ["account_balance", "agent_run", "provider_spend"] as const) {
      const providerError = await buildProviderError(
        "openai",
        new Response(
          JSON.stringify({
            slug: "insufficient-credits",
            // Only the kind may cross: the rest of a gateway `limit` body is private.
            limit: { kind, remaining: 0, accountId: "acct_private" },
          }),
          { status: 402, headers: { "content-type": "application/json" } },
        ),
      );
      const expected = {
        message: "Insufficient AI credits",
        code: "INSUFFICIENT_CREDITS",
        limit: { kind },
      } as const;

      assertEquals(
        resolveRelayableExecutionFailure(createRuntimeProviderStreamFailure(providerError)),
        expected,
        "a wrapped provider stream failure relays the kind",
      );
      assertEquals(
        resolveRelayableExecutionFailure(
          new StreamLifecycleFailure({
            code: "PROVIDER_TERMINAL_ERROR",
            providerCode: "INSUFFICIENT_CREDITS",
            providerLimit: { kind },
            phase: "streaming",
            source: "provider",
            retryable: false,
            publicMessage: "Insufficient AI credits",
          }),
        ),
        expected,
        "a lifecycle failure relays the kind",
      );
    }
  });

  it("relays no limit key when the credit error names no limit", async () => {
    const providerError = await buildProviderError(
      "openai",
      new Response(JSON.stringify({ slug: "insufficient-credits" }), {
        status: 402,
        headers: { "content-type": "application/json" },
      }),
    );
    const expected = { message: "Insufficient AI credits", code: "INSUFFICIENT_CREDITS" } as const;

    assertEquals(
      resolveRelayableExecutionFailure(createRuntimeProviderStreamFailure(providerError)),
      expected,
    );
    assertEquals(
      resolveRelayableExecutionFailure(
        new StreamLifecycleFailure({
          code: "PROVIDER_TERMINAL_ERROR",
          providerCode: "INSUFFICIENT_CREDITS",
          phase: "streaming",
          source: "provider",
          retryable: false,
          publicMessage: "Insufficient AI credits",
        }),
      ),
      expected,
    );
  });
});

describe("native provider authentication failures", () => {
  it("projects private provider stream causes to curated SSE and replay errors", () => {
    for (const status of [401, 403]) {
      const cause = new ProviderRequestError({
        provider: "anthropic",
        status,
        retryable: false,
        message: "Private provider diagnostic <TOKEN>",
      });
      const error = createRuntimeProviderStreamFailure(cause);
      assertEquals(resolveRuntimeExecutionErrorEvent(error), {
        type: "error",
        code: "agent-provider-auth-error",
        error: "Agent provider authentication failed",
      });
      assertEquals(resolveRelayableExecutionFailure(error), {
        code: "agent-provider-auth-error",
        message: "Agent provider authentication failed",
      });
      assertEquals(Object.keys(error).includes("cause"), false);
      assertEquals(cause.retryable, false);
    }
  });
});

describe("stream first-token timing", () => {
  function createRecordingSpan(): { span: Span; attributes: Record<string, unknown> } {
    const attributes: Record<string, unknown> = {};
    const span: Span = {
      setAttribute(key, value) {
        attributes[key] = value;
        return span;
      },
      setAttributes(values) {
        Object.assign(attributes, values);
        return span;
      },
      setStatus() {
        return span;
      },
      recordException() {},
      addEvent() {
        return span;
      },
      end() {},
      spanContext(): SpanContext {
        return {
          traceId: "00000000000000000000000000000003",
          spanId: "0000000000000003",
          traceFlags: 1,
        };
      },
      updateName() {},
    };
    setGlobalTracerProvider({
      getTracer() {
        return {
          startSpan() {
            return span;
          },
          startActiveSpan<T>(
            _name: string,
            optionsOrFn:
              | { kind?: number; attributes?: Record<string, AttributeValue> }
              | ((span: Span) => T),
            contextOrFn?: unknown,
            fn?: (span: Span) => T,
          ): T {
            if (typeof optionsOrFn === "function") return optionsOrFn(span);
            if (typeof contextOrFn === "function") return (contextOrFn as (span: Span) => T)(span);
            return fn!(span);
          },
        };
      },
    });
    return { span, attributes };
  }

  function assertFirstTokenTiming(attributes: Record<string, unknown>, mode: string): void {
    const timeToFirstToken = attributes["gen_ai.server.time_to_first_token"];
    assertEquals(
      typeof timeToFirstToken,
      "number",
      `${mode} mode records the seconds to the first generated token`,
    );
    assert(
      (timeToFirstToken as number) >= 0,
      `${mode} mode records a non-negative time to first token`,
    );
    const timeToFirstChunk = attributes["stream.time_to_first_chunk_ms"];
    assertEquals(
      typeof timeToFirstChunk,
      "number",
      `${mode} mode records the milliseconds to the first stream chunk`,
    );
    assert(
      (timeToFirstChunk as number) >= 0,
      `${mode} mode records a non-negative time to first chunk`,
    );
  }

  it("records the time to the first token on the legacy model span", async () => {
    const { attributes } = createRecordingSpan();
    const { controller, encoder } = createSSECollector();

    await processStream(
      createRuntimeStreamSource(() =>
        createMockResult([
          { type: "text-delta", text: "hello" },
          { type: "finish", finishReason: "stop", totalUsage: null },
        ])
      ),
      createStreamState(),
      controller,
      encoder,
      "text-1",
      { traceSpanName: "chat openai/gpt-5.4" },
    );

    assertFirstTokenTiming(attributes, "legacy");
  });

  it("records the time to the first token on the active model span", async () => {
    const { attributes } = createRecordingSpan();
    const { controller, encoder } = createSSECollector();

    await processStream(
      createRuntimeStreamSource(() =>
        createMockResult([
          { type: "text-delta", text: "hello" },
          { type: "finish", finishReason: "stop", totalUsage: null },
        ])
      ),
      createStreamState(),
      controller,
      encoder,
      "text-1",
      { streamLifecycleMode: "active", traceSpanName: "chat openai/gpt-5.4" },
    );

    assertFirstTokenTiming(attributes, "active");
  });

  it("records a reasoning delta as the first token", async () => {
    const { attributes } = createRecordingSpan();
    const { controller, encoder } = createSSECollector();

    await processStream(
      createRuntimeStreamSource(() =>
        createMockResult([
          { type: "reasoning-start", id: "r1" },
          { type: "reasoning-delta", id: "r1", delta: "thinking" },
          { type: "finish", finishReason: "stop", totalUsage: null },
        ])
      ),
      createStreamState(),
      controller,
      encoder,
      "text-1",
      { traceSpanName: "chat openai/gpt-5.4" },
    );

    assertFirstTokenTiming(attributes, "legacy reasoning");
  });

  it("records the first chunk but no first token when the model emits none", async () => {
    const { attributes } = createRecordingSpan();
    const { controller, encoder } = createSSECollector();

    await processStream(
      createRuntimeStreamSource(() =>
        createMockResult([
          { type: "finish", finishReason: "stop", totalUsage: null },
        ])
      ),
      createStreamState(),
      controller,
      encoder,
      "text-1",
      { traceSpanName: "chat openai/gpt-5.4" },
    );

    assertEquals(typeof attributes["stream.time_to_first_chunk_ms"], "number");
    assertEquals(attributes["gen_ai.server.time_to_first_token"], undefined);
  });

  it("records the first chunk of an active stream that yields no frame", async () => {
    const { attributes } = createRecordingSpan();
    const { controller, encoder } = createSSECollector();

    // A provider error settles the outcome without yielding a lifecycle frame,
    // so the measurement has to come from the raw provider part.
    await assertRejects(() =>
      processStream(
        createRuntimeStreamSource(() =>
          createMockResult([
            { type: "error", error: new Error("provider refused the stream") },
          ])
        ),
        createStreamState(),
        controller,
        encoder,
        "text-1",
        { streamLifecycleMode: "active", traceSpanName: "chat openai/gpt-5.4" },
      )
    );

    assertEquals(typeof attributes["stream.time_to_first_chunk_ms"], "number");
    assertEquals(attributes["gen_ai.server.time_to_first_token"], undefined);
  });

  it("does not count an empty active-mode delta as the first token", async () => {
    const { attributes } = createRecordingSpan();
    const { controller, encoder } = createSSECollector();

    await processStream(
      createRuntimeStreamSource(() =>
        createMockResult([
          { type: "text-delta", text: "" },
          { type: "finish", finishReason: "stop", totalUsage: null },
        ])
      ),
      createStreamState(),
      controller,
      encoder,
      "text-1",
      { streamLifecycleMode: "active", traceSpanName: "chat openai/gpt-5.4" },
    );

    assertEquals(typeof attributes["stream.time_to_first_chunk_ms"], "number");
    assertEquals(attributes["gen_ai.server.time_to_first_token"], undefined);
  });

  it("does not count an empty legacy-mode delta as the first token", async () => {
    const { attributes } = createRecordingSpan();
    const { controller, encoder } = createSSECollector();

    await processStream(
      createRuntimeStreamSource(() =>
        createMockResult([
          { type: "text-delta", text: "" },
          { type: "reasoning-delta", id: "r1", delta: "" },
          { type: "finish", finishReason: "stop", totalUsage: null },
        ])
      ),
      createStreamState(),
      controller,
      encoder,
      "text-1",
      { traceSpanName: "chat openai/gpt-5.4" },
    );

    assertEquals(typeof attributes["stream.time_to_first_chunk_ms"], "number");
    assertEquals(attributes["gen_ai.server.time_to_first_token"], undefined);
  });
});

describe("operator codes for run failures without a public code", () => {
  let capture: OperatorFailureCapture | undefined;
  afterEach(() => capture?.restore());

  function callerRunErrors(event: Record<string, unknown>) {
    return mapRuntimeStreamEventToAgUiEvents(createAgUiEncoderState(), event as never)
      .filter(({ event: type }) => type === "RunError")
      .map(({ payload }) => {
        // Timing stamps vary per call; the caller-visible error is everything else.
        const { elapsedMs: _elapsedMs, emittedAt: _emittedAt, timestamp: _timestamp, ...error } =
          payload as Record<string, unknown>;
        return error;
      });
  }

  it("gives an unrecognized provider failure a code that callers never see", () => {
    capture = captureOperatorFailureCodes();
    const privateDetail = "upstream said PRIVATE_DETAIL_TOKEN";
    const event = resolveRuntimeExecutionErrorEvent(
      createRuntimeProviderStreamFailure(new Error(privateDetail)),
    );

    assertEquals(event, { type: "error", error: "Provider stream failed" });
    assertEquals(callerRunErrors(event), [{ message: "Provider stream failed" }]);
    assertEquals(capture.codes(), ["PROVIDER_FAILURE_UNCLASSIFIED"]);
    assertEquals(JSON.stringify(capture.logs).includes("PROVIDER_FAILURE_UNCLASSIFIED"), true);
    assertEquals(JSON.stringify(capture).includes("PRIVATE_DETAIL_TOKEN"), false);
  });

  it("gives the fallback a code chosen from the error class, not its text", () => {
    capture = captureOperatorFailureCodes();
    const event = resolveRuntimeExecutionErrorEvent(new Error("NOT_A_CODE_FROM_TEXT"));

    assertEquals(event, { type: "error", error: "NOT_A_CODE_FROM_TEXT" });
    assertEquals(callerRunErrors(event), [{ message: "NOT_A_CODE_FROM_TEXT" }]);
    assertEquals(capture.codes(), ["RUNTIME_FAILURE_UNCLASSIFIED"]);
  });

  it("gives an unconfigured tool failure its own code", () => {
    capture = captureOperatorFailureCodes();
    const error = new UnknownConfiguredToolsError("Unknown tools: private_tool");

    const expected = { type: "error", error: "An agent tool is not configured correctly." };
    assertEquals(resolveRuntimeExecutionErrorEvent(error), expected);
    assertEquals(resolveRuntimeStreamErrorEvent(error), expected);
    assertEquals(callerRunErrors(expected), [{ message: expected.error }]);
    assertEquals(capture.codes(), ["AGENT_TOOLS_NOT_CONFIGURED", "AGENT_TOOLS_NOT_CONFIGURED"]);
    assertEquals(JSON.stringify(capture).includes("private_tool"), false);
  });

  it("labels an unrecognized provider error part as a provider failure", async () => {
    capture = captureOperatorFailureCodes();
    const { events, controller, encoder } = createSSECollector();
    const result = createMockResult([
      { type: "error", error: new Error("Provider timeout") },
      { type: "finish", finishReason: "error", totalUsage: null },
    ]);

    await processStream(result, createStreamState(), controller, encoder, "t");

    assertEquals(events, [{ type: "error", error: "Provider timeout" }]);
    assertEquals(capture.codes(), ["PROVIDER_FAILURE_UNCLASSIFIED"]);
  });

  it("records nothing for a failure that already carries a public code", () => {
    capture = captureOperatorFailureCodes();
    const event = resolveRuntimeExecutionErrorEvent(new RuntimeEmptyResponseError());

    assertEquals(typeof event.code, "string");
    assertEquals(capture.codes(), []);
  });

  function lifecycleFailure(
    code: string,
    extra: { providerCode?: string } = {},
  ): StreamLifecycleFailure {
    return new StreamLifecycleFailure({
      code: code as never,
      phase: "streaming",
      source: "provider",
      retryable: false,
      publicMessage: "The model stream ended unexpectedly",
      ...extra,
    });
  }

  it("gives a lifecycle failure without a public code its lifecycle code", () => {
    for (
      const code of [
        "TOOL_INPUT_TIMEOUT",
        "TOOL_INPUT_INCOMPLETE",
        "STREAM_ATTEMPT_TIMEOUT",
        "PROTOCOL_VIOLATION",
        "PROVIDER_STREAM_ERROR",
        "PROVIDER_TERMINAL_ERROR",
      ]
    ) {
      capture = captureOperatorFailureCodes();
      const error = lifecycleFailure(code);

      const event = resolveRuntimeExecutionErrorEvent(error);
      const relayed = resolveRelayableExecutionFailure(error);

      assertEquals(event, { type: "error", error: "The model stream ended unexpectedly" });
      assertEquals(relayed, { message: "The model stream ended unexpectedly" });
      assertEquals(callerRunErrors(event), [{ message: "The model stream ended unexpectedly" }]);
      // The stream path resolves both the SSE event and the relay failure; it records once.
      assertEquals(capture.codes(), [code]);
      capture.restore();
    }
  });

  it("records nothing for a lifecycle failure that already carries a public code", () => {
    capture = captureOperatorFailureCodes();
    resolveRuntimeExecutionErrorEvent(lifecycleFailure("FIRST_PROGRESS_TIMEOUT"));
    resolveRuntimeExecutionErrorEvent(
      lifecycleFailure("PROVIDER_TERMINAL_ERROR", { providerCode: "PROVIDER_RATE_LIMITED" }),
    );

    assertEquals(capture.codes(), []);
  });

  it("does not record a lifecycle code outside the platform set", () => {
    capture = captureOperatorFailureCodes();
    const event = resolveRuntimeStreamErrorEvent(lifecycleFailure("INJECTED_CODE"));

    assertEquals(event, { type: "error", error: "The model stream ended unexpectedly" });
    assertEquals(capture.codes(), ["RUNTIME_FAILURE_UNCLASSIFIED"]);
  });
});
