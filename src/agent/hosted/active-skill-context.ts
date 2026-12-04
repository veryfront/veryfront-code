import { findActiveSkill } from "#veryfront/skill/active-skill.ts";
import {
  createActiveSkillContextId,
  getActiveSkillSourceId,
} from "#veryfront/skill/active-skill-context-id.ts";
import { stringifyChatJson } from "#veryfront/chat/json-value.ts";
import type { HistoricalToolOutputCompactionDiagnostic } from "#veryfront/chat/message-prep.ts";
import { estimateTokens } from "#veryfront/chat/message-prep-budget.ts";
import type { AgentRuntimeMessage, AgentRuntimeMessagePart } from "../runtime/message-adapter.ts";
import { isToolResultPart } from "../runtime/tool-result-part.ts";

/** Original message ids of a skill call and result that compaction kept. */
export type PreservedSkillReference = {
  callMessageId: string;
  resultMessageId: string;
  toolCallId: string;
};

type ActiveSkillPair = {
  callIndex: number;
  toolCallId: string;
  toolName: string;
  result: unknown;
  reference: PreservedSkillReference;
  messages: AgentRuntimeMessage[];
};

function hasToolCallId(part: AgentRuntimeMessagePart, toolCallId: string): boolean {
  return "toolCallId" in part && part.toolCallId === toolCallId;
}

/**
 * Copy a message with only one part. The part object is reused, so its trust mark
 * is neither added nor lost. The new id keeps a partial copy from matching a
 * provider replay checkpoint, which expects the complete message.
 */
function keepOnlyPart(
  message: AgentRuntimeMessage,
  part: AgentRuntimeMessagePart,
): AgentRuntimeMessage {
  return { ...message, id: createActiveSkillContextId(message.id), parts: [part] };
}

/** Find the active skill call and result in messages that are about to be summarized. */
function findSummarizedSkillPair(
  messages: readonly AgentRuntimeMessage[],
  tailStartIndex: number,
): ActiveSkillPair | undefined {
  const active = findActiveSkill(
    messages,
    (part) => isToolResultPart(part) ? { toolName: part.toolName, value: part.result } : undefined,
  );
  if (!active || active.messageIndex >= tailStartIndex || !isToolResultPart(active.part)) {
    return undefined;
  }
  const { toolCallId, toolName, result } = active.part;
  for (let index = active.messageIndex - 1; index >= 0; index--) {
    const message = messages[index]!;
    // A tool call and its result always belong to the same turn.
    if (message.role === "user") return undefined;
    if (message.role !== "assistant") continue;
    const call = message.parts.find((part) =>
      part.type !== "tool-result" && hasToolCallId(part, toolCallId)
    );
    if (!call) continue;
    return {
      callIndex: index,
      toolCallId,
      toolName,
      result,
      reference: {
        callMessageId: getActiveSkillSourceId(message.id),
        resultMessageId: getActiveSkillSourceId(messages[active.messageIndex]!.id),
        toolCallId,
      },
      messages: [
        keepOnlyPart(message, call),
        keepOnlyPart(messages[active.messageIndex]!, active.part),
      ],
    };
  }
  return undefined;
}

/** @internal Put a summarized active skill back into compacted context when it fits. */
export function restoreActiveSkillPair(input: {
  messages: readonly AgentRuntimeMessage[];
  tailStartIndex: number;
  summaryMessage: AgentRuntimeMessage;
  retainedMessages: readonly AgentRuntimeMessage[];
  preservedRequest?: AgentRuntimeMessage;
  usableBudget: number;
}): {
  messages: AgentRuntimeMessage[];
  /** Set only when the pair is in the returned messages. */
  preservedSkill?: PreservedSkillReference;
  droppedActiveSkill?: HistoricalToolOutputCompactionDiagnostic;
} {
  const { messages, summaryMessage, retainedMessages, preservedRequest } = input;
  const compacted = [summaryMessage, ...retainedMessages];
  const pair = findSummarizedSkillPair(messages, input.tailStartIndex);
  if (!pair) return { messages: compacted };

  const drop = (reason: HistoricalToolOutputCompactionDiagnostic["reason"]) => ({
    messages: compacted,
    droppedActiveSkill: {
      source: "provider" as const,
      toolName: pair.toolName,
      toolCallId: pair.toolCallId,
      originalOutputChars: stringifyChatJson(pair.result).length,
      retainedOutputChars: 0,
      reason,
    },
  });
  // Two calls with one id are invalid for a provider once the turns between them are gone.
  if (
    retainedMessages.some((message) =>
      message.parts.some((part) => hasToolCallId(part, pair.toolCallId))
    )
  ) {
    return drop("active_skill_tool_call_conflict");
  }

  // Keep the original order: a preserved request can come before or after the skill call.
  const requestIsFirst = preservedRequest !== undefined &&
    messages.indexOf(preservedRequest) < pair.callIndex;
  const insertAt = requestIsFirst ? 2 : 1;
  const restored = [
    ...compacted.slice(0, insertAt),
    ...pair.messages,
    ...compacted.slice(insertAt),
  ];
  return estimateTokens(restored) <= input.usableBudget
    ? { messages: restored, preservedSkill: pair.reference }
    : drop("active_skill_over_token_budget");
}
