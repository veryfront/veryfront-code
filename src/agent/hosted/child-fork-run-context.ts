import type { ChatMessageMetadata, ChatUiMessageChunk } from "#veryfront/chat/protocol.ts";
import {
  createHostedChildMirrorContext,
  type HostedChildChunkMirror,
  type HostedChildMirrorContext,
} from "./child-mirror.ts";
import {
  type ConversationRunChunkMirror,
  type HostedConversationRunChunkMirrorInstrumentation,
} from "../conversation/run-chunk-mirror.ts";
import {
  createHostedConversationRunChunkMirrorFromCapability,
  getActiveHostedRunEventWriterCapability,
  type HostedRunEventWriterCapability,
} from "./child-run-event-writer-token.ts";
import {
  createHostedChildPendingToolLifecycle,
  createHostedChildPendingToolLifecycleLogger,
  type HostedChildPendingToolLifecycleLogContext,
  type HostedChildPendingToolLifecycleLogWriter,
} from "./child-pending-tool-lifecycle.ts";
import {
  executeHostedChildForkStream,
  type ExecuteHostedChildForkStreamInput,
  handleHostedChildForkFailure,
  type HandleHostedChildForkFailureInput,
  type HostedChildForkPendingToolLifecycle,
} from "./child-fork-stream-execution.ts";
import {
  closeChildRunExecutionBuffers,
  finalizeChildRunExecutionResources,
} from "../child-run/execution-cleanup.ts";
import type {
  ChildRunExecutionResult,
  ChildRunExecutionSnapshot,
} from "../child-run/execution-snapshot.ts";
import { isChildRunAbortError } from "../child-run/execution-support.ts";
import { type HostedChildRunIdentifiers, HostedChildTerminalStateError } from "./child-status.ts";

/** Public API contract for hosted child fork tool call snapshot. */
export interface HostedChildForkToolCallSnapshot {
  toolName: string;
  toolCallId: string;
  input?: unknown;
}

/** Public API contract for hosted child fork tool result snapshot. */
export interface HostedChildForkToolResultSnapshot {
  toolName: string;
  toolCallId: string;
  input: unknown;
  output: unknown;
}

/** State for hosted child fork stream. */
export interface HostedChildForkStreamState {
  finalText: string;
}

/** Context for hosted child fork stream mirror. */
export interface HostedChildForkStreamMirrorContext {
  durableRunMirror: boolean;
  durableMessageId: string | null;
  durableReasoningMessageId: string | null;
  durableMirrorState: HostedChildMirrorContext["state"];
  appendDurableMirrorChunk: (chunk: ChatUiMessageChunk<ChatMessageMetadata>) => Promise<void>;
  closeDurableMirrorReasoning: () => Promise<void>;
  closeDurableMirrorText: () => Promise<void>;
  markDurableStepStarted: () => void;
  hasStartedStep: () => boolean;
  hasEmittedProgress: () => boolean;
}

/** Context for hosted child fork run. */
export interface HostedChildForkRunContext {
  mirrorContext: HostedChildMirrorContext;
  streamMirrorContext: HostedChildForkStreamMirrorContext;
  pendingToolLifecycle: HostedChildForkPendingToolLifecycle;
  toolCalls: HostedChildForkToolCallSnapshot[];
  toolResults: HostedChildForkToolResultSnapshot[];
  streamState: HostedChildForkStreamState;
}

/** Context for hosted durable child fork run. */
export type HostedDurableChildForkRunContext = HostedChildForkRunContext & {
  durableRunMirror: ConversationRunChunkMirror | null;
};

/** Input payload for hosted child fork run context. */
export interface HostedChildForkRunContextInput {
  mirror: HostedChildChunkMirror | null;
  messageId?: string | null;
  reasoningMessageId?: string | null;
  pendingToolLogContext: HostedChildPendingToolLifecycleLogContext;
  pendingToolLogWriter?: HostedChildPendingToolLifecycleLogWriter;
  filterErrorMessage?: (message: string) => string;
}

/**
 * Input for a hosted durable child fork context.
 *
 * Durable mirroring is enabled only by an exact-child writer capability.
 * Omitting the capability leaves `durableRunMirror` unset; raw API tokens are
 * not accepted as event-writer authority.
 */
export interface HostedDurableChildForkRunContextInput {
  /** Exact-child writer authority, or an authority installed by the framework scope. */
  runEventWriterCapability?: HostedRunEventWriterCapability;
  durableChildRun?: HostedChildRunIdentifiers;
  instrumentation?: HostedConversationRunChunkMirrorInstrumentation;
  pendingToolLogContext: HostedChildPendingToolLifecycleLogContext;
  pendingToolLogWriter?: HostedChildPendingToolLifecycleLogWriter;
  filterErrorMessage?: (message: string) => string;
}

/** Input payload for handle hosted child fork run context error. */
export interface HandleHostedChildForkRunContextErrorInput {
  error: unknown;
  abortSignal?: AbortSignal;
  description: string;
  kind: string;
  runContext: HostedChildForkRunContext;
  usage?: ChildRunExecutionSnapshot["usage"];
  startTime: number;
  onSettled?: (snapshot: ChildRunExecutionSnapshot) => void | Promise<void>;
  shouldRethrowError?: (error: unknown) => boolean;
  writeLog?: HandleHostedChildForkFailureInput["writeLog"];
}

/** Input payload for finalize hosted child fork run context resources. */
export interface FinalizeHostedChildForkRunContextResourcesInput {
  runContext: HostedChildForkRunContext;
  monitorAbortController?: AbortController | null;
  monitorPromise?: Promise<void>;
  flushMirror?: () => Promise<void>;
  closeTooling?: () => Promise<void>;
  closeRuntime?: () => Promise<void>;
}

/** Context for create hosted child fork run. */
export function createHostedChildForkRunContext(
  input: HostedChildForkRunContextInput,
): HostedChildForkRunContext {
  const mirrorContext = createHostedChildMirrorContext({
    mirror: input.mirror,
    messageId: input.messageId,
    reasoningMessageId: input.reasoningMessageId,
  });
  const { filterErrorMessage } = input;
  const streamMirrorContext: HostedChildForkStreamMirrorContext = {
    durableRunMirror: Boolean(mirrorContext.mirror),
    durableMessageId: mirrorContext.messageId,
    durableReasoningMessageId: mirrorContext.reasoningMessageId,
    durableMirrorState: mirrorContext.state,
    appendDurableMirrorChunk: filterErrorMessage
      ? (chunk) =>
        mirrorContext.appendChunk(
          "errorText" in chunk
            ? { ...chunk, errorText: filterErrorMessage(chunk.errorText) }
            : chunk,
        )
      : mirrorContext.appendChunk,
    closeDurableMirrorReasoning: mirrorContext.closeReasoningSegment,
    closeDurableMirrorText: mirrorContext.closeTextSegment,
    markDurableStepStarted: mirrorContext.markStepStarted,
    hasStartedStep: mirrorContext.hasStartedStep,
    hasEmittedProgress: mirrorContext.hasEmittedProgress,
  };

  return {
    mirrorContext,
    streamMirrorContext,
    pendingToolLifecycle: createHostedChildPendingToolLifecycle({
      appendMirrorChunk: streamMirrorContext.appendDurableMirrorChunk,
      logger: input.pendingToolLogWriter
        ? createHostedChildPendingToolLifecycleLogger(
          input.pendingToolLogContext,
          input.pendingToolLogWriter,
          filterErrorMessage,
        )
        : undefined,
    }),
    toolCalls: [],
    toolResults: [],
    streamState: { finalText: "" },
  };
}

/** Context for create hosted durable child fork run. */
export function createHostedDurableChildForkRunContext(
  input: HostedDurableChildForkRunContextInput,
): HostedDurableChildForkRunContext {
  const runEventWriterCapability = input.runEventWriterCapability ??
    getActiveHostedRunEventWriterCapability();
  const durableRunMirror = input.durableChildRun
    ? createHostedConversationRunChunkMirrorFromCapability(runEventWriterCapability, {
      expectedRunId: input.durableChildRun.childRunId,
      conversationId: input.durableChildRun.childConversationId,
      latestEventId: input.durableChildRun.latestEventId,
      latestExternalEventSequence: input.durableChildRun.latestExternalEventSequence,
      instrumentation: input.instrumentation,
    }) ?? null
    : null;

  return {
    durableRunMirror,
    ...createHostedChildForkRunContext({
      mirror: durableRunMirror,
      messageId: input.durableChildRun?.childMessageId ?? null,
      pendingToolLogContext: {
        ...input.pendingToolLogContext,
        childRunId: input.durableChildRun?.childRunId,
      },
      pendingToolLogWriter: input.pendingToolLogWriter,
      filterErrorMessage: input.filterErrorMessage,
    }),
  };
}

/** Input payload for execute hosted child fork run context stream. */
export type ExecuteHostedChildForkRunContextStreamInput =
  & Pick<
    ExecuteHostedChildForkStreamInput,
    | "streamResult"
    | "abortSignal"
    | "abortForkStream"
    | "conversationId"
    | "parentRunId"
    | "description"
    | "kind"
    | "usage"
    | "maxSteps"
    | "resultMode"
    | "startTime"
    | "finalizationTimeoutMs"
    | "onSettled"
    | "idleTimeoutMs"
    | "activeToolTimeoutMs"
    | "postToolIdleTimeoutMs"
    | "logger"
    | "writeLog"
    | "tracePart"
  >
  & {
    runContext: HostedChildForkRunContext;
  };

/** Execute hosted child fork run context stream. */
export function executeHostedChildForkRunContextStream(
  input: ExecuteHostedChildForkRunContextStreamInput,
) {
  const { streamMirrorContext, pendingToolLifecycle, toolCalls, toolResults, streamState } =
    input.runContext;

  return executeHostedChildForkStream({
    streamResult: input.streamResult,
    abortSignal: input.abortSignal,
    abortForkStream: input.abortForkStream,
    conversationId: input.conversationId,
    parentRunId: input.parentRunId,
    description: input.description,
    kind: input.kind,
    durableRunMirror: streamMirrorContext.durableRunMirror,
    durableMessageId: streamMirrorContext.durableMessageId,
    durableReasoningMessageId: streamMirrorContext.durableReasoningMessageId,
    durableMirrorState: streamMirrorContext.durableMirrorState,
    appendDurableMirrorChunk: streamMirrorContext.appendDurableMirrorChunk,
    closeDurableMirrorReasoning: streamMirrorContext.closeDurableMirrorReasoning,
    closeDurableMirrorText: streamMirrorContext.closeDurableMirrorText,
    markDurableStepStarted: streamMirrorContext.markDurableStepStarted,
    durableMirrorHasEmittedProgress: streamMirrorContext.hasEmittedProgress,
    pendingToolLifecycle,
    toolCalls,
    toolResults,
    streamState,
    usage: input.usage,
    maxSteps: input.maxSteps,
    resultMode: input.resultMode,
    startTime: input.startTime,
    finalizationTimeoutMs: input.finalizationTimeoutMs,
    onSettled: input.onSettled,
    idleTimeoutMs: input.idleTimeoutMs,
    activeToolTimeoutMs: input.activeToolTimeoutMs,
    postToolIdleTimeoutMs: input.postToolIdleTimeoutMs,
    logger: input.logger,
    writeLog: input.writeLog,
    tracePart: input.tracePart,
  });
}

/** Error shape for handle hosted child fork run context. */
export async function handleHostedChildForkRunContextError(
  input: HandleHostedChildForkRunContextErrorInput,
): Promise<ChildRunExecutionResult> {
  const { streamMirrorContext, pendingToolLifecycle, toolCalls, toolResults, streamState } =
    input.runContext;

  await closeChildRunExecutionBuffers({
    closeReasoningBuffer: streamMirrorContext.closeDurableMirrorReasoning,
    closeTextBuffer: streamMirrorContext.closeDurableMirrorText,
  });
  await pendingToolLifecycle.closePendingToolCalls(
    isChildRunAbortError(input.error) || input.abortSignal?.aborted
      ? { kind: "aborted" }
      : { kind: "error", error: input.error },
  );
  if (input.abortSignal?.aborted || isChildRunAbortError(input.error)) {
    throw input.error;
  }

  if (input.error instanceof HostedChildTerminalStateError) {
    throw input.error;
  }

  return handleHostedChildForkFailure({
    error: input.error,
    description: input.description,
    kind: input.kind,
    finalText: streamState.finalText,
    toolCalls,
    toolResults,
    usage: input.usage,
    startTime: input.startTime,
    onSettled: input.onSettled,
    shouldRethrowError: input.shouldRethrowError,
    writeLog: input.writeLog,
  });
}

/** Finalize hosted child fork run context resources helper. */
export async function finalizeHostedChildForkRunContextResources(
  input: FinalizeHostedChildForkRunContextResourcesInput,
): Promise<void> {
  const { streamMirrorContext } = input.runContext;

  await finalizeChildRunExecutionResources({
    closeReasoningBuffer: streamMirrorContext.closeDurableMirrorReasoning,
    closeTextBuffer: streamMirrorContext.closeDurableMirrorText,
    durableStepStarted: streamMirrorContext.hasStartedStep(),
    flushMirror: async () => {
      input.monitorAbortController?.abort();
      await input.monitorPromise;
      await input.flushMirror?.();
    },
    appendFinishStepChunk: () =>
      streamMirrorContext.appendDurableMirrorChunk({
        type: "finish-step",
      }),
    closeTooling: input.closeTooling,
    closeRuntime: input.closeRuntime,
  });
}
