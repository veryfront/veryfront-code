import { captureFormAnswer, formLifecyclePart } from "#veryfront/chat/form-answer.ts";
import { normalizeToolDisplay } from "#veryfront/tool/display.ts";
import { AGENT_ERROR } from "#veryfront/errors/error-registry/agent.ts";
import {
  createAgUiChatEventDecoderState,
  decodeAgUiSseChunk,
  flushAgUiSseChunk,
} from "../../../../chat/ag-ui.ts";
import { toRenderableCustomChunk } from "../../../../chat/ag-ui-helpers.ts";
import { normalizeChatMessageMetadata } from "../../../../chat/chat-ui-message-helpers.ts";
import type { ChatStreamEvent } from "../../../../chat/protocol.ts";
import type {
  ChatMessagePart,
  ChatToolPart,
  UseChatError,
} from "#veryfront/agent/react/use-chat/types.ts";
import { createAssistantMessage, generateClientId } from "#veryfront/agent/react/use-chat/utils.ts";
import { buildCurrentParts } from "#veryfront/agent/react/use-chat/streaming/parts-builder.ts";
import {
  appendInvokeAgentStreamSnapshot,
  INVOKE_AGENT_STREAM_EVENT_NAME,
} from "#veryfront/chat/invoke-agent-stream.ts";
import type {
  OrderedMessagePart,
  OrderedReasoning,
  OrderedStep,
  OrderedToolCall,
  StreamingCallbacks,
  TextBlock,
} from "#veryfront/agent/react/use-chat/streaming/types.ts";

interface StreamingState {
  textBlocks: Map<string, TextBlock>;
  /** Closed text blocks whose content id was reused by a later block. */
  closedTextBlocks: TextBlock[];
  toolCalls: Map<string, OrderedToolCall>;
  reasoningBlocks: Map<string, OrderedReasoning>;
  /** Closed reasoning spans whose wire id was reused by a later span. */
  closedReasoningBlocks: OrderedReasoning[];
  steps: Map<number, OrderedStep>;
  messageParts: ChatMessagePart[];
  dataParts: OrderedMessagePart[];
  currentTextId: string;
  messageId: string;
  messageMetadata: Record<string, unknown>;
  partOrderCounter: number;
  currentStep: number;
}

function createChatStreamError(errorText: string, code?: string): UseChatError {
  const error = AGENT_ERROR.create({ detail: errorText });
  return code ? Object.assign(error, { code }) : error;
}

function createStreamingState(): StreamingState {
  return {
    textBlocks: new Map(),
    closedTextBlocks: [],
    toolCalls: new Map(),
    reasoningBlocks: new Map(),
    closedReasoningBlocks: [],
    steps: new Map(),
    messageParts: [],
    dataParts: [],
    currentTextId: "",
    messageId: "",
    messageMetadata: {},
    partOrderCounter: 0,
    currentStep: 0,
  };
}

/** Reuse the transcript reducer when a stream must retain its message without a UI subscriber. */
export function createChatStreamMessageProjection(messageId: string) {
  const state = createStreamingState();
  state.messageId = messageId;
  const parts = () =>
    buildCurrentParts(
      state.textBlocks,
      state.reasoningBlocks,
      state.toolCalls,
      state.steps,
      state.dataParts,
      state.closedReasoningBlocks,
      state.closedTextBlocks,
    );
  const callbacks: StreamingCallbacks = { onMessage: () => {}, onData: () => {} };
  const deniedToolCalls = new Set<string>();
  return {
    append: (chunk: ChatStreamEvent) => {
      if (chunk.type === "error") return;
      if (chunk.type === "tool-output-available" && chunk.preliminary) return;
      if (chunk.type === "finish-step") {
        state.currentStep++;
        return;
      }
      if (chunk.type === "tool-input-error") {
        processChatStreamEvent({ ...chunk, type: "tool-input-available" }, state, callbacks, parts);
      }
      if (chunk.type === "start") deniedToolCalls.clear();
      if (chunk.type === "tool-input-start") deniedToolCalls.delete(chunk.toolCallId);
      if (chunk.type === "tool-output-denied") deniedToolCalls.add(chunk.toolCallId);
      if (chunk.type === "finish" && chunk.messageMetadata !== undefined) {
        mergeMessageMetadata(state, chunk.messageMetadata);
      }
      processChatStreamEvent(
        chunk.type === "start"
          ? { ...chunk, messageId: chunk.messageId ?? state.messageId }
          : chunk,
        state,
        callbacks,
        parts,
      );
    },
    snapshot: () => ({
      id: state.messageId,
      role: "assistant" as const,
      parts: parts().map((part) => {
        return "toolCallId" in part && deniedToolCalls.has(part.toolCallId)
          ? { ...part, state: "output-denied" as const }
          : part;
      }),
      ...(Object.keys(state.messageMetadata).length > 0 ? { metadata: state.messageMetadata } : {}),
    }),
  };
}

export async function handleStreamingResponse(
  body: ReadableStream,
  callbacks: StreamingCallbacks,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const state = createStreamingState();

  const getBuildParts = (): ChatMessagePart[] =>
    buildCurrentParts(
      state.textBlocks,
      state.reasoningBlocks,
      state.toolCalls,
      state.steps,
      state.dataParts,
      state.closedReasoningBlocks,
      state.closedTextBlocks,
    );

  let buffer = "";

  // try/finally so a read error or a throwing event handler still releases
  // the reader lock, otherwise the stream stays locked and leaks.
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? ""; // last element may be incomplete

      for (const line of lines) {
        if (!line.startsWith("data: ") || !line.trim()) continue;

        const data = line.slice(6);
        try {
          const raw: unknown = JSON.parse(data);
          if (!raw || typeof raw !== "object") continue;
          const parsed = raw as Record<string, unknown>;
          processStreamEvent(parsed, state, callbacks, getBuildParts);
        } catch (_) {
          /* expected: skip malformed JSON in SSE stream */
        }
      }
    }

    // Process any remaining buffered data
    if (buffer.startsWith("data: ") && buffer.trim()) {
      try {
        const raw: unknown = JSON.parse(buffer.slice(6));
        if (raw && typeof raw === "object") {
          const parsed = raw as Record<string, unknown>;
          processStreamEvent(parsed, state, callbacks, getBuildParts);
        }
      } catch {
        // Skip invalid JSON
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function handleAgUiStreamingResponse(
  body: ReadableStream,
  callbacks: StreamingCallbacks,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const decoderState = createAgUiChatEventDecoderState();
  const state = createStreamingState();

  const getBuildParts = (): ChatMessagePart[] =>
    buildCurrentParts(
      state.textBlocks,
      state.reasoningBlocks,
      state.toolCalls,
      state.steps,
      state.dataParts,
      state.closedReasoningBlocks,
      state.closedTextBlocks,
    );

  const processDecodedEvents = (events: ChatStreamEvent[]) => {
    for (const event of events) {
      processChatStreamEvent(event, state, callbacks, getBuildParts);
    }
  };

  // try/finally so a read error or a throwing event handler still releases
  // the reader lock, otherwise the stream stays locked and leaks.
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const decoded = decodeAgUiSseChunk(
        decoderState,
        decoder.decode(value, { stream: true }),
      );
      for (const event of decoded.events) {
        processDecodedEvents(event.chatEvents);
      }
    }

    const flushed = flushAgUiSseChunk(decoderState);
    for (const event of flushed.events) {
      processDecodedEvents(event.chatEvents);
    }
  } finally {
    reader.releaseLock();
  }
}

function processStreamEvent(
  parsed: Record<string, unknown>,
  state: StreamingState,
  callbacks: StreamingCallbacks,
  getBuildParts: () => ChatMessagePart[],
): void {
  const { onMessage, onData, onUpdate, onToolCall } = callbacks;

  switch (parsed.type) {
    case "message-start":
      handleStart(parsed, state, callbacks.onUpdate, getBuildParts);
      return;

    case "step-start":
      handleStepStart(parsed, state, callbacks.onUpdate, getBuildParts);
      return;

    case "step-end":
      handleStepEnd(parsed, state, callbacks.onUpdate, getBuildParts);
      return;

    case "text-start":
      handleTextStart(parsed, state);
      return;

    case "text-delta":
      handleTextDelta(parsed, state, onUpdate, getBuildParts);
      return;

    case "text-end":
      handleTextEnd(parsed, state, onUpdate, getBuildParts);
      return;

    case "tool-input-start":
      handleToolInputStart(parsed, state, onUpdate, getBuildParts);
      return;

    case "tool-input-delta":
      handleToolInputDelta(parsed, state, onUpdate, getBuildParts);
      return;

    case "tool-input-available":
      handleToolInputAvailable(parsed, state, onUpdate, onToolCall, getBuildParts);
      return;

    case "tool-output-available":
      handleToolOutputAvailable(parsed, state, onUpdate, getBuildParts);
      return;

    case "source-url":
    case "source-document":
    case "file": {
      const part = toRenderableCustomChunk(parsed);
      if (part) {
        handleRenderableMessagePart(part, state, onUpdate, getBuildParts);
      }
      return;
    }

    case "tool-input-error":
    case "tool-output-error":
      handleToolError(parsed, state, onUpdate, getBuildParts);
      return;

    case "reasoning-start":
      handleReasoningStart(parsed, state, onUpdate, getBuildParts);
      return;

    case "reasoning-delta":
      handleReasoningDelta(parsed, state, onUpdate, getBuildParts);
      return;

    case "reasoning-end":
      handleReasoningEnd(parsed, state, onUpdate, getBuildParts);
      return;

    case "message-finish":
      handleFinish(state, onMessage, getBuildParts);
      return;

    case "data":
      onData(parsed.data ?? parsed.value);
      return;

    default:
      if (
        typeof parsed.type === "string" &&
        parsed.type.startsWith("data-") &&
        Object.hasOwn(parsed, "data") &&
        parsed.data !== undefined
      ) {
        const data = parsed.type === formLifecyclePart
          ? captureFormAnswer(parsed.data)
          : parsed.data;
        handleDataPart(
          { type: parsed.type, data },
          state,
          onUpdate,
          getBuildParts,
        );
        onData(data);
      }
      return;
  }
}

function processChatStreamEvent(
  event: ChatStreamEvent,
  state: StreamingState,
  callbacks: StreamingCallbacks,
  getBuildParts: () => ChatMessagePart[],
): void {
  const { onMessage, onData, onUpdate, onToolCall } = callbacks;

  switch (event.type) {
    case "start":
      handleStart(event, state, callbacks.onUpdate, getBuildParts);
      return;

    case "message-metadata":
      mergeMessageMetadata(state, event.messageMetadata);
      if (state.messageId) {
        emitUpdate(state, onUpdate, getBuildParts);
      }
      onData(event.messageMetadata);
      return;

    case "start-step":
      handleStepStart(event, state, callbacks.onUpdate, getBuildParts);
      return;

    case "finish-step":
      handleStepEnd(event, state, callbacks.onUpdate, getBuildParts);
      return;

    case "text-start":
      handleTextStart(event, state);
      return;

    case "text-delta":
      handleTextDelta(event, state, onUpdate, getBuildParts);
      return;

    case "text-end":
      handleTextEnd(event, state, onUpdate, getBuildParts);
      return;

    case "tool-input-start":
      handleToolInputStart(event, state, onUpdate, getBuildParts);
      return;

    case "tool-input-delta":
      handleToolInputDelta(event, state, onUpdate, getBuildParts);
      return;

    case "tool-input-available":
      handleToolInputAvailable(event, state, onUpdate, onToolCall, getBuildParts);
      return;

    case "tool-input-error":
    case "tool-output-error":
      handleToolError(event, state, onUpdate, getBuildParts);
      return;

    case "tool-output-available":
      handleToolOutputAvailable(event, state, onUpdate, getBuildParts);
      return;

    case "source-url":
    case "source-document":
    case "file":
      handleRenderableMessagePart(event, state, onUpdate, getBuildParts);
      return;

    case "reasoning-start":
      handleReasoningStart(event, state, onUpdate, getBuildParts);
      return;

    case "reasoning-delta":
      handleReasoningDelta(event, state, onUpdate, getBuildParts);
      return;

    case "reasoning-end":
      handleReasoningEnd(event, state, onUpdate, getBuildParts);
      return;

    case "finish":
      handleFinish(state, onMessage, getBuildParts);
      return;

    case "abort":
      return;

    case "error":
      throw createChatStreamError(event.errorText, event.code);

    default:
      if (event.type.startsWith("data-")) {
        const raw = (event as { data?: unknown }).data;
        const data = event.type === formLifecyclePart ? captureFormAnswer(raw) : raw;
        if (data === undefined) return;
        handleDataPart({ type: event.type, data }, state, onUpdate, getBuildParts);
        onData(data);
      }
      return;
  }
}

function mergeMessageMetadata(state: StreamingState, value: unknown): void {
  state.messageMetadata = {
    ...state.messageMetadata,
    ...normalizeChatMessageMetadata(value),
  };
}

function emitUpdate(
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  if (!state.messageId) {
    return;
  }
  onUpdate?.(getBuildParts(), state.messageId, state.messageMetadata);
}

function handleStart(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  state.messageId = typeof parsed.messageId === "string" ? parsed.messageId : "";
  state.textBlocks.clear();
  state.closedTextBlocks.length = 0;
  state.toolCalls.clear();
  state.reasoningBlocks.clear();
  state.closedReasoningBlocks.length = 0;
  state.messageParts.length = 0;
  state.dataParts.length = 0;
  state.messageMetadata = {};
  if ("messageMetadata" in parsed) {
    mergeMessageMetadata(state, parsed.messageMetadata);
  }
  if (state.messageId && Object.keys(state.messageMetadata).length > 0) {
    emitUpdate(state, onUpdate, getBuildParts);
  }
}

function getTextBlockId(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.contentId === "string" && parsed.contentId) {
    return parsed.contentId;
  }
  return typeof parsed.id === "string" && parsed.id ? parsed.id : undefined;
}

function getTextMessageId(parsed: Record<string, unknown>): string | undefined {
  if (typeof parsed.messageId === "string" && parsed.messageId) {
    return parsed.messageId;
  }
  return typeof parsed.id === "string" && parsed.id ? parsed.id : undefined;
}

function handleTextStart(parsed: Record<string, unknown>, state: StreamingState): void {
  state.currentTextId = getTextBlockId(parsed) ?? generateClientId("text");
  if (!state.messageId) {
    state.messageId = getTextMessageId(parsed) ?? state.currentTextId;
  }

  const existing = state.textBlocks.get(state.currentTextId);

  // Same rule as reasoning spans, for the same reason: a start on a block that
  // is still open is a replayed start, so the accumulated text and the order it
  // already holds both survive. Re-creating it here would blank the answer and
  // move it below everything that streamed in between.
  if (existing && existing.state !== "done") return;

  // A start after the block closed is a new answer under a reused id. Providers
  // hand out per-step content ids, so step 2 can arrive as `text-0` again.
  if (existing) {
    state.closedTextBlocks.push(existing);
    state.textBlocks.delete(state.currentTextId);
  }

  state.textBlocks.set(state.currentTextId, { text: "", state: "streaming", order: null });
}

function handleTextDelta(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const textId = (getTextBlockId(parsed) ?? state.currentTextId) || "default";
  const delta = (parsed.textDelta ?? parsed.delta ?? "") as string;

  if (!state.messageId) {
    state.messageId = getTextMessageId(parsed) ??
      (textId === "default" ? generateClientId("msg") : textId);
  }

  let block = state.textBlocks.get(textId);
  if (!block) {
    block = { text: "", state: "streaming", order: null };
    state.textBlocks.set(textId, block);
    state.currentTextId = textId;
  }

  block.text += delta;

  if (block.order === null) {
    block.order = state.partOrderCounter++;
  }

  emitUpdate(state, onUpdate, getBuildParts);
}

function handleTextEnd(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const textId = getTextBlockId(parsed) ?? state.currentTextId;
  const block = state.textBlocks.get(textId);
  if (!block) return;

  block.state = "done";
  if (block.text) {
    state.messageParts.push({ type: "text", text: block.text, state: "done" });
  }
  emitUpdate(state, onUpdate, getBuildParts);
}

function handleDataPart(
  parsed: { type: string; data?: unknown },
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  if (!isRenderableDataPartType(parsed.type)) {
    return;
  }

  if (!state.messageId) {
    state.messageId = generateClientId("msg");
  }

  if (parsed.type === `data-${INVOKE_AGENT_STREAM_EVENT_NAME}`) {
    const existing = state.dataParts.find(({ part }) => {
      const dataPart = part as { type: string; data?: unknown };
      if (dataPart.type !== parsed.type || !dataPart.data || typeof dataPart.data !== "object") {
        return false;
      }
      const existingData = dataPart.data as Record<string, unknown>;
      const nextData = parsed.data as Record<string, unknown> | undefined;
      return existingData.toolCallId === nextData?.toolCallId &&
        existingData.agentId === nextData?.agentId;
    });
    if (existing) {
      const snapshot = appendInvokeAgentStreamSnapshot(
        (existing.part as { data?: unknown }).data,
        parsed.data,
      );
      if (snapshot) {
        existing.part = { type: parsed.type as `data-${string}`, data: snapshot };
        emitUpdate(state, onUpdate, getBuildParts);
        return;
      }
    }
  }

  state.dataParts.push({
    order: state.partOrderCounter++,
    part: {
      type: parsed.type as `data-${string}`,
      data: parsed.data,
    },
  });

  emitUpdate(state, onUpdate, getBuildParts);
}

function isRenderableDataPartType(type: string): boolean {
  return type !== "data-veryfront.tool_input_activity" &&
    type !== "data-state-snapshot" &&
    type !== "data-state-delta" &&
    type !== "data-messages-snapshot";
}

function handleRenderableMessagePart(
  part: Extract<ChatStreamEvent, { type: "source-url" | "source-document" | "file" }>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  if (!state.messageId) {
    state.messageId = generateClientId("msg");
  }

  if (part.type !== "file") {
    const existingSource = state.dataParts.find(({ part: existingPart }) =>
      existingPart.type === part.type &&
      "sourceId" in existingPart &&
      existingPart.sourceId === part.sourceId
    );
    if (existingSource) {
      existingSource.part = part;
      emitUpdate(state, onUpdate, getBuildParts);
      return;
    }
  }

  state.dataParts.push({
    order: state.partOrderCounter++,
    part,
  });

  emitUpdate(state, onUpdate, getBuildParts);
}

function getProviderExecuted(parsed: Record<string, unknown>): boolean | undefined {
  return typeof parsed.providerExecuted === "boolean" ? parsed.providerExecuted : undefined;
}

function handleToolInputStart(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  if (!state.messageId) {
    state.messageId = generateClientId("msg");
  }

  const toolCallId = (parsed.toolCallId as string) || generateClientId("tool");
  const providerExecuted = getProviderExecuted(parsed);
  // Wire data: normalize rather than trust, so a malformed or oversized label
  // cannot reach the renderer.
  const display = normalizeToolDisplay(parsed.display);
  const toolCall: OrderedToolCall = {
    toolCallId,
    toolName: (parsed.toolName as string) || "unknown",
    inputText: "",
    state: "input-streaming",
    dynamic: parsed.dynamic === true,
    ...(providerExecuted !== undefined ? { providerExecuted } : {}),
    ...(display ? { display } : {}),
    order: state.partOrderCounter++,
  };

  state.toolCalls.set(toolCallId, toolCall);
  emitUpdate(state, onUpdate, getBuildParts);
}

function handleToolInputDelta(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const toolCallId = parsed.toolCallId as string;
  const toolCall = state.toolCalls.get(toolCallId);
  if (!toolCall) return;

  toolCall.inputText += (parsed.inputTextDelta ?? parsed.delta ?? "") as string;
  emitUpdate(state, onUpdate, getBuildParts);
}

function handleToolInputAvailable(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  onToolCall: StreamingCallbacks["onToolCall"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const toolCallId = parsed.toolCallId as string;
  if (!toolCallId) return;
  if (!state.messageId) {
    state.messageId = generateClientId("msg");
  }

  let toolCall = state.toolCalls.get(toolCallId);
  const providerExecuted = getProviderExecuted(parsed);
  if (!toolCall) {
    toolCall = {
      toolCallId,
      toolName: (parsed.toolName as string) || "tool",
      inputText: "",
      state: "input-available",
      dynamic: parsed.dynamic === true,
      ...(providerExecuted !== undefined ? { providerExecuted } : {}),
      order: state.partOrderCounter++,
    };
    state.toolCalls.set(toolCallId, toolCall);
  }

  toolCall.input = parsed.input;
  toolCall.toolName = (parsed.toolName as string) || toolCall.toolName;
  toolCall.state = "input-available";
  if (parsed.dynamic === true) toolCall.dynamic = true;
  if (providerExecuted !== undefined) toolCall.providerExecuted = providerExecuted;

  onToolCall?.({
    toolCall: {
      toolCallId,
      toolName: toolCall.toolName,
      input: toolCall.input,
      dynamic: toolCall.dynamic,
    },
  });

  if (toolCall.dynamic) {
    state.messageParts.push({
      type: "dynamic-tool",
      toolCallId,
      toolName: toolCall.toolName,
      state: "input-available",
      input: toolCall.input,
      ...(toolCall.providerExecuted !== undefined
        ? { providerExecuted: toolCall.providerExecuted }
        : {}),
    });
  } else {
    state.messageParts.push({
      type: `tool-${toolCall.toolName}` as const,
      toolCallId,
      toolName: toolCall.toolName,
      state: "input-available",
      input: toolCall.input,
      ...(toolCall.providerExecuted !== undefined
        ? { providerExecuted: toolCall.providerExecuted }
        : {}),
    } as ChatToolPart);
  }

  emitUpdate(state, onUpdate, getBuildParts);
}

function handleToolOutputAvailable(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const toolCallId = parsed.toolCallId as string;
  const toolCall = state.toolCalls.get(toolCallId);
  if (!toolCall) return;

  toolCall.output = parsed.output;
  toolCall.state = "output-available";
  const providerExecuted = getProviderExecuted(parsed);
  if (providerExecuted !== undefined) toolCall.providerExecuted = providerExecuted;

  state.messageParts.push({
    type: "tool-result",
    toolCallId,
    toolName: toolCall.toolName,
    result: toolCall.output,
  });

  emitUpdate(state, onUpdate, getBuildParts);
}

function handleToolError(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const toolCallId = parsed.toolCallId as string;
  const toolCall = state.toolCalls.get(toolCallId);
  if (!toolCall) return;

  toolCall.state = "output-error";
  toolCall.error = parsed.errorText as string;
  if (parsed.dynamic === true) toolCall.dynamic = true;
  const providerExecuted = getProviderExecuted(parsed);
  if (providerExecuted !== undefined) toolCall.providerExecuted = providerExecuted;

  emitUpdate(state, onUpdate, getBuildParts);
}

function handleReasoningStart(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  if (!state.messageId) {
    state.messageId = generateClientId("msg");
  }

  const reasoningId = (parsed.id as string) || generateClientId("reasoning");
  const existing = state.reasoningBlocks.get(reasoningId);

  // A start for a span that is still open is a duplicate (a resumed stream
  // replays it). Keep the accumulated text and, crucially, the order it was
  // first assigned — re-creating the block here would move it below every part
  // that streamed in the meantime.
  if (existing && !existing.isComplete) {
    emitUpdate(state, onUpdate, getBuildParts);
    return;
  }

  // A start after that id has closed is a genuinely new span. Providers reuse
  // per-step part ids (`reasoning-0` in every step), so the closed span is
  // retired to keep its own text and position instead of being overwritten.
  if (existing) {
    state.closedReasoningBlocks.push(existing);
    state.reasoningBlocks.delete(reasoningId);
  }

  const reasoning: OrderedReasoning = {
    id: reasoningId,
    text: "",
    isComplete: false,
    order: state.partOrderCounter++,
  };

  state.reasoningBlocks.set(reasoningId, reasoning);
  emitUpdate(state, onUpdate, getBuildParts);
}

function handleReasoningDelta(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const reasoningId = parsed.id as string;
  const reasoning = state.reasoningBlocks.get(reasoningId);
  if (!reasoning) return;

  reasoning.text += (parsed.delta ?? "") as string;
  emitUpdate(state, onUpdate, getBuildParts);
}

function handleReasoningEnd(
  parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const reasoningId = parsed.id as string;
  const reasoning = state.reasoningBlocks.get(reasoningId);
  if (!reasoning) return;

  if (typeof parsed.signature === "string") {
    reasoning.signature = parsed.signature;
  }
  if (typeof parsed.redactedData === "string") {
    reasoning.redactedData = parsed.redactedData;
  }
  reasoning.isComplete = true;
  state.messageParts.push({
    type: "reasoning",
    text: reasoning.text,
    ...(typeof reasoning.signature === "string" ? { signature: reasoning.signature } : {}),
    ...(typeof reasoning.redactedData === "string" ? { redactedData: reasoning.redactedData } : {}),
    state: "done",
  });

  emitUpdate(state, onUpdate, getBuildParts);
}

function handleStepStart(
  _parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const stepIndex = state.currentStep;
  const step: OrderedStep = {
    index: stepIndex,
    isComplete: false,
    order: state.partOrderCounter++,
  };
  state.steps.set(stepIndex, step);
  emitUpdate(state, onUpdate, getBuildParts);
}

function handleStepEnd(
  _parsed: Record<string, unknown>,
  state: StreamingState,
  onUpdate: StreamingCallbacks["onUpdate"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const step = state.steps.get(state.currentStep);
  if (step) {
    step.isComplete = true;
    // Add a step-end order entry so the UI can render a completion marker
    step.order = state.partOrderCounter++;
  }
  state.currentStep++;
  emitUpdate(state, onUpdate, getBuildParts);
}

function handleFinish(
  state: StreamingState,
  onMessage: StreamingCallbacks["onMessage"],
  getBuildParts: () => ChatMessagePart[],
): void {
  const finalParts = getBuildParts();
  if (finalParts.length > 0) {
    onMessage(createAssistantMessage(state.messageId, finalParts, state.messageMetadata));
  }
}
