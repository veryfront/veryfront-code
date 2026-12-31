import { bindReasoningPartIdentity } from "#veryfront/chat/reasoning-part-identity.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import {
  bindObservedToolResultStart,
  bindToolCallStartOccurrence,
} from "#veryfront/runtime/tool-call-occurrence-carrier.ts";
import type { ChatFinishReason, ChatStreamEvent } from "#veryfront/chat/protocol.ts";
import type { ToolDisplay } from "#veryfront/tool/display.ts";
import type {
  ChatDynamicToolUiPart,
  ChatUiMessage,
  ChatUiMessageChunk,
  MessageMetadata,
} from "../../chat/types.ts";
import {
  type AgUiRuntimeChatStreamUsage,
  createAgUiRuntimeChatStreamEncoder,
} from "../ag-ui/runtime-chat-stream-encoder.ts";
import {
  mergeToolInputDelta,
  parseToolInputObject,
  streamDataStreamEvents,
  stripLeadingEmptyObjectPlaceholder,
} from "./data-stream.ts";
import {
  createChatUiMessageChunkDeduper,
  normalizeChatMessageMetadata,
  normalizeChatUiMessageStream,
} from "../../chat/chat-ui-message-helpers.ts";
import { deriveKnowledgeSourceDocumentChunk } from "../../chat/knowledge-source-document.ts";
import { KnowledgePassageCitations } from "../../chat/knowledge-passage-citations.ts";
import {
  bindRuntimeObservation,
  getPrivateRuntimeObservationSchema,
  type PrivateRuntimeObservation,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  bindSyntheticToolResultRecovery,
  bindToolResultSequence,
  getToolResultSequenceSchema,
} from "#veryfront/runtime/tool-result-sequence.ts";

/** Public API contract for chat UI message stream finish part. */
export type ChatUiMessageStreamFinishPart = {
  type: "finish";
  finishReason: ChatFinishReason;
  rawFinishReason: ChatFinishReason;
  totalUsage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    inputTokenDetails: {
      noCacheTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    };
    /** One-hour-lifetime share of `cacheWriteTokens`; a subset, never added to it. */
    cacheCreation1hInputTokens?: number;
    outputTokenDetails: {
      textTokens?: number;
      reasoningTokens?: number;
    };
    billableInputTokens?: number;
    billableOutputTokens?: number;
    /** Internal provider cost in USD; use `costCredits` for customer charges. */
    costUsd?: number;
    /** Internal provider cost for input in USD. */
    providerInputCostUsd?: number;
    /** Internal provider cost for output in USD. */
    providerOutputCostUsd?: number;
    /** Total internal provider cost in USD. */
    providerCostUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontInputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontOutputChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontChargeUsd?: number;
    /** @deprecated Use `costCredits` for customer charges. */
    veryfrontBilledUsd?: number;
    costCredits?: number;
    costSource?: "gateway" | "missing" | "partial";
    billingMode?: "direct" | "deferred";
    usageCaptureStatus?: "complete" | "partial" | "missing";
  };
};

/** Public API contract for chat UI message stream finish. */
export type ChatUiMessageStreamFinish<TMessageMetadata = MessageMetadata> = {
  messages: Array<ChatUiMessage<TMessageMetadata>>;
  isContinuation: false;
  responseMessage: ChatUiMessage<TMessageMetadata>;
  isAborted: false;
  finishReason: ChatFinishReason;
};

/** Options accepted by chat UI message stream. */
export type ChatUiMessageStreamOptions<TMessageMetadata = MessageMetadata> = {
  /** @internal Consume private hosted sidecars; they never enter public chunks or snapshots. */
  privateToolCallAdmissions?: boolean;
  /** @internal Consume private runtime-observation sidecars for trusted durable mirrors only. */
  privateRuntimeObservations?: boolean;
  /** @internal Consume executor-only result positions; never expose them in UI chunks. */
  privateToolResultSequences?: boolean;
  generateMessageId?: () => string;
  sendReasoning?: boolean;
  onError?: (error: unknown, context?: { code?: string }) => string;
  messageMetadata?: (
    input: { part: ChatUiMessageStreamFinishPart },
  ) => TMessageMetadata | undefined;
  onFinish?: (finish: ChatUiMessageStreamFinish<TMessageMetadata>) => void | Promise<void>;
  onOrphanedToolInput?: (input: { toolCallId: string; inputText: string }) => void;
};

type OrderedTextBlock = {
  isComplete?: boolean;
  id: string;
  order: number;
  text: string;
};

type OrderedReasoningBlock = OrderedTextBlock & {
  signature?: string;
  redactedData?: string;
};

type ToolPart = {
  toolCallId: string;
  toolName: string;
  order: number;
  inputText: string;
  input: Record<string, unknown>;
  state: "input-available" | "output-available" | "output-error" | "output-denied";
  providerExecuted?: boolean;
  output?: unknown;
  errorText?: string;
  display?: Readonly<ToolDisplay>;
};

type DataPart = {
  name: string;
  order: number;
  value: unknown;
};

type OrderedSourceDocumentPart =
  & Extract<
    ChatUiMessage["parts"][number],
    { type: "source-document" }
  >
  & { order: number };

type OrderedSourceUrlPart =
  & Extract<
    ChatUiMessage["parts"][number],
    { type: "source-url" }
  >
  & { order: number };

type PendingToolDelta = {
  inputText: string;
  chunks: string[];
};

type FrameworkUiMessageState = {
  textBlocks: Map<string, OrderedTextBlock>;
  reasoningBlocks: Map<string, OrderedReasoningBlock>;
  toolParts: Map<string, ToolPart>;
  sourceDocumentParts: Map<string, OrderedSourceDocumentPart>;
  sourceUrlParts: Map<string, OrderedSourceUrlPart>;
  dataParts: DataPart[];
  pendingToolDeltas: Map<string, PendingToolDelta>;
  nextOrder: number;
};

function createFrameworkUiMessageState(): FrameworkUiMessageState {
  return {
    textBlocks: new Map(),
    reasoningBlocks: new Map(),
    toolParts: new Map(),
    sourceDocumentParts: new Map(),
    sourceUrlParts: new Map(),
    dataParts: [],
    pendingToolDeltas: new Map(),
    nextOrder: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getStringField(event: ChatStreamEvent, key: string): string | undefined {
  const value = event[key as keyof ChatStreamEvent];
  return typeof value === "string" ? value : undefined;
}

function appendPendingToolDelta(
  state: FrameworkUiMessageState,
  toolCallId: string,
  inputTextDelta: string,
): void {
  const existing = state.pendingToolDeltas.get(toolCallId);
  if (existing) {
    existing.inputText = mergeToolInputDelta(existing.inputText, inputTextDelta);
    existing.chunks.push(inputTextDelta);
    return;
  }

  state.pendingToolDeltas.set(toolCallId, {
    inputText: inputTextDelta,
    chunks: [inputTextDelta],
  });
}

function trackPendingFrameworkToolInput(input: {
  state: FrameworkUiMessageState;
  materializedToolCallIds: Set<string>;
  event: Record<string, unknown> & { type: string };
}): void {
  const { state, materializedToolCallIds, event } = input;

  if (event.type === "tool-input-delta") {
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : null;
    const inputTextDelta = typeof event.inputTextDelta === "string"
      ? event.inputTextDelta
      : typeof event.delta === "string"
      ? event.delta
      : "";
    if (toolCallId && inputTextDelta.length > 0 && !materializedToolCallIds.has(toolCallId)) {
      appendPendingToolDelta(state, toolCallId, inputTextDelta);
    }
    return;
  }

  if (event.type === "tool-input-start" || event.type === "tool-input-available") {
    if (typeof event.toolCallId === "string") {
      materializedToolCallIds.add(event.toolCallId);
      state.pendingToolDeltas.delete(event.toolCallId);
    }
  }
}

function getParsedStreamedToolInput(inputText: string): Record<string, unknown> | null {
  const normalizedInputText = stripLeadingEmptyObjectPlaceholder(inputText).trim();
  if (normalizedInputText.length === 0) {
    return {};
  }

  try {
    const parsed = privateJsonParse(normalizedInputText);
    return isRecord(parsed) ? Object.fromEntries(Object.entries(parsed)) : {};
  } catch {
    return null;
  }
}

function observeChatStreamEvent(input: {
  event: ChatStreamEvent;
  responseMessageId: string;
  state: FrameworkUiMessageState;
  replaceExistingSourceDocument?: boolean;
}): void {
  const { event, responseMessageId, state, replaceExistingSourceDocument = false } = input;

  switch (event.type) {
    case "text-start": {
      const id = event.contentId || event.id || responseMessageId;
      if (!state.textBlocks.has(id)) {
        state.textBlocks.set(id, { id, order: state.nextOrder, text: "" });
        state.nextOrder += 1;
      }
      return;
    }
    case "text-delta": {
      const id = event.contentId || event.id || responseMessageId;
      const existingBlock = state.textBlocks.get(id);
      if (existingBlock) {
        existingBlock.text += event.delta;
        return;
      }
      state.textBlocks.set(id, { id, order: state.nextOrder, text: event.delta });
      state.nextOrder += 1;
      return;
    }
    case "reasoning-start": {
      if (!state.reasoningBlocks.has(event.id)) {
        state.reasoningBlocks.set(event.id, { id: event.id, order: state.nextOrder, text: "" });
        state.nextOrder += 1;
      }
      return;
    }
    case "reasoning-delta": {
      const existingBlock = state.reasoningBlocks.get(event.id);
      if (existingBlock) {
        existingBlock.text += event.delta;
        return;
      }
      state.reasoningBlocks.set(event.id, {
        id: event.id,
        order: state.nextOrder,
        text: event.delta,
      });
      state.nextOrder += 1;
      return;
    }
    case "reasoning-end": {
      const block = state.reasoningBlocks.get(event.id);
      if (!block) return;
      block.isComplete = true;
      if (event.signature !== undefined) block.signature = event.signature;
      if (event.redactedData !== undefined) block.redactedData = event.redactedData;
      return;
    }
    case "tool-input-start": {
      if (!state.toolParts.has(event.toolCallId)) {
        state.toolParts.set(event.toolCallId, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          order: state.nextOrder,
          inputText: "",
          input: {},
          state: "input-available",
          ...(event.providerExecuted !== undefined
            ? { providerExecuted: event.providerExecuted }
            : {}),
          ...(event.display ? { display: event.display } : {}),
        });
        state.nextOrder += 1;
      } else {
        const existing = state.toolParts.get(event.toolCallId)!;
        if (event.providerExecuted !== undefined) {
          existing.providerExecuted = event.providerExecuted;
        }
        if (event.display) {
          existing.display = event.display;
        }
      }

      const pendingToolDelta = state.pendingToolDeltas.get(event.toolCallId);
      if (!pendingToolDelta) {
        return;
      }

      const toolPart = state.toolParts.get(event.toolCallId);
      if (!toolPart) {
        return;
      }

      toolPart.inputText = pendingToolDelta.inputText;
      const parsedInput = getParsedStreamedToolInput(toolPart.inputText);
      if (parsedInput) {
        toolPart.input = parsedInput;
      }
      state.pendingToolDeltas.delete(event.toolCallId);
      return;
    }
    case "tool-input-delta": {
      const toolPart = state.toolParts.get(event.toolCallId);
      if (!toolPart) {
        appendPendingToolDelta(state, event.toolCallId, event.inputTextDelta);
        return;
      }
      toolPart.inputText = mergeToolInputDelta(toolPart.inputText, event.inputTextDelta);
      const parsedInput = getParsedStreamedToolInput(toolPart.inputText);
      if (parsedInput) {
        toolPart.input = parsedInput;
      }
      return;
    }
    case "tool-input-available": {
      const toolPart = state.toolParts.get(event.toolCallId);
      const input = parseToolInputObject(event.input);
      if (toolPart) {
        toolPart.toolName = event.toolName;
        toolPart.input = input;
        toolPart.state = "input-available";
        if (event.providerExecuted !== undefined) {
          toolPart.providerExecuted = event.providerExecuted;
        }
      } else {
        state.toolParts.set(event.toolCallId, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          order: state.nextOrder,
          inputText: "",
          input,
          state: "input-available",
          ...(event.providerExecuted !== undefined
            ? { providerExecuted: event.providerExecuted }
            : {}),
        });
        state.nextOrder += 1;
      }
      state.pendingToolDeltas.delete(event.toolCallId);
      return;
    }
    case "tool-output-available": {
      if (event.preliminary === true) return;
      const toolPart = state.toolParts.get(event.toolCallId);
      if (!toolPart) {
        return;
      }
      toolPart.state = "output-available";
      toolPart.output = event.output;
      if (event.providerExecuted !== undefined) {
        toolPart.providerExecuted = event.providerExecuted;
      }
      return;
    }
    case "tool-output-denied": {
      const toolPart = state.toolParts.get(event.toolCallId);
      if (toolPart) toolPart.state = "output-denied";
      return;
    }
    case "tool-output-error":
    case "tool-input-error": {
      const toolPart = state.toolParts.get(event.toolCallId);
      if (toolPart) {
        toolPart.state = "output-error";
        toolPart.errorText = event.errorText;
        if (event.providerExecuted !== undefined) {
          toolPart.providerExecuted = event.providerExecuted;
        }
        if ("input" in event && event.input !== undefined) {
          toolPart.input = parseToolInputObject(event.input);
        }
        return;
      }
      state.toolParts.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: getStringField(event, "toolName") ?? "unknown",
        order: state.nextOrder,
        inputText: "",
        input: "input" in event && event.input !== undefined
          ? parseToolInputObject(event.input)
          : {},
        state: "output-error",
        ...(event.providerExecuted !== undefined
          ? { providerExecuted: event.providerExecuted }
          : {}),
        errorText: event.errorText,
      });
      state.nextOrder += 1;
      return;
    }
    case "source-document": {
      const existingSource = state.sourceDocumentParts.get(event.sourceId);
      if (existingSource && !replaceExistingSourceDocument) {
        return;
      }
      state.sourceDocumentParts.set(event.sourceId, {
        type: "source-document",
        sourceId: event.sourceId,
        mediaType: event.mediaType,
        title: event.title,
        ...(event.filename ? { filename: event.filename } : {}),
        ...(event.page !== undefined ? { page: event.page } : {}),
        ...(event.passage !== undefined ? { passage: event.passage } : {}),
        order: existingSource?.order ?? state.nextOrder,
      });
      if (!existingSource) {
        state.nextOrder += 1;
      }
      return;
    }
    case "source-url": {
      if (state.sourceUrlParts.has(event.sourceId)) {
        return;
      }
      state.sourceUrlParts.set(event.sourceId, {
        type: "source-url",
        sourceId: event.sourceId,
        url: event.url,
        ...(event.title ? { title: event.title } : {}),
        order: state.nextOrder,
      });
      state.nextOrder += 1;
      return;
    }
    default: {
      if (!event.type.startsWith("data-")) {
        return;
      }
      if (!("data" in event)) {
        return;
      }
      state.dataParts.push({
        name: event.type.slice("data-".length),
        order: state.nextOrder,
        value: event.data,
      });
      state.nextOrder += 1;
      return;
    }
  }
}

function getOrphanedToolInput(
  state: FrameworkUiMessageState,
  toolCallId: string,
): Record<string, unknown> {
  const pending = state.pendingToolDeltas.get(toolCallId);
  if (!pending) {
    return {};
  }

  const parsedInput = getParsedStreamedToolInput(pending.inputText);
  if (parsedInput) {
    return parsedInput;
  }

  return {
    __rawInputText: pending.inputText,
  };
}

function buildOrphanedToolInputErrorText(inputText: string): string {
  const normalizedInputText = inputText.trim();
  const preview = normalizedInputText.length > 160
    ? `${normalizedInputText.slice(0, 160)}...`
    : normalizedInputText;
  return preview.length > 0
    ? `Tool input started streaming before the tool lifecycle was established and never materialized into an executable tool call. Buffered args: ${preview}`
    : "Tool input started streaming before the tool lifecycle was established and never materialized into an executable tool call.";
}

function buildResponseMessageParts(state: FrameworkUiMessageState): ChatUiMessage["parts"] {
  const orderedParts: Array<{ order: number; part: ChatUiMessage["parts"][number] }> = [];

  for (const textBlock of state.textBlocks.values()) {
    if (textBlock.text.length === 0) {
      continue;
    }

    orderedParts.push({
      order: textBlock.order,
      part: {
        type: "text",
        text: textBlock.text,
      },
    });
  }

  for (const reasoningBlock of state.reasoningBlocks.values()) {
    const { signature, redactedData } = reasoningBlock;
    if (reasoningBlock.text.length === 0 && !signature && !redactedData) {
      continue;
    }

    orderedParts.push({
      order: reasoningBlock.order,
      part: bindReasoningPartIdentity(
        {
          type: "reasoning",
          text: reasoningBlock.text,
          ...(signature === undefined ? {} : { signature }),
          ...(redactedData === undefined ? {} : { redactedData }),
        },
        reasoningBlock.id,
        !reasoningBlock.isComplete,
      ),
    });
  }

  for (const toolPart of state.toolParts.values()) {
    const basePart: Pick<
      ChatDynamicToolUiPart,
      "type" | "toolName" | "toolCallId" | "input" | "providerExecuted" | "display"
    > = {
      type: "dynamic-tool",
      toolName: toolPart.toolName,
      toolCallId: toolPart.toolCallId,
      input: toolPart.input,
      ...(toolPart.providerExecuted !== undefined
        ? { providerExecuted: toolPart.providerExecuted }
        : {}),
      // A reloaded conversation renders from these parts, so a declaration that
      // is dropped here survives the live stream and vanishes on replay.
      ...(toolPart.display ? { display: toolPart.display } : {}),
    };

    const part: ChatUiMessage["parts"][number] = toolPart.state === "output-available"
      ? {
        ...basePart,
        state: "output-available",
        output: toolPart.output,
      }
      : toolPart.state === "output-denied"
      ? { ...basePart, state: "output-denied" }
      : toolPart.state === "output-error"
      ? {
        ...basePart,
        state: "output-error",
        errorText: toolPart.errorText ?? "Tool execution failed",
      }
      : {
        ...basePart,
        state: "input-available",
      };

    orderedParts.push({
      order: toolPart.order,
      part,
    });
  }

  for (const sourceDocumentPart of state.sourceDocumentParts.values()) {
    const { order, ...part } = sourceDocumentPart;
    orderedParts.push({ order, part });
  }

  for (const sourceUrlPart of state.sourceUrlParts.values()) {
    const { order, ...part } = sourceUrlPart;
    orderedParts.push({ order, part });
  }

  for (const dataPart of state.dataParts) {
    orderedParts.push({
      order: dataPart.order,
      part: {
        type: `data-${dataPart.name}`,
        data: dataPart.value,
      },
    });
  }

  return orderedParts.sort((left, right) => left.order - right.order).map((entry) => entry.part);
}

function buildFinishPart(
  finishReason: ChatFinishReason,
  totalUsage?: AgUiRuntimeChatStreamUsage | null,
): ChatUiMessageStreamFinishPart {
  return {
    type: "finish",
    finishReason,
    rawFinishReason: finishReason,
    totalUsage: totalUsage ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokenDetails: {
        textTokens: undefined,
        reasoningTokens: undefined,
      },
    },
  };
}

function toUiChunk(event: ChatStreamEvent): ChatUiMessageChunk<MessageMetadata> | null {
  switch (event.type) {
    case "start":
      return {
        type: "start",
        ...(event.messageId ? { messageId: event.messageId } : {}),
        ...(event.messageMetadata !== undefined
          ? { messageMetadata: normalizeChatMessageMetadata(event.messageMetadata) }
          : {}),
      };
    case "finish":
      return {
        type: "finish",
        ...(event.finishReason ? { finishReason: event.finishReason } : {}),
        ...(event.messageMetadata !== undefined
          ? { messageMetadata: normalizeChatMessageMetadata(event.messageMetadata) }
          : {}),
      };
    case "message-metadata":
      return {
        type: "message-metadata",
        messageMetadata: normalizeChatMessageMetadata(event.messageMetadata),
      };
    default:
      return event;
  }
}

function isRuntimeObservationRawEventCompatible(input: {
  eventType: string;
  observation: PrivateRuntimeObservation;
}): boolean {
  switch (input.observation.kind) {
    case "execution_entry":
      return input.eventType === "data-veryfront.runtime_context";
    case "step_started":
      return input.eventType === "step-start";
    case "step_ended":
      return input.eventType === "step-end";
    case "step_message":
      return input.eventType === "text-start" ||
        input.eventType === "text-delta" ||
        input.eventType === "text-end" ||
        input.eventType === "reasoning-start" ||
        input.eventType === "reasoning-delta" ||
        input.eventType === "reasoning-end";
    default: {
      const _exhaustive: never = input.observation;
      return _exhaustive;
    }
  }
}

function isRuntimeObservationChunkForEvent(input: {
  eventType: string;
  chunk: ChatUiMessageChunk<MessageMetadata>;
  observation: PrivateRuntimeObservation;
}): boolean {
  if (!isRuntimeObservationRawEventCompatible(input)) {
    return false;
  }
  switch (input.observation.kind) {
    case "execution_entry":
      return input.chunk.type === "data-veryfront.runtime_context";
    case "step_started":
      return input.chunk.type === "start-step";
    case "step_ended":
      return input.chunk.type === "finish-step";
    case "step_message":
      return input.eventType === input.chunk.type;
    default: {
      const _exhaustive: never = input.observation;
      return _exhaustive;
    }
  }
}

function parseTrustedRuntimeObservation(
  privateRuntimeObservation: unknown,
): PrivateRuntimeObservation {
  const parsedRuntimeObservation = getPrivateRuntimeObservationSchema().safeParse(
    privateRuntimeObservation,
  );
  if (!parsedRuntimeObservation.success) {
    throw new TypeError("Invalid private runtime observation");
  }
  return parsedRuntimeObservation.data;
}

/**
 * The reasoning events the response message records for one stream event. Reasoning passes
 * through the replay step, so the recorded spans and ids are the ones the emitted chunks
 * carry; private end metadata stays on the end event. Other events pass through.
 */
function* observedReasoningSpans(
  event: ChatStreamEvent,
  dedupe: (
    chunk: ChatUiMessageChunk<MessageMetadata>,
  ) => Iterable<ChatUiMessageChunk<MessageMetadata>>,
): Iterable<ChatStreamEvent> {
  if (
    event.type !== "reasoning-start" && event.type !== "reasoning-delta" &&
    event.type !== "reasoning-end"
  ) {
    yield event;
    return;
  }
  const chunk: ChatUiMessageChunk<MessageMetadata> = event.type === "reasoning-delta"
    ? { type: "reasoning-delta", id: event.id, delta: event.delta }
    : { type: event.type, id: event.id };
  for (const span of dedupe(chunk)) {
    if (span.type === "reasoning-start") yield { type: "reasoning-start", id: span.id };
    else if (span.type === "reasoning-delta") {
      yield { type: "reasoning-delta", id: span.id, delta: span.delta };
    } else if (span.type === "reasoning-end") {
      yield event.type === "reasoning-end"
        ? { ...event, id: span.id }
        : { type: "reasoning-end", id: span.id };
    }
  }
}

/** Create chat UI message stream from data stream. */
export function createChatUiMessageStreamFromDataStream<TMessageMetadata = MessageMetadata>(
  input: { stream: ReadableStream<Uint8Array> },
  options: ChatUiMessageStreamOptions<TMessageMetadata> = {},
): AsyncIterable<ChatUiMessageChunk<MessageMetadata>> {
  const responseMessageId = options.generateMessageId?.() ?? crypto.randomUUID();
  const state = createFrameworkUiMessageState();
  const chatEventEncoder = createAgUiRuntimeChatStreamEncoder({
    responseMessageId,
    sendReasoning: options.sendReasoning,
    onError: options.onError,
  });
  const materializedToolCallIds = new Set<string>();
  const derivedSourceDocumentIds = new Set<string>();
  const passageCitations = new KnowledgePassageCitations();
  const toolNameOf = (toolCallId: string) => state.toolParts.get(toolCallId)?.toolName;
  let finishReason: ChatFinishReason = "stop";
  let manuallyPaused = false;
  const dedupeReasoning = createChatUiMessageChunkDeduper<MessageMetadata>();

  return normalizeChatUiMessageStream(
    (async function* () {
      const ensureStepStarted = function* (shouldStartStep: boolean) {
        if (shouldStartStep) {
          yield { type: "start-step" as const };
        }
      };

      yield {
        type: "start",
        messageId: responseMessageId,
      };

      for await (const rawEvent of streamDataStreamEvents(input.stream)) {
        const {
          privateToolCallOccurrenceId,
          privateObservedToolResult,
          privateRuntimeObservation,
          privateToolResultSequence,
          ...event
        } = rawEvent;
        const trustedToolResultSequence = options.privateToolResultSequences &&
            privateToolResultSequence !== undefined
          ? getToolResultSequenceSchema().parse(privateToolResultSequence)
          : undefined;
        if (
          trustedToolResultSequence &&
          !((event.type === "tool-output-available" && event.preliminary !== true) ||
            event.type === "tool-output-error" || event.type === "tool-output-denied" ||
            event.type === "tool-input-error")
        ) {
          throw new TypeError("Private tool result sequence is attached to an incompatible event");
        }
        const trustedRuntimeObservation = options.privateRuntimeObservations &&
            privateRuntimeObservation !== undefined
          ? parseTrustedRuntimeObservation(privateRuntimeObservation)
          : undefined;
        let matchedRuntimeObservation = false;
        const pendingChunks: ChatUiMessageChunk<MessageMetadata>[] = [];
        manuallyPaused ||= event.type === "data-veryfront.manual_pause";
        trackPendingFrameworkToolInput({
          state,
          materializedToolCallIds,
          event,
        });
        const occurrenceId =
          options.privateToolCallAdmissions && event.type === "tool-input-start" &&
            typeof privateToolCallOccurrenceId === "string"
            ? privateToolCallOccurrenceId
            : undefined;
        const chatEvents = chatEventEncoder.encode(
          occurrenceId !== undefined
            ? { ...event, privateToolCallOccurrenceId: occurrenceId }
            : event,
        ).flatMap((chatEvent) => passageCitations.apply(chatEvent, toolNameOf));
        finishReason = chatEventEncoder.state.finishReason;
        for (const chatEvent of chatEvents) {
          if (occurrenceId !== undefined && chatEvent.type === "tool-input-start") {
            state.toolParts.delete(chatEvent.toolCallId);
          }
          const replacesDerivedSourceDocument = chatEvent.type === "source-document" &&
            state.sourceDocumentParts.has(chatEvent.sourceId) &&
            derivedSourceDocumentIds.delete(chatEvent.sourceId);
          const isDuplicateSourceDocument = chatEvent.type === "source-document" &&
            state.sourceDocumentParts.has(chatEvent.sourceId) &&
            !replacesDerivedSourceDocument;
          const isDuplicateSourceUrl = chatEvent.type === "source-url" &&
            state.sourceUrlParts.has(chatEvent.sourceId);
          // The wire encoding omits private end metadata; keep it for the response message only.
          const observedEvent = chatEvent.type === "reasoning-end" && event.type === "reasoning-end"
            ? {
              ...chatEvent,
              ...(typeof event.signature === "string" ? { signature: event.signature } : {}),
              ...(typeof event.redactedData === "string"
                ? { redactedData: event.redactedData }
                : {}),
            }
            : chatEvent;
          // The response message follows the reasoning spans the client stream emits: a
          // restarted id replays its content, and diverging content continues under the
          // same replacement id the emitted chunks carry.
          for (const observedPart of observedReasoningSpans(observedEvent, dedupeReasoning)) {
            observeChatStreamEvent({
              event: observedPart,
              responseMessageId,
              state,
              replaceExistingSourceDocument: replacesDerivedSourceDocument,
            });
          }
          const chunk = toUiChunk(chatEvent);
          if (
            trustedToolResultSequence && chunk &&
            chunk.type === event.type && "toolCallId" in chunk &&
            chunk.toolCallId === event.toolCallId
          ) {
            bindToolResultSequence(chunk, trustedToolResultSequence);
          }
          if (occurrenceId !== undefined && chunk?.type === "tool-input-start") {
            bindToolCallStartOccurrence(chunk, occurrenceId);
          }
          if (
            options.privateToolCallAdmissions && event.type === "tool-input-start" &&
            chunk?.type === "tool-input-start" && privateObservedToolResult === true
          ) {
            bindObservedToolResultStart(chunk);
          }
          if (
            trustedRuntimeObservation && chunk &&
            isRuntimeObservationChunkForEvent({
              eventType: event.type,
              chunk,
              observation: trustedRuntimeObservation,
            })
          ) {
            bindRuntimeObservation(chunk, trustedRuntimeObservation);
            matchedRuntimeObservation = true;
          }
          if (chunk && !isDuplicateSourceDocument && !isDuplicateSourceUrl) {
            pendingChunks.push(chunk);
          }

          if (chatEvent.type !== "tool-output-available") {
            continue;
          }
          const sourceChunk = deriveKnowledgeSourceDocumentChunk({
            toolName: state.toolParts.get(chatEvent.toolCallId)?.toolName,
            output: chatEvent.output,
          });
          if (!sourceChunk || state.sourceDocumentParts.has(sourceChunk.sourceId)) {
            continue;
          }
          derivedSourceDocumentIds.add(sourceChunk.sourceId);
          passageCitations.noteSource(sourceChunk.sourceId);
          observeChatStreamEvent({
            event: sourceChunk,
            responseMessageId,
            state,
          });
          pendingChunks.push(sourceChunk);
        }
        if (
          trustedRuntimeObservation && !matchedRuntimeObservation &&
          !isRuntimeObservationRawEventCompatible({
            eventType: event.type,
            observation: trustedRuntimeObservation,
          })
        ) {
          throw new TypeError(
            `Private runtime observation is attached to an incompatible event: ${event.type}`,
          );
        }
        for (const chunk of pendingChunks) {
          yield chunk;
        }
      }

      // A runtime stream can finish without `text-end`: close its open text so the last
      // quoted sentence gets its marker and every cited passage gets its source.
      for (const chatEvent of passageCitations.finish()) {
        observeChatStreamEvent({ event: chatEvent, responseMessageId, state });
        const chunk = toUiChunk(chatEvent);
        if (chunk) yield chunk;
      }

      for (const [toolCallId, pendingToolDelta] of state.pendingToolDeltas.entries()) {
        yield* ensureStepStarted(!chatEventEncoder.state.isStepOpen);
        chatEventEncoder.state.isStepOpen = true;
        const toolInput = getOrphanedToolInput(state, toolCallId);
        const errorText = buildOrphanedToolInputErrorText(pendingToolDelta.inputText);

        options.onOrphanedToolInput?.({ toolCallId, inputText: pendingToolDelta.inputText });

        state.toolParts.set(toolCallId, {
          toolCallId,
          toolName: "unknown",
          order: state.nextOrder,
          inputText: pendingToolDelta.inputText,
          input: toolInput,
          state: "output-error",
          errorText,
        });
        state.nextOrder += 1;

        const recovery = {
          type: "tool-input-error",
          toolCallId,
          toolName: "unknown",
          input: toolInput,
          errorText,
        } as const;
        // This diagnostic is synthesized only after the producer stream ends.
        // It cannot be an input to a later model call in that stream.
        bindSyntheticToolResultRecovery(recovery);
        yield recovery;
      }
      state.pendingToolDeltas.clear();

      if (manuallyPaused) return;
      const finishPart = buildFinishPart(finishReason, chatEventEncoder.state.totalUsage);
      const messageMetadata = options.messageMetadata?.({ part: finishPart });
      const responseMessage: ChatUiMessage<TMessageMetadata> = {
        id: responseMessageId,
        role: "assistant",
        parts: buildResponseMessageParts(state),
        ...(messageMetadata ? { metadata: messageMetadata } : {}),
      };

      await options.onFinish?.({
        messages: [responseMessage],
        isContinuation: false,
        responseMessage,
        isAborted: false,
        finishReason: finishPart.finishReason,
      });

      yield {
        type: "finish",
        finishReason,
        ...(messageMetadata !== undefined
          ? { messageMetadata: normalizeChatMessageMetadata(messageMetadata) }
          : {}),
      };
    })(),
  );
}
