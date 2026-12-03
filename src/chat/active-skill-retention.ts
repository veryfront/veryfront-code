import { isLoadSkillToolName } from "#veryfront/agent/platform-tool-names.ts";
import {
  getAlreadyLoadedSkillInstructions,
  getSkillActivationResult,
} from "#veryfront/skill/activation-result.ts";
import { readToolResultOwnDataProperty } from "#veryfront/tool/result.ts";
import { stringifyChatJson } from "./json-value.ts";
import { estimateTokens } from "./message-prep-budget.ts";
import type { HistoricalToolOutputCompactionDiagnostic } from "./message-prep-types.ts";
import { recordHistoricalToolOutputCompaction } from "./tool-output-diagnostics.ts";
import type { ChatToolResultPart, ProviderModelMessage } from "./types.ts";

type ActiveSkillResult = {
  readonly messageIndex: number;
  readonly part: ChatToolResultPart;
};

/**
 * @internal Find the full instructions of the latest skill activated in provider history.
 * A repeated load returns a short notice instead of the instructions. In that case,
 * this finds the most recent full result for the same skill.
 * This selects text to keep. It never grants skill policy or file access.
 */
export function findActiveSkillResult(
  messages: readonly ProviderModelMessage[],
): ActiveSkillResult | undefined {
  let activeSkillId: unknown;
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex];
    if (message?.role !== "tool" || !Array.isArray(message.content)) continue;
    for (let partIndex = message.content.length - 1; partIndex >= 0; partIndex--) {
      const part = message.content[partIndex];
      if (part?.type !== "tool-result" || !isLoadSkillToolName(part.toolName)) continue;
      const { output } = part;
      if (output.type !== "json" && output.type !== "text") continue;
      const activation = getSkillActivationResult(output.value);
      if (!activation) continue;
      const skillId = readToolResultOwnDataProperty(activation, "skillId") as string;
      activeSkillId ??= skillId;
      if (skillId !== activeSkillId) continue;
      const instructions = readToolResultOwnDataProperty(activation, "instructions");
      if (instructions === getAlreadyLoadedSkillInstructions(skillId)) continue;
      return { messageIndex, part };
    }
  }
  return undefined;
}

/** Collect the active skill result message and the message that called it. */
function collectActiveSkillMessages(
  messages: readonly ProviderModelMessage[],
  active: ActiveSkillResult,
): ReadonlySet<ProviderModelMessage> {
  const kept = new Set<ProviderModelMessage>([messages[active.messageIndex]!]);
  for (let index = active.messageIndex - 1; index >= 0; index--) {
    const message = messages[index];
    // A tool call and its result always belong to the same turn.
    if (message?.role === "user") break;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
      const part = message.content[partIndex];
      if (part?.type === "tool-call" && part.toolCallId === active.part.toolCallId) {
        kept.add(message);
        return kept;
      }
    }
  }
  return kept;
}

/** @internal Keep the active skill through turn compression unless it cannot fit the budget. */
export function keepActiveSkillWithinBudget(
  messages: ProviderModelMessage[],
  effectiveBudget: number,
  enforce: (keptMessages?: ReadonlySet<ProviderModelMessage>) => ProviderModelMessage[],
  diagnostics?: HistoricalToolOutputCompactionDiagnostic[],
): ProviderModelMessage[] {
  const active = findActiveSkillResult(messages);
  if (!active) return enforce();

  const kept = enforce(collectActiveSkillMessages(messages, active));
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
