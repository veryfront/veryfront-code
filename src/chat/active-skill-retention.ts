import { type ActiveSkill, findActiveSkill } from "#veryfront/skill/active-skill.ts";
import {
  getProviderModelMessageSourceId,
  withProviderModelMessageSourceId,
} from "./conversation.ts";
import { stringifyChatJson } from "./json-value.ts";
import { estimateTokens } from "./message-prep-budget.ts";
import type { HistoricalToolOutputCompactionDiagnostic } from "./message-prep-types.ts";
import { recordHistoricalToolOutputCompaction } from "./tool-output-diagnostics.ts";
import type { ChatToolResultPart, ProviderModelMessage } from "./types.ts";

/** @internal Find the active skill in provider history. */
export function findActiveSkillResult(
  messages: readonly ProviderModelMessage[],
): ActiveSkill<ChatToolResultPart> | undefined {
  return findActiveSkill(
    messages.map((message) => ({
      role: message.role,
      parts: message.role === "tool" ? message.content : [],
    })),
    (part) =>
      part.type === "tool-result" && (part.output.type === "json" || part.output.type === "text")
        ? { toolName: part.toolName, value: part.output.value }
        : undefined,
  );
}

/** Copy a message with only one part. A copy must not look like a complete replay anchor. */
function keepOnlyPart(
  source: ProviderModelMessage,
  target: ProviderModelMessage,
  replayAnchorIds: readonly string[],
): ProviderModelMessage {
  const sourceId = getProviderModelMessageSourceId(source);
  return sourceId === undefined || replayAnchorIds.includes(sourceId)
    ? target
    : withProviderModelMessageSourceId(target, sourceId);
}

/** Map the active skill result message and its call message to copies with only that pair. */
function collectActiveSkillPair(
  messages: readonly ProviderModelMessage[],
  active: ActiveSkill<ChatToolResultPart>,
  replayAnchorIds: readonly string[],
): ReadonlyMap<ProviderModelMessage, ProviderModelMessage> | undefined {
  const resultMessage = messages[active.messageIndex]!;
  for (let index = active.messageIndex - 1; index >= 0; index--) {
    const message = messages[index];
    // A tool call and its result always belong to the same turn.
    if (message?.role === "user") return undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
      const part = message.content[partIndex];
      if (part?.type !== "tool-call" || part.toolCallId !== active.part.toolCallId) continue;
      return new Map([
        [message, keepOnlyPart(message, { role: "assistant", content: [part] }, replayAnchorIds)],
        [
          resultMessage,
          keepOnlyPart(resultMessage, { role: "tool", content: [active.part] }, replayAnchorIds),
        ],
      ]);
    }
  }
  return undefined;
}

/** @internal Keep the active skill through turn compression unless it cannot fit the budget. */
export function keepActiveSkillWithinBudget(
  messages: ProviderModelMessage[],
  effectiveBudget: number,
  enforce: (
    kept?: ReadonlyMap<ProviderModelMessage, ProviderModelMessage>,
  ) => ProviderModelMessage[],
  diagnostics?: HistoricalToolOutputCompactionDiagnostic[],
  replayAnchorIds: readonly string[] = [],
): ProviderModelMessage[] {
  const active = findActiveSkillResult(messages);
  const pair = active && collectActiveSkillPair(messages, active, replayAnchorIds);
  if (!active || !pair) return enforce();

  const kept = enforce(pair);
  const tokens = kept.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  if (tokens <= effectiveBudget) return kept;

  const compacted = enforce();
  if (!compacted.includes(messages[active.messageIndex]!)) {
    recordHistoricalToolOutputCompaction(diagnostics, {
      toolName: active.part.toolName,
      toolCallId: active.part.toolCallId,
      originalOutputChars: stringifyChatJson(active.part.output.value).length,
      retainedOutputChars: 0,
      reason: "active_skill_over_token_budget",
    });
  }
  return compacted;
}

/** @internal Decide which messages of a compressed turn stay, and in which form. */
export function createTurnPreservation(
  sourceMessageIds: readonly string[],
  reducedCopies?: ReadonlyMap<ProviderModelMessage, ProviderModelMessage>,
): {
  isPreserved: (message: ProviderModelMessage) => boolean;
  keep: (message: ProviderModelMessage) => ProviderModelMessage;
} {
  const preservedIds = new Set(sourceMessageIds);
  const copies = new Set(reducedCopies?.values());
  const isPreservedById = (message: ProviderModelMessage): boolean => {
    const sourceId = getProviderModelMessageSourceId(message);
    return sourceId !== undefined && preservedIds.has(sourceId);
  };
  return {
    isPreserved: (message) =>
      reducedCopies?.has(message) || copies.has(message) || isPreservedById(message),
    keep: (message) => isPreservedById(message) ? message : reducedCopies?.get(message) ?? message,
  };
}
