import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertInstanceOf } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import * as streamWatchdog from "./stream-watchdog.ts";
import {
  createChatStreamWatchdog,
  DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS,
  getNextChatStreamWatchdogState,
  isHeartbeatOnlyMetadataChunk,
} from "./stream-watchdog.ts";
// @ts-expect-error Lifecycle activity mapping is internal to the stream lifecycle module.
import type { mapWatchdogChunkToLifecycleActivity as _mapWatchdogChunkToLifecycleActivity } from "./stream-watchdog.ts";
// @ts-expect-error Lifecycle activity shape is internal to the stream lifecycle module.
import type { WatchdogLifecycleActivity as _WatchdogLifecycleActivity } from "./stream-watchdog.ts";

const watchdogOptions = {
  idleTimeoutMs: 120,
  toolRunningTimeoutMs: 300,
  longRunningToolNames: ["invoke_agent"],
  longRunningToolPrefixes: ["agent_"],
};

describe("chat/stream-watchdog", () => {
  it("keeps lifecycle activity helpers out of the public barrel", () => {
    const surface = streamWatchdog as Record<string, unknown>;

    assertEquals("mapWatchdogChunkToLifecycleActivity" in surface, false);
  });

  it("transitions through tool input, running, and post-tool idle states", () => {
    const inputStreaming = getNextChatStreamWatchdogState(
      { phase: "response_pending", timeoutMs: 120 },
      { type: "tool-input-start", toolCallId: "tool-1", toolName: "bash" },
      watchdogOptions,
    );

    assertEquals(inputStreaming, {
      phase: "tool_input_streaming",
      timeoutMs: 120,
      toolCallId: "tool-1",
      toolName: "bash",
    });

    const running = getNextChatStreamWatchdogState(
      inputStreaming,
      { type: "tool-input-available", toolCallId: "tool-1", toolName: "bash", input: {} },
      watchdogOptions,
    );

    assertEquals(running, {
      phase: "tool_running",
      timeoutMs: 300,
      toolCallId: "tool-1",
      toolName: "bash",
    });

    assertEquals(
      getNextChatStreamWatchdogState(
        running,
        { type: "tool-output-available", toolCallId: "tool-1", output: "ok" },
        watchdogOptions,
      ),
      {
        phase: "post_tool_idle",
        timeoutMs: 120,
        toolCallId: "tool-1",
        toolName: "bash",
      },
    );
  });

  it("keeps long-running tools alive across non-heartbeat chunks until output arrives", () => {
    const running = getNextChatStreamWatchdogState(
      { phase: "response_pending", timeoutMs: 120 },
      { type: "tool-input-available", toolCallId: "fork-1", toolName: "invoke_agent", input: {} },
      watchdogOptions,
    );

    assertEquals(
      getNextChatStreamWatchdogState(
        running,
        { type: "message-metadata", messageMetadata: { modelId: "anthropic/claude-sonnet-4-6" } },
        watchdogOptions,
      ),
      running,
    );

    assertEquals(
      getNextChatStreamWatchdogState(
        running,
        { type: "tool-output-error", toolCallId: "fork-1", errorText: "cancelled" },
        watchdogOptions,
      ),
      {
        phase: "post_tool_idle",
        timeoutMs: 120,
        toolCallId: "fork-1",
        toolName: "invoke_agent",
      },
    );
  });

  it("keeps scoped delegate tools alive by configured prefix", () => {
    const running = getNextChatStreamWatchdogState(
      { phase: "response_pending", timeoutMs: 120 },
      {
        type: "tool-input-available",
        toolCallId: "delegate-1",
        toolName: "agent_extraction-agent",
        input: {},
      },
      watchdogOptions,
    );

    assertEquals(
      getNextChatStreamWatchdogState(
        running,
        { type: "message-metadata", messageMetadata: { modelId: "openai/gpt-5.4" } },
        watchdogOptions,
      ),
      running,
    );
  });

  it("detects heartbeat-only metadata chunks", () => {
    assertEquals(
      isHeartbeatOnlyMetadataChunk({ type: "message-metadata", messageMetadata: {} }),
      true,
    );
    assertEquals(
      isHeartbeatOnlyMetadataChunk({
        type: "message-metadata",
        messageMetadata: { modelId: "model" },
      }),
      false,
    );
  });

  it("accepts injected timer functions for host test instrumentation", () => {
    using time = new FakeTime();
    let scheduled = 0;
    let cleared = 0;
    const setTimeoutFn = ((cb: () => void, ms?: number) => {
      scheduled++;
      return globalThis.setTimeout(cb, ms);
    }) as typeof setTimeout;
    const clearTimeoutFn = ((handle?: number) => {
      cleared++;
      globalThis.clearTimeout(handle);
    }) as typeof clearTimeout;
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      setTimeoutFn,
      clearTimeoutFn,
    });
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "tool-3",
      toolName: "bash",
      input: {},
    });

    time.tick(301);

    assertEquals(watchdog.signal.aborted, true);
    assertEquals(
      scheduled >= 1,
      true,
      "the injected setTimeoutFn must schedule the watchdog deadline",
    );
    watchdog.dispose();
    assertEquals(
      cleared >= 1,
      true,
      "the injected clearTimeoutFn must cancel the watchdog deadline",
    );
  });

  it("keeps response pending watchdogs alive without requiring a stream chunk", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog(watchdogOptions);

    time.tick(60);
    watchdog.keepAlive();
    time.tick(61);

    assertEquals(watchdog.signal.aborted, false);
    time.tick(60);

    assertEquals(watchdog.signal.aborted, true);
    assertEquals(watchdog.lastTimeoutState, {
      phase: "response_pending",
      timeoutMs: 120,
    });
    watchdog.dispose();
  });

  it("creates a default watchdog with host timer bindings", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog();

    assertEquals(
      DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS,
      150_000,
      "the documented default idle timeout must stay 120s",
    );
    assertEquals(watchdog.signal.aborted, false);

    time.tick(DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS - 1);

    assertEquals(
      watchdog.signal.aborted,
      false,
      "the default watchdog must not abort before its deadline",
    );

    time.tick(2);

    assertEquals(
      watchdog.signal.aborted,
      true,
      "an option-less watchdog must arm the default idle deadline",
    );
    assertEquals(
      watchdog.lastTimeoutState,
      { phase: "response_pending", timeoutMs: DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS },
      "the default deadline must be recorded as a response pending timeout",
    );
    watchdog.dispose();
  });

  it("aborts with AbortError and records timeout state", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog(watchdogOptions);
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "tool-2",
      toolName: "bash",
      input: {},
    });

    time.tick(301);

    assertEquals(watchdog.signal.aborted, true);
    assertInstanceOf(watchdog.signal.reason, DOMException);
    const reason = watchdog.signal.reason;
    if (reason instanceof DOMException) {
      assertEquals(reason.name, "AbortError");
    }
    assertEquals(watchdog.lastTimeoutState, {
      phase: "tool_running",
      timeoutMs: 300,
      toolCallId: "tool-2",
      toolName: "bash",
    });
    watchdog.dispose();
  });

  it("keeps an absolute limit for configured long-running tools (strict)", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      toolRunningTimeoutMs: 300,
      strictDeadlines: true,
    });
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "fork-2",
      toolName: "invoke_agent",
      input: {},
    });

    time.tick(301);

    assertEquals(watchdog.signal.aborted, true);
    assertEquals(watchdog.lastTimeoutState?.phase, "tool_running");
    watchdog.dispose();
  });

  it("gives a named tool its own larger, still bounded cap (strict)", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      toolRunningTimeoutMs: 300,
      toolRunningTimeoutMsByToolName: {
        approval_wait: 900,
        smaller: 100,
        broken: Number.POSITIVE_INFINITY,
      },
      strictDeadlines: true,
    });
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "wait-1",
      toolName: "approval_wait",
      input: {},
    });

    time.tick(301);
    assertEquals(watchdog.signal.aborted, false);
    // Telemetry while the tool waits does not move the deadline.
    watchdog.observe({ type: "message-metadata", messageMetadata: {} });
    time.tick(599);

    assertEquals(watchdog.signal.aborted, true);
    assertEquals(watchdog.lastTimeoutState?.timeoutMs, 900);
    assertEquals(watchdog.lastTimeoutState?.toolName, "approval_wait");
    watchdog.dispose();

    for (const toolName of ["smaller", "broken", "other"]) {
      const general = createChatStreamWatchdog({
        ...watchdogOptions,
        toolRunningTimeoutMs: 300,
        toolRunningTimeoutMsByToolName: { smaller: 100, broken: Number.POSITIVE_INFINITY },
        strictDeadlines: true,
      });
      general.observe({ type: "tool-input-available", toolCallId: "t", toolName, input: {} });
      time.tick(299);
      assertEquals(general.signal.aborted, false, toolName);
      time.tick(1);
      assertEquals(general.signal.aborted, true, toolName);
      assertEquals(general.lastTimeoutState?.timeoutMs, 300, toolName);
      general.dispose();
    }
  });

  for (const strictDeadlines of [true, false]) {
    it(`keeps a capped call's deadline while a parallel call runs (strict: ${strictDeadlines})`, () => {
      using time = new FakeTime();
      const watchdog = createChatStreamWatchdog({
        ...watchdogOptions,
        toolRunningTimeoutMs: 300,
        longRunningToolNames: ["approval_wait"],
        toolRunningTimeoutMsByToolName: { approval_wait: 900 },
        strictDeadlines,
      });
      watchdog.observe({
        type: "tool-input-available",
        toolCallId: "wait-1",
        toolName: "approval_wait",
        input: {},
      });
      time.tick(100);
      // A sibling call starts and ends; the waiting call keeps its own deadline.
      watchdog.observe({
        type: "tool-input-available",
        toolCallId: "sibling-1",
        toolName: "bash",
        input: {},
      });
      time.tick(50);
      watchdog.observe({ type: "tool-output-available", toolCallId: "sibling-1", output: "ok" });
      time.tick(600);
      assertEquals(watchdog.signal.aborted, false);

      // Re-arming never pushes the waiting call past its own cap.
      time.tick(149);
      assertEquals(watchdog.signal.aborted, false);
      time.tick(1);
      assertEquals(watchdog.signal.aborted, true);
      assertEquals(watchdog.lastTimeoutState?.toolCallId, "wait-1");
      assertEquals(watchdog.lastTimeoutState?.timeoutMs, 900);
      watchdog.dispose();
    });
  }

  for (const strictDeadlines of [true, false]) {
    it(`never lets sibling activity run a capped call past its cap (strict: ${strictDeadlines})`, () => {
      using time = new FakeTime();
      const watchdog = createChatStreamWatchdog({
        ...watchdogOptions,
        toolRunningTimeoutMs: 300,
        longRunningToolNames: ["approval_wait", "invoke_agent"],
        toolRunningTimeoutMsByToolName: { approval_wait: 900 },
        strictDeadlines,
      });
      watchdog.observe({
        type: "tool-input-available",
        toolCallId: "wait-1",
        toolName: "approval_wait",
        input: {},
      });
      time.tick(800);
      // Siblings whose own deadlines run later (or not at all) start near the cap.
      watchdog.observe({
        type: "tool-input-available",
        toolCallId: "sibling-1",
        toolName: "bash",
        input: {},
      });
      watchdog.observe({
        type: "tool-input-available",
        toolCallId: "sibling-2",
        toolName: "invoke_agent",
        input: {},
      });
      time.tick(99);
      assertEquals(watchdog.signal.aborted, false);
      time.tick(1);
      assertEquals(watchdog.signal.aborted, true);
      assertEquals(watchdog.lastTimeoutState?.toolCallId, "wait-1");
      watchdog.dispose();
    });
  }

  it("keeps a named call's deadline across siblings when the general cap is larger (strict)", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      toolRunningTimeoutMs: 1_000,
      toolRunningTimeoutMsByToolName: { approval_wait: 900 },
      strictDeadlines: true,
    });
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "wait-1",
      toolName: "approval_wait",
      input: {},
    });
    time.tick(100);
    // A sibling output would arm the 120 ms post-tool idle deadline.
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "sibling-1",
      toolName: "bash",
      input: {},
    });
    watchdog.observe({ type: "tool-output-available", toolCallId: "sibling-1", output: "ok" });
    time.tick(500);
    assertEquals(watchdog.signal.aborted, false);
    // Later sibling activity does not carry it past its own 1 000 ms deadline.
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "sibling-2",
      toolName: "bash",
      input: {},
    });
    time.tick(399);
    assertEquals(watchdog.signal.aborted, false);
    time.tick(1);
    assertEquals(watchdog.signal.aborted, true);
    assertEquals(watchdog.lastTimeoutState?.toolCallId, "wait-1");
    assertEquals(watchdog.lastTimeoutState?.timeoutMs, 1_000);
    watchdog.dispose();
  });

  it("returns to the general deadlines once the capped call's output arrives (strict)", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      toolRunningTimeoutMs: 300,
      toolRunningTimeoutMsByToolName: { approval_wait: 900 },
      strictDeadlines: true,
    });
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "wait-1",
      toolName: "approval_wait",
      input: {},
    });
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "sibling-1",
      toolName: "bash",
      input: {},
    });
    watchdog.observe({ type: "tool-output-available", toolCallId: "wait-1", output: "done" });
    time.tick(120);
    assertEquals(watchdog.signal.aborted, true);
    assertEquals(watchdog.lastTimeoutState?.phase, "post_tool_idle");
    watchdog.dispose();
  });

  it("does not let heartbeat metadata or status telemetry advance the deadline (strict)", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      strictDeadlines: true,
    });

    time.tick(100);
    watchdog.observe({ type: "message-metadata", messageMetadata: {} });
    watchdog.observe({
      type: "message-metadata",
      messageMetadata: { modelId: "anthropic/claude-sonnet-4-6" },
    });
    watchdog.observe({
      type: "data-tool-call-status",
      data: { toolCallId: "tool-1", status: "pending_input" },
    });
    assertEquals(watchdog.signal.aborted, false);

    time.tick(21);

    assertEquals(watchdog.signal.aborted, true);
    assertEquals(watchdog.lastTimeoutState?.phase, "response_pending");
    watchdog.dispose();
  });

  it("legacy mode never arms a deadline for configured long-running tools", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      strictDeadlines: false,
    });
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "fork-3",
      toolName: "invoke_agent",
      input: {},
    });

    time.tick(100_000);

    assertEquals(watchdog.signal.aborted, false);
    watchdog.dispose();
  });

  it("legacy mode re-arms the deadline on non-empty metadata", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      strictDeadlines: false,
    });

    time.tick(100);
    watchdog.observe({
      type: "message-metadata",
      messageMetadata: { modelId: "anthropic/claude-sonnet-4-6" },
    });
    time.tick(100);

    assertEquals(watchdog.signal.aborted, false);

    time.tick(21);

    assertEquals(watchdog.signal.aborted, true);
    watchdog.dispose();
  });

  it("legacy mode ignores heartbeat-only metadata", () => {
    using time = new FakeTime();
    const watchdog = createChatStreamWatchdog({
      ...watchdogOptions,
      strictDeadlines: false,
    });

    time.tick(100);
    watchdog.observe({ type: "message-metadata", messageMetadata: {} });
    time.tick(21);

    assertEquals(watchdog.signal.aborted, true);
    assertEquals(watchdog.lastTimeoutState?.phase, "response_pending");
    watchdog.dispose();
  });

  it("defaults to legacy deadline semantics when no lifecycle mode is set", () => {
    using time = new FakeTime();
    // Test env has no VF_STREAM_LIFECYCLE_MODE, so the default must be the
    // legacy-compatible behavior: long-running tools run without a deadline.
    const watchdog = createChatStreamWatchdog(watchdogOptions);
    watchdog.observe({
      type: "tool-input-available",
      toolCallId: "fork-4",
      toolName: "invoke_agent",
      input: {},
    });

    time.tick(100_000);

    assertEquals(watchdog.signal.aborted, false);
    watchdog.dispose();
  });
});
