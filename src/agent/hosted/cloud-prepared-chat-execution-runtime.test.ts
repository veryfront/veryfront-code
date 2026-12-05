import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { createChatStreamWatchdog } from "#veryfront/chat/stream-watchdog.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { AGENT_DELEGATE_TOOL_PREFIX } from "../runtime/agent-delegation-names.ts";
import type { AgentTraceAttributes } from "./trace-attributes.ts";
import type { HostedAgentRunTracer } from "./agent-run-lifecycle.ts";
import {
  createVeryfrontCloudPreparedHostedChatExecutionRuntimeOptions,
  resolveVeryfrontCloudChatStreamWatchdogOptions,
  VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_ENV,
  VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_ENV,
} from "./cloud-prepared-chat-execution-runtime.ts";

function createTracer(): HostedAgentRunTracer {
  return {
    startSpan: () => ({
      setAttributes: () => {},
      finish: () => {},
      withContext: (fn) => fn(),
    }),
  };
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    deleteEnv(key);
    return;
  }

  setEnv(key, value);
}

describe("agent/veryfront-cloud-prepared-hosted-chat-execution-runtime", () => {
  it("builds prepared execution runtime options with Veryfront Cloud provider defaults", () => {
    const tracer = createTracer();
    const logger = {
      error: () => {},
      warn: () => {},
    };
    const trace = async <TResult>(
      _operationName: string,
      operation: () => Promise<TResult>,
    ): Promise<TResult> => await operation();
    const traceStream = async <TResult>(operation: () => Promise<TResult>): Promise<TResult> =>
      await operation();
    const setActiveSpanAttributes = (_attributes: AgentTraceAttributes) => {};

    const options = createVeryfrontCloudPreparedHostedChatExecutionRuntimeOptions({
      apiUrl: "https://api.example.com",
      tracer,
      logger,
      trace,
      traceStream,
      setActiveSpanAttributes,
    });

    assertEquals(options.apiUrl, "https://api.example.com");
    assertStrictEquals(options.tracer, tracer);
    assertStrictEquals(options.logger, logger);
    assertStrictEquals(options.trace, trace);
    assertStrictEquals(options.traceStream, traceStream);
    assertStrictEquals(options.setActiveSpanAttributes, setActiveSpanAttributes);
    assertEquals(options.resolveProvider("veryfront-cloud/openai/gpt-5.2"), "openai");
    assertEquals(typeof options.createRootStreamWatchdog, "function");
  });

  it("resolves a provider the package does not list instead of failing the run", () => {
    // The gateway routes any valid provider segment, so a hosted run on a
    // provider this package does not list must reach the runtime rather than
    // fail while the execution options are prepared.
    const options = createVeryfrontCloudPreparedHostedChatExecutionRuntimeOptions({
      apiUrl: "https://api.example.com",
      tracer: createTracer(),
      logger: { error: () => {}, warn: () => {} },
      trace: async (_operationName, operation) => await operation(),
      traceStream: async (operation) => await operation(),
      setActiveSpanAttributes: () => {},
    });

    assertEquals(options.resolveProvider("veryfront-cloud/acme-labs/mystery-1"), "acme-labs");
    assertEquals(options.resolveProvider("acme-labs/mystery-1"), "acme-labs");
  });

  it("default root stream watchdog exempts delegated child tools from the tool-running deadline", () => {
    const previousIdleTimeout = getEnv(VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_ENV);
    const previousToolTimeout = getEnv(VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_ENV);

    try {
      setEnv(VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_ENV, "50");
      setEnv(VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_ENV, "50");
      using time = new FakeTime();

      const options = createVeryfrontCloudPreparedHostedChatExecutionRuntimeOptions({
        apiUrl: "https://api.example.com",
        tracer: createTracer(),
      });
      const createRootStreamWatchdog = options.createRootStreamWatchdog;
      if (!createRootStreamWatchdog) {
        throw new Error("Expected a default root stream watchdog factory");
      }

      for (
        const toolName of [
          "invoke_agent",
          "veryfront__invoke_agent",
          `${AGENT_DELEGATE_TOOL_PREFIX}worker`,
          "user_agent_create",
          "veryfront__user_agent_create",
        ]
      ) {
        const watchdog = createRootStreamWatchdog();
        watchdog.observe({ type: "tool-input-available", toolCallId: "c1", toolName, input: {} });
        time.tick(60);
        assertEquals(
          watchdog.signal.aborted,
          false,
          `delegated tool ${toolName} must not trip the tool-running deadline`,
        );
        watchdog.dispose();
      }

      const watchdog = createRootStreamWatchdog();
      watchdog.observe({
        type: "tool-input-available",
        toolCallId: "c2",
        toolName: "sleep",
        input: {},
      });
      time.tick(60);
      assertEquals(
        watchdog.signal.aborted,
        true,
        "ordinary tools must abort after the env tool timeout",
      );
      assertEquals(
        watchdog.lastTimeoutState?.timeoutMs,
        50,
        "deadline must come from VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_MS",
      );
      watchdog.dispose();
    } finally {
      restoreEnv(VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_ENV, previousIdleTimeout);
      restoreEnv(VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_ENV, previousToolTimeout);
    }
  });

  it("preserves host-provided watchdog factories", () => {
    const createRootStreamWatchdog = () => createChatStreamWatchdog();

    const options = createVeryfrontCloudPreparedHostedChatExecutionRuntimeOptions({
      apiUrl: new URL("https://api.example.com"),
      tracer: createTracer(),
      createRootStreamWatchdog,
    });

    assertStrictEquals(options.createRootStreamWatchdog, createRootStreamWatchdog);
  });

  it("resolves chat stream watchdog timeouts from environment values", () => {
    assertEquals(
      resolveVeryfrontCloudChatStreamWatchdogOptions({
        VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_MS: "45000",
        VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_MS: "180000",
      }),
      {
        idleTimeoutMs: 45_000,
        toolRunningTimeoutMs: 180_000,
      },
    );
  });

  it("ignores invalid chat stream watchdog timeout environment values", () => {
    assertEquals(
      resolveVeryfrontCloudChatStreamWatchdogOptions({
        VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_MS: "0",
        VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_MS: "not-a-number",
      }),
      {},
    );
  });

  it("derives bootstrap watchdog timing from cloud stream timeout environment values", () => {
    const previousIdleTimeout = getEnv(VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_ENV);
    const previousToolTimeout = getEnv(VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_ENV);

    try {
      setEnv(VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_ENV, "30000");
      setEnv(VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_ENV, "600000");

      const options = createVeryfrontCloudPreparedHostedChatExecutionRuntimeOptions({
        apiUrl: "https://api.example.com",
        tracer: createTracer(),
      });

      assertEquals(options.streamBootstrapKeepaliveIntervalMs, 15_000);
      assertEquals(options.streamBootstrapTimeoutMs, 600_000);
    } finally {
      restoreEnv(VERYFRONT_CHAT_STREAM_IDLE_TIMEOUT_ENV, previousIdleTimeout);
      restoreEnv(VERYFRONT_CHAT_STREAM_TOOL_TIMEOUT_ENV, previousToolTimeout);
    }
  });
});
