import type { ChatMessageMetadata, ChatUiMessageChunk } from "./protocol.ts";
import { readCacheWrite1hShare } from "#veryfront/provider/runtime-usage.ts";
import { retainRuntimeObservation } from "#veryfront/runtime/runtime-observation-carrier.ts";

type StreamChunkMetadataPart = {
  type: string;
  totalUsage?: unknown;
};

/** Input payload for build chat stream chunk message metadata. */
export interface BuildChatStreamChunkMessageMetadataInput {
  agentId: string;
  modelId: string;
  runId?: string;
  streamingMessageId?: string;
  part: StreamChunkMetadataPart;
  agentName?: string;
  agentAvatarUrl?: string;
}

type ReplayState = {
  content: string;
  outputId: string;
  outputOpen: boolean;
  replacementCount: number;
  replayContent: string;
  replayOffset: number | null;
  started: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizeChildRunAudit(
  value: unknown,
): ChatMessageMetadata["childRunAudit"] | undefined {
  if (
    !isRecord(value) ||
    (value.status !== "completed" &&
      value.status !== "failed" &&
      value.status !== "cancelled" &&
      value.status !== "stopped")
  ) {
    return undefined;
  }

  const toolCalls = Array.isArray(value.toolCalls)
    ? value.toolCalls.flatMap((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.toolName !== "string" ||
        typeof entry.toolCallId !== "string"
      ) {
        return [];
      }
      return [{
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
        ...("input" in entry ? { input: entry.input } : {}),
      }];
    })
    : undefined;
  const toolResults = Array.isArray(value.toolResults)
    ? value.toolResults.flatMap((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.toolName !== "string" ||
        typeof entry.toolCallId !== "string" ||
        !("input" in entry) ||
        !("output" in entry)
      ) {
        return [];
      }
      return [{
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
        input: entry.input,
        output: entry.output,
      }];
    })
    : undefined;

  return {
    status: value.status,
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(isNonNegativeInteger(value.steps) ? { steps: value.steps } : {}),
    ...(isNonNegativeFiniteNumber(value.durationMs) ? { durationMs: value.durationMs } : {}),
    ...(toolCalls ? { toolCalls } : {}),
    ...(toolResults ? { toolResults } : {}),
    ...(typeof value.terminalErrorCode === "string" || value.terminalErrorCode === null
      ? { terminalErrorCode: value.terminalErrorCode }
      : {}),
    ...(typeof value.terminalErrorMessage === "string" || value.terminalErrorMessage === null
      ? { terminalErrorMessage: value.terminalErrorMessage }
      : {}),
  };
}

function readUsageCounter(
  value: Record<string, unknown>,
  key: string,
  details: Record<string, unknown> | undefined,
  detailKey: string,
): number | undefined {
  if (isNonNegativeInteger(value[key])) return value[key] as number;
  return isNonNegativeInteger(details?.[detailKey]) ? details![detailKey] as number : undefined;
}

function normalizeUsageMetadata(value: unknown): ChatMessageMetadata["usage"] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const inputTokenDetails = isRecord(value.inputTokenDetails) ? value.inputTokenDetails : undefined;
  const outputTokenDetails = isRecord(value.outputTokenDetails)
    ? value.outputTokenDetails
    : undefined;
  const cacheCreationInputTokens = readUsageCounter(
    value,
    "cacheCreationInputTokens",
    inputTokenDetails,
    "cacheWriteTokens",
  );
  const cacheCreation1hInputTokens = readCacheWrite1hShare(
    cacheCreationInputTokens,
    value.cacheCreation1hInputTokens,
  );
  const cacheReadInputTokens = readUsageCounter(
    value,
    "cacheReadInputTokens",
    inputTokenDetails,
    "cacheReadTokens",
  );
  const cachedInputTokens = isNonNegativeInteger(value.cachedInputTokens)
    ? value.cachedInputTokens
    : cacheReadInputTokens;
  const reasoningTokens = readUsageCounter(
    value,
    "reasoningTokens",
    outputTokenDetails,
    "reasoningTokens",
  );

  const usage = {
    ...(isNonNegativeInteger(value.inputTokens) ? { inputTokens: value.inputTokens } : {}),
    ...(isNonNegativeInteger(value.outputTokens) ? { outputTokens: value.outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(cacheCreation1hInputTokens !== undefined ? { cacheCreation1hInputTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
  };

  return Object.keys(usage).length > 0 ? usage : undefined;
}

/**
 * Preserves deprecated USD fields when present on stored messages.
 * Report customer charges with `costCredits` and keep provider costs internal.
 */
function normalizeBillingMetadata(
  value: unknown,
): Omit<
  ChatMessageMetadata,
  | "createdAt"
  | "isStopped"
  | "isCompleted"
  | "completedAt"
  | "agentId"
  | "agentName"
  | "agentAvatarUrl"
  | "conversationId"
  | "modelId"
  | "runId"
  | "streamingMessageId"
  | "childRunAudit"
  | "usage"
> {
  if (!isRecord(value)) {
    return {};
  }

  return {
    ...(isNonNegativeInteger(value.billableInputTokens)
      ? { billableInputTokens: value.billableInputTokens }
      : {}),
    ...(isNonNegativeInteger(value.billableOutputTokens)
      ? { billableOutputTokens: value.billableOutputTokens }
      : {}),
    ...(isNonNegativeFiniteNumber(value.costUsd) ? { costUsd: value.costUsd } : {}),
    ...(isNonNegativeFiniteNumber(value.providerInputCostUsd)
      ? { providerInputCostUsd: value.providerInputCostUsd }
      : {}),
    ...(isNonNegativeFiniteNumber(value.providerOutputCostUsd)
      ? { providerOutputCostUsd: value.providerOutputCostUsd }
      : {}),
    ...(isNonNegativeFiniteNumber(value.providerCostUsd)
      ? { providerCostUsd: value.providerCostUsd }
      : {}),
    ...(isNonNegativeFiniteNumber(value.veryfrontInputChargeUsd)
      ? { veryfrontInputChargeUsd: value.veryfrontInputChargeUsd }
      : {}),
    ...(isNonNegativeFiniteNumber(value.veryfrontOutputChargeUsd)
      ? { veryfrontOutputChargeUsd: value.veryfrontOutputChargeUsd }
      : {}),
    ...(isNonNegativeFiniteNumber(value.veryfrontChargeUsd)
      ? { veryfrontChargeUsd: value.veryfrontChargeUsd }
      : {}),
    ...(isNonNegativeFiniteNumber(value.veryfrontBilledUsd)
      ? { veryfrontBilledUsd: value.veryfrontBilledUsd }
      : {}),
    ...(isNonNegativeFiniteNumber(value.costCredits) ? { costCredits: value.costCredits } : {}),
    ...(value.costSource === "gateway" || value.costSource === "missing" ||
        value.costSource === "partial"
      ? { costSource: value.costSource }
      : {}),
    ...(value.billingMode === "direct" || value.billingMode === "deferred"
      ? { billingMode: value.billingMode }
      : {}),
    ...(value.usageCaptureStatus === "complete" || value.usageCaptureStatus === "partial" ||
        value.usageCaptureStatus === "missing"
      ? { usageCaptureStatus: value.usageCaptureStatus }
      : {}),
  };
}

function splitReplayDelta(
  existing: string,
  replayOffset: number,
  delta: string,
): { diverged: boolean; emit: string; nextReplayOffset: number | null } {
  const remaining = existing.slice(replayOffset);

  if (!remaining) {
    return { diverged: false, emit: delta, nextReplayOffset: null };
  }

  if (delta === remaining.slice(0, delta.length)) {
    return { diverged: false, emit: "", nextReplayOffset: replayOffset + delta.length };
  }

  if (delta.startsWith(remaining)) {
    return { diverged: false, emit: delta.slice(remaining.length), nextReplayOffset: null };
  }

  if (remaining.startsWith(delta)) {
    return { diverged: false, emit: "", nextReplayOffset: replayOffset + delta.length };
  }

  return { diverged: true, emit: delta, nextReplayOffset: null };
}

function getReplayState(stateMap: Map<string, ReplayState>, id: string): ReplayState {
  const existing = stateMap.get(id);
  if (existing) {
    return existing;
  }

  const created: ReplayState = {
    content: "",
    outputId: id,
    outputOpen: false,
    replacementCount: 0,
    replayContent: "",
    replayOffset: null,
    started: false,
  };
  stateMap.set(id, created);
  return created;
}

function replayChunkIdentity(chunk: { id: string; contentId?: string }): string {
  return chunk.contentId ?? chunk.id;
}

function replayOutputIdentity(
  chunk: { id: string; contentId?: string },
  outputId: string,
): { id: string; contentId?: string } {
  return chunk.contentId === undefined ? { id: outputId } : { id: chunk.id, contentId: outputId };
}

function firstStringField(
  value: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return undefined;
}

/** Normalizes chat message metadata. */
export function normalizeChatMessageMetadata(value: unknown): ChatMessageMetadata {
  if (!isRecord(value)) {
    return {};
  }

  const usage = normalizeUsageMetadata(value.usage);
  const billingMetadata = normalizeBillingMetadata(value);
  const agentName = firstStringField(value, ["agentName", "agent_name"]);
  const agentAvatarUrl = firstStringField(value, [
    "agentAvatarUrl",
    "agent_avatar_url",
    "avatar_url",
    "avatarUrl",
  ]);
  const childRunAudit = normalizeChildRunAudit(value.childRunAudit);

  return {
    ...(typeof value.createdAt === "string" ? { createdAt: value.createdAt } : {}),
    ...(typeof value.isStopped === "boolean" ? { isStopped: value.isStopped } : {}),
    ...(typeof value.isCompleted === "boolean" ? { isCompleted: value.isCompleted } : {}),
    ...(typeof value.completedAt === "string" ? { completedAt: value.completedAt } : {}),
    ...(typeof value.agentId === "string" ? { agentId: value.agentId } : {}),
    ...(agentName ? { agentName } : {}),
    ...(agentAvatarUrl ? { agentAvatarUrl } : {}),
    ...(typeof value.conversationId === "string" ? { conversationId: value.conversationId } : {}),
    ...(typeof value.modelId === "string" ? { modelId: value.modelId } : {}),
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    ...(typeof value.streamingMessageId === "string"
      ? { streamingMessageId: value.streamingMessageId }
      : {}),
    ...(childRunAudit ? { childRunAudit } : {}),
    ...(usage ? { usage } : {}),
    ...billingMetadata,
  };
}

/** Extract chat message metadata. */
export function extractChatMessageMetadata(value: unknown): ChatMessageMetadata | undefined {
  const normalized = normalizeChatMessageMetadata(value);
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Builds chat stream chunk message metadata. */
export function buildChatStreamChunkMessageMetadata(
  input: BuildChatStreamChunkMessageMetadataInput,
): ChatMessageMetadata {
  const baseMetadata: ChatMessageMetadata = {
    agentId: input.agentId,
    ...(input.agentName ? { agentName: input.agentName } : {}),
    ...(input.agentAvatarUrl ? { agentAvatarUrl: input.agentAvatarUrl } : {}),
    modelId: input.modelId,
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.streamingMessageId ? { streamingMessageId: input.streamingMessageId } : {}),
  };

  if (input.part.type !== "finish" || !input.part.totalUsage) {
    return baseMetadata;
  }

  const usage = normalizeUsageMetadata(input.part.totalUsage);
  const billingMetadata = normalizeBillingMetadata(input.part.totalUsage);
  return usage || Object.keys(billingMetadata).length > 0
    ? { ...baseMetadata, ...(usage ? { usage } : {}), ...billingMetadata }
    : baseMetadata;
}

/** Normalizes chat UI message chunk. */
export function normalizeChatUiMessageChunk(
  chunk: ChatUiMessageChunk<unknown>,
): ChatUiMessageChunk<ChatMessageMetadata> {
  switch (chunk.type) {
    case "start": {
      const normalized: ChatUiMessageChunk<ChatMessageMetadata> = {
        type: "start",
        ...(chunk.messageId ? { messageId: chunk.messageId } : {}),
        ...(chunk.messageMetadata !== undefined
          ? { messageMetadata: normalizeChatMessageMetadata(chunk.messageMetadata) }
          : {}),
      };
      retainRuntimeObservation(chunk, normalized);
      return normalized;
    }
    case "message-metadata": {
      const normalized: ChatUiMessageChunk<ChatMessageMetadata> = {
        type: "message-metadata",
        messageMetadata: normalizeChatMessageMetadata(chunk.messageMetadata),
      };
      retainRuntimeObservation(chunk, normalized);
      return normalized;
    }
    case "finish": {
      const normalized: ChatUiMessageChunk<ChatMessageMetadata> = {
        type: "finish",
        ...(chunk.finishReason ? { finishReason: chunk.finishReason } : {}),
        ...(chunk.messageMetadata !== undefined
          ? { messageMetadata: normalizeChatMessageMetadata(chunk.messageMetadata) }
          : {}),
      };
      retainRuntimeObservation(chunk, normalized);
      return normalized;
    }
    default:
      return chunk;
  }
}

type ReplayDeltaChunk<TMessageMetadata> = Extract<
  ChatUiMessageChunk<TMessageMetadata>,
  { type: "text-delta" | "reasoning-delta" }
>;

function* emitDivergedReplay<TMessageMetadata>(
  state: ReplayState,
  inputId: string,
  chunk: ReplayDeltaChunk<TMessageMetadata>,
): Iterable<ChatUiMessageChunk<TMessageMetadata>> {
  if (state.outputOpen) {
    const endChunk = {
      type: chunk.type === "text-delta" ? "text-end" : "reasoning-end",
      ...replayOutputIdentity(chunk, state.outputId),
    } as ChatUiMessageChunk<TMessageMetadata>;
    retainRuntimeObservation(chunk, endChunk);
    yield endChunk;
  }
  state.replacementCount++;
  state.outputId = `${inputId}:replacement:${state.replacementCount}`;
  state.outputOpen = true;
  state.content = state.replayContent;
  state.replayContent = "";
  state.replayOffset = null;
  const startChunk = {
    type: chunk.type === "text-delta" ? "text-start" : "reasoning-start",
    ...replayOutputIdentity(chunk, state.outputId),
  } as ChatUiMessageChunk<TMessageMetadata>;
  retainRuntimeObservation(chunk, startChunk);
  yield startChunk;
  const deltaChunk = {
    ...chunk,
    ...replayOutputIdentity(chunk, state.outputId),
    delta: state.content,
  };
  retainRuntimeObservation(chunk, deltaChunk);
  yield deltaChunk;
}

function* emitClosedReplay<TMessageMetadata>(
  state: ReplayState,
  inputId: string,
  chunk: ReplayDeltaChunk<TMessageMetadata>,
  emit: string,
): Iterable<ChatUiMessageChunk<TMessageMetadata>> {
  const replacementContent = state.replayContent || emit;
  state.replacementCount++;
  state.outputId = `${inputId}:replacement:${state.replacementCount}`;
  state.outputOpen = true;
  state.content = replacementContent;
  state.replayContent = "";
  state.replayOffset = null;
  const startChunk = {
    type: chunk.type === "text-delta" ? "text-start" : "reasoning-start",
    ...replayOutputIdentity(chunk, state.outputId),
  } as ChatUiMessageChunk<TMessageMetadata>;
  retainRuntimeObservation(chunk, startChunk);
  yield startChunk;
  const deltaChunk = {
    ...chunk,
    ...replayOutputIdentity(chunk, state.outputId),
    delta: replacementContent,
  };
  retainRuntimeObservation(chunk, deltaChunk);
  yield deltaChunk;
}

function* dedupeReplayDelta<TMessageMetadata>(
  chunk: ReplayDeltaChunk<TMessageMetadata>,
  stateMap: Map<string, ReplayState>,
): Iterable<ChatUiMessageChunk<TMessageMetadata>> {
  const inputId = replayChunkIdentity(chunk);
  const state = getReplayState(stateMap, inputId);
  if (state.replayOffset !== null) {
    state.replayContent += chunk.delta;
  }
  const { diverged, emit, nextReplayOffset } = state.replayOffset === null
    ? { diverged: false, emit: chunk.delta, nextReplayOffset: null as number | null }
    : splitReplayDelta(state.content, state.replayOffset, chunk.delta);

  if (diverged) {
    yield* emitDivergedReplay(state, inputId, chunk);
    return;
  }

  state.replayOffset = nextReplayOffset;
  if (!emit) {
    return;
  }

  if (!state.outputOpen) {
    yield* emitClosedReplay(state, inputId, chunk, emit);
    return;
  }

  state.replayContent = "";
  state.content += emit;
  const deltaChunk = {
    ...chunk,
    ...replayOutputIdentity(chunk, state.outputId),
    delta: emit,
  };
  retainRuntimeObservation(chunk, deltaChunk);
  yield deltaChunk;
}

/**
 * @internal The replay state of one stream as a synchronous step: feed chunks in order
 * and receive the de-duplicated ones. A restarted text or reasoning id replays its
 * content; content that diverges continues under a `:replacement:N` id.
 */
export function createChatUiMessageChunkDeduper<TMessageMetadata>(): (
  chunk: ChatUiMessageChunk<TMessageMetadata>,
) => Iterable<ChatUiMessageChunk<TMessageMetadata>> {
  const textStates = new Map<string, ReplayState>();
  const reasoningStates = new Map<string, ReplayState>();

  return function* dedupe(chunk) {
    if (chunk.type === "text-start" || chunk.type === "reasoning-start") {
      const stateMap = chunk.type === "text-start" ? textStates : reasoningStates;
      const state = getReplayState(stateMap, replayChunkIdentity(chunk));

      if (state.started) {
        state.replayOffset = 0;
        state.replayContent = "";
        return;
      }

      state.started = true;
      state.outputOpen = true;
      yield chunk;
      return;
    }

    if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
      const stateMap = chunk.type === "text-delta" ? textStates : reasoningStates;
      yield* dedupeReplayDelta(chunk, stateMap);
      return;
    }

    if (chunk.type === "text-end" || chunk.type === "reasoning-end") {
      const stateMap = chunk.type === "text-end" ? textStates : reasoningStates;
      const state = stateMap.get(replayChunkIdentity(chunk));

      if (!state?.outputOpen) {
        return;
      }

      state.replayOffset = null;
      state.replayContent = "";
      state.outputOpen = false;
      const endChunk = { ...chunk, ...replayOutputIdentity(chunk, state.outputId) };
      retainRuntimeObservation(chunk, endChunk);
      yield endChunk;
      return;
    }

    yield chunk;
  };
}

/** Dedupe chat UI message chunks. */
export async function* dedupeChatUiMessageChunks<TMessageMetadata>(
  stream: AsyncIterable<ChatUiMessageChunk<TMessageMetadata>>,
): AsyncIterable<ChatUiMessageChunk<TMessageMetadata>> {
  const dedupe = createChatUiMessageChunkDeduper<TMessageMetadata>();
  for await (const chunk of stream) yield* dedupe(chunk);
}

/** Normalizes chat UI message stream. */
export async function* normalizeChatUiMessageStream(
  stream: AsyncIterable<ChatUiMessageChunk<unknown>>,
): AsyncIterable<ChatUiMessageChunk<ChatMessageMetadata>> {
  for await (const chunk of dedupeChatUiMessageChunks(stream)) {
    yield normalizeChatUiMessageChunk(chunk);
  }
}
