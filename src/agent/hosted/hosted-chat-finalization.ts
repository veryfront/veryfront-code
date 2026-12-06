import type { ConversationRunEvent } from "../conversation/run-events.ts";
import {
  invalidateHostedAgentPauseSettlement,
  recordHostedAgentPauseFlush,
  recordHostedAgentPauseMirrorSnapshot,
} from "./manual-pause-settlement.ts";
import { extractChatMessageMetadata } from "../../chat/chat-ui-message-helpers.ts";
import { isToolUiPart } from "../../chat/conversation.ts";
import { buildFallbackUiMessageParts, getLastStreamStep } from "../../chat/final-step-fallback.ts";
import type { ChatUiMessage, ChatUiMessageChunk, MessageMetadata } from "../../chat/types.ts";
import {
  type ConversationHostedTerminalStateInput,
  dispatchConversationHostedTerminalState,
  resolveConversationHostedTerminalState,
  toConversationHostedTerminalState,
} from "../conversation/hosted-terminal.ts";
import {
  type MirroredToolChunkState,
  recordMirroredToolChunkState,
} from "../streaming/mirrored-tool-chunk-state.ts";
import { DurableRunEventPersistenceError } from "../conversation/private-run-event.ts";
import { hasCompletedStepSignal, isStreamTimeoutError } from "../streaming/stream-outcome.ts";
import type { HostedChatExecutionLifecycleAdapter } from "./chat-execution-lifecycle-types.ts";
import { hasHostedAgentPauseStopped } from "./manual-pause-credential.ts";
import { getBaseLogger } from "#veryfront/utils/logger/index.ts";
import {
  buildDetachedFallbackChunks,
  buildDetachedFallbackMessageState,
  buildFinalizedMessageFallbackChunks,
  buildFinalizedMessageState,
  buildToolResultOwnershipCorrectionEvents,
  findUnambiguousFallbackRecord,
  persistToolResultOwnershipCorrections,
  terminalToolOutputState,
} from "./finalized-message.ts";
import type { HostedLifecycleTerminalState } from "./lifecycle.ts";
import {
  createCodedHostedStreamError,
  getEmptyHostedFinalizedMessageTerminalError,
  shouldFailEmptyHostedFinalizedMessage,
} from "./stream-terminal-error.ts";

const pauseLogger = getBaseLogger("Agent pause");

const FINALIZATION_TERMINAL_STATE_FALLBACK_MODEL_ID = "";

type HostedChatFinalizationLogger = {
  error: (message: string, metadata?: Record<string, unknown>) => void;
};

export type HostedChatFinalizationCommon = {
  streamResult: { steps: PromiseLike<readonly unknown[]> };
  lifecycleAdapter: HostedChatExecutionLifecycleAdapter;
  mirroredToolChunkState: MirroredToolChunkState;
  capturedMessageId: string | null;
  incompleteToolCallsPartErrorText: string;
  cleanup: () => Promise<void>;
  logger?: HostedChatFinalizationLogger;
  streamError?: unknown;
};

type HostedDetachedTerminalContext = {
  isAborted: boolean;
  streamError?: unknown;
};

export type FinalizeHostedChatRunInput =
  & HostedChatFinalizationCommon
  & (
    | { kind: "response"; responseMessage: ChatUiMessage; isAborted: boolean }
    | {
      kind: "detached";
      isAborted: boolean;
      mirroredDurableOutput: boolean;
      mirroredMessage?: ChatUiMessage;
      resolveTerminalContext?: () => HostedDetachedTerminalContext;
    }
  );

type HostedResponseFinalizationState = {
  persistedMessage: ChatUiMessage;
  finalizedMessage: ChatUiMessage;
  fallbackChunks: readonly ChatUiMessageChunk<MessageMetadata>[];
  hasIncompleteToolParts: boolean;
  metadata?: HostedLifecycleTerminalState["metadata"];
};

type HostedDetachedFinalizationState = {
  finalizedMessage: ChatUiMessage;
  hasContent: boolean;
  fallbackChunks: readonly ChatUiMessageChunk<MessageMetadata>[];
  hasIncompleteToolParts: boolean;
};

function createHostedChatFinalizeResponseBuildState(
  input: Extract<FinalizeHostedChatRunInput, { kind: "response" }>,
): (finalStep: unknown) => HostedResponseFinalizationState {
  return (finalStep) => {
    const {
      persistedMessage,
      sanitizedFinalizedMessage,
      hasIncompleteFinalizedToolParts,
      recoveredFallbackParts,
    } = buildFinalizedMessageState({
      responseMessage: input.responseMessage,
      mirroredToolChunkState: input.mirroredToolChunkState,
      isAborted: input.isAborted,
      finalStep,
      incompleteToolCallsPartErrorText: input.incompleteToolCallsPartErrorText,
    });

    const fallbackChunks =
      sanitizedFinalizedMessage.parts.length > 0 && input.lifecycleAdapter.durableRunMirror
        ? (() => {
          const primaryChunks = buildFinalizedMessageFallbackChunks({
            isAborted: input.isAborted,
            persistedMessage,
            sanitizedFinalizedMessage,
            finalStep,
            mirroredToolChunkState: input.mirroredToolChunkState,
            capturedMessageId: input.capturedMessageId,
            hasIncompleteFinalizedToolParts,
            recoveredFallbackParts,
          });

          return [
            ...primaryChunks,
            ...buildMissingToolOutputErrorChunksFromParts({
              parts: sanitizedFinalizedMessage.parts,
              mirroredToolChunkState: input.mirroredToolChunkState,
              primaryChunks,
            }),
          ];
        })()
        : [];

    return {
      persistedMessage,
      finalizedMessage: sanitizedFinalizedMessage,
      fallbackChunks,
      hasIncompleteToolParts: hasIncompleteFinalizedToolParts,
      metadata: extractChatMessageMetadata(sanitizedFinalizedMessage.metadata),
    };
  };
}

function createHostedChatFinalizeDetachedBuildState(
  input: Extract<FinalizeHostedChatRunInput, { kind: "detached" }>,
): (finalStep: unknown) => HostedDetachedFinalizationState {
  return (finalStep) => {
    let { finalizedFallbackMessage, hasIncompleteFallbackToolParts } =
      buildDetachedFallbackMessageState({
        capturedMessageId: input.capturedMessageId,
        finalStep,
        isAborted: input.isAborted,
        incompleteToolCallsPartErrorText: input.incompleteToolCallsPartErrorText,
      });
    if (input.mirroredMessage?.parts.length) {
      const recoveredFallback = buildFallbackUiMessageParts(finalStep);
      const fallbackTools = new Map(
        recoveredFallback.filter(isToolUiPart).map(
          (part) => [part.toolCallId, part],
        ),
      );
      const recoveredParts = input.mirroredMessage.parts.map((part) => {
        if (!isToolUiPart(part)) return part;
        // A final-step record completes this part only when it is for the same tool and
        // unambiguous; a call id reused for another tool must not lend it an output.
        const fallback = findUnambiguousFallbackRecord(recoveredFallback, part);
        fallbackTools.delete(part.toolCallId);
        if (input.isAborted || terminalToolOutputState(part.state) !== undefined) return part;
        if (
          !fallback || !isToolUiPart(fallback) ||
          (fallback.state !== "output-available" && fallback.state !== "output-error" &&
            fallback.state !== "output-denied")
        ) return part;
        return {
          ...part,
          state: fallback.state,
          input: part.state === "input-streaming" || part.state === "pending"
            ? fallback.input
            : part.input,
          output: fallback.output,
          errorText: fallback.errorText,
          ...(typeof part.providerExecuted !== "boolean" &&
              typeof fallback.providerExecuted === "boolean"
            ? { providerExecuted: fallback.providerExecuted }
            : {}),
        };
      });
      const mirrored = buildFinalizedMessageState({
        mirroredToolChunkState: input.mirroredToolChunkState,
        responseMessage: {
          ...input.mirroredMessage,
          parts: [
            ...recoveredParts,
            ...(recoveredParts.some((part) => part.type === "reasoning")
              ? []
              : recoveredFallback.filter((part) => part.type === "reasoning")),
            ...fallbackTools.values(),
          ],
        },
        isAborted: input.isAborted,
        finalStep,
        incompleteToolCallsPartErrorText: input.incompleteToolCallsPartErrorText,
      });
      finalizedFallbackMessage = mirrored.sanitizedFinalizedMessage;
      hasIncompleteFallbackToolParts = mirrored.hasIncompleteFinalizedToolParts;
    }
    if (input.isAborted && !input.mirroredMessage?.parts.length) {
      finalizedFallbackMessage = {
        ...finalizedFallbackMessage,
        parts: [
          ...finalizedFallbackMessage.parts.filter((part) => !isToolUiPart(part)),
          ...[...input.mirroredToolChunkState.startedToolCallIds].filter((toolCallId) =>
            !!input.mirroredToolChunkState.toolCallNames.get(toolCallId) &&
            !input.mirroredToolChunkState.outputAvailableToolCallIds.has(toolCallId) &&
            !input.mirroredToolChunkState.outputErrorToolCallIds.has(toolCallId) &&
            !input.mirroredToolChunkState.outputDeniedToolCallIds.has(toolCallId)
          ).map((toolCallId) => ({
            type: "dynamic-tool" as const,
            toolCallId,
            toolName: input.mirroredToolChunkState.toolCallNames.get(toolCallId) ?? "unknown",
            state: "output-error" as const,
            input: {},
            errorText: "Stopped by user",
          })),
        ],
      };
    }
    const fallbackParts = finalizedFallbackMessage.parts;

    const fallbackChunks = fallbackParts.length > 0 && input.lifecycleAdapter.durableRunMirror &&
        input.capturedMessageId
      ? (() => {
        const primaryChunks = buildDetachedFallbackChunks({
          isAborted: input.isAborted,
          fallbackParts,
          mirroredParts: input.mirroredMessage?.parts,
          finalStep,
          mirroredToolChunkState: input.mirroredToolChunkState,
          mirroredDurableOutput: input.mirroredDurableOutput,
          capturedMessageId: input.capturedMessageId,
          hasIncompleteFallbackToolParts,
        });

        return [
          ...primaryChunks,
          ...buildMissingToolOutputErrorChunksFromParts({
            closeStartedInput: input.isAborted && !input.mirroredMessage?.parts.length,
            parts: fallbackParts,
            mirroredToolChunkState: input.mirroredToolChunkState,
            primaryChunks,
          }),
        ];
      })()
      : [];

    return {
      finalizedMessage: finalizedFallbackMessage,
      // Diagnostic metadata and empty shells are not a completed assistant response.
      hasContent: !shouldFailEmptyHostedFinalizedMessage({
        isAborted: false,
        message: finalizedFallbackMessage,
      }),
      fallbackChunks,
      hasIncompleteToolParts: hasIncompleteFallbackToolParts,
    };
  };
}

function collectPrimaryToolOutputs(
  primaryChunks: readonly ChatUiMessageChunk<MessageMetadata>[],
  outputErrorToolCallIds: Set<string>,
  outputAvailableToolCallIds: Set<string>,
  outputDeniedToolCallIds: Set<string>,
): void {
  for (const chunk of primaryChunks) {
    if (chunk.type === "tool-output-error") {
      outputErrorToolCallIds.add(chunk.toolCallId);
      continue;
    }

    if (chunk.type === "tool-output-available") {
      outputAvailableToolCallIds.add(chunk.toolCallId);
      continue;
    }

    if (chunk.type === "tool-output-denied") {
      outputDeniedToolCallIds.add(chunk.toolCallId);
    }
  }
}

function buildMissingToolOutputErrorChunksFromParts(input: {
  closeStartedInput?: boolean;
  parts: ChatUiMessage["parts"];
  mirroredToolChunkState: MirroredToolChunkState;
  primaryChunks: readonly ChatUiMessageChunk<MessageMetadata>[];
}): ChatUiMessageChunk<MessageMetadata>[] {
  const chunks: ChatUiMessageChunk<MessageMetadata>[] = [];
  const outputErrorToolCallIds = new Set(input.mirroredToolChunkState.outputErrorToolCallIds);
  const outputAvailableToolCallIds = new Set(
    input.mirroredToolChunkState.outputAvailableToolCallIds,
  );
  const outputDeniedToolCallIds = new Set(input.mirroredToolChunkState.outputDeniedToolCallIds);

  collectPrimaryToolOutputs(
    input.primaryChunks,
    outputErrorToolCallIds,
    outputAvailableToolCallIds,
    outputDeniedToolCallIds,
  );

  for (const part of input.parts) {
    if (
      !isToolUiPart(part) || part.state !== "output-error" ||
      outputErrorToolCallIds.has(part.toolCallId) ||
      outputAvailableToolCallIds.has(part.toolCallId) ||
      outputDeniedToolCallIds.has(part.toolCallId)
    ) {
      continue;
    }

    const errorText = typeof part.errorText === "string" ? part.errorText : "Tool execution failed";
    if (
      input.closeStartedInput &&
      input.mirroredToolChunkState.startedToolCallIds.has(part.toolCallId) &&
      !input.mirroredToolChunkState.inputAvailableToolCallIds.has(part.toolCallId) &&
      !input.primaryChunks.some((chunk) =>
        chunk.type === "tool-input-available" && chunk.toolCallId === part.toolCallId
      )
    ) {
      chunks.push({
        type: "tool-input-error",
        toolCallId: part.toolCallId,
        toolName: part.toolName ?? "unknown",
        input: part.input,
        errorText,
      });
    } else {
      chunks.push({ type: "tool-output-error", toolCallId: part.toolCallId, errorText });
    }
    outputErrorToolCallIds.add(part.toolCallId);
  }

  return chunks;
}

function toHostedChatExecutionFinalState(
  input: ConversationHostedTerminalStateInput,
): HostedLifecycleTerminalState {
  return toConversationHostedTerminalState({
    state: input,
    fallbackModelId: FINALIZATION_TERMINAL_STATE_FALLBACK_MODEL_ID,
  });
}

async function cleanupAfterFinalization(input: {
  cleanup: () => Promise<void>;
  logger?: HostedChatFinalizationLogger;
}): Promise<void> {
  await input.cleanup().catch((cleanupError: unknown) => {
    input.logger?.error("Runtime cleanup failed during finalization", {
      error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    });
  });
}

function hasFinalStepCompletionSignal(finalStep: unknown): boolean {
  if (
    typeof finalStep !== "object" || finalStep === null || !("finishReason" in finalStep) ||
    typeof finalStep.finishReason !== "string"
  ) {
    return false;
  }

  return hasCompletedStepSignal(finalStep.finishReason);
}

function shouldFailStreamError(input: {
  isAborted: boolean;
  hasOutput: boolean;
  finalStep: unknown;
  streamError?: unknown;
}): boolean {
  if (input.isAborted || input.streamError == null) {
    return false;
  }

  if (
    input.hasOutput &&
    hasFinalStepCompletionSignal(input.finalStep) &&
    !isStreamTimeoutError(input.streamError)
  ) {
    return false;
  }

  return true;
}

async function appendFallbackChunks(
  input: {
    chunks: readonly ChatUiMessageChunk<MessageMetadata>[];
    lifecycleAdapter: HostedChatExecutionLifecycleAdapter;
    mirroredToolChunkState: MirroredToolChunkState;
  },
): Promise<void> {
  const mirror = input.lifecycleAdapter.durableRunMirror;
  if (!mirror) return;
  for (const chunk of input.chunks) {
    await mirror.handleChunk(chunk);
    recordMirroredToolChunkState(input.mirroredToolChunkState, chunk);
  }
}

async function flushMirror(
  lifecycleAdapter: HostedChatExecutionLifecycleAdapter,
): Promise<boolean> {
  const snapshot = await lifecycleAdapter.durableRunMirror?.flush();
  return snapshot === undefined || snapshot.disableReason === "run_terminal" ||
    (!snapshot.disabled && snapshot.pendingEventCount === 0 && !snapshot.inFlight &&
      !snapshot.hasRetryTimer);
}

/**
 * True once the durable run mirror has been told by the API that the run is already
 * terminal. Deleting a project cancels its in-flight
 * runs before the cascade removes them, so the append that follows is rejected with
 * `Cannot append external events to a terminal run` and the row is gone moments
 * later. Completing such a run can only fail, so finalization is skipped.
 *
 * This deliberately keys on the one narrow reason and no other: every other mirror
 * stop leaves a live run that still has to be completed.
 */
export function isDurableRunKnownTerminal(
  lifecycleAdapter: HostedChatExecutionLifecycleAdapter,
): boolean {
  return lifecycleAdapter.durableRunMirror?.getSnapshot().disableReason === "run_terminal";
}

async function dispatchTerminalState(
  input: {
    lifecycleAdapter: HostedChatExecutionLifecycleAdapter;
    terminalState: HostedLifecycleTerminalState;
  },
): Promise<void> {
  await dispatchConversationHostedTerminalState(input.lifecycleAdapter, input.terminalState, {
    skipDurableRunFinalization: isDurableRunKnownTerminal(input.lifecycleAdapter),
  });
}

async function dispatchFailedTerminalError(
  input: {
    lifecycleAdapter: HostedChatExecutionLifecycleAdapter;
    finalStep: unknown;
    streamError?: unknown;
    metadata?: HostedLifecycleTerminalState["metadata"];
  },
): Promise<void> {
  const terminalError = getEmptyHostedFinalizedMessageTerminalError({
    finalStep: input.finalStep,
    streamError: input.streamError,
  });

  await dispatchTerminalState({
    lifecycleAdapter: input.lifecycleAdapter,
    terminalState: {
      status: "failed",
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      terminalErrorCode: terminalError.code,
      terminalErrorMessage: terminalError.message,
    },
  });
}

function resolveTerminalState(input: {
  isAborted: boolean;
  hasIncompleteToolParts: boolean;
}): HostedLifecycleTerminalState {
  return toHostedChatExecutionFinalState(
    resolveConversationHostedTerminalState({
      isAborted: input.isAborted,
      hasIncompleteToolParts: input.hasIncompleteToolParts,
    }),
  );
}

function buildHostedChatFinalizationState(
  input: FinalizeHostedChatRunInput,
  finalStep: unknown,
  isAborted: boolean,
) {
  let ownershipCorrections: ConversationRunEvent[] = [];
  let fallbackChunks: readonly ChatUiMessageChunk<MessageMetadata>[];
  let hasIncompleteToolParts: boolean;
  let metadata: HostedLifecycleTerminalState["metadata"] | undefined;
  let emptyFailure: boolean;
  let hasOutput: boolean;
  let output: ChatUiMessage | undefined;

  if (input.kind === "response") {
    const state = createHostedChatFinalizeResponseBuildState(input)(finalStep);

    output = state.finalizedMessage;
    ownershipCorrections = buildToolResultOwnershipCorrectionEvents({
      persistedMessage: state.persistedMessage,
      finalizedMessage: state.finalizedMessage,
      mirroredToolChunkState: input.mirroredToolChunkState,
      isAborted,
    });
    fallbackChunks = state.fallbackChunks;
    hasIncompleteToolParts = state.hasIncompleteToolParts;
    metadata = state.metadata;
    emptyFailure = state.fallbackChunks.length === 0 &&
      shouldFailEmptyHostedFinalizedMessage({
        isAborted,
        message: state.finalizedMessage,
      });
    hasOutput = true;
  } else {
    // Framing events can mark the mirror as having output without assistant content.
    // When present, the captured projection is authoritative about that content.
    const hasMirroredContent = input.mirroredMessage
      ? !shouldFailEmptyHostedFinalizedMessage({ isAborted: false, message: input.mirroredMessage })
      : input.mirroredDurableOutput;
    const state = createHostedChatFinalizeDetachedBuildState({
      ...input,
      isAborted,
      mirroredDurableOutput: hasMirroredContent,
    })(finalStep);

    // A detached run can complete on mirrored output alone (for example a late
    // provider body-read failure leaves the final step empty). The empty
    // fallback message is not the run's result, so omit it rather than
    // persisting an empty business output over the mirrored response.
    output = state.hasContent ? state.finalizedMessage : undefined;
    if (input.mirroredMessage) {
      ownershipCorrections = buildToolResultOwnershipCorrectionEvents({
        persistedMessage: input.mirroredMessage,
        finalizedMessage: state.finalizedMessage,
        mirroredToolChunkState: input.mirroredToolChunkState,
        isAborted,
      });
    }
    fallbackChunks = state.fallbackChunks;
    hasIncompleteToolParts = state.hasIncompleteToolParts;
    metadata = undefined;
    emptyFailure = !isAborted && !hasMirroredContent && !state.hasContent;
    hasOutput = hasMirroredContent || state.hasContent;
  }

  return {
    ownershipCorrections,
    fallbackChunks,
    hasIncompleteToolParts,
    metadata,
    emptyFailure,
    hasOutput,
    output,
  };
}

/**
 * A detached run may resolve its abort and stream-error state late (after the
 * stream settled); a response run carries both on the input.
 */
function resolveFinalizationTerminalContext(
  input: FinalizeHostedChatRunInput,
): HostedDetachedTerminalContext {
  if (input.kind === "detached" && input.resolveTerminalContext) {
    return input.resolveTerminalContext();
  }
  return { isAborted: input.isAborted, streamError: input.streamError };
}

/** Terminal state for a run that neither failed nor stopped at a pause boundary. */
function buildFinalTerminalState(input: {
  isAborted: boolean;
  hasIncompleteToolParts: boolean;
  output?: ChatUiMessage;
  metadata?: HostedLifecycleTerminalState["metadata"];
}): HostedLifecycleTerminalState {
  const terminalState = resolveTerminalState({
    isAborted: input.isAborted,
    hasIncompleteToolParts: input.hasIncompleteToolParts,
  });
  const { output } = input;
  return {
    ...terminalState,
    ...(terminalState.status === "completed" && output !== undefined ? { output } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

async function finalizePausedHostedChatRun(
  input: FinalizeHostedChatRunInput,
  terminalContext: { streamError?: unknown } = input,
): Promise<void> {
  pauseLogger.info("Agent run stopped at a pause boundary; leaving it nonterminal");
  if (terminalContext.streamError) {
    invalidateHostedAgentPauseSettlement(input.lifecycleAdapter, terminalContext.streamError);
  }
  try {
    const snapshot = await input.lifecycleAdapter.durableRunMirror?.flush();
    recordHostedAgentPauseMirrorSnapshot(input.lifecycleAdapter, snapshot);
  } catch (error) {
    recordHostedAgentPauseFlush(input.lifecycleAdapter, false);
    input.logger?.error("Paused agent output could not be flushed", { error: String(error) });
  } finally {
    await cleanupAfterFinalization({ cleanup: input.cleanup, logger: input.logger });
  }
}

export async function finalizeHostedChatRun(
  input: FinalizeHostedChatRunInput,
): Promise<void> {
  if (hasHostedAgentPauseStopped(input.lifecycleAdapter)) {
    await finalizePausedHostedChatRun(input);
    return;
  }
  const finalStep = await getLastStreamStep(input.streamResult);
  const { isAborted, streamError } = resolveFinalizationTerminalContext(input);

  if (hasHostedAgentPauseStopped(input.lifecycleAdapter)) {
    await finalizePausedHostedChatRun(input, { streamError });
    return;
  }

  const {
    ownershipCorrections,
    fallbackChunks,
    hasIncompleteToolParts,
    metadata,
    emptyFailure,
    hasOutput,
    output,
  } = buildHostedChatFinalizationState(input, finalStep, isAborted);

  if (emptyFailure) {
    await flushMirror(input.lifecycleAdapter);
    await dispatchFailedTerminalError({
      lifecycleAdapter: input.lifecycleAdapter,
      finalStep,
      streamError,
      metadata,
    });
    await cleanupAfterFinalization({ cleanup: input.cleanup, logger: input.logger });
    return;
  }

  await appendFallbackChunks({
    chunks: fallbackChunks,
    lifecycleAdapter: input.lifecycleAdapter,
    mirroredToolChunkState: input.mirroredToolChunkState,
  });
  await persistToolResultOwnershipCorrections(
    ownershipCorrections,
    input.lifecycleAdapter.durableRunMirror,
    input.mirroredToolChunkState,
  );
  const mirrorDrained = await flushMirror(input.lifecycleAdapter);

  if (!isAborted && !mirrorDrained) {
    await dispatchFailedTerminalError({
      lifecycleAdapter: input.lifecycleAdapter,
      finalStep,
      streamError: createCodedHostedStreamError(
        new DurableRunEventPersistenceError("Durable run mirror did not finish persisting output"),
        "DURABLE_RUN_EVENT_PERSISTENCE_FAILED",
      ),
      metadata,
    });
    await cleanupAfterFinalization({ cleanup: input.cleanup, logger: input.logger });
    return;
  }

  if (
    shouldFailStreamError({
      isAborted,
      hasOutput,
      finalStep,
      streamError,
    })
  ) {
    await dispatchFailedTerminalError({
      lifecycleAdapter: input.lifecycleAdapter,
      finalStep,
      streamError,
      metadata,
    });
    await cleanupAfterFinalization({ cleanup: input.cleanup, logger: input.logger });
    return;
  }

  await dispatchTerminalState({
    lifecycleAdapter: input.lifecycleAdapter,
    terminalState: buildFinalTerminalState({
      isAborted,
      hasIncompleteToolParts,
      output,
      metadata,
    }),
  });
  await cleanupAfterFinalization({ cleanup: input.cleanup, logger: input.logger });
}
