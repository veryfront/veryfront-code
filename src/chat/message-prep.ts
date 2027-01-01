import {
  assertPreparedMessageBudget,
  DEFAULT_TOKEN_BUDGET,
  estimateTokens,
} from "./message-prep-budget.ts";
export {
  assertPreparedMessageBudget,
  estimateOverhead,
  estimateTokens,
} from "./message-prep-budget.ts";
import {
  createTurnPreservation,
  findActiveSkillResult,
  keepActiveSkillWithinBudget,
} from "./active-skill-retention.ts";
import { recordHistoricalToolOutputCompaction } from "./tool-output-diagnostics.ts";
import { inheritToolResultSource } from "./tool-result-source.ts";
import { cleanContent, hasValidContent } from "./provider-message-content.ts";
import { filterPrivateArray } from "#veryfront/security/private-array.ts";
import {
  copyProviderModelMessageSourceId,
  getProviderModelMessageSourceId,
  getStringField,
  isReasoningPart,
  isToolCallPart,
  isToolResultPart,
} from "./conversation.ts";
import { convertUiMessagesToProviderModelMessages } from "./provider-message-conversion.ts";
import {
  preserveEmptyAssistantAnchors,
  type ProviderMessageSanitizationOptions,
  shouldPreserveEmptyAssistantMessage,
} from "./provider-message-anchor-preservation.ts";
import {
  repairToolPairs,
  repairToolPairsForPreparation,
} from "./provider-message-tool-pair-repair.ts";
import { findProviderVisibleToolReplayMatches } from "./tool-replay-reconciliation.ts";
import {
  type ChatAssistantContentPart,
  type ChatToolResultOutput,
  type ChatToolResultPart,
  type ChatUiMessage,
  type ChatUiMessagePart,
  type ChatUserContentPart,
  type ProviderModelMessage,
} from "./types.ts";
import {
  normalizeMessageFilePartMediaTypes,
  rewriteUnsupportedFilePartsAsAnnotations,
} from "./message-file-parts.ts";
import { historicalToolSummaries } from "../integrations/_tool_summaries.ts";
import type { IntegrationEndpointHistoricalSummary } from "../integrations/schema.ts";
import { safeJsonParse } from "#veryfront/utils/json.ts";
import { stringifyChatJson } from "./json-value.ts";
import { DEFAULT_MESSAGE_PREP_LIMITS } from "./message-prep-types.ts";
import {
  getMessagePartToolCallId,
  getMessagePartToolName,
  stripProviderOwnedToolParts,
} from "./provider-tool-history.ts";
import type {
  HistoricalToolInputCompactionDiagnostic,
  HistoricalToolInputRetainedField,
  HistoricalToolInputRetentionOptions,
  HistoricalToolInputRetentionPolicy,
  HistoricalToolOutputCompactionDiagnostic,
  MessagePrepLimits,
  PrepareProviderModelMessagesFromUiMessagesOptions,
} from "./message-prep-types.ts";
export { DEFAULT_MESSAGE_PREP_LIMITS } from "./message-prep-types.ts";
export { repairToolPairs } from "./provider-message-tool-pair-repair.ts";
export {
  isModelSupportedFileMediaType,
  normalizeMessageFilePartMediaTypes,
  rewriteUnsupportedFilePartsAsAnnotations,
} from "./message-file-parts.ts";
export type {
  HistoricalToolInputCompactionDiagnostic,
  HistoricalToolInputRetainedField,
  HistoricalToolInputRetentionOptions,
  HistoricalToolInputRetentionPolicy,
  HistoricalToolInputRetentionPolicyResolver,
  HistoricalToolOutputCompactionDiagnostic,
  MessagePrepLimits,
  MessageTokenBreakdown,
  PrepareProviderModelMessagesFromUiMessagesOptions,
} from "./message-prep-types.ts";

export { estimateMessageTokenBreakdown } from "./message-token-breakdown.ts";

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}…`;
}

function summarizeAssistantTurnParts(
  content: Exclude<ProviderModelMessage["content"], string>,
  toolNames: string[],
  assistantConclusion: string,
): string {
  for (const part of content) {
    if (part.type === "tool-call") {
      toolNames.push(part.toolName);
    } else if (part.type === "text") {
      assistantConclusion = truncate(part.text, 150);
    }
  }
  return assistantConclusion;
}

/** Compress turn. */
export function compressTurn(
  messages: ProviderModelMessage[],
  startIdx: number,
  endIdx: number,
): ProviderModelMessage[] {
  let userQuery = "";
  const toolNames: string[] = [];
  let assistantConclusion = "";

  for (let i = startIdx; i <= endIdx; i++) {
    const msg = messages[i];
    if (!msg) continue;

    if (msg.role === "user") {
      const text = typeof msg.content === "string" ? msg.content : stringifyChatJson(msg.content);
      userQuery = truncate(text, 100);
    } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
      assistantConclusion = summarizeAssistantTurnParts(
        msg.content,
        toolNames,
        assistantConclusion,
      );
    } else if (msg.role === "assistant" && typeof msg.content === "string") {
      assistantConclusion = truncate(msg.content, 150);
    }
  }

  const toolSummary = toolNames.length > 0 ? ` → used ${toolNames.join(", ")}` : "";
  const conclusionSummary = assistantConclusion ? ` → ${assistantConclusion}` : "";
  const summary = `[Compressed: ${userQuery}${toolSummary}${conclusionSummary}]`;

  return [
    { role: "user", content: summary },
    { role: "assistant", content: "Acknowledged." },
  ];
}

interface TurnWindow {
  startIdx: number;
  endIdx: number;
  tokens: number;
  compressed?: boolean;
}

function collectTurns(messages: ProviderModelMessage[]): TurnWindow[] {
  const turns: TurnWindow[] = [];
  let currentTurn: TurnWindow | null = null;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message) continue;

    if (message.role === "user") {
      if (currentTurn) {
        currentTurn.endIdx = i - 1;
        turns.push(currentTurn);
      }
      currentTurn = { startIdx: i, endIdx: i, tokens: estimateTokens(message.content) };
    } else if (currentTurn) {
      currentTurn.endIdx = i;
      currentTurn.tokens += estimateTokens(message.content);
    }
  }

  if (currentTurn) {
    currentTurn.endIdx = messages.length - 1;
    turns.push(currentTurn);
  }

  return turns;
}

/** Enforce token budget with turn compression. */
export function enforceTokenBudgetWithTurnCompression(
  messages: ProviderModelMessage[],
  budget: number,
  overhead: number,
  preserveSourceMessageIds: readonly string[] = [],
  preserveMessages?: ReadonlyMap<ProviderModelMessage, ProviderModelMessage>,
): ProviderModelMessage[] {
  const { isPreserved, keep } = createTurnPreservation(preserveSourceMessageIds, preserveMessages);
  if (!Number.isSafeInteger(budget) || budget < 0) {
    throw new TypeError("Chat message token budget must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(overhead) || overhead < 0) {
    throw new TypeError("Chat message token overhead must be a non-negative safe integer");
  }
  const effectiveBudget = budget - overhead;
  let totalTokens = messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  if (totalTokens <= effectiveBudget) return messages;

  const turns = collectTurns(messages);
  const result = [...messages];
  const latestTurnIndex = Math.max(0, turns.length - 1);

  let compressCount = 0;
  while (totalTokens > effectiveBudget && compressCount < latestTurnIndex) {
    const turn = turns[compressCount];
    if (!turn) break;

    if (turn.compressed) {
      compressCount++;
      continue;
    }

    // Read from `result`: after the first splice, turn indices are positions
    // in the mutated array, not in the original `messages`.
    const turnMessages = result.slice(turn.startIdx, turn.endIdx + 1);
    const preserved = turnMessages.filter(isPreserved).map(keep);
    // Summarize the full version of each message that is kept only in part.
    const compressible = turnMessages.filter((message) => !preserved.includes(message));
    const summary = compressTurn(compressible, 0, compressible.length - 1);
    const compressed = preserved.length === 0
      ? summary
      : [summary[0]!, ...preserved, ...summary.slice(1)];
    const compressedTokens = compressed.reduce(
      (sum, message) => sum + estimateTokens(message.content),
      0,
    );
    const saved = turn.tokens - compressedTokens;
    if (saved <= 0) {
      compressCount++;
      continue;
    }

    const turnLength = turn.endIdx - turn.startIdx + 1;
    result.splice(turn.startIdx, turnLength, ...compressed);
    const indexShift = compressed.length - turnLength;
    for (let j = compressCount + 1; j < turns.length; j++) {
      const laterTurn = turns[j];
      if (!laterTurn) continue;
      laterTurn.startIdx += indexShift;
      laterTurn.endIdx += indexShift;
    }
    turn.endIdx = turn.startIdx + compressed.length - 1;
    turn.tokens = compressedTokens;
    turn.compressed = true;
    totalTokens -= saved;
    compressCount++;
  }

  if (totalTokens <= effectiveBudget) return result;

  const finalTurns = collectTurns(result);
  const finalMinKeep = Math.min(2, finalTurns.length);
  const droppedIndices = new Set<number>();
  for (
    let index = 0;
    totalTokens > effectiveBudget && index < finalTurns.length - finalMinKeep;
    index++
  ) {
    const turn = finalTurns[index];
    if (!turn) continue;
    if (result.slice(turn.startIdx, turn.endIdx + 1).some(isPreserved)) continue;
    totalTokens -= turn.tokens;
    for (let messageIndex = turn.startIdx; messageIndex <= turn.endIdx; messageIndex++) {
      droppedIndices.add(messageIndex);
    }
  }
  return droppedIndices.size === 0
    ? result
    : result.filter((_, index) => !droppedIndices.has(index));
}

const MASK_THRESHOLD = DEFAULT_MESSAGE_PREP_LIMITS.historicalToolOutputMaskChars;
const RECENT_COLLECTION_MAX_CHARS = 4096;
const HISTORICAL_TOOL_INPUT_SUMMARY_KIND = "historical_tool_input_summary";
const PRECEDING_TURN_FILE_READ_TOOL_NAMES = new Set([
  "get_file",
  "veryfront__get_file",
  "readFile",
  "veryfront__readFile",
]);
const TOOL_SEARCH_TOOL_NAMES = new Set(["tool_search", "veryfront__tool_search"]);
const WRITE_TOOL_INPUT_NAMES = new Set([
  "create_file",
  "createfile",
  "update_file",
  "updatefile",
  "write_file",
  "writefile",
  "edit",
  "veryfront__create_file",
  "veryfront__createfile",
  "veryfront__update_file",
  "veryfront__updatefile",
  "veryfront__write_file",
  "veryfront__writefile",
  "veryfront__edit",
]);
const CHILD_AGENT_TOOL_INPUT_NAMES = new Set(["invoke_agent", "veryfront__invoke_agent"]);
const DEFAULT_WRITE_TOOL_INPUT_RETAIN_FIELDS: readonly HistoricalToolInputRetainedField[] = [{
  outputName: "path",
  inputNames: [
    "path",
    "filePath",
    "file_path",
    "targetPath",
    "target_path",
    "filename",
  ],
}];
const DEFAULT_CHILD_AGENT_TOOL_INPUT_RETAIN_FIELDS: readonly HistoricalToolInputRetainedField[] = [
  "agent_id",
  "agentId",
  "model",
  "description",
  "tools",
  "max_steps",
  "maxSteps",
  "thinking",
];

function serializedLength(value: unknown): number {
  return stringifyChatJson(value ?? "").length;
}

function serializedValue(value: unknown): string {
  return stringifyChatJson(value ?? null);
}

function stableHash(value: unknown): string {
  const text = serializedValue(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function tryParseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const r = safeJsonParse(value);
  return r.ok ? r.value : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeToolInputName(toolName: string): string {
  return toolName.toLowerCase().replace(/[^a-z0-9_]/g, "");
}

function isWriteToolInput(toolName: string): boolean {
  return WRITE_TOOL_INPUT_NAMES.has(normalizeToolInputName(toolName));
}

function isChildAgentToolInput(toolName: string): boolean {
  return CHILD_AGENT_TOOL_INPUT_NAMES.has(normalizeToolInputName(toolName));
}

function resolveMessagePrepLimits(overrides?: Partial<MessagePrepLimits>): MessagePrepLimits {
  const resolved = overrides
    ? { ...DEFAULT_MESSAGE_PREP_LIMITS, ...overrides }
    : DEFAULT_MESSAGE_PREP_LIMITS;

  if (!Number.isFinite(resolved.charsPerToken) || resolved.charsPerToken <= 0) {
    throw new TypeError("Message preparation charsPerToken must be a positive finite number");
  }
  for (
    const name of [
      "historicalToolOutputMaskChars",
      "historicalToolInputMaskChars",
      "retainedMetadataStringMaxChars",
      "retainedMetadataArrayMaxItems",
      "retainedMetadataObjectMaxEntries",
    ] as const
  ) {
    if (!Number.isSafeInteger(resolved[name]) || resolved[name] < 0) {
      throw new TypeError(
        `Message preparation ${name} must be a non-negative safe integer`,
      );
    }
  }
  return resolved;
}

function getDefaultHistoricalToolInputRetentionPolicy(
  toolName: string,
): HistoricalToolInputRetentionPolicy | undefined {
  if (isWriteToolInput(toolName)) {
    return {
      compactCompletedInput: true,
      retainInputFields: DEFAULT_WRITE_TOOL_INPUT_RETAIN_FIELDS,
    };
  }

  if (isChildAgentToolInput(toolName)) {
    return {
      compactCompletedInput: true,
      retainInputFields: DEFAULT_CHILD_AGENT_TOOL_INPUT_RETAIN_FIELDS,
    };
  }

  return undefined;
}

function resolveHistoricalToolInputRetentionPolicy(
  toolName: string,
  input: Record<string, unknown>,
  options: HistoricalToolInputRetentionOptions | undefined,
): HistoricalToolInputRetentionPolicy | undefined {
  if (options?.resolvePolicy) {
    const resolved = options.resolvePolicy(toolName, input);
    if (resolved !== undefined) {
      return resolved === null ? undefined : validateHistoricalToolInputRetentionPolicy(resolved);
    }
  }

  const fallback = getDefaultHistoricalToolInputRetentionPolicy(toolName);
  return fallback ? validateHistoricalToolInputRetentionPolicy(fallback) : undefined;
}

function validateHistoricalToolInputRetainedField(field: HistoricalToolInputRetainedField): void {
  if (typeof field === "string") {
    if (field.length === 0) {
      throw new TypeError("Historical tool input retained field names must not be empty");
    }
    return;
  }
  if (!isRecord(field)) {
    throw new TypeError("Historical tool input retained fields must be strings or objects");
  }
  if ("inputNames" in field) {
    if (
      !Array.isArray(field.inputNames) ||
      field.inputNames.length === 0 ||
      !field.inputNames.every((name) => typeof name === "string" && name.length > 0) ||
      typeof field.outputName !== "string" ||
      field.outputName.length === 0
    ) {
      throw new TypeError("Historical tool input multi-field selectors are invalid");
    }
    return;
  }
  if (
    typeof field.inputName !== "string" ||
    field.inputName.length === 0 ||
    (field.outputName !== undefined &&
      (typeof field.outputName !== "string" || field.outputName.length === 0))
  ) {
    throw new TypeError("Historical tool input field selectors are invalid");
  }
}

function validateHistoricalToolInputRetentionPolicy(
  policy: HistoricalToolInputRetentionPolicy,
): HistoricalToolInputRetentionPolicy {
  if (typeof policy.compactCompletedInput !== "boolean") {
    throw new TypeError("Historical tool input compactCompletedInput must be a boolean");
  }
  if (
    policy.compactAfterChars !== undefined &&
    (!Number.isSafeInteger(policy.compactAfterChars) || policy.compactAfterChars < 0)
  ) {
    throw new TypeError(
      "Historical tool input compactAfterChars must be a non-negative safe integer",
    );
  }
  if (policy.retainInputFields !== undefined && !Array.isArray(policy.retainInputFields)) {
    throw new TypeError("Historical tool input retainInputFields must be an array");
  }

  for (const field of policy.retainInputFields ?? []) {
    validateHistoricalToolInputRetainedField(field);
  }
  return policy;
}

function shouldCompactHistoricalToolInput(
  policy: HistoricalToolInputRetentionPolicy | undefined,
  input: unknown,
): input is Record<string, unknown> {
  return policy?.compactCompletedInput === true && isRecord(input);
}

function compactMetadataValue(value: unknown, limits: MessagePrepLimits): unknown {
  if (typeof value === "string") return truncate(value, limits.retainedMetadataStringMaxChars);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const compact = value
      .filter((entry) =>
        typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean"
      )
      .slice(0, limits.retainedMetadataArrayMaxItems);
    return compact.length > 0 ? compact : undefined;
  }
  if (isRecord(value)) {
    const compact: Record<string, unknown> = {};
    for (
      const [key, entry] of Object.entries(value).slice(0, limits.retainedMetadataObjectMaxEntries)
    ) {
      if (typeof entry === "string") {
        compact[key] = truncate(entry, limits.retainedMetadataStringMaxChars);
      } else if (typeof entry === "number" || typeof entry === "boolean") compact[key] = entry;
    }
    return Object.keys(compact).length > 0 ? compact : undefined;
  }
  return undefined;
}

function copyFirstMetadataField(
  target: Record<string, unknown>,
  input: Record<string, unknown>,
  outputName: string,
  inputNames: readonly string[],
  limits: MessagePrepLimits,
): void {
  for (const name of inputNames) {
    const value = compactMetadataValue(input[name], limits);
    if (value !== undefined) {
      target[outputName] = value;
      return;
    }
  }
}

function copyNamedMetadataFields(
  target: Record<string, unknown>,
  input: Record<string, unknown>,
  names: readonly string[],
  limits: MessagePrepLimits,
): void {
  for (const name of names) {
    const value = compactMetadataValue(input[name], limits);
    if (value !== undefined) {
      target[name] = value;
    }
  }
}

function copyRetainedMetadataFields(
  target: Record<string, unknown>,
  input: Record<string, unknown>,
  fields: readonly HistoricalToolInputRetainedField[] | undefined,
  limits: MessagePrepLimits,
): void {
  for (const field of fields ?? []) {
    if (typeof field === "string") {
      copyNamedMetadataFields(target, input, [field], limits);
      continue;
    }

    if ("inputNames" in field) {
      copyFirstMetadataField(target, input, field.outputName, field.inputNames, limits);
      continue;
    }

    const value = compactMetadataValue(input[field.inputName], limits);
    if (value !== undefined) {
      target[field.outputName ?? field.inputName] = value;
    }
  }
}

function compactHistoricalToolInput(
  toolName: string,
  input: Record<string, unknown>,
  charCount: number,
  policy: HistoricalToolInputRetentionPolicy,
  limits: MessagePrepLimits,
  originalInputHash: string,
): Record<string, unknown> {
  const compact: Record<string, unknown> = {
    kind: HISTORICAL_TOOL_INPUT_SUMMARY_KIND,
    toolName,
    originalInputChars: charCount,
    originalInputHash,
    omitted: "Full historical tool input omitted after the tool completed.",
  };

  copyRetainedMetadataFields(compact, input, policy.retainInputFields, limits);

  return compact;
}

function collectHistoricalToolResultIds(
  messages: readonly ProviderModelMessage[],
  beforeIndex: number,
): Set<string> {
  const resultIds = new Set<string>();
  for (let index = 0; index < beforeIndex; index++) {
    const message = messages[index];
    if (!message || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isToolResultPart(part)) {
        resultIds.add(part.toolCallId);
      }
    }
  }
  return resultIds;
}

function isCompletedUiToolPart(part: unknown): boolean {
  return isToolLikePart(part) &&
    isRecord(part) &&
    (part.state === "output-available" ||
      part.state === "output-error" ||
      part.state === "output-denied" ||
      part.state === "error" ||
      part.state === "completed");
}

function collectHistoricalUiToolResultIds(
  messages: readonly ChatUiMessage[],
  beforeIndex: number,
): Set<string> {
  const resultIds = new Set<string>();
  for (let index = 0; index < beforeIndex; index++) {
    const message = messages[index];
    if (!message) continue;

    for (const part of message.parts) {
      if (!isCompletedUiToolPart(part)) continue;

      const toolCallId = getToolPartCallId(part);
      if (toolCallId) {
        resultIds.add(toolCallId);
      }
    }
  }
  return resultIds;
}

interface ToolCallInfo {
  toolName: string;
  input: unknown;
}

function isPendingToolPart(part: unknown): boolean {
  if (!isRecord(part) || typeof part.type !== "string") {
    return false;
  }

  const state = typeof part.state === "string" ? part.state : null;
  const isPendingState = state === "pending" || state === "input-available" ||
    state === "input-streaming" || state === "streaming" ||
    state === "approval-requested" || state === "approval-responded";
  if (!isPendingState) {
    return false;
  }

  return part.type === "dynamic-tool" || part.type === "tool_call" || part.type.startsWith("tool-");
}

function getToolPartCallId(part: unknown): string | null {
  if (!isRecord(part)) {
    return null;
  }

  const toolCallId = getStringField(part, "toolCallId", "");
  return toolCallId.length > 0 ? toolCallId : null;
}

function isToolLikePart(part: unknown): part is Record<string, unknown> & { type: string } {
  return isRecord(part) && typeof part.type === "string" &&
    (part.type === "dynamic-tool" || part.type === "tool_call" || part.type.startsWith("tool-"));
}

function isUiToolInputPart(
  part: ChatUiMessagePart,
): part is ChatUiMessagePart & Record<string, unknown> & { input: unknown } {
  return isToolLikePart(part) && "input" in part;
}

function hasToolState(part: unknown, state: string): boolean {
  return isRecord(part) && part.state === state && isToolLikePart(part);
}

function isToolErrorState(part: unknown): boolean {
  return isRecord(part) &&
    (part.state === "output-error" || part.state === "output-denied" || part.state === "error") &&
    isToolLikePart(part);
}

/** Strip pending tool parts. */
export function stripPendingToolParts(
  messages: ChatUiMessage[],
  trustedToolReplayMessageIds: readonly string[] = [],
): ChatUiMessage[] {
  const replayMatches = findProviderVisibleToolReplayMatches(messages, trustedToolReplayMessageIds);

  return messages.flatMap((message) => {
    if (message.parts.length === 0) {
      return [message];
    }

    const parts = filterPrivateArray(message.parts, (part) => {
      if (
        isRecord(part) &&
        (replayMatches.supersededToolCallParts.has(part) ||
          replayMatches.supersededToolResultParts.has(part))
      ) {
        return false;
      }

      if (message.role !== "assistant") {
        return true;
      }

      if (!isPendingToolPart(part)) {
        return true;
      }

      const toolCallId = getMessagePartToolCallId(part);
      return toolCallId && isRecord(part)
        ? replayMatches.preservedTransientToolParts.has(part)
        : false;
    });
    if (parts.length === message.parts.length) {
      return [message];
    }

    if (parts.length === 0) {
      return [];
    }

    return [{ ...message, parts }];
  });
}

function stripSupersededToolErrorParts(messages: ChatUiMessage[]): ChatUiMessage[] {
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || message.parts.length === 0) {
      return [message];
    }

    const completedToolCallIds = new Set<string>();
    for (const part of message.parts) {
      if (hasToolState(part, "output-available")) {
        const toolCallId = getToolPartCallId(part);
        if (toolCallId) {
          completedToolCallIds.add(toolCallId);
        }
      }
    }

    if (completedToolCallIds.size === 0) {
      return [message];
    }

    const parts = filterPrivateArray(message.parts, (part) => {
      if (!isToolErrorState(part)) {
        return true;
      }

      const toolCallId = getToolPartCallId(part);
      return !toolCallId || !completedToolCallIds.has(toolCallId);
    });

    if (parts.length === message.parts.length) {
      return [message];
    }

    if (parts.length === 0) {
      return [];
    }

    return [{ ...message, parts }];
  });
}

function appendSanitizedArrayMessage(
  result: ProviderModelMessage[],
  message: ProviderModelMessage,
  options: ProviderMessageSanitizationOptions,
): void {
  if (message.role === "user") {
    const cleaned = cleanContent(
      message.content as ChatUserContentPart[],
      message.role,
    );
    if (cleaned.length > 0) {
      result.push(copyProviderModelMessageSourceId(message, { ...message, content: cleaned }));
    }
    return;
  }
  if (message.role === "assistant") {
    const cleaned = cleanContent(
      message.content as ChatAssistantContentPart[],
      message.role,
    );
    if (cleaned.length > 0) {
      result.push(copyProviderModelMessageSourceId(message, { ...message, content: cleaned }));
    } else if (shouldPreserveEmptyAssistantMessage(message, options)) {
      const emptyAssistantMessage: ProviderModelMessage = { role: "assistant", content: [] };
      result.push(copyProviderModelMessageSourceId(message, emptyAssistantMessage));
    }
    return;
  }
  if (message.role === "tool") {
    const cleaned = cleanContent(
      message.content,
      message.role,
    );
    if (cleaned.length > 0) {
      result.push(copyProviderModelMessageSourceId(message, { ...message, content: cleaned }));
    }
  }
}

/** Sanitize provider model messages. */
export function sanitizeProviderModelMessages(
  messages: ProviderModelMessage[],
  options: ProviderMessageSanitizationOptions = {},
): ProviderModelMessage[] {
  const result: ProviderModelMessage[] = [];

  for (const message of messages) {
    if (Array.isArray(message.content)) {
      appendSanitizedArrayMessage(result, message, options);
      continue;
    }

    if (hasValidContent(message)) {
      result.push(message);
    } else if (shouldPreserveEmptyAssistantMessage(message, options)) {
      const emptyAssistantMessage: ProviderModelMessage = { role: "assistant", content: [] };
      result.push(copyProviderModelMessageSourceId(message, emptyAssistantMessage));
    }
  }

  return result;
}

function filterValidMessages(
  messages: ProviderModelMessage[],
  options: ProviderMessageSanitizationOptions = {},
): ProviderModelMessage[] {
  return filterPrivateArray(
    messages,
    (message) => hasValidContent(message) || shouldPreserveEmptyAssistantMessage(message, options),
  );
}

function mergeHistoricalToolInputRetention(
  retention: HistoricalToolInputRetentionOptions | undefined,
  preserveSourceMessageIds: readonly string[] | undefined,
): HistoricalToolInputRetentionOptions | undefined {
  if (!preserveSourceMessageIds || preserveSourceMessageIds.length === 0) {
    return retention;
  }

  const mergedPreservedIds = [
    ...(retention?.preserveSourceMessageIds ?? []),
    ...preserveSourceMessageIds,
  ];
  const dedupedPreservedIds = [...new Set(mergedPreservedIds)];

  return {
    ...retention,
    preserveSourceMessageIds: dedupedPreservedIds,
  };
}

/** Prepare provider model messages from UI messages. */
export function prepareProviderModelMessagesFromUiMessages(
  messages: ChatUiMessage[],
  options: PrepareProviderModelMessagesFromUiMessagesOptions = {},
): ProviderModelMessage[] {
  const validMessages = filterPrivateArray(
    messages,
    (message) => message && typeof message === "object" && "role" in message,
  );
  const normalizedMessages = normalizeMessageFilePartMediaTypes(validMessages);
  const strippedProviderOwnedToolMessages = stripProviderOwnedToolParts(
    normalizedMessages,
    options.providerOwnedToolNames,
    options.preserveProviderOwnedToolSourceMessageIds,
  );
  const strippedPendingToolMessages = stripPendingToolParts(
    strippedProviderOwnedToolMessages,
    options.trustedToolReplayMessageIds,
  );
  const strippedSupersededToolMessages = stripSupersededToolErrorParts(strippedPendingToolMessages);
  const rewrittenMessages = rewriteUnsupportedFilePartsAsAnnotations(
    strippedSupersededToolMessages,
    options.fileInputProvider,
  );
  const providerModelMessages = preserveEmptyAssistantAnchors(
    convertUiMessagesToProviderModelMessages(
      rewrittenMessages,
      options.trustedToolReplayMessageIds,
    ),
    rewrittenMessages,
    options.preserveProviderOwnedToolSourceMessageIds,
  );
  const patchedMessages = ensureToolCallInputs(
    dedupeToolHistory(providerModelMessages, options.trustedToolReplayMessageIds),
  );
  const preserveOptions = {
    preserveEmptyAssistantSourceMessageIds: options.preserveProviderOwnedToolSourceMessageIds,
  };
  const sanitized = sanitizeProviderModelMessages(patchedMessages, preserveOptions);
  const historicalToolInputRetention = mergeHistoricalToolInputRetention(
    options.historicalToolInputRetention,
    options.preserveProviderOwnedToolSourceMessageIds,
  );
  const masked = maskOldToolOutputs(sanitized, historicalToolInputRetention);
  const compactedInputs = compactOldToolInputs(masked, historicalToolInputRetention);
  const compacted = enforceTokenBudgetKeepingActiveSkill(
    compactedInputs,
    0,
    undefined,
    historicalToolInputRetention?.outputDiagnostics,
    options.preserveProviderOwnedToolSourceMessageIds,
  );
  const filtered = filterValidMessages(compacted, preserveOptions);
  return repairToolPairsForPreparation(
    filtered,
    options.preserveProviderOwnedToolSourceMessageIds,
  );
}

function buildToolCallMap(messages: ProviderModelMessage[]): Map<string, ToolCallInfo> {
  const map = new Map<string, ToolCallInfo>();

  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (isToolCallPart(part)) {
        map.set(part.toolCallId, { toolName: part.toolName, input: part.input });
      }
    }
  }

  return map;
}

function maskReadFile(input: unknown, charCount: number): string {
  const path = getStringField(input, "file_path", getStringField(input, "path", "unknown"));
  return `[File read: ${path} — content omitted (${charCount} chars)]`;
}

function maskBash(input: unknown, output: unknown, charCount: number): string {
  const cmd = truncate(getStringField(input, "command", "unknown"), 80);
  let exitCode = "?";
  const parsed = tryParseJson(output);
  if (isRecord(parsed) && "exitCode" in parsed) {
    exitCode = String(parsed.exitCode);
  }
  return `[Command: ${cmd} — exit ${exitCode}, output omitted (${charCount} chars)]`;
}

function maskWebSearch(output: unknown): unknown {
  const parsed = tryParseJson(output);
  if (!Array.isArray(parsed)) return output;
  return parsed.map((item: unknown) => {
    if (!isRecord(item)) return item;
    const { encryptedContent: _, ...rest } = item;
    return rest;
  });
}

function maskWebFetch(input: unknown, charCount: number): string {
  const url = getStringField(input, "url", "unknown");
  return `[Fetched: ${url} — content omitted (${charCount} chars)]`;
}

function maskTask(output: unknown, charCount: number): unknown {
  const parsed = tryParseJson(output);
  if (!isRecord(parsed)) {
    return `[task output omitted (${charCount} chars)]`;
  }

  const masked: Record<string, unknown> = {};

  if ("success" in parsed) masked.success = parsed.success;
  if ("description" in parsed) masked.description = parsed.description;
  if ("result" in parsed) {
    masked.result = typeof parsed.result === "string"
      ? truncate(parsed.result, 500)
      : parsed.result;
  }

  return masked;
}

function maskGeneric(toolName: string, charCount: number): string {
  const hint = TOOL_SEARCH_TOOL_NAMES.has(toolName)
    ? ". Search again to get a tool's schema before you call it"
    : "";
  return `[${toolName} output omitted (${charCount} chars)${hint}]`;
}

type HistoricalToolSummaryField = IntegrationEndpointHistoricalSummary["itemFields"][number];
type HistoricalToolSummaryContract = IntegrationEndpointHistoricalSummary;

function compactContactValue(value: unknown): Record<string, unknown> | string | null {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return null;

  const compact: Record<string, unknown> = {};
  const emailAddress = value.emailAddress;

  if (isRecord(emailAddress)) {
    if (typeof emailAddress.name === "string") compact.name = emailAddress.name;
    if (typeof emailAddress.address === "string") compact.address = emailAddress.address;
  }

  for (
    const field of ["login", "name", "displayName", "address", "email", "id", "accountId"] as const
  ) {
    if (typeof value[field] === "string" || typeof value[field] === "number") {
      compact[field] = value[field];
    }
  }

  return Object.keys(compact).length > 0 ? compact : null;
}

function compactNamedArrayValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return null;

  for (const field of ["name", "displayName", "login", "key", "id"] as const) {
    const candidate = value[field];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
    if (typeof candidate === "number") return String(candidate);
  }

  return null;
}

function compactHistoricalContactArray(fieldValue: unknown): unknown {
  if (!Array.isArray(fieldValue)) return null;
  const contacts = fieldValue
    .map((item) => compactContactValue(item))
    .filter((item): item is Record<string, unknown> | string => item !== null);
  return contacts.length > 0 ? contacts : null;
}

function compactHistoricalNamedArray(fieldValue: unknown): unknown {
  if (!Array.isArray(fieldValue)) return null;
  const names = fieldValue
    .map((item) => compactNamedArrayValue(item))
    .filter((item): item is string => item !== null);
  return names.length > 0 ? names : null;
}

function compactHistoricalObject(fieldValue: unknown): unknown {
  if (!isRecord(fieldValue)) return null;
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fieldValue)) {
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
      compact[key] = value;
    }
  }
  return Object.keys(compact).length > 0 ? compact : null;
}

function compactHistoricalObjectArray(fieldValue: unknown): unknown {
  if (!Array.isArray(fieldValue)) return null;
  const objects = fieldValue
    .map((item) => compactHistoricalObject(item))
    .filter((item) => item !== null);
  return objects.length > 0 ? objects : null;
}

function compactHistoricalStringArray(fieldValue: unknown[]): unknown {
  const strings = filterPrivateArray(fieldValue, (item) => typeof item === "string");
  return strings.length > 0 ? strings : null;
}

function compactHistoricalField(
  field: HistoricalToolSummaryField,
  fieldValue: unknown,
): unknown {
  if (field.kind === "contact") {
    return compactContactValue(fieldValue);
  }

  if (field.kind === "contact-array") return compactHistoricalContactArray(fieldValue);

  if (field.kind === "string-array") {
    if (!Array.isArray(fieldValue)) return null;
    return compactHistoricalStringArray(fieldValue);
  }

  if (field.kind === "named-array") return compactHistoricalNamedArray(fieldValue);

  if (field.kind === "object") return compactHistoricalObject(fieldValue);

  if (field.kind === "object-array") return compactHistoricalObjectArray(fieldValue);

  if (typeof fieldValue === "string") {
    return field.maxLength ? truncate(fieldValue, field.maxLength) : fieldValue;
  }

  if (typeof fieldValue === "boolean" || typeof fieldValue === "number") {
    return fieldValue;
  }

  if (Array.isArray(fieldValue)) {
    return compactHistoricalStringArray(fieldValue);
  }

  return null;
}

function getHistoricalFieldValue(
  source: Record<string, unknown>,
  field: HistoricalToolSummaryField,
): unknown {
  if (!field.path || field.path.length === 0) {
    return source[field.name];
  }

  let value: unknown = source;
  for (const segment of field.path) {
    if (!isRecord(value)) return undefined;
    value = value[segment];
  }

  return value;
}

function compactHistoricalItemValue(
  value: unknown,
  fields: readonly HistoricalToolSummaryField[],
): Record<string, unknown> | null {
  if (!isRecord(value)) return null;

  const compact: Record<string, unknown> = {};
  for (const field of fields) {
    const fieldValue = compactHistoricalField(field, getHistoricalFieldValue(value, field));
    if (fieldValue !== null) compact[field.name] = fieldValue;
  }

  return Object.keys(compact).length > 0 ? compact : null;
}

function findHistoricalToolSummaryContract(
  toolName: string,
): HistoricalToolSummaryContract | null {
  return historicalToolSummaries[toolName] ?? null;
}

function getHistoricalSummaryItems(
  parsed: unknown,
  contract: HistoricalToolSummaryContract,
): readonly unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (!isRecord(parsed)) return null;

  for (const key of contract.collectionKeys) {
    const value = parsed[key];
    if (Array.isArray(value)) return value;
  }

  if (contract.singleItem) return [parsed];

  return null;
}

function compactHistoricalToolSummaryOutput(
  rawValue: unknown,
  contract: HistoricalToolSummaryContract,
): Record<string, unknown> | null {
  const parsed = tryParseJson(rawValue);
  const output = isRecord(parsed) ? parsed : null;
  const sourceItems = getHistoricalSummaryItems(parsed, contract);

  if (!sourceItems) return null;

  const items = sourceItems
    .map((item) => compactHistoricalItemValue(item, contract.itemFields))
    .filter((item): item is Record<string, unknown> => item !== null);

  // A valid empty page may still carry a continuation token.
  if (items.length === 0 && sourceItems.length > 0) return null;

  const compacted: Record<string, unknown> = {
    [`${contract.collectionName}Count`]: items.length,
    [contract.collectionName]: items,
    omitted: contract.omitted,
  };

  if (output && contract.outputFields) {
    for (const field of contract.outputFields) {
      const fieldValue = compactHistoricalField(field, getHistoricalFieldValue(output, field));
      if (fieldValue !== null) compacted[field.name] = fieldValue;
    }
  }

  return compacted;
}

function getOutputValue(output: unknown): unknown {
  if (!isRecord(output)) return output;
  if ((output.type === "text" || output.type === "json") && "value" in output) {
    return output.value;
  }
  return output;
}

function wrapToolResultOutput(
  original: ChatToolResultOutput,
  newValue: unknown,
): ChatToolResultOutput {
  const textValue = typeof newValue === "string" ? newValue : stringifyChatJson(newValue);
  if (original.type === "text") {
    return { ...original, value: textValue };
  }
  if (original.type === "json") {
    return { type: "text", value: textValue };
  }
  return original;
}

function hasRecentResourceIdentity(collection: unknown): boolean {
  try {
    if (Array.isArray(collection)) {
      return Object.values(Object.getOwnPropertyDescriptors(collection)).some((descriptor) =>
        descriptor.enumerable && "value" in descriptor && isRecord(descriptor.value) &&
        hasRecentResourceIdentity(descriptor.value)
      );
    }
    if (!isRecord(collection)) return false;
    const descriptors = Object.getOwnPropertyDescriptors(collection);
    const data = Object.getOwnPropertyDescriptor(collection, "data");
    return (data?.enumerable === true && Array.isArray(data.value)) ||
      Object.entries(descriptors).some(([key, descriptor]) => {
        if (!descriptor.enumerable || !("value" in descriptor)) return false;
        const value: unknown = descriptor.value;
        return /(?:^id$|Id$|ID$|_id$)/.test(key) &&
          !/^(?:request|provider_?request)_?id$|(?:tool_?call|trace|span|correlation)_?id$/i.test(
            key,
          ) &&
          ((typeof value === "string" && value.length > 0) ||
            (typeof value === "number" && Number.isFinite(value)));
      });
  } catch {
    return false;
  }
}

/**
 * Mask old tool outputs while retaining preceding-turn file evidence and resource results for follow-ups.
 * The latest successful skill activation stays in full.
 * Resource arrays, collection results, and objects with resource IDs retain up to 4,096 output characters;
 * request, tool-call, trace, span, and correlation IDs alone do not qualify. Existing summary contracts take precedence.
 */
export function maskOldToolOutputs(
  messages: ProviderModelMessage[],
  options: Pick<
    HistoricalToolInputRetentionOptions,
    "preserveSourceMessageIds" | "outputDiagnostics"
  > = {},
): ProviderModelMessage[] {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx <= 0) return messages;

  let previousUserIdx = -1;
  for (let index = lastUserIdx - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") {
      previousUserIdx = index;
      break;
    }
  }

  const toolCallMap = buildToolCallMap(messages);
  const activeSkillPart = findActiveSkillResult(messages)?.part;
  const preservedSourceMessageIds = new Set(options.preserveSourceMessageIds ?? []);

  return messages.map((msg, idx) => {
    if (idx >= lastUserIdx) return msg;

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const sourceMessageId = getProviderModelMessageSourceId(msg);
      if (sourceMessageId && preservedSourceMessageIds.has(sourceMessageId)) {
        return msg;
      }
      const filtered = filterPrivateArray(msg.content, (part) => !isReasoningPart(part));
      if (filtered.length !== msg.content.length) {
        return copyProviderModelMessageSourceId(msg, { ...msg, content: filtered });
      }
      return msg;
    }

    if (msg.role !== "tool" || !Array.isArray(msg.content)) return msg;
    const sourceMessageId = getProviderModelMessageSourceId(msg);
    if (sourceMessageId && preservedSourceMessageIds.has(sourceMessageId)) {
      return msg;
    }

    const newContent: ChatToolResultPart[] = msg.content.map((part) => {
      if (part.type !== "tool-result" || part === activeSkillPart) {
        return part;
      }
      const callInfo = toolCallMap.get(part.toolCallId);
      const toolName = part.toolName || callInfo?.toolName || "unknown";
      if (
        previousUserIdx >= 0 && idx > previousUserIdx && idx < lastUserIdx &&
        PRECEDING_TURN_FILE_READ_TOOL_NAMES.has(toolName)
      ) {
        return part;
      }

      const rawValue = getOutputValue(part.output);
      const charCount = serializedLength(rawValue);

      if (charCount < MASK_THRESHOLD) return part;
      const summaryContract = findHistoricalToolSummaryContract(toolName);
      const collection = tryParseJson(getOutputValue(tryParseJson(rawValue)));
      // Keep the preceding turn's bounded resource results, including real resource IDs
      // and pagination, available for follow-ups. Older/large results still compact.
      if (
        !summaryContract &&
        previousUserIdx >= 0 &&
        idx > previousUserIdx &&
        idx < lastUserIdx &&
        (typeof rawValue === "string" ? rawValue.length : charCount) <=
          RECENT_COLLECTION_MAX_CHARS &&
        serializedLength(collection) <= RECENT_COLLECTION_MAX_CHARS &&
        hasRecentResourceIdentity(collection)
      ) return part;

      const input = callInfo?.input;

      let masked: unknown;

      if (summaryContract) {
        masked = compactHistoricalToolSummaryOutput(collection, summaryContract) ??
          maskGeneric(toolName, charCount);
      } else {
        switch (toolName) {
          case "readFile":
          case "get_file":
          case "veryfront__get_file":
          case "veryfront__readFile":
            masked = maskReadFile(input, charCount);
            break;
          case "bash":
            masked = maskBash(input, rawValue, charCount);
            break;
          case "web_search":
            masked = maskWebSearch(rawValue);
            break;
          case "web_fetch":
            masked = maskWebFetch(input, charCount);
            break;
          case "task":
            masked = maskTask(rawValue, charCount);
            break;
          default:
            masked = maskGeneric(toolName, charCount);
            break;
        }
      }

      const output = wrapToolResultOutput(part.output, masked);
      recordHistoricalToolOutputCompaction(options.outputDiagnostics, {
        toolName,
        toolCallId: part.toolCallId,
        originalOutputChars: charCount,
        retainedOutputChars: serializedLength(getOutputValue(output)),
        reason: "historical_tool_output",
      });
      return inheritToolResultSource(part, { ...part, output });
    });

    return copyProviderModelMessageSourceId(msg, { ...msg, content: newContent });
  });
}

function recordHistoricalToolInputCompaction(
  diagnostics: HistoricalToolInputCompactionDiagnostic[] | undefined,
  input: {
    source: "provider" | "ui";
    toolName: string;
    toolCallId: string;
    originalInputChars: number;
    retainedInputChars: number;
    originalInputTokens: number;
    retainedInputTokens: number;
    originalInputHash: string;
  },
): void {
  diagnostics?.push({
    ...input,
    reason: "completed_historical_tool_input",
  });
}

/** Compact large historical tool-call inputs after matching results are available. */
export function compactOldToolInputs(
  messages: ProviderModelMessage[],
  options: HistoricalToolInputRetentionOptions = {},
): ProviderModelMessage[] {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx <= 0) return messages;

  const historicalResultIds = collectHistoricalToolResultIds(messages, lastUserIdx);
  const limits = resolveMessagePrepLimits(options.limits);
  const preservedSourceMessageIds = new Set(options.preserveSourceMessageIds ?? []);
  let mutated = false;

  const result = messages.map((msg, idx) => {
    if (idx >= lastUserIdx || msg.role !== "assistant" || !Array.isArray(msg.content)) {
      return msg;
    }
    const sourceMessageId = getProviderModelMessageSourceId(msg);
    if (sourceMessageId && preservedSourceMessageIds.has(sourceMessageId)) {
      return msg;
    }

    let messageMutated = false;
    const content = msg.content.map((part) => {
      if (!isToolCallPart(part)) {
        return part;
      }

      if (!historicalResultIds.has(part.toolCallId)) {
        return part;
      }

      if (!isRecord(part.input)) {
        return part;
      }

      const policy = resolveHistoricalToolInputRetentionPolicy(part.toolName, part.input, options);
      if (!policy || !shouldCompactHistoricalToolInput(policy, part.input)) {
        return part;
      }

      const charCount = serializedLength(part.input);
      if (charCount < (policy.compactAfterChars ?? limits.historicalToolInputMaskChars)) {
        return part;
      }

      const originalInputHash = stableHash(part.input);
      const compactedInput = compactHistoricalToolInput(
        part.toolName,
        part.input,
        charCount,
        policy,
        limits,
        originalInputHash,
      );
      const retainedInputChars = serializedLength(compactedInput);
      recordHistoricalToolInputCompaction(options.diagnostics, {
        source: "provider",
        toolName: part.toolName,
        toolCallId: part.toolCallId,
        originalInputChars: charCount,
        retainedInputChars,
        originalInputTokens: Math.ceil(charCount / limits.charsPerToken),
        retainedInputTokens: Math.ceil(retainedInputChars / limits.charsPerToken),
        originalInputHash,
      });
      messageMutated = true;
      return {
        ...part,
        input: compactedInput,
      };
    });

    if (!messageMutated) {
      return msg;
    }

    mutated = true;
    return copyProviderModelMessageSourceId(msg, { ...msg, content });
  });

  return mutated ? result : messages;
}

/** Compact large historical UI-message tool inputs after matching results are available. */
export function compactHistoricalUiMessageToolInputs(
  messages: ChatUiMessage[],
  options: HistoricalToolInputRetentionOptions = {},
): ChatUiMessage[] {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx <= 0) return messages;

  const historicalResultIds = collectHistoricalUiToolResultIds(messages, lastUserIdx);
  const limits = resolveMessagePrepLimits(options.limits);
  const preservedSourceMessageIds = new Set(options.preserveSourceMessageIds ?? []);
  let mutated = false;

  const result = messages.map((message, index) => {
    if (index >= lastUserIdx || message.role !== "assistant") {
      return message;
    }
    if (preservedSourceMessageIds.has(message.id)) {
      return message;
    }

    let messageMutated = false;
    const parts = message.parts.map((part) => {
      if (!isUiToolInputPart(part)) {
        return part;
      }

      const toolCallId = getToolPartCallId(part);
      if (!toolCallId || !historicalResultIds.has(toolCallId)) {
        return part;
      }

      const toolName = getMessagePartToolName(part);
      if (!toolName || !isRecord(part.input)) {
        return part;
      }

      const policy = resolveHistoricalToolInputRetentionPolicy(toolName, part.input, options);
      if (!policy || !shouldCompactHistoricalToolInput(policy, part.input)) {
        return part;
      }

      const charCount = serializedLength(part.input);
      if (charCount < (policy.compactAfterChars ?? limits.historicalToolInputMaskChars)) {
        return part;
      }

      const originalInputHash = stableHash(part.input);
      const compactedInput = compactHistoricalToolInput(
        toolName,
        part.input,
        charCount,
        policy,
        limits,
        originalInputHash,
      );
      const retainedInputChars = serializedLength(compactedInput);
      recordHistoricalToolInputCompaction(options.diagnostics, {
        source: "ui",
        toolName,
        toolCallId,
        originalInputChars: charCount,
        retainedInputChars,
        originalInputTokens: Math.ceil(charCount / limits.charsPerToken),
        retainedInputTokens: Math.ceil(retainedInputChars / limits.charsPerToken),
        originalInputHash,
      });
      messageMutated = true;
      return {
        ...part,
        input: compactedInput,
      };
    });

    if (!messageMutated) {
      return message;
    }

    mutated = true;
    return { ...message, parts };
  });

  return mutated ? result : messages;
}

/** Ensure tool call inputs helper. */
export function ensureToolCallInputs(messages: ProviderModelMessage[]): ProviderModelMessage[] {
  let mutated = false;

  const result = messages.map((msg) => {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;

    let msgMutated = false;
    const newContent = msg.content.map((part) => {
      if (isToolCallPart(part)) {
        const input = part.input;
        if (
          input === undefined || input === null || typeof input !== "object" || Array.isArray(input)
        ) {
          msgMutated = true;
          return { ...part, input: {} };
        }
      }
      return part;
    });

    if (msgMutated) {
      mutated = true;
      return copyProviderModelMessageSourceId(msg, { ...msg, content: newContent });
    }
    return msg;
  });

  return mutated ? result : messages;
}

/** Compact for step. */
export function compactForStep(
  messages: ProviderModelMessage[],
  overhead: number = 0,
  options: {
    historicalToolInputRetention?: HistoricalToolInputRetentionOptions;
    /** Reject a latest turn that still exceeds the existing budget after compaction. */
    requireBudgetFit?: boolean;
  } = {},
): ProviderModelMessage[] {
  const compacted = enforceTokenBudgetKeepingActiveSkill(
    compactOldToolInputs(
      maskOldToolOutputs(messages, options.historicalToolInputRetention),
      options.historicalToolInputRetention,
    ),
    overhead,
    options.historicalToolInputRetention?.preserveSourceMessageIds,
    options.historicalToolInputRetention?.outputDiagnostics,
  );

  let end = compacted.length;
  while (end > 1 && compacted[end - 1]?.role === "assistant") {
    end--;
  }

  const trimmed = end < compacted.length ? compacted.slice(0, end) : compacted;

  const prepared = ensureToolCallInputs(repairToolPairs(dedupeToolHistory(trimmed)));
  if (options.requireBudgetFit) assertPreparedMessageBudget(prepared, overhead);
  return prepared;
}

function enforceTokenBudgetKeepingActiveSkill(
  messages: ProviderModelMessage[],
  overhead: number,
  preserveIds?: readonly string[],
  diagnostics?: HistoricalToolOutputCompactionDiagnostic[],
  replayAnchorIds?: readonly string[],
): ProviderModelMessage[] {
  const budget = DEFAULT_TOKEN_BUDGET;
  return keepActiveSkillWithinBudget(
    messages,
    budget - overhead,
    (kept) => enforceTokenBudgetWithTurnCompression(messages, budget, overhead, preserveIds, kept),
    diagnostics,
    replayAnchorIds,
  );
}

/** Dedupe tool history. */
export function dedupeToolHistory(
  messages: ProviderModelMessage[],
  trustedSourceMessageIds: readonly string[] = [],
): ProviderModelMessage[] {
  const trustedIds = new Set(trustedSourceMessageIds.filter((id) => id.length > 0));
  const callSourceIds = new Map<string, string>();
  const closedTrustedCallIds = new Set<string>();
  let sourceId: string | undefined;
  const seenToolCallIds = new Set<string>();
  const seenToolResultIds = new Set<string>();
  let mutated = false;

  const deduped: ProviderModelMessage[] = [];

  const filterParts = <T>(parts: T[]): { filtered: T[]; changed: boolean } => {
    const filtered = filterPrivateArray(parts, (part) => {
      if (isToolCallPart(part)) {
        if (seenToolCallIds.has(part.toolCallId)) {
          if (
            !sourceId || !trustedIds.has(sourceId) ||
            callSourceIds.get(part.toolCallId) === sourceId ||
            !closedTrustedCallIds.has(part.toolCallId)
          ) {
            mutated = true;
            return false;
          }
          seenToolResultIds.delete(part.toolCallId);
        }
        closedTrustedCallIds.delete(part.toolCallId);
        if (sourceId) callSourceIds.set(part.toolCallId, sourceId);
        seenToolCallIds.add(part.toolCallId);
        return true;
      }
      if (isToolResultPart(part)) {
        if (seenToolResultIds.has(part.toolCallId)) {
          mutated = true;
          return false;
        }
        seenToolResultIds.add(part.toolCallId);
        if (
          sourceId && trustedIds.has(sourceId) &&
          trustedIds.has(callSourceIds.get(part.toolCallId) ?? "")
        ) closedTrustedCallIds.add(part.toolCallId);
        return true;
      }
      return true;
    });
    return { filtered, changed: filtered.length !== parts.length };
  };

  for (const message of messages) {
    sourceId = getProviderModelMessageSourceId(message);
    if (message.role === "user" || message.role === "system") {
      seenToolCallIds.clear();
      seenToolResultIds.clear();
      callSourceIds.clear();
      closedTrustedCallIds.clear();
    }
    if (message.role === "user" && Array.isArray(message.content)) {
      const { filtered, changed } = filterParts(message.content);
      if (!changed) {
        deduped.push(message);
        continue;
      }
      if (filtered.length > 0) {
        deduped.push(copyProviderModelMessageSourceId(message, { ...message, content: filtered }));
      }
    } else if (message.role === "assistant" && Array.isArray(message.content)) {
      const { filtered, changed } = filterParts(message.content);
      if (!changed) {
        deduped.push(message);
        continue;
      }
      if (filtered.length > 0) {
        deduped.push(copyProviderModelMessageSourceId(message, { ...message, content: filtered }));
      }
    } else if (message.role === "tool") {
      const { filtered, changed } = filterParts(message.content);
      if (!changed) {
        deduped.push(message);
        continue;
      }
      if (filtered.length > 0) {
        deduped.push(copyProviderModelMessageSourceId(message, { ...message, content: filtered }));
      }
    } else {
      deduped.push(message);
    }
  }

  return mutated ? deduped : messages;
}

/** Enforce token budget. */
export function enforceTokenBudget(
  messages: ProviderModelMessage[],
  budget: number = DEFAULT_TOKEN_BUDGET,
  overhead: number = 0,
  preserveSourceMessageIds: readonly string[] = [],
): ProviderModelMessage[] {
  if (messages.length === 0) {
    return messages;
  }

  return enforceTokenBudgetWithTurnCompression(
    messages,
    budget,
    overhead,
    preserveSourceMessageIds,
  );
}
