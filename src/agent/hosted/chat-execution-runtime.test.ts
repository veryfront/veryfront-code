import { deleteEnv, getEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import "#veryfront/schemas/_test-setup.ts";
import { knowledgeDocumentSourceId } from "#veryfront/chat/knowledge-source-document.ts";
import { assertEquals, assertObjectMatch, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import type { ChatUiMessage, ChatUiMessageChunk, MessageMetadata } from "#veryfront/chat/types.ts";
import type { HostedAgentRunSpan, HostedAgentRunTracer } from "./agent-run-lifecycle.ts";
import {
  type ConversationRunChunkMirror,
  createHostedConversationRunChunkMirror,
} from "#veryfront/agent/conversation/run-chunk-mirror.ts";
import type { ConversationRunMirrorDisableReason } from "../conversation/run-mirror.ts";
import type {
  HostedChatRuntimeAgent,
  HostedChatRuntimeStreamInput,
  HostedChatRuntimeStreamResult,
  HostedChatRuntimeToUiMessageStreamOptions,
} from "./chat-runtime-contract.ts";
import type { HostedLifecycleTerminalState } from "./lifecycle.ts";
import { createMirroredToolChunkState } from "../streaming/mirrored-tool-chunk-state.ts";
import {
  cleanupAfterHostedChatExecutionFinalization,
  createBootstrappedHostedChatExecutionRuntime,
  createHostedChatExecutionRuntime,
  createHostedChatExecutionRuntimeBootstrap,
  createHostedChatFinalizeDetachedBuildState,
  createHostedChatFinalizeResponseBuildState,
  createHostedChatStreamFinalizationHooks,
  type HostedChatExecutionLifecycleAdapter,
  type HostedChatExecutionRootStreamWatchdog,
  toHostedChatExecutionFinalState,
} from "./chat-execution-runtime.ts";
import {
  getActiveRunEventSink,
  getActiveRunEventSinks,
  runWithRunEventSink,
} from "../../runtime/run-event-sink-context.ts";
import {
  createRuntimeObservationWriterCapability,
  getRuntimeObservationWriterScope,
  type RuntimeObservationWriterCapability,
} from "../../runtime/runtime-observation-carrier.ts";
import { streamText } from "../../runtime/runtime-bridge.ts";
import { createStreamModel } from "../../runtime/runtime-bridge.test-helpers.ts";
import {
  createRunBoundAgentManualPause,
  inheritHostedAgentPauseCapability,
} from "./manual-pause-credential.ts";
import {
  canSettleHostedAgentPause,
  recordHostedAgentPauseCleanup,
} from "./manual-pause-settlement.ts";
import { DurableRunEventPersistenceError } from "./durable-run-event-sink.ts";
import {
  type ConversationRunEvent,
  ConversationRunEventEncoder,
} from "../conversation/run-events.ts";
import { readConversationRunLifecycleFrames } from "../conversation/legacy-run-read-adapter.ts";
import { recordMirroredToolChunkState } from "../streaming/mirrored-tool-chunk-state.ts";
import { finalizeHostedResponse } from "./stream-finalization.ts";
import { shouldFailEmptyHostedFinalizedMessage } from "./stream-terminal-error.ts";
import { createConversationHostedTerminalAdapter } from "../conversation/hosted-terminal.ts";
import { ProviderRequestError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import { createRuntimeProviderStreamFailure } from "#veryfront/runtime/provider-stream-error-provenance.ts";

function createRootStreamWatchdog(input?: {
  disposed?: () => void;
  signal?: AbortSignal;
}): HostedChatExecutionRootStreamWatchdog {
  return {
    signal: input?.signal ?? new AbortController().signal,
    get lastTimeoutState() {
      return null;
    },
    keepAlive: () => {},
    observe: () => {},
    dispose: () => {
      input?.disposed?.();
    },
  };
}

function trackAbortListenerBalance(signal: AbortSignal): () => number {
  const addEventListener = signal.addEventListener.bind(signal);
  const removeEventListener = signal.removeEventListener.bind(signal);
  let abortListenerCount = 0;
  const trackedAddEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === "abort") {
      abortListenerCount += 1;
    }
    return addEventListener(type, listener, options);
  }) satisfies AbortSignal["addEventListener"];
  const trackedRemoveEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === "abort") {
      abortListenerCount -= 1;
    }
    return removeEventListener(type, listener, options);
  }) satisfies AbortSignal["removeEventListener"];
  signal.addEventListener = trackedAddEventListener;
  signal.removeEventListener = trackedRemoveEventListener;

  return () => abortListenerCount;
}

function createDurableRunMirror(input: {
  chunks: ChatUiMessageChunk<MessageMetadata>[];
  flushes: string[];
}): ConversationRunChunkMirror {
  return {
    handleChunk: async (chunk) => {
      input.chunks.push(chunk);
    },
    appendEvents: async () => {},
    flush: async () => {
      input.flushes.push("flush");
      return {
        latestEventId: 0,
        latestExternalEventSequence: 0,
        pendingEventCount: 0,
        consecutiveFailures: 0,
        disabled: false,
        hasFlushTimer: false,
        hasRetryTimer: false,
        inFlight: false,
      };
    },
    getSnapshot: () => ({
      latestEventId: 0,
      latestExternalEventSequence: 0,
      pendingEventCount: 0,
      consecutiveFailures: 0,
      disabled: false,
      hasFlushTimer: false,
      hasRetryTimer: false,
      inFlight: false,
    }),
    dispose: () => {},
  };
}

function withoutEventTiming(event: unknown): unknown {
  if (typeof event !== "object" || event === null) return event;
  const { elapsedMs: _elapsedMs, emittedAt: _emittedAt, ...semanticEvent } = event as Record<
    string,
    unknown
  >;
  return semanticEvent;
}

function createLifecycleAdapter(input?: {
  runId?: string;
  durableRunMirror?: ConversationRunChunkMirror | null;
  messageId?: string | null;
  terminalStates?: HostedLifecycleTerminalState[];
}): HostedChatExecutionLifecycleAdapter {
  const terminalStates = input?.terminalStates ?? [];
  return {
    durableRootRun: {
      runId: input?.runId ?? "10000000-0000-4000-8000-000000000006",
      messageId: input && "messageId" in input ? input.messageId : "stream-message-1",
    },
    durableRunMirror: input?.durableRunMirror ?? null,
    terminal: {
      toTerminalState: (state) => ({
        status: state.status,
        ...(state.metadata ? { metadata: state.metadata } : {}),
        ...(state.terminalErrorCode !== undefined
          ? { terminalErrorCode: state.terminalErrorCode }
          : {}),
        ...(state.terminalErrorMessage !== undefined
          ? { terminalErrorMessage: state.terminalErrorMessage }
          : {}),
      }),
      finalizeRun: async (state) => {
        terminalStates.push(state);
      },
      cancelRun: async (state) => {
        terminalStates.push(state);
      },
      onTerminalState: async () => {},
    },
  };
}

function createDisabledDurableRunMirror(
  disableReason: ConversationRunMirrorDisableReason,
): ConversationRunChunkMirror {
  const snapshot = () => ({
    latestEventId: 0,
    latestExternalEventSequence: 0,
    pendingEventCount: 0,
    consecutiveFailures: 0,
    disabled: true,
    disableReason,
    hasFlushTimer: false,
    hasRetryTimer: false,
    inFlight: false,
  });

  return {
    handleChunk: async () => {},
    appendEvents: async () => {},
    flush: async () => snapshot(),
    getSnapshot: snapshot,
    dispose: () => {},
  };
}

function createResponseMessage(input: {
  parts: ChatUiMessage["parts"];
  metadata?: MessageMetadata;
}): ChatUiMessage {
  return {
    id: "assistant-message-1",
    role: "assistant",
    parts: input.parts,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}

function createStreamResult(input: {
  finalStep: unknown;
  captureOptions: (options?: HostedChatRuntimeToUiMessageStreamOptions) => void;
}) {
  return {
    steps: Promise.resolve([input.finalStep]),
    toUIMessageStream: (options?: HostedChatRuntimeToUiMessageStreamOptions) => {
      input.captureOptions(options);
      return emptyStream();
    },
  };
}

async function* emptyStream(): AsyncIterable<ChatUiMessageChunk<MessageMetadata>> {}

function createLogger() {
  const errors: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
  const warnings: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
  return {
    errors,
    warnings,
    logger: {
      error: (message: string, metadata?: Record<string, unknown>) => {
        errors.push({ message, ...(metadata ? { metadata } : {}) });
      },
      warn: (message: string, metadata?: Record<string, unknown>) => {
        warnings.push({ message, ...(metadata ? { metadata } : {}) });
      },
    },
  };
}

function createTracer() {
  const attributes: Array<Parameters<HostedAgentRunSpan["setAttributes"]>[0]> = [];
  let finishCount = 0;
  let contextCount = 0;
  const span: HostedAgentRunSpan = {
    setAttributes: (nextAttributes) => {
      attributes.push(nextAttributes);
    },
    finish: () => {
      finishCount += 1;
    },
    withContext: (fn) => {
      contextCount += 1;
      return fn();
    },
  };
  const tracer: HostedAgentRunTracer = {
    startSpan: () => span,
  };

  return {
    attributes,
    tracer,
    get finishCount() {
      return finishCount;
    },
    get contextCount() {
      return contextCount;
    },
  };
}

describe("agent/hosted-chat-execution-runtime", () => {
  it("keeps public compatibility shims exported from the agent barrel", async () => {
    const script = `
      const publicAgent = await import("./src/agent/index.ts");
      const names = [
        "toHostedChatExecutionFinalState",
        "cleanupAfterHostedChatExecutionFinalization",
        "createHostedChatStreamFinalizationHooks",
        "createHostedChatFinalizeResponseBuildState",
        "createHostedChatFinalizeDetachedBuildState",
        "finalizeHostedResponse",
        "finalizeHostedDetached",
      ];
      const missing = names.filter((name) => typeof publicAgent[name] !== "function");
      if (missing.length > 0) {
        throw new Error("Missing public compatibility shim exports: " + missing.join(", "));
      }
    `;
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["eval", script],
      stderr: "piped",
    }).output();

    assertEquals(
      output.code,
      0,
      new TextDecoder().decode(output.stderr),
    );
  });

  it("does not inject fallback model metadata for finalization-only states", () => {
    assertEquals(toHostedChatExecutionFinalState({ status: "completed" }), {
      status: "completed",
    });
  });

  it("keeps only present metadata and terminal error fields", () => {
    assertEquals(
      toHostedChatExecutionFinalState({
        status: "failed",
        metadata: {
          modelId: "gpt-5.4",
          usage: {
            inputTokens: 10,
            cachedInputTokens: 4,
          },
        },
        terminalErrorCode: "STREAM_ERROR",
      }),
      {
        status: "failed",
        metadata: {
          modelId: "gpt-5.4",
          usage: {
            inputTokens: 10,
            cachedInputTokens: 4,
          },
        },
        terminalErrorCode: "STREAM_ERROR",
      },
    );
  });

  it("logs cleanup failures during finalization without rethrowing", async () => {
    const { logger, errors } = createLogger();

    await cleanupAfterHostedChatExecutionFinalization({
      cleanup: async () => {
        throw new Error("cleanup failed");
      },
      logger,
    });

    assertEquals(errors, [
      {
        message: "Runtime cleanup failed during finalization",
        metadata: { error: "cleanup failed" },
      },
    ]);
  });

  it("runs cleanup during finalization when cleanup succeeds", async () => {
    let cleanupCount = 0;

    await cleanupAfterHostedChatExecutionFinalization({
      cleanup: async () => {
        cleanupCount += 1;
      },
    });

    assertEquals(cleanupCount, 1);
  });

  it("resolves aborted terminal state before incomplete tool state", () => {
    const hooks = createHostedChatStreamFinalizationHooks({
      lifecycleAdapter: createLifecycleAdapter(),
      cleanup: async () => {},
      streamError: null,
    });

    assertEquals(hooks.resolveTerminalState({ isAborted: true, hasIncompleteToolParts: true }), {
      status: "cancelled",
      terminalErrorCode: "ABORTED",
      terminalErrorMessage: "Chat stream aborted",
    });
  });

  it("skips durable run finalization in the exported hooks when the run is already terminal", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const hooks = createHostedChatStreamFinalizationHooks({
      lifecycleAdapter: createLifecycleAdapter({
        durableRunMirror: createDisabledDurableRunMirror("run_terminal"),
        terminalStates,
      }),
      cleanup: async () => {},
      streamError: null,
    });

    await hooks.dispatchTerminalState({
      status: "failed",
      terminalErrorCode: "STREAM_ERROR",
      terminalErrorMessage: "durable mirror stopped",
    });

    assertEquals(terminalStates, []);
  });

  it("still finalizes through the exported hooks for every other mirror state", async () => {
    const otherReasons: ConversationRunMirrorDisableReason[] = [
      "cursor_resyncs_exhausted",
      "cursor_mismatch_ambiguous",
      "non_appendable",
      "ignorable_append_rejection",
      "payload_too_large",
      "auth_rejected",
    ];

    for (const disableReason of otherReasons) {
      const terminalStates: HostedLifecycleTerminalState[] = [];
      const hooks = createHostedChatStreamFinalizationHooks({
        lifecycleAdapter: createLifecycleAdapter({
          durableRunMirror: createDisabledDurableRunMirror(disableReason),
          terminalStates,
        }),
        cleanup: async () => {},
        streamError: null,
      });

      await hooks.dispatchTerminalState({ status: "completed" });

      assertEquals(terminalStates.length, 1, `expected finalization for ${disableReason}`);
    }

    const undisabledTerminalStates: HostedLifecycleTerminalState[] = [];
    const undisabledHooks = createHostedChatStreamFinalizationHooks({
      lifecycleAdapter: createLifecycleAdapter({
        durableRunMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
        terminalStates: undisabledTerminalStates,
      }),
      cleanup: async () => {},
      streamError: null,
    });

    await undisabledHooks.dispatchTerminalState({ status: "completed" });

    assertEquals(undisabledTerminalStates.length, 1);
  });

  it("creates a traced runtime bootstrap with merged abort signal and idempotent cleanup", async () => {
    const requestAbortController = new AbortController();
    const watchdogAbortController = new AbortController();
    const finalMessages: HostedChatRuntimeStreamInput["messages"] = [];
    let cleanupCount = 0;
    let traceCount = 0;
    let capturedMessages: HostedChatRuntimeStreamInput["messages"] | undefined;
    let capturedAbortSignal: AbortSignal | undefined;
    const agent: HostedChatRuntimeAgent = {
      stream: async (input) => {
        capturedMessages = input.messages;
        capturedAbortSignal = input.abortSignal;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {
        cleanupCount += 1;
      },
      lifecycleAdapter: createLifecycleAdapter(),
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages,
      conversationId: "conversation-1",
      abortSignal: requestAbortController.signal,
      traceStream: async (operation) => {
        traceCount += 1;
        return await operation();
      },
      createRootStreamWatchdog: () =>
        createRootStreamWatchdog({
          signal: watchdogAbortController.signal,
        }),
    });

    assertEquals(traceCount, 1);
    assertEquals(capturedMessages, finalMessages);
    if (!capturedAbortSignal) {
      throw new Error("stream abort signal was not captured");
    }
    assertEquals(capturedAbortSignal.aborted, false);
    watchdogAbortController.abort();
    assertEquals(capturedAbortSignal.aborted, true);
    assertEquals(bootstrap.streamingMessageId, "stream-message-1");
    assertEquals(bootstrap.capturedMessageId, "stream-message-1");
    assertEquals(bootstrap.capturedConversationId, "conversation-1");

    await bootstrap.cleanup();
    await bootstrap.cleanup();

    assertEquals(cleanupCount, 1);
  });

  it("classifies a bootstrapped internal watchdog abort as a stream error when caller is live", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const callerAbortController = new AbortController();
    const watchdogAbortController = new AbortController();
    const abortReason = new DOMException("Runtime watchdog stopped the stream", "AbortError");
    let capturedAbortSignal: AbortSignal | undefined;
    const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
    const agent: HostedChatRuntimeAgent = {
      stream: async (input) => {
        capturedAbortSignal = input.abortSignal;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: callerAbortController.signal,
      createRootStreamWatchdog: () =>
        createRootStreamWatchdog({
          signal: watchdogAbortController.signal,
        }),
    });
    watchdogAbortController.abort(abortReason);
    assertEquals(capturedAbortSignal?.aborted, true);
    assertEquals(callerAbortController.signal.aborted, false);

    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: callerAbortController.signal,
      bootstrap,
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, [{
      status: "failed",
      terminalErrorCode: "STREAM_ERROR",
      terminalErrorMessage: "Hosted chat stream stopped before producing a response",
    }]);
  });

  it("keeps watchdog-first abort semantics during bootstrap when the caller aborts before finalization", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const callerAbortController = new AbortController();
    const watchdogAbortController = new AbortController();
    const streamEntered = Promise.withResolvers<void>();
    const releaseStream = Promise.withResolvers<void>();
    let capturedAbortSignal: AbortSignal | undefined;
    const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
    const agent: HostedChatRuntimeAgent = {
      stream: async (input) => {
        capturedAbortSignal = input.abortSignal;
        streamEntered.resolve();
        await releaseStream.promise;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    const bootstrapPromise = createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: callerAbortController.signal,
      createRootStreamWatchdog: () =>
        createRootStreamWatchdog({
          signal: watchdogAbortController.signal,
        }),
    });
    await streamEntered.promise;
    const sharedAbortReason = new Error("shared abort token=secret");
    watchdogAbortController.abort(sharedAbortReason);
    callerAbortController.abort(sharedAbortReason);
    assertEquals(capturedAbortSignal?.aborted, true);
    releaseStream.resolve();
    const bootstrap = await bootstrapPromise;

    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: callerAbortController.signal,
      bootstrap,
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, [{
      status: "failed",
      terminalErrorCode: "STREAM_ERROR",
      terminalErrorMessage: "Hosted chat stream stopped before producing a response",
    }]);
  });

  it("keeps caller abort terminal semantics when the internal watchdog also aborts", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const callerAbortController = new AbortController();
    const watchdogAbortController = new AbortController();
    const streamEntered = Promise.withResolvers<void>();
    const releaseStream = Promise.withResolvers<void>();
    let capturedAbortSignal: AbortSignal | undefined;
    const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
    const agent: HostedChatRuntimeAgent = {
      stream: async (input) => {
        capturedAbortSignal = input.abortSignal;
        streamEntered.resolve();
        await releaseStream.promise;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    const bootstrapPromise = createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: callerAbortController.signal,
      createRootStreamWatchdog: () =>
        createRootStreamWatchdog({
          signal: watchdogAbortController.signal,
        }),
    });
    await streamEntered.promise;
    const sharedAbortReason = new Error("shared abort token=secret");
    callerAbortController.abort(sharedAbortReason);
    watchdogAbortController.abort(sharedAbortReason);
    assertEquals(capturedAbortSignal?.aborted, true);
    releaseStream.resolve();
    const bootstrap = await bootstrapPromise;

    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: callerAbortController.signal,
      bootstrap,
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, [{
      status: "cancelled",
      terminalErrorCode: "ABORTED",
      terminalErrorMessage: "Chat stream aborted",
    }]);
  });

  it("keeps bootstrap-timeout-first abort semantics when the caller aborts before finalization", async () => {
    using time = new FakeTime();
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const callerAbortController = new AbortController();
    const streamEntered = Promise.withResolvers<void>();
    const releaseStream = Promise.withResolvers<void>();
    let capturedAbortSignal: AbortSignal | undefined;
    const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
    const agent: HostedChatRuntimeAgent = {
      stream: async (input) => {
        capturedAbortSignal = input.abortSignal;
        streamEntered.resolve();
        await releaseStream.promise;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    const bootstrapPromise = createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: callerAbortController.signal,
      streamBootstrapTimeoutMs: 2_000,
      streamBootstrapKeepaliveIntervalMs: 100,
      createRootStreamWatchdog: () => createRootStreamWatchdog(),
    });
    await streamEntered.promise;
    time.tick(2_000);
    assertEquals(capturedAbortSignal?.aborted, true);
    callerAbortController.abort(new Error("shared abort token=secret"));
    releaseStream.resolve();
    const bootstrap = await bootstrapPromise;

    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: callerAbortController.signal,
      bootstrap,
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, [{
      status: "failed",
      terminalErrorCode: "STREAM_TIMEOUT",
      terminalErrorMessage:
        "This run timed out after 2 seconds before the agent finished. Try again to continue, or narrow the request.",
    }]);
  });

  it("keeps caller-first abort semantics when bootstrap timeout also aborts", async () => {
    using time = new FakeTime();
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const callerAbortController = new AbortController();
    const streamEntered = Promise.withResolvers<void>();
    const releaseStream = Promise.withResolvers<void>();
    let capturedAbortSignal: AbortSignal | undefined;
    const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
    const agent: HostedChatRuntimeAgent = {
      stream: async (input) => {
        capturedAbortSignal = input.abortSignal;
        streamEntered.resolve();
        await releaseStream.promise;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    const bootstrapPromise = createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: callerAbortController.signal,
      streamBootstrapTimeoutMs: 2_000,
      streamBootstrapKeepaliveIntervalMs: 100,
      createRootStreamWatchdog: () => createRootStreamWatchdog(),
    });
    await streamEntered.promise;
    const sharedAbortReason = new Error("shared abort token=secret");
    callerAbortController.abort(sharedAbortReason);
    time.tick(2_000);
    assertEquals(capturedAbortSignal?.aborted, true);
    releaseStream.resolve();
    const bootstrap = await bootstrapPromise;

    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: callerAbortController.signal,
      bootstrap,
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, [{
      status: "cancelled",
      terminalErrorCode: "ABORTED",
      terminalErrorMessage: "Chat stream aborted",
    }]);
  });

  it("disposes first abort source listeners after no-abort finalization", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const callerAbortController = new AbortController();
    const watchdogAbortController = new AbortController();
    const callerAbortListenerCount = trackAbortListenerBalance(callerAbortController.signal);
    const watchdogAbortListenerCount = trackAbortListenerBalance(watchdogAbortController.signal);
    const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
    const agent: HostedChatRuntimeAgent = {
      stream: async () =>
        createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        }),
    };

    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: callerAbortController.signal,
      createRootStreamWatchdog: () =>
        createRootStreamWatchdog({
          signal: watchdogAbortController.signal,
        }),
    });
    assertEquals(callerAbortListenerCount() > 0, true);
    assertEquals(watchdogAbortListenerCount() > 0, true);

    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: callerAbortController.signal,
      bootstrap,
    });

    await runtime.waitForFinish();

    assertEquals(callerAbortListenerCount(), 0);
    assertEquals(watchdogAbortListenerCount(), 0);
  });

  it("disposes first abort source listeners after bootstrap failure", async () => {
    const callerAbortController = new AbortController();
    const watchdogAbortController = new AbortController();
    const callerAbortListenerCount = trackAbortListenerBalance(callerAbortController.signal);
    const watchdogAbortListenerCount = trackAbortListenerBalance(watchdogAbortController.signal);
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        throw new Error("bootstrap failed");
      },
    };

    await assertRejects(
      async () => {
        await createHostedChatExecutionRuntimeBootstrap({
          agent,
          cleanup: async () => {},
          lifecycleAdapter: createLifecycleAdapter(),
          durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
          finalMessages: [],
          conversationId: "conversation-1",
          abortSignal: callerAbortController.signal,
          createRootStreamWatchdog: () =>
            createRootStreamWatchdog({
              signal: watchdogAbortController.signal,
            }),
        });
      },
      Error,
      "bootstrap failed",
    );

    assertEquals(callerAbortListenerCount(), 0);
    assertEquals(watchdogAbortListenerCount(), 0);
  });

  for (const toolName of ["user_agent_create", "veryfront__user_agent_create"]) {
    it(`default root stream watchdog exempts ${toolName} while it waits on an approval card`, async () => {
      using time = new FakeTime();
      const agent: HostedChatRuntimeAgent = {
        stream: async () =>
          createStreamResult({
            finalStep: {},
            captureOptions: () => {},
          }),
      };

      const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
        agent,
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter(),
        durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
        finalMessages: [],
        conversationId: "conversation-1",
        abortSignal: new AbortController().signal,
      });

      bootstrap.rootStreamWatchdog.observe({
        type: "tool-input-available",
        toolCallId: "approval-wait-1",
        toolName,
        input: {},
      });
      time.tick(5 * 60_000 + 1);

      assertEquals(bootstrap.rootStreamWatchdog.signal.aborted, false);
      bootstrap.rootStreamWatchdog.dispose();
      await bootstrap.cleanup();
    });
  }

  for (const lifecycleMode of ["legacy", "shadow", "active"]) {
    for (const toolName of ["form_input", "veryfront__form_input"]) {
      it(`default watchdog allows a 30 minute ${toolName} wait (${lifecycleMode})`, async () => {
        const previousMode = getEnv("VF_STREAM_LIFECYCLE_MODE");
        setEnv("VF_STREAM_LIFECYCLE_MODE", lifecycleMode);
        using time = new FakeTime();
        const agent: HostedChatRuntimeAgent = {
          stream: async () => createStreamResult({ finalStep: {}, captureOptions: () => {} }),
        };
        try {
          const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
            agent,
            cleanup: async () => {},
            lifecycleAdapter: createLifecycleAdapter(),
            durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
            finalMessages: [],
            conversationId: "conversation-1",
            abortSignal: new AbortController().signal,
          });
          try {
            bootstrap.rootStreamWatchdog.observe({
              type: "tool-input-available",
              toolCallId: "form-1",
              toolName,
              input: {},
            });
            time.tick(30 * 60_000);
            assertEquals(bootstrap.rootStreamWatchdog.signal.aborted, false);
            time.tick(5_000);
            assertEquals(bootstrap.rootStreamWatchdog.signal.aborted, true);
            assertEquals(
              bootstrap.rootStreamWatchdog.lastTimeoutState?.timeoutMs,
              30 * 60_000 + 5_000,
            );
          } finally {
            bootstrap.rootStreamWatchdog.dispose();
            await bootstrap.cleanup();
          }
        } finally {
          if (previousMode === undefined) deleteEnv("VF_STREAM_LIFECYCLE_MODE");
          else setEnv("VF_STREAM_LIFECYCLE_MODE", previousMode);
        }
      });
    }
  }

  it("default root stream watchdog exempts canonical delegated child tools", async () => {
    using time = new FakeTime();
    const agent: HostedChatRuntimeAgent = {
      stream: async () =>
        createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        }),
    };

    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter: createLifecycleAdapter(),
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: new AbortController().signal,
    });

    bootstrap.rootStreamWatchdog.observe({
      type: "tool-input-available",
      toolCallId: "canonical-child-1",
      toolName: "veryfront__invoke_agent",
      input: {},
    });
    time.tick(5 * 60_000 + 1);

    assertEquals(bootstrap.rootStreamWatchdog.signal.aborted, false);
    bootstrap.rootStreamWatchdog.dispose();
    await bootstrap.cleanup();
  });

  it("rejects a conversation runtime bootstrap without a durable stream message id", async () => {
    let streamCalls = 0;
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        streamCalls += 1;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    await assertRejects(
      async () => {
        await createHostedChatExecutionRuntimeBootstrap({
          agent,
          cleanup: async () => {},
          lifecycleAdapter: createLifecycleAdapter({ messageId: null }),
          finalMessages: [],
          conversationId: "conversation-1",
          abortSignal: new AbortController().signal,
          createRootStreamWatchdog,
        });
      },
      Error,
      "DURABLE_CHAT_ROOT_REQUIRES_CONVERSATION",
    );
    assertEquals(streamCalls, 0);
  });

  it("rejects a durable runtime bootstrap without a private event mirror", async () => {
    let streamCalls = 0;
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        streamCalls += 1;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    await assertRejects(
      () =>
        createHostedChatExecutionRuntimeBootstrap({
          agent,
          cleanup: async () => {},
          lifecycleAdapter: createLifecycleAdapter(),
          finalMessages: [],
          abortSignal: new AbortController().signal,
          createRootStreamWatchdog,
        }),
      DurableRunEventPersistenceError,
      "Durable hosted root run requires an authorized private event mirror",
    );
    assertEquals(streamCalls, 0);
  });

  it("passes private runtime observations only with an exact writer scope", async () => {
    let streamInput: HostedChatRuntimeStreamInput | undefined;
    let writerScopeDuringStream: unknown;
    const agent: HostedChatRuntimeAgent = {
      stream: async (input) => {
        streamInput = input;
        writerScopeDuringStream = getRuntimeObservationWriterScope(
          getActiveRunEventSinks().mandatory,
        );
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    const runtimeObservationWriterScope = {
      runId: "11111111-1111-4111-8111-111111111111",
      canonicalRunId: "22222222-2222-4222-8222-222222222222",
      projectId: "33333333-3333-4333-8333-333333333333",
    };
    const runtimeObservationWriterCapability = createRuntimeObservationWriterCapability({
      scope: runtimeObservationWriterScope,
    });
    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter: createLifecycleAdapter({
        runId: runtimeObservationWriterScope.runId,
        messageId: "stream-message-1",
      }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: new AbortController().signal,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      runtimeObservationWriterCapability,
      createRootStreamWatchdog,
    });

    assertEquals(streamInput?.runtimeObservations, true);
    assertEquals(writerScopeDuringStream, runtimeObservationWriterScope);
    assertEquals(bootstrap.runEventSink !== undefined, true);
    assertEquals(
      getRuntimeObservationWriterScope(bootstrap.runEventSink),
      runtimeObservationWriterScope,
    );
  });

  it("rejects forged runtime observation writer capability objects", async () => {
    const agent: HostedChatRuntimeAgent = {
      stream: async () =>
        createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        }),
    };
    const forgedCapability = {
      kind: "runtime-observation-writer-capability",
    } satisfies RuntimeObservationWriterCapability;

    await assertRejects(
      () =>
        createHostedChatExecutionRuntimeBootstrap({
          agent,
          cleanup: async () => {},
          lifecycleAdapter: createLifecycleAdapter({
            runId: "11111111-1111-4111-8111-111111111111",
            messageId: "stream-message-1",
          }),
          finalMessages: [],
          conversationId: "conversation-1",
          abortSignal: new AbortController().signal,
          durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
          runtimeObservationWriterCapability: forgedCapability,
          createRootStreamWatchdog,
        }),
      Error,
      "Runtime observation writer capability is no longer active",
    );
  });

  it("keeps the root stream watchdog active while stream bootstrap is pending", async () => {
    using time = new FakeTime();
    let keepAliveCount = 0;
    let observeCount = 0;
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        await streamGate;
        return createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
      },
    };

    const bootstrapPromise = createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter: createLifecycleAdapter(),
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      abortSignal: new AbortController().signal,
      streamBootstrapKeepaliveIntervalMs: 1,
      createRootStreamWatchdog: () => ({
        ...createRootStreamWatchdog(),
        keepAlive: () => {
          keepAliveCount += 1;
        },
        observe: () => {
          observeCount += 1;
        },
      }),
    });

    try {
      time.tick(1);
      await Promise.resolve();

      assertEquals(keepAliveCount > 0, true);
      assertEquals(observeCount, 0);
    } finally {
      releaseStream();
      await bootstrapPromise;
    }
  });

  it("aborts stream bootstrap when the bootstrap timeout elapses", async () => {
    using time = new FakeTime();
    let disposeCount = 0;
    let streamAbortSignal: AbortSignal | undefined;
    const externalAbort = new AbortController();
    const agent: HostedChatRuntimeAgent = {
      stream: ({ abortSignal }) =>
        new Promise((_resolve, reject) => {
          streamAbortSignal = abortSignal;
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason), {
            once: true,
          });
        }),
    };

    const pending = createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter: createLifecycleAdapter(),
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      abortSignal: externalAbort.signal,
      streamBootstrapTimeoutMs: 50,
      streamBootstrapKeepaliveIntervalMs: 10,
      createRootStreamWatchdog: () =>
        createRootStreamWatchdog({
          disposed: () => {
            disposeCount += 1;
          },
        }),
    });

    time.tick(50);
    if (!streamAbortSignal?.aborted) {
      // Release the hung stream so a missing timeout fails instead of hanging the suite.
      externalAbort.abort(new Error("bootstrap timeout never fired"));
    }

    await assertRejects(
      () => pending,
      DOMException,
      "Chat stream bootstrap timeout after 50ms",
      "a hung stream bootstrap must be aborted by the watchdog timeout",
    );
    assertEquals(
      disposeCount,
      1,
      "root stream watchdog must be disposed when bootstrap fails",
    );
  });

  it("rejects a durable root run without terminal authority before execution", async () => {
    let streamCalls = 0;
    const durableRunMirror = createDurableRunMirror({ chunks: [], flushes: [] });

    await assertRejects(
      () =>
        createBootstrappedHostedChatExecutionRuntime({
          authToken: "token",
          apiUrl: "https://api.example.test",
          agent: {
            stream: async () => {
              streamCalls += 1;
              throw new Error("must not execute");
            },
          },
          agentId: "agent-1",
          modelId: "openai/gpt-5.4",
          cleanup: async () => {},
          messages: [],
          finalMessages: [],
          conversationId: "conversation-1",
          projectId: "project-1",
          userId: "user-1",
          rootRunContext: {
            durableRootRun: {
              runId: "10000000-0000-4000-8000-000000000016",
              conversationId: "conversation-1",
              messageId: "stream-message-1",
              latestEventId: 0,
              latestExternalEventSequence: 0,
            },
            durableRunMirror,
            privateDurableRunMirror: durableRunMirror,
          },
          abortSignal: new AbortController().signal,
          tracer: createTracer().tracer,
          resolveProvider: () => "openai",
          createRootStreamWatchdog,
        }),
      Error,
      "Current run terminal authority is required",
    );

    assertEquals(streamCalls, 0);
  });

  it("creates a bootstrapped hosted chat execution runtime", async () => {
    const tracer = createTracer();
    const finalMessages: HostedChatRuntimeStreamInput["messages"] = [];
    let traceStreamCount = 0;
    let capturedMessages: HostedChatRuntimeStreamInput["messages"] | undefined;
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    let activeDuringStream = false;
    let activeDuringToUi = false;
    let activeDuringIteration = false;
    const durableRunMirror = createDurableRunMirror({ chunks: [], flushes: [] });
    const agent: HostedChatRuntimeAgent = {
      stream: async (input) => {
        activeDuringStream = getActiveRunEventSink() !== undefined;
        capturedMessages = input.messages;
        return {
          steps: Promise.resolve([{}]),
          toUIMessageStream: (options) => {
            activeDuringToUi = getActiveRunEventSink() !== undefined;
            streamOptions = options;
            return (async function* () {
              activeDuringIteration = getActiveRunEventSink() !== undefined;
              yield { type: "start" } as ChatUiMessageChunk<MessageMetadata>;
            })();
          },
        };
      },
    };

    const bootstrapped = await createBootstrappedHostedChatExecutionRuntime({
      authToken: "token",
      apiUrl: "https://api.example.test",
      agent,
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      cleanup: async () => {},
      messages: [],
      finalMessages,
      conversationId: "conversation-1",
      projectId: "project-1",
      userId: "user-1",
      rootRunContext: {
        durableRootRun: {
          runId: "10000000-0000-4000-8000-000000000006",
          conversationId: "conversation-1",
          messageId: "stream-message-1",
          latestEventId: 0,
          latestExternalEventSequence: 0,
        },
        durableRunMirror,
        privateDurableRunMirror: durableRunMirror,
      },
      abortSignal: new AbortController().signal,
      responseMessageId: "response-message-1",
      tracer: tracer.tracer,
      resolveProvider: () => "openai",
      traceStream: async (operation) => {
        traceStreamCount += 1;
        return await operation();
      },
      createRootStreamWatchdog,
      createTerminalAdapter: createConversationHostedTerminalAdapter,
    });

    assertEquals(traceStreamCount, 1);
    assertEquals(tracer.contextCount, 1);
    assertEquals(capturedMessages, finalMessages);
    assertEquals(bootstrapped.execution.agentUIStream !== undefined, true);
    const iterator = bootstrapped.execution.agentUIStream[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    assertEquals(activeDuringStream, true);
    assertEquals(activeDuringToUi, true);
    assertEquals(activeDuringIteration, true);
    assertEquals(streamOptions?.generateMessageId?.(), "response-message-1");
    assertEquals(tracer.attributes[0], {
      "conversation.id": "conversation-1",
      "project.id": "project-1",
      "user.id": "user-1",
      "agent.id": "agent-1",
      "run.id": "10000000-0000-4000-8000-000000000006",
      "message.id": "stream-message-1",
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.conversation.id": "conversation-1",
      "gen_ai.agent.id": "agent-1",
      "gen_ai.request.model": "openai/gpt-5.4",
    });
  });

  it("keeps the mandatory root sink when middleware scopes a public observer around next()", async () => {
    const order: string[] = [];
    const persisted: unknown[] = [];
    const observed: unknown[] = [];
    let providerDispatches = 0;
    let lazyScopeActive = false;
    const mirror = createDurableRunMirror({ chunks: [], flushes: [] });
    mirror.appendEvents = async (events) => {
      order.push("append");
      persisted.push(...events);
    };
    mirror.flush = async () => {
      order.push("flush");
      return mirror.getSnapshot();
    };
    const model = createStreamModel("test", "test/hosted-root", async () => {
      providerDispatches += 1;
      order.push("dispatch");
      return {
        stream: ReadableStream.from([
          { type: "text-delta", delta: "root ok" },
          { type: "finish", finishReason: "stop", usage: {} },
        ]),
      };
    });
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        const next = () =>
          streamText({
            model,
            system: "Hosted root instructions",
            messages: [{ role: "user", content: "Run root" }],
          });
        const result = runWithRunEventSink(
          (event) => {
            order.push("observe");
            observed.push(event);
          },
          next,
        );
        return {
          steps: Promise.resolve([{}]),
          toUIMessageStream: () =>
            (async function* () {
              lazyScopeActive = getActiveRunEventSink() !== undefined;
              const fullStream = result.fullStream as unknown as AsyncIterable<
                | { type: "text-delta"; text: string }
                | { type: "finish" }
              >;
              for await (const part of fullStream) {
                if (part.type === "text-delta" && "text" in part) {
                  yield { type: "text-delta", id: "root", delta: part.text } as const;
                }
              }
            })(),
        };
      },
    };
    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter: createLifecycleAdapter({ durableRunMirror: mirror }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: new AbortController().signal,
      durableRunEventMirror: mirror,
      createRootStreamWatchdog,
    });
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "test/hosted-root",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap,
    });

    const uiChunks: unknown[] = [];
    for await (const chunk of runtime.agentUIStream) {
      uiChunks.push(chunk);
    }

    assertEquals(order.slice(0, 4), ["append", "flush", "observe", "dispatch"]);
    assertEquals(providerDispatches, 1);
    assertEquals(
      persisted.filter((event) =>
        (event as { type?: string }).type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
      ).length,
      1,
    );
    const persistedContext = persisted.find((event) =>
      (event as { type?: string }).type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
    ) as Record<string, unknown> | undefined;
    assertEquals(
      typeof persistedContext?.elapsedMs === "number" &&
        Number.isFinite(persistedContext.elapsedMs) && persistedContext.elapsedMs >= 0,
      true,
    );
    assertEquals(
      typeof persistedContext?.emittedAt === "number" &&
        Number.isInteger(persistedContext.emittedAt) && persistedContext.emittedAt > 0,
      true,
    );
    assertEquals(observed, persisted.map(withoutEventTiming));
    assertEquals(JSON.stringify(uiChunks).includes("AGENT_RUN_MODEL_CALL_CONTEXT"), false);
    assertEquals(lazyScopeActive, true);
  });

  it("drains queued root events before a subsequent model dispatch", async () => {
    const order: string[] = [];
    const persisted: unknown[] = [];
    let pendingEventCount = 0;
    const mirror = createDurableRunMirror({ chunks: [], flushes: [] });
    mirror.handleChunk = async () => {
      pendingEventCount += 1;
      order.push("queue-ui");
    };
    mirror.appendEvents = async (events) => {
      pendingEventCount += events.length;
      persisted.push(...events);
      order.push("append-context");
    };
    mirror.flush = async () => {
      order.push("flush");
      pendingEventCount = 0;
      return mirror.getSnapshot();
    };
    mirror.getSnapshot = () => ({
      latestEventId: 0,
      latestExternalEventSequence: 0,
      pendingEventCount,
      consecutiveFailures: 0,
      disabled: false,
      hasFlushTimer: pendingEventCount > 0,
      hasRetryTimer: false,
      inFlight: false,
    });
    let dispatches = 0;
    const model = createStreamModel("test", "test/hosted-root-two-step", async () => {
      dispatches += 1;
      order.push(`dispatch-${dispatches}`);
      return {
        stream: ReadableStream.from([
          { type: "text-delta", delta: `step ${dispatches}` },
          { type: "finish", finishReason: "stop", usage: {} },
        ]),
      };
    });
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        const first = streamText({
          model,
          messages: [{ role: "user", content: "First step" }],
        });
        return {
          steps: Promise.resolve([{}, {}]),
          toUIMessageStream: () =>
            (async function* () {
              const firstStream = first.fullStream as unknown as AsyncIterable<
                | { type: "text-delta"; text: string }
                | { type: string }
              >;
              for await (const part of firstStream) {
                if (part.type === "text-delta" && "text" in part) {
                  yield { type: "text-delta", id: "root", delta: part.text } as const;
                }
              }
              const second = streamText({
                model,
                messages: [{ role: "user", content: "Second step" }],
              });
              const secondStream = second.fullStream as unknown as AsyncIterable<
                | { type: "text-delta"; text: string }
                | { type: string }
              >;
              for await (const part of secondStream) {
                if (part.type === "text-delta" && "text" in part) {
                  yield { type: "text-delta", id: "root", delta: part.text } as const;
                }
              }
            })(),
        };
      },
    };
    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter: createLifecycleAdapter({ durableRunMirror: mirror }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: new AbortController().signal,
      durableRunEventMirror: mirror,
      createRootStreamWatchdog,
    });
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "test/hosted-root-two-step",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap,
    });

    for await (const _chunk of runtime.agentUIStream) {
      // Consume both steps so the hosted mirror queues the first step before the second dispatch.
    }

    assertEquals(dispatches, 2);
    assertEquals(
      persisted.filter((event) =>
        (event as { type?: string }).type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
      ).length,
      2,
    );
    const secondDispatch = order.indexOf("dispatch-2");
    const secondContextFlush = order.lastIndexOf("flush", secondDispatch);
    const secondContextAppend = order.lastIndexOf("append-context", secondContextFlush);
    const priorEventFlush = order.lastIndexOf("flush", secondContextAppend - 1);
    const priorUiEvent = order.lastIndexOf("queue-ui", priorEventFlush);
    assertEquals(
      priorUiEvent < priorEventFlush && priorEventFlush < secondContextAppend &&
        secondContextAppend < secondContextFlush && secondContextFlush < secondDispatch,
      true,
    );
  });

  it("finalizes the agent run span when bootstrapping hosted chat execution fails", async () => {
    const tracer = createTracer();
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        throw new Error("stream startup failed");
      },
    };

    await assertRejects(
      async () => {
        await createBootstrappedHostedChatExecutionRuntime({
          authToken: "token",
          apiUrl: "https://api.example.test",
          agent,
          agentId: "agent-1",
          modelId: "openai/gpt-5.4",
          cleanup: async () => {},
          messages: [],
          finalMessages: [],
          projectId: null,
          userId: "user-1",
          rootRunContext: {
            durableRootRun: null,
            durableRunMirror: null,
            privateDurableRunMirror: null,
          },
          abortSignal: new AbortController().signal,
          tracer: tracer.tracer,
          resolveProvider: () => "openai",
        });
      },
      Error,
      "stream startup failed",
    );

    assertEquals(tracer.finishCount, 1);
    assertEquals(tracer.attributes.at(-1), {
      "agent.run.final_status": "failed",
      "gen_ai.provider.name": "openai",
      "gen_ai.response.model": "openai/gpt-5.4",
      "error.type": "STREAM_ERROR",
      "error.message": "stream startup failed",
    });
  });

  it("finalizes durable root runs when bootstrapping hosted chat execution fails", async () => {
    const tracer = createTracer();
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        throw new Error("stream startup failed");
      },
    };
    const durableRunMirror = createDurableRunMirror({ chunks: [], flushes: [] });

    await assertRejects(
      async () => {
        await createBootstrappedHostedChatExecutionRuntime({
          authToken: "token",
          apiUrl: "https://api.example.test",
          agent,
          agentId: "agent-1",
          modelId: "openai/gpt-5.4",
          cleanup: async () => {},
          messages: [],
          finalMessages: [],
          conversationId: "conversation-1",
          projectId: "project-1",
          userId: "user-1",
          rootRunContext: {
            durableRootRun: {
              runId: "10000000-0000-4000-8000-000000000006",
              conversationId: "conversation-1",
              messageId: "stream-message-1",
              latestEventId: 0,
              latestExternalEventSequence: 0,
            },
            durableRunMirror,
            privateDurableRunMirror: durableRunMirror,
          },
          abortSignal: new AbortController().signal,
          tracer: tracer.tracer,
          resolveProvider: () => "openai",
          createTerminalAdapter: (input) => ({
            toTerminalState: (state) => ({
              status: state.status,
              metadata: state.metadata ?? { modelId: input.fallbackModelId },
              ...(state.terminalErrorCode !== undefined
                ? { terminalErrorCode: state.terminalErrorCode }
                : {}),
              ...(state.terminalErrorMessage !== undefined
                ? { terminalErrorMessage: state.terminalErrorMessage }
                : {}),
            }),
            finalizeRun: async (state) => {
              terminalStates.push(state);
            },
            cancelRun: async (state) => {
              terminalStates.push(state);
            },
            onTerminalState: async (state) => {
              await input.onTerminalState?.(state);
            },
            dispatch: async (state) => {
              const terminalState = {
                status: state.status,
                metadata: state.metadata ?? { modelId: input.fallbackModelId },
                ...(state.terminalErrorCode !== undefined
                  ? { terminalErrorCode: state.terminalErrorCode }
                  : {}),
                ...(state.terminalErrorMessage !== undefined
                  ? { terminalErrorMessage: state.terminalErrorMessage }
                  : {}),
              };
              terminalStates.push(terminalState);
              await input.onTerminalState?.(terminalState);
              return terminalState;
            },
          }),
        });
      },
      Error,
      "stream startup failed",
    );

    assertEquals(terminalStates, [
      {
        status: "failed",
        metadata: { modelId: "openai/gpt-5.4" },
        terminalErrorCode: "STREAM_ERROR",
        terminalErrorMessage: "stream startup failed",
      },
    ]);
    assertEquals(tracer.finishCount, 1);
  });

  it("skips durable root run finalization on bootstrap failure when the run is already terminal", async () => {
    const tracer = createTracer();
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const observedTerminalStates: HostedLifecycleTerminalState[] = [];
    const agent: HostedChatRuntimeAgent = {
      stream: async () => {
        throw new Error("stream startup failed");
      },
    };
    const durableRunMirror = createDisabledDurableRunMirror("run_terminal");

    await assertRejects(
      async () => {
        await createBootstrappedHostedChatExecutionRuntime({
          authToken: "token",
          apiUrl: "https://api.example.test",
          agent,
          agentId: "agent-1",
          modelId: "openai/gpt-5.4",
          cleanup: async () => {},
          messages: [],
          finalMessages: [],
          conversationId: "conversation-1",
          projectId: "project-1",
          userId: "user-1",
          rootRunContext: {
            durableRootRun: {
              runId: "10000000-0000-4000-8000-000000000006",
              conversationId: "conversation-1",
              messageId: "stream-message-1",
              latestEventId: 0,
              latestExternalEventSequence: 0,
            },
            durableRunMirror,
            privateDurableRunMirror: durableRunMirror,
          },
          abortSignal: new AbortController().signal,
          tracer: tracer.tracer,
          resolveProvider: () => "openai",
          createTerminalAdapter: (input) => ({
            toTerminalState: (state) => ({
              status: state.status,
              metadata: state.metadata ?? { modelId: input.fallbackModelId },
              ...(state.terminalErrorCode !== undefined
                ? { terminalErrorCode: state.terminalErrorCode }
                : {}),
              ...(state.terminalErrorMessage !== undefined
                ? { terminalErrorMessage: state.terminalErrorMessage }
                : {}),
            }),
            finalizeRun: async (state) => {
              terminalStates.push(state);
            },
            cancelRun: async (state) => {
              terminalStates.push(state);
            },
            onTerminalState: async (state) => {
              observedTerminalStates.push(state);
              await input.onTerminalState?.(state);
            },
            dispatch: async (state) => {
              const terminalState = {
                status: state.status,
                metadata: state.metadata ?? { modelId: input.fallbackModelId },
                ...(state.terminalErrorCode !== undefined
                  ? { terminalErrorCode: state.terminalErrorCode }
                  : {}),
                ...(state.terminalErrorMessage !== undefined
                  ? { terminalErrorMessage: state.terminalErrorMessage }
                  : {}),
              };
              terminalStates.push(terminalState);
              await input.onTerminalState?.(terminalState);
              return terminalState;
            },
          }),
        });
      },
      Error,
      "stream startup failed",
    );

    // The durable completion call is skipped, but the local terminal-state
    // callback still runs so the stream is not left hanging.
    assertEquals(terminalStates, []);
    assertEquals(observedTerminalStates, [
      {
        status: "failed",
        metadata: { modelId: "openai/gpt-5.4" },
        terminalErrorCode: "STREAM_ERROR",
        terminalErrorMessage: "stream startup failed",
      },
    ]);
    assertEquals(tracer.finishCount, 1);
  });

  it("appends fallback chunks and flushes through the mirror", async () => {
    const chunks: ChatUiMessageChunk<MessageMetadata>[] = [];
    const flushes: string[] = [];
    const hooks = createHostedChatStreamFinalizationHooks({
      lifecycleAdapter: createLifecycleAdapter({
        durableRunMirror: createDurableRunMirror({ chunks, flushes }),
      }),
      cleanup: async () => {},
      streamError: null,
    });
    const chunk: ChatUiMessageChunk<MessageMetadata> = {
      type: "text-delta",
      id: "assistant-message-1",
      delta: "hello",
    };

    await hooks.appendFallbackChunk(chunk);
    await hooks.flushMirror();

    assertEquals(chunks, [chunk]);
    assertEquals(flushes, ["flush"]);
  });

  it("persists exported response ownership recovery once through the compatibility composition", async () => {
    for (const mode of ["normal", "retry", "aborted", "explicit-false"] as const) {
      const chunks: ChatUiMessageChunk<MessageMetadata>[] = [];
      const flushes: string[] = [];
      const terminalStates: HostedLifecycleTerminalState[] = [];
      const state = createMirroredToolChunkState();
      const encoder = new ConversationRunEventEncoder();
      encoder.encode({ type: "start", messageId: "assistant-message-1" });
      const output = { privatePayload: "must-not-copy" };
      const originalChunks: ChatUiMessageChunk<MessageMetadata>[] = [
        { type: "tool-input-start", toolCallId: "completed", toolName: "web_fetch" },
        { type: "tool-input-available", toolCallId: "completed", toolName: "web_fetch", input: {} },
        {
          type: "tool-output-available",
          toolCallId: "completed",
          output,
          ...(mode === "explicit-false" ? { providerExecuted: false } : {}),
        },
      ];
      const events: ConversationRunEvent[] = originalChunks.flatMap((chunk) => {
        recordMirroredToolChunkState(state, chunk);
        if (chunk.type === "finish") throw new Error("Unexpected finish in tool fixture");
        return encoder.encode(chunk);
      });
      let attempts = 0;
      const mirror = createDurableRunMirror({ chunks, flushes });
      mirror.appendEvents = async (corrections) => {
        attempts++;
        if (mode === "retry" && attempts === 1) throw new Error("append failed");
        assertEquals(JSON.stringify(corrections).includes("must-not-copy"), false);
        events.push(...corrections);
      };
      const lifecycleAdapter = createLifecycleAdapter({ durableRunMirror: mirror, terminalStates });
      const buildState = createHostedChatFinalizeResponseBuildState({
        responseMessage: createResponseMessage({
          parts: [{
            type: "tool-web_fetch",
            toolCallId: "completed",
            state: "output-available",
            input: {},
            output,
            ...(mode === "explicit-false" ? { providerExecuted: false } : {}),
          }],
        }),
        isAborted: mode === "aborted",
        lifecycleAdapter,
        mirroredToolChunkState: state,
        capturedMessageId: "assistant-message-1",
        incompleteToolCallsPartErrorText: "incomplete",
      });
      const hooks = createHostedChatStreamFinalizationHooks({
        lifecycleAdapter,
        cleanup: async () => {},
        streamError: null,
      });
      const finalize = () =>
        finalizeHostedResponse({
          ...hooks,
          isAborted: mode === "aborted",
          buildState,
          getFinalStep: () =>
            Promise.resolve({
              toolCalls: [{
                toolCallId: "completed",
                toolName: "web_fetch",
                input: {},
                providerExecuted: true,
              }],
            }),
          shouldFailEmptyMessage: shouldFailEmptyHostedFinalizedMessage,
        });
      if (mode === "retry") {
        await assertRejects(finalize, Error, "append failed");
        assertEquals(state.ownershipCorrectedToolCallIds?.has("completed"), false);
        assertEquals(terminalStates, []);
        assertEquals(flushes, []);
      }
      await finalize();
      await finalize();
      const corrected = mode !== "aborted" && mode !== "explicit-false";
      assertEquals(attempts, corrected ? mode === "retry" ? 2 : 1 : 0);
      assertEquals(chunks, []);
      assertEquals(events.filter((event) => event.type === "TOOL_CALL_RESULT").length, 1);
      assertEquals(
        events.filter((event) => event.name === "veryfront.tool_result_ownership").length,
        corrected ? 1 : 0,
      );
      const replay = readConversationRunLifecycleFrames({ streamProtocolVersion: 1, events });
      assertEquals(replay.status, "ok");
      if (replay.status === "ok") {
        assertEquals(
          replay.frames.filter((frame) =>
            frame.class === "semantic" &&
            frame.event.type === "provider_tool_result"
          ).length,
          corrected ? 1 : 0,
        );
      }
      assertEquals(terminalStates[0]?.status, mode === "aborted" ? "cancelled" : "completed");
    }
  });

  it("does not emit local tool inputs through the exported aborted response builder", async () => {
    const metadata = { type: "data-veryfront.runtime_context" as const, data: {} };
    const buildState = createHostedChatFinalizeResponseBuildState({
      responseMessage: createResponseMessage({ parts: [metadata] }),
      isAborted: true,
      lifecycleAdapter: createLifecycleAdapter({
        durableRunMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      }),
      mirroredToolChunkState: createMirroredToolChunkState(),
      capturedMessageId: "assistant-message-1",
      incompleteToolCallsPartErrorText: "Tool call did not complete",
    });
    const state = await buildState({
      toolCalls: [{ toolCallId: "c", toolName: "web_fetch", input: {} }],
    });
    assertEquals(state.finalizedMessage.parts, [metadata]);
    assertEquals(state.fallbackChunks, []);
    assertEquals(state.hasIncompleteToolParts, false);
  });

  it("builds finalized response state and metadata without mirror fallback chunks", async () => {
    const buildState = createHostedChatFinalizeResponseBuildState({
      responseMessage: createResponseMessage({
        parts: [],
        metadata: {
          modelId: "gpt-test",
          usage: { inputTokens: 2, outputTokens: 3 },
        },
      }),
      isAborted: false,
      lifecycleAdapter: createLifecycleAdapter(),
      mirroredToolChunkState: createMirroredToolChunkState(),
      capturedMessageId: "assistant-message-1",
      incompleteToolCallsPartErrorText: "Tool call did not complete",
    });

    const state = await buildState({ text: "fallback text" });

    assertEquals(state.persistedMessage.parts, []);
    assertEquals(state.finalizedMessage.parts, [{ type: "text", text: "fallback text" }]);
    assertEquals(state.fallbackChunks, []);
    assertEquals(state.hasIncompleteToolParts, false);
    assertEquals(state.metadata, {
      modelId: "gpt-test",
      usage: { inputTokens: 2, outputTokens: 3 },
    });
  });

  it("builds detached fallback chunks only with content, mirror, and captured message id", async () => {
    const chunks: ChatUiMessageChunk<MessageMetadata>[] = [];
    const flushes: string[] = [];
    const buildState = createHostedChatFinalizeDetachedBuildState({
      capturedMessageId: "assistant-message-1",
      isAborted: false,
      lifecycleAdapter: createLifecycleAdapter({
        durableRunMirror: createDurableRunMirror({ chunks, flushes }),
      }),
      mirroredToolChunkState: createMirroredToolChunkState(),
      mirroredDurableOutput: false,
      incompleteToolCallsPartErrorText: "Tool call did not complete",
    });

    const state = await buildState({ text: "detached fallback" });

    assertEquals(state, {
      hasContent: true,
      fallbackChunks: [
        { type: "text-start", id: "assistant-message-1" },
        { type: "text-delta", id: "assistant-message-1", delta: "detached fallback" },
        { type: "text-end", id: "assistant-message-1" },
      ],
      hasIncompleteToolParts: false,
    });
  });

  it("requires a durable stream message id when a conversation id is present", async () => {
    await assertRejects(
      async () => {
        const streamResult = createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        });
        createHostedChatExecutionRuntime({
          agentId: "agent-1",
          modelId: "openai/gpt-5.4",
          originalMessages: [],
          runContext: { withContext: (fn) => fn() },
          abortSignal: new AbortController().signal,
          bootstrap: {
            cleanup: async () => {},
            lifecycleAdapter: createLifecycleAdapter({ messageId: null }),
            rootStreamWatchdog: createRootStreamWatchdog(),
            streamResult,
            streamingMessageId: null,
            capturedMessageId: null,
            capturedConversationId: "conversation-1",
            mirroredToolChunkState: createMirroredToolChunkState(),
          },
        });
      },
      Error,
      "DURABLE_CHAT_ROOT_REQUIRES_CONVERSATION",
    );
  });

  it("wires stream metadata and response message ids into runtime stream options", () => {
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const messageIds: string[] = [];
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      responseMessageId: "response-message-1",
      runContext: {
        withContext: (fn) => fn(),
        setMessageId: (messageId) => {
          messageIds.push(messageId);
        },
      },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter(),
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: (options) => {
            streamOptions = options;
          },
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    assertEquals(runtime.agentUIStream !== undefined, true);
    assertEquals(messageIds, ["stream-message-1"]);
    if (!streamOptions) {
      throw new Error("stream options were not captured");
    }
    assertEquals(streamOptions.generateMessageId?.(), "response-message-1");
    assertEquals(
      streamOptions.messageMetadata?.({
        part: {
          type: "finish",
          finishReason: "stop",
          totalUsage: {
            inputTokens: 5,
            outputTokens: 7,
          },
        },
      }),
      {
        agentId: "agent-1",
        modelId: "openai/gpt-5.4",
        runId: "10000000-0000-4000-8000-000000000006",
        streamingMessageId: "stream-message-1",
        usage: {
          inputTokens: 5,
          outputTokens: 7,
        },
      },
    );
  });

  for (const partType of ["text", "reasoning"] as const) {
    for (
      const mode of [
        "framing",
        "orphan-end",
        "unidentified-end",
        "substantive",
        "fallback",
      ] as const
    ) {
      it(`finalizes detached ${partType} ${mode} from the actual hosted mirroring path`, async () => {
        const terminalStates: HostedLifecycleTerminalState[] = [];
        const mirroredChunks: ChatUiMessageChunk<MessageMetadata>[] = [];
        const runtime = createHostedChatExecutionRuntime({
          agentId: "agent-1",
          modelId: "openai/gpt-5.4",
          originalMessages: [],
          runContext: { withContext: (fn) => fn() },
          abortSignal: new AbortController().signal,
          bootstrap: {
            cleanup: async () => {},
            lifecycleAdapter: createLifecycleAdapter({
              terminalStates,
              ...(mode === "unidentified-end" ? { messageId: null } : {}),
              durableRunMirror: createDurableRunMirror({ chunks: mirroredChunks, flushes: [] }),
            }),
            rootStreamWatchdog: createRootStreamWatchdog({ disposed: () => {} }),
            streamResult: {
              steps: Promise.resolve([mode === "fallback" ? { text: "Recovered content" } : {}]),
              toUIMessageStream: async function* () {
                yield {
                  type: "start",
                  ...(mode === "unidentified-end" ? {} : { messageId: "stream-message-1" }),
                };
                if (mode !== "orphan-end" && mode !== "unidentified-end") {
                  yield { type: `${partType}-start`, id: "part-1" };
                }
                if (mode === "substantive") {
                  yield { type: `${partType}-delta`, id: "part-1", delta: "Content" };
                }
                yield { type: `${partType}-end`, id: "part-1" };
              },
            },
            streamingMessageId: "stream-message-1",
            capturedMessageId: mode === "unidentified-end" ? null : "stream-message-1",
            ...(mode === "unidentified-end" ? {} : { capturedConversationId: "conversation-1" }),
            mirroredToolChunkState: createMirroredToolChunkState(),
          },
        });
        for await (const _chunk of runtime.agentUIStream) {
          /* Drain actual mirror and projection. */
        }
        await runtime.waitForFinish();
        assertEquals(
          mirroredChunks.some((chunk) => chunk.type === `${partType}-end`),
          true,
        );
        assertEquals(terminalStates.map((state) => [state.status, state.terminalErrorCode]), [[
          mode === "substantive" || mode === "fallback" ? "completed" : "failed",
          mode === "substantive" || mode === "fallback" ? undefined : "EMPTY_RESPONSE",
        ]]);
        if (mode === "fallback") {
          assertEquals(
            mirroredChunks.some((chunk) =>
              chunk.type === "text-delta" && chunk.delta === "Recovered content"
            ),
            true,
          );
        }
      });
    }
  }

  it("completes an unfinished detached reasoning block with only its missing suffix", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const mirroredChunks: ChatUiMessageChunk<MessageMetadata>[] = [];
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({
          terminalStates,
          durableRunMirror: createDurableRunMirror({ chunks: mirroredChunks, flushes: [] }),
        }),
        rootStreamWatchdog: createRootStreamWatchdog({ disposed: () => {} }),
        streamResult: {
          steps: Promise.resolve([{
            finishReason: "stop",
            response: {
              messages: [{
                role: "assistant",
                content: [{ type: "reasoning", text: "Partial thought" }],
              }],
            },
          }]),
          toUIMessageStream: async function* () {
            yield { type: "start", messageId: "stream-message-1" };
            yield { type: "reasoning-start", id: "reasoning-1" };
            yield { type: "reasoning-delta", id: "reasoning-1", delta: "Partial" };
          },
        },
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    for await (const _chunk of runtime.agentUIStream) {
      /* Drain actual mirror and projection. */
    }
    await runtime.waitForFinish();

    // The validated snapshot must keep the open block's identity, so the final
    // step appends the suffix to it instead of replaying the streamed prefix.
    assertEquals(
      mirroredChunks.flatMap((chunk) => chunk.type === "reasoning-delta" ? [chunk.delta] : []),
      ["Partial", " thought"],
    );
    assertEquals(
      mirroredChunks.filter((chunk) => chunk.type === "reasoning-start").length,
      1,
    );
    assertEquals(terminalStates.map((state) => state.status), ["completed"]);
  });

  it("finalizes detached streams when the finish handler never runs", async () => {
    let disposed = 0;
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog({
          disposed: () => {
            disposed += 1;
          },
        }),
        streamResult: createStreamResult({
          finalStep: { text: "detached fallback" },
          captureOptions: () => {},
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, [{ status: "completed" }]);
    assertEquals(disposed, 1);
  });

  for (
    const mode of [
      "missing-output",
      "late-body-error",
      "unfinished-tool",
      "denied-tool",
      "error-chunk",
      "final-step-content",
      "missing-tool-output",
      "empty-steps",
      "input-error",
      "missing-tool-input",
      "preliminary-only",
      "preliminary-fallback",
      "denied-reused-call",
      "idless-start",
      "fallback-reasoning",
    ] as const
  ) {
    it(`preserves mirrored output and terminal semantics for detached ${mode}`, async () => {
      const terminalStates: HostedLifecycleTerminalState[] = [];
      const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
      lifecycleAdapter.terminal.toTerminalState = (state) => state;
      const runtime = createHostedChatExecutionRuntime({
        agentId: "agent-1",
        modelId: "openai/gpt-5.4",
        originalMessages: [],
        runContext: { withContext: (fn) => fn() },
        abortSignal: new AbortController().signal,
        bootstrap: {
          cleanup: async () => {},
          lifecycleAdapter,
          rootStreamWatchdog: createRootStreamWatchdog({ disposed: () => {} }),
          streamResult: {
            steps: Promise.resolve([{
              finishReason: "stop",
              ...(mode === "fallback-reasoning"
                ? {
                  response: {
                    messages: [{
                      role: "assistant",
                      content: [{ type: "reasoning", text: "Recovered reasoning" }],
                    }],
                  },
                }
                : {}),
              ...(mode === "final-step-content" ? { text: "Final step only" } : {}),
              ...((mode === "missing-tool-output" || mode === "missing-tool-input" ||
                  mode === "preliminary-fallback")
                ? {
                  toolResults: [{
                    toolCallId: "call-1",
                    toolName: "lookup",
                    input: { key: "one" },
                    output: { found: true },
                  }],
                }
                : {}),
            }]),
            toUIMessageStream: async function* (options) {
              yield {
                type: "start",
                ...(mode === "idless-start" ? {} : { messageId: "stream-message-1" }),
              };
              yield { type: "message-metadata", messageMetadata: { modelId: "openai/gpt-5.4" } };
              yield { type: "start-step" };
              if (mode === "empty-steps" || mode === "fallback-reasoning") {
                yield { type: "finish-step" };
                return;
              }
              yield { type: "text-start", id: "text-1" };
              yield { type: "text-delta", id: "text-1", delta: "Preserved " };
              yield { type: "text-delta", id: "text-1", delta: "answer" };
              yield { type: "text-end", id: "text-1" };
              if (mode === "missing-tool-input") {
                yield { type: "tool-input-start", toolCallId: "call-1", toolName: "lookup" };
              } else if (mode === "input-error") {
                yield { type: "tool-input-start", toolCallId: "call-1", toolName: "lookup" };
                yield {
                  type: "tool-input-error",
                  toolCallId: "call-1",
                  toolName: "lookup",
                  input: { key: "one" },
                  errorText: "Invalid arguments",
                };
              } else {yield {
                  type: "tool-input-available",
                  toolCallId: "call-1",
                  toolName: "lookup",
                  input: { key: "one" },
                };}
              if (mode === "denied-reused-call") {
                yield { type: "tool-output-denied", toolCallId: "call-1" };
                yield { type: "tool-input-start", toolCallId: "call-1", toolName: "lookup" };
                yield {
                  type: "tool-input-available",
                  toolCallId: "call-1",
                  toolName: "lookup",
                  input: { key: "one" },
                };
                yield {
                  type: "tool-output-available",
                  toolCallId: "call-1",
                  output: { found: true },
                };
              } else if (mode === "preliminary-only" || mode === "preliminary-fallback") {
                yield {
                  type: "tool-output-available",
                  toolCallId: "call-1",
                  output: { progress: true },
                  preliminary: true,
                };
              } else if (mode === "denied-tool") {
                yield { type: "tool-output-denied", toolCallId: "call-1" };
              } else if (
                mode !== "unfinished-tool" && mode !== "missing-tool-output" &&
                mode !== "input-error" && mode !== "missing-tool-input"
              ) {
                yield {
                  type: "tool-output-available",
                  toolCallId: "call-1",
                  output: { found: true },
                };
              }
              yield { type: "finish-step" };
              if (mode === "error-chunk") {
                yield { type: "error", errorText: "Provider stream failed" };
              }
              if (mode === "late-body-error") {
                options?.onError?.(new Error("provider response body read failed"));
              }
            },
          },
          streamingMessageId: "stream-message-1",
          capturedMessageId: "stream-message-1",
          capturedConversationId: "conversation-1",
          mirroredToolChunkState: createMirroredToolChunkState(),
        },
      });
      for await (const _chunk of runtime.agentUIStream) { /* Drain the actual hosted mirror. */ }
      await runtime.waitForFinish();
      assertEquals(terminalStates.length, 1);
      if (mode === "empty-steps") {
        assertEquals(terminalStates[0]?.status, "failed");
        return;
      }
      if (mode === "unfinished-tool" || mode === "preliminary-only") {
        assertEquals(terminalStates[0]?.status, "failed");
        assertEquals(terminalStates[0]?.terminalErrorCode, "INCOMPLETE_TOOL_CALLS");
        return;
      }
      assertEquals(terminalStates[0]?.status, "completed");
      const output = terminalStates[0]?.output as ChatUiMessage;
      assertEquals(output.id, "stream-message-1");
      assertEquals(output.metadata?.modelId, "openai/gpt-5.4");
      assertEquals(output.parts[0]?.type, "step-start");
      if (mode === "fallback-reasoning") {
        assertObjectMatch(output.parts.find((part) => part.type === "reasoning")!, {
          text: "Recovered reasoning",
        });
        return;
      }
      assertObjectMatch(output.parts.find((part) => part.type === "text")!, {
        type: "text",
        text: "Preserved answer",
      });
      assertObjectMatch(output.parts.find((part) => part.type === "tool-lookup")!, {
        type: "tool-lookup",
        toolCallId: "call-1",
        state: mode === "denied-tool"
          ? "output-denied"
          : mode === "input-error"
          ? "output-error"
          : "output-available",
        input: { key: "one" },
        ...(mode === "denied-tool" || mode === "input-error" ? {} : { output: { found: true } }),
      });
    });
  }

  it("uses response finish events instead of detached fallback when present", async () => {
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: (options) => {
            streamOptions = options;
          },
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    if (!streamOptions) {
      throw new Error("stream options were not captured");
    }

    await streamOptions.onFinish?.({
      messages: [],
      isContinuation: false,
      responseMessage: createResponseMessage({ parts: [{ type: "text", text: "done" }] }),
      isAborted: false,
      finishReason: "stop",
    });
    await runtime.waitForFinish();

    assertEquals(terminalStates, [{ status: "completed" }]);
  });

  it("keeps a watchdog-first response failure authoritative over the callback abort flag", async () => {
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const caller = new AbortController();
    const watchdog = new AbortController();
    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent: {
        stream: async () =>
          createStreamResult({
            finalStep: {},
            captureOptions: (options) => streamOptions = options,
          }),
      },
      cleanup: async () => {},
      lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: caller.signal,
      createRootStreamWatchdog: () => createRootStreamWatchdog({ signal: watchdog.signal }),
    });
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (operation) => operation() },
      abortSignal: caller.signal,
      bootstrap,
    });
    if (!streamOptions) throw new Error("Stream options were not captured");
    const reason = new DOMException("Stream timeout", "AbortError");
    watchdog.abort(reason);
    caller.abort(reason);
    await streamOptions.onFinish?.({
      messages: [],
      isContinuation: false,
      responseMessage: createResponseMessage({ parts: [] }),
      isAborted: true,
      finishReason: "stop",
    });
    await runtime.waitForFinish();
    assertEquals(terminalStates.map((state) => [state.status, state.terminalErrorCode]), [
      ["failed", "STREAM_TIMEOUT"],
    ]);
  });

  it("marks the root run failed when response finalization itself rejects", async () => {
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const durableRunMirror: ConversationRunChunkMirror = {
      ...createDurableRunMirror({ chunks: [], flushes: [] }),
      flush: async () => {
        throw new Error("flush failed");
      },
    };
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates, durableRunMirror }),
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: (options) => {
            streamOptions = options;
          },
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    if (!streamOptions) {
      throw new Error("stream options were not captured");
    }

    await streamOptions.onFinish?.({
      messages: [],
      isContinuation: false,
      responseMessage: createResponseMessage({ parts: [{ type: "text", text: "done" }] }),
      isAborted: false,
      finishReason: "stop",
    });
    await runtime.waitForFinish();

    assertEquals(terminalStates.length, 1, "a failed terminal state must be dispatched");
    assertEquals(terminalStates[0]?.status, "failed");
    assertEquals(
      terminalStates[0]?.terminalErrorCode,
      "STREAM_ERROR",
      "finalization failures must be classified as stream errors",
    );
    assertEquals(terminalStates[0]?.terminalErrorMessage, "flush failed");
  });

  it("fail disposes the watchdog, runs cleanup and marks the durable root run failed", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    let disposed = 0;
    let cleanupCount = 0;
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {
          cleanupCount += 1;
        },
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog({
          disposed: () => {
            disposed += 1;
          },
        }),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    await runtime.fail(new Error("boom"));

    assertEquals(disposed, 1, "watchdog must be disposed on fail");
    assertEquals(cleanupCount, 1, "cleanup must run once on fail");
    assertEquals(
      terminalStates,
      [{ status: "failed", terminalErrorCode: "STREAM_ERROR", terminalErrorMessage: "boom" }],
      "durable root run must be finalized as failed",
    );
  });

  it("fail preserves private native provider authentication classification in durable terminal state", async () => {
    for (const status of [401, 403]) {
      const terminalStates: HostedLifecycleTerminalState[] = [];
      let disposed = 0;
      let cleanupCount = 0;
      const runtime = createHostedChatExecutionRuntime({
        agentId: "agent-1",
        modelId: "openai/gpt-5.4",
        originalMessages: [],
        runContext: { withContext: (fn) => fn() },
        abortSignal: new AbortController().signal,
        bootstrap: {
          cleanup: async () => {
            cleanupCount += 1;
          },
          lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
          rootStreamWatchdog: createRootStreamWatchdog({
            disposed: () => {
              disposed += 1;
            },
          }),
          streamResult: createStreamResult({
            finalStep: {},
            captureOptions: () => {},
          }),
          streamingMessageId: "stream-message-1",
          capturedMessageId: "stream-message-1",
          capturedConversationId: "conversation-1",
          mirroredToolChunkState: createMirroredToolChunkState(),
        },
      });

      await runtime.fail(createRuntimeProviderStreamFailure(
        new ProviderRequestError({
          provider: "anthropic",
          status,
          retryable: false,
          message: "synthetic-private-diagnostic",
        }),
      ));

      assertEquals(disposed, 1, "watchdog must be disposed on fail");
      assertEquals(cleanupCount, 1, "cleanup must run once on fail");
      assertEquals(
        terminalStates,
        [{
          status: "failed",
          terminalErrorCode: "agent-provider-auth-error",
          terminalErrorMessage: "Agent provider authentication failed",
        }],
        "durable root run must be finalized as failed",
      );
    }
  });

  it("fail logs and resolves when marking the durable root run failed rejects", async () => {
    const { logger, errors } = createLogger();
    const lifecycleAdapter = createLifecycleAdapter();
    lifecycleAdapter.terminal.finalizeRun = async () => {
      throw new Error("finalize rejected");
    };
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      logger,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter,
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    await runtime.fail(new Error("boom"));

    assertEquals(errors, [
      {
        message: "Failed to mark durable chat root run as failed",
        metadata: {
          conversationId: "conversation-1",
          runId: "10000000-0000-4000-8000-000000000006",
          error: "finalize rejected",
        },
      },
    ], "finalization failures inside fail must be logged rather than thrown");
  });

  it("stops cleanly when a late reasoning append finds a deleted run after local completion", async () => {
    let appendRequestCount = 0;
    const finalizeRequestStatuses: string[] = [];
    const errorLogs: string[] = [];
    const observedTerminalStatuses: string[] = [];
    const appendResponse = Promise.withResolvers<Response>();
    const resourceNotFoundFetch: typeof globalThis.fetch = () => {
      appendRequestCount += 1;
      return appendResponse.promise;
    };

    const durableRunMirror = createHostedConversationRunChunkMirror({
      authToken: "token",
      apiUrl: "https://api.example.test",
      conversationId: "conversation-1",
      runId: "10000000-0000-4000-8000-000000000006",
      latestEventId: 0,
      batchSize: 1,
      fetch: resourceNotFoundFetch,
      instrumentation: {
        error: (message) => {
          errorLogs.push(message);
        },
      },
    });
    const lifecycleAdapter = createLifecycleAdapter({ durableRunMirror });
    const rejectFinalize = async (state: HostedLifecycleTerminalState) => {
      finalizeRequestStatuses.push(state.status);
      throw new Error("resource-not-found");
    };
    lifecycleAdapter.terminal.finalizeRun = rejectFinalize;
    lifecycleAdapter.terminal.cancelRun = rejectFinalize;
    lifecycleAdapter.terminal.onTerminalState = async (state) => {
      observedTerminalStatuses.push(state.status);
    };
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      logger: {
        error: (message) => {
          errorLogs.push(message);
        },
        warn: () => {},
      },
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter,
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: (options) => {
            streamOptions = options;
          },
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    if (!streamOptions) {
      throw new Error("stream options were not captured");
    }

    await durableRunMirror.handleChunk({
      type: "reasoning-delta",
      id: "reasoning-1",
      delta: "late reasoning",
    });
    assertEquals(appendRequestCount, 1);
    const finishPromise = streamOptions.onFinish?.({
      messages: [],
      isContinuation: false,
      responseMessage: createResponseMessage({ parts: [{ type: "text", text: "done" }] }),
      isAborted: false,
      finishReason: "stop",
    });
    if (!finishPromise) {
      throw new Error("finish callback did not return its completion promise");
    }
    appendResponse.resolve(
      Response.json(
        {
          type: "https://api.veryfront.com/errors/resource-not-found",
          title: "Resource Not Found",
          status: 404,
          slug: "resource-not-found",
          category: "RESOURCE",
          detail: "Run not found",
          instance: "/conversations/conversation-1/runs/root-run-1/events",
          suggestion: "Verify the resource ID exists and you have access to it.",
        },
        { status: 404 },
      ),
    );
    await finishPromise;
    await runtime.waitForFinish();
    const drainedMirror = durableRunMirror.getSnapshot();
    durableRunMirror.dispose();

    assertEquals(
      {
        appendRequestCount,
        mirror: drainedMirror,
        finalizeRequestStatuses,
        errorLogs,
        observedTerminalStatuses,
      },
      {
        appendRequestCount: 1,
        mirror: {
          latestEventId: 0,
          latestExternalEventSequence: 0,
          pendingEventCount: 0,
          consecutiveFailures: 0,
          disabled: true,
          hasFlushTimer: false,
          hasRetryTimer: false,
          inFlight: false,
          appendRequestCount: 1,
          disableReason: "run_terminal",
        },
        finalizeRequestStatuses: [],
        errorLogs: [],
        observedTerminalStatuses: ["completed"],
      },
    );
  });

  it("mirrors a pending knowledge source before response finalization flushes", async () => {
    const knowledgePath = "knowledge/product/limits.md";
    const chunks: ChatUiMessageChunk<MessageMetadata>[] = [];
    const lifecycleOrder: string[] = [];
    const terminalStates: HostedLifecycleTerminalState[] = [];
    let resolveFinalizationFlush!: () => void;
    const finalizationFlushed = new Promise<void>((resolve) => {
      resolveFinalizationFlush = resolve;
    });
    const durableRunMirror = createDurableRunMirror({ chunks, flushes: lifecycleOrder });
    const handleChunk = durableRunMirror.handleChunk;
    const flush = durableRunMirror.flush;
    durableRunMirror.handleChunk = async (chunk) => {
      lifecycleOrder.push(chunk.type);
      await handleChunk(chunk);
    };
    durableRunMirror.flush = async () => {
      const snapshot = await flush();
      resolveFinalizationFlush();
      return snapshot;
    };
    const streamResult: HostedChatRuntimeStreamResult = {
      steps: Promise.resolve([{}]),
      toUIMessageStream: (options = {}) =>
        (async function* () {
          yield {
            type: "tool-input-available" as const,
            toolCallId: "tc-knowledge",
            toolName: "get_file",
            input: { path: knowledgePath },
          };
          yield {
            type: "tool-output-available" as const,
            toolCallId: "tc-knowledge",
            output: { path: knowledgePath, content: "# Limits" },
          };
          await options.onFinish?.({
            messages: [],
            isContinuation: false,
            responseMessage: createResponseMessage({
              parts: [{ type: "text", text: "The documented limit applies." }],
            }),
            isAborted: false,
            finishReason: "stop",
          });
          await finalizationFlushed;
          yield { type: "finish" as const, finishReason: "stop" as const };
        })(),
    };
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ durableRunMirror, terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult,
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    const outputChunks: ChatUiMessageChunk<MessageMetadata>[] = [];

    for await (const chunk of runtime.agentUIStream) {
      outputChunks.push(chunk);
    }
    await runtime.waitForFinish();

    const sourceChunk = {
      type: "source-document" as const,
      sourceId: knowledgeDocumentSourceId(knowledgePath),
      mediaType: "text/markdown",
      title: "Limits",
    };
    assertEquals(
      outputChunks.filter((chunk) => chunk.type === "source-document"),
      [sourceChunk],
    );
    assertEquals(
      chunks.filter((chunk) => chunk.type === "source-document"),
      [sourceChunk],
    );
    assertEquals(
      lifecycleOrder.indexOf("source-document") < lifecycleOrder.indexOf("flush"),
      true,
    );
    assertEquals(terminalStates, [{ status: "completed" }]);
  });

  it("completes response finalization with provider-owned tool input still open", async () => {
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "anthropic/claude-sonnet-4-5-20250929",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: (options) => {
            streamOptions = options;
          },
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    if (!streamOptions) {
      throw new Error("stream options were not captured");
    }

    await streamOptions.onFinish?.({
      messages: [],
      isContinuation: false,
      responseMessage: createResponseMessage({
        parts: [
          { type: "text", text: "done" },
          {
            type: "tool-web_fetch",
            toolCallId: "srvtoolu-fetch",
            input: { url: "https://example.com/docs" },
            state: "input-available",
            providerExecuted: true,
          },
        ],
      }),
      isAborted: false,
      finishReason: "stop",
    });
    await runtime.waitForFinish();

    assertEquals(terminalStates, [{ status: "completed" }]);
  });

  it("completes response finalization with provider-owned web tool input still open", async () => {
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "anthropic/claude-sonnet-4-5-20250929",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: (options) => {
            streamOptions = options;
          },
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    if (!streamOptions) {
      throw new Error("stream options were not captured");
    }

    await streamOptions.onFinish?.({
      messages: [],
      isContinuation: false,
      responseMessage: createResponseMessage({
        parts: [
          { type: "text", text: "done" },
          {
            type: "tool-web_fetch",
            toolCallId: "srvtoolu-fetch",
            input: { url: "https://veryfront.com/docs/agent/create-agent" },
            state: "input-available",
            providerExecuted: true,
          },
        ],
      }),
      isAborted: false,
      finishReason: "stop",
    });
    await runtime.waitForFinish();

    assertEquals(terminalStates, [{ status: "completed" }]);
  });

  it("fails response finalization with a local web_fetch input still open", async () => {
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: (options) => {
            streamOptions = options;
          },
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    if (!streamOptions) {
      throw new Error("stream options were not captured");
    }

    await streamOptions.onFinish?.({
      messages: [],
      isContinuation: false,
      responseMessage: createResponseMessage({
        parts: [
          { type: "text", text: "done" },
          {
            type: "tool-web_fetch",
            toolCallId: "local-fetch",
            input: { url: "https://veryfront.com/docs/agent/create-agent" },
            state: "input-available",
          },
        ],
      }),
      isAborted: false,
      finishReason: "stop",
    });
    await runtime.waitForFinish();

    assertEquals(terminalStates.length, 1);
    assertEquals(terminalStates[0]?.status, "failed");
    // The status alone does not identify the cause, and a local tool left at
    // `input-available` must fail for this reason rather than any other.
    assertEquals(terminalStates[0]?.terminalErrorCode, "INCOMPLETE_TOOL_CALLS");
  });

  it("records stream errors before detached finalization fallback", async () => {
    let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog(),
        streamResult: createStreamResult({
          finalStep: { text: "detached fallback" },
          captureOptions: (options) => {
            streamOptions = options;
          },
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });
    if (!streamOptions) {
      throw new Error("stream options were not captured");
    }

    assertEquals(streamOptions.onError?.(new Error("stream failed")), "stream failed");
    await runtime.waitForFinish();

    assertEquals(terminalStates, [
      {
        status: "failed",
        terminalErrorCode: "STREAM_ERROR",
        terminalErrorMessage: "stream failed",
      },
    ]);
  });

  it("sanitizes internal abort reasons before detached finalization fallback", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const internalController = new AbortController();
    internalController.abort(new Error("internal watchdog token=secret"));
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog({ signal: internalController.signal }),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, [{
      status: "failed",
      terminalErrorCode: "STREAM_ERROR",
      terminalErrorMessage: "Hosted chat stream stopped before producing a response",
    }]);
  });

  it("canonicalizes timeout-shaped internal abort reasons before terminal dispatch", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const internalController = new AbortController();
    internalController.abort(new Error("stream timeout token=secret"));
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog({ signal: internalController.signal }),
        streamResult: createStreamResult({
          finalStep: {},
          captureOptions: () => {},
        }),
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, [{
      status: "failed",
      terminalErrorCode: "STREAM_TIMEOUT",
      terminalErrorMessage:
        "This run timed out before the agent finished. Try again to continue, or narrow the request.",
    }]);
  });

  it("classifies connected watchdog-first aborts that happen while detached finalization awaits final steps", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const callerAbortController = new AbortController();
    const watchdogAbortController = new AbortController();
    const pendingSteps = Promise.withResolvers<readonly unknown[]>();
    const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
    const agent: HostedChatRuntimeAgent = {
      stream: async () => ({
        steps: pendingSteps.promise,
        toUIMessageStream: () => emptyStream(),
      }),
    };
    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: callerAbortController.signal,
      createRootStreamWatchdog: () =>
        createRootStreamWatchdog({
          signal: watchdogAbortController.signal,
        }),
    });
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: callerAbortController.signal,
      bootstrap,
    });

    const finished = runtime.waitForFinish();
    const sharedAbortReason = new Error("shared abort token=secret");
    watchdogAbortController.abort(sharedAbortReason);
    callerAbortController.abort(sharedAbortReason);
    pendingSteps.resolve([]);
    await finished;

    assertEquals(terminalStates, [{
      status: "failed",
      terminalErrorCode: "STREAM_ERROR",
      terminalErrorMessage: "Hosted chat stream stopped before producing a response",
    }]);
  });

  it("canonicalizes timeout aborts that happen while detached finalization awaits final steps", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const internalController = new AbortController();
    const pendingSteps = Promise.withResolvers<readonly unknown[]>();
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {},
        lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
        rootStreamWatchdog: createRootStreamWatchdog({ signal: internalController.signal }),
        streamResult: {
          steps: pendingSteps.promise,
          toUIMessageStream: () => emptyStream(),
        },
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    const finished = runtime.waitForFinish();
    internalController.abort(new Error("stream timeout token=secret"));
    pendingSteps.resolve([]);
    await finished;

    assertEquals(terminalStates, [{
      status: "failed",
      terminalErrorCode: "STREAM_TIMEOUT",
      terminalErrorMessage:
        "This run timed out before the agent finished. Try again to continue, or narrow the request.",
    }]);
  });

  it("keeps connected caller-first abort semantics while detached finalization awaits final steps", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const callerAbortController = new AbortController();
    const watchdogAbortController = new AbortController();
    const pendingSteps = Promise.withResolvers<readonly unknown[]>();
    const lifecycleAdapter = createLifecycleAdapter({ terminalStates });
    const agent: HostedChatRuntimeAgent = {
      stream: async () => ({
        steps: pendingSteps.promise,
        toUIMessageStream: () => emptyStream(),
      }),
    };
    const bootstrap = await createHostedChatExecutionRuntimeBootstrap({
      agent,
      cleanup: async () => {},
      lifecycleAdapter,
      durableRunEventMirror: createDurableRunMirror({ chunks: [], flushes: [] }),
      finalMessages: [],
      conversationId: "conversation-1",
      abortSignal: callerAbortController.signal,
      createRootStreamWatchdog: () =>
        createRootStreamWatchdog({
          signal: watchdogAbortController.signal,
        }),
    });
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: callerAbortController.signal,
      bootstrap,
    });

    const finished = runtime.waitForFinish();
    const sharedAbortReason = new Error("shared abort token=secret");
    callerAbortController.abort(sharedAbortReason);
    watchdogAbortController.abort(sharedAbortReason);
    pendingSteps.resolve([]);
    await finished;

    assertEquals(terminalStates, [{
      status: "cancelled",
      terminalErrorCode: "ABORTED",
      terminalErrorMessage: "Chat stream aborted",
    }]);
  });

  it("keeps late confirmed manual pause nonterminal while detached finalization awaits final steps", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const chunks: ChatUiMessageChunk<MessageMetadata>[] = [];
    const flushes: string[] = [];
    const lifecycleAdapter = createLifecycleAdapter({
      terminalStates,
      durableRunMirror: createDurableRunMirror({ chunks, flushes }),
    });
    const pauseLifetime = new AbortController();
    const capability = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: pauseLifetime.signal,
      fetch: () => Promise.resolve(Response.json({ stop: true })),
    });
    const internalController = new AbortController();
    const pendingSteps = Promise.withResolvers<readonly unknown[]>();
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {
          recordHostedAgentPauseCleanup(lifecycleAdapter, true);
        },
        lifecycleAdapter,
        rootStreamWatchdog: createRootStreamWatchdog({ signal: internalController.signal }),
        streamResult: {
          steps: pendingSteps.promise,
          toUIMessageStream: () => emptyStream(),
        },
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    const finished = runtime.waitForFinish();
    await capability.acknowledge({
      version: 1,
      nextStep: 0,
      messages: [],
      toolCalls: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      latestAssistantText: "",
      completed: false,
      recoveredEmptyResponse: false,
      recoveredInterruptedLocalToolBatch: false,
    });
    capability.persisted?.(true);
    inheritHostedAgentPauseCapability(lifecycleAdapter, capability);
    internalController.abort(new Error("internal watchdog token=secret"));
    pendingSteps.resolve([]);
    await finished;

    assertEquals(terminalStates, []);
    assertEquals(flushes, ["flush"]);
    assertEquals(canSettleHostedAgentPause(lifecycleAdapter), true);
  });
  it("keeps confirmed manual pause nonterminal when the internal watchdog aborts", async () => {
    const terminalStates: HostedLifecycleTerminalState[] = [];
    const chunks: ChatUiMessageChunk<MessageMetadata>[] = [];
    const flushes: string[] = [];
    const lifecycleAdapter = createLifecycleAdapter({
      terminalStates,
      durableRunMirror: createDurableRunMirror({ chunks, flushes }),
    });
    const pauseLifetime = new AbortController();
    const capability = createRunBoundAgentManualPause({
      apiUrl: "https://api.example.com",
      runId: "run_pause_test",
      token: "pause-test-token",
      signal: pauseLifetime.signal,
      fetch: () => Promise.resolve(Response.json({ stop: true })),
    });
    await capability.acknowledge({
      version: 1,
      nextStep: 0,
      messages: [],
      toolCalls: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      latestAssistantText: "",
      completed: false,
      recoveredEmptyResponse: false,
      recoveredInterruptedLocalToolBatch: false,
    });
    capability.persisted?.(true);
    inheritHostedAgentPauseCapability(lifecycleAdapter, capability);

    const internalController = new AbortController();
    internalController.abort(new Error("internal watchdog token=secret"));
    const runtime = createHostedChatExecutionRuntime({
      agentId: "agent-1",
      modelId: "openai/gpt-5.4",
      originalMessages: [],
      runContext: { withContext: (fn) => fn() },
      abortSignal: new AbortController().signal,
      bootstrap: {
        cleanup: async () => {
          recordHostedAgentPauseCleanup(lifecycleAdapter, true);
        },
        lifecycleAdapter,
        rootStreamWatchdog: createRootStreamWatchdog({ signal: internalController.signal }),
        streamResult: {
          get steps(): Promise<readonly unknown[]> {
            throw new Error("paused runs must not read detached final steps");
          },
          toUIMessageStream: () => emptyStream(),
        },
        streamingMessageId: "stream-message-1",
        capturedMessageId: "stream-message-1",
        capturedConversationId: "conversation-1",
        mirroredToolChunkState: createMirroredToolChunkState(),
      },
    });

    await runtime.waitForFinish();

    assertEquals(terminalStates, []);
    assertEquals(flushes, ["flush"]);
    assertEquals(canSettleHostedAgentPause(lifecycleAdapter), true);
  });

  it("preserves coded canonical errors through the production stream callback", async () => {
    const cases = [
      {
        code: "INSUFFICIENT_CREDITS",
        message: "Agent run credit limit exceeded: 2 credits required, 1 remaining. " +
          "Start a new reviewed run or reduce the scope of this run.",
      },
      {
        code: "RESOURCE_LIMIT_EXCEEDED",
        message: "Resource limit exceeded",
      },
      {
        code: "AI_PROVIDER_BILLING_ERROR",
        message:
          "The configured AI provider account cannot process this request. Try a different model, " +
          "or ask an administrator to check provider billing.",
      },
    ] as const;

    for (const expected of cases) {
      let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
      const terminalStates: HostedLifecycleTerminalState[] = [];
      const runtime = createHostedChatExecutionRuntime({
        agentId: "agent-1",
        modelId: "openai/gpt-5.4",
        originalMessages: [],
        runContext: { withContext: (fn) => fn() },
        abortSignal: new AbortController().signal,
        bootstrap: {
          cleanup: async () => {},
          lifecycleAdapter: createLifecycleAdapter({ terminalStates }),
          rootStreamWatchdog: createRootStreamWatchdog(),
          streamResult: createStreamResult({
            finalStep: { text: "detached fallback" },
            captureOptions: (options) => {
              streamOptions = options;
            },
          }),
          streamingMessageId: "stream-message-1",
          capturedMessageId: "stream-message-1",
          capturedConversationId: "conversation-1",
          mirroredToolChunkState: createMirroredToolChunkState(),
        },
      });
      if (!streamOptions?.onError) {
        throw new Error("stream error callback was not captured");
      }

      assertEquals(
        Reflect.apply(streamOptions.onError, undefined, [expected.message, {
          code: expected.code,
        }]),
        expected.message,
      );
      await runtime.waitForFinish();

      assertEquals(terminalStates, [{
        status: "failed",
        terminalErrorCode: expected.code,
        terminalErrorMessage: expected.message,
      }]);
    }
  });
});
