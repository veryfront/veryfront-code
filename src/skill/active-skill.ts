import { isLoadSkillToolName } from "#veryfront/agent/platform-tool-names.ts";
import { readToolResultOwnDataProperty } from "#veryfront/tool/result.ts";
import {
  getAlreadyLoadedSkillInstructions,
  getSkillActivationResult,
} from "./activation-result.ts";

/** @internal The history position of the active skill result. */
export type ActiveSkill<TPart> = {
  readonly messageIndex: number;
  readonly part: TPart;
};

type SkillHistoryMessage<TPart> = {
  readonly role: string;
  readonly parts: readonly TPart[];
};

/**
 * @internal Find the full instructions of the latest skill activated in history.
 * A repeated load returns a short notice instead of the instructions. In that case,
 * this finds the most recent full result for the same skill. Text that equals the
 * notice counts as a notice only when an earlier full result exists.
 * This selects text to keep. It never grants skill policy or file access.
 */
export function findActiveSkill<TPart>(
  messages: readonly SkillHistoryMessage<TPart>[],
  readResult: (part: TPart) => { toolName: string; value: unknown } | undefined,
): ActiveSkill<TPart> | undefined {
  let latest: ActiveSkill<TPart> | undefined;
  let activeSkillId: unknown;
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex];
    if (message?.role !== "tool") continue;
    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex--) {
      const part = message.parts[partIndex]!;
      const result = readResult(part);
      if (!result || !isLoadSkillToolName(result.toolName)) continue;
      const activation = getSkillActivationResult(result.value);
      if (!activation) continue;
      const skillId = readToolResultOwnDataProperty(activation, "skillId") as string;
      activeSkillId ??= skillId;
      if (skillId !== activeSkillId) continue;
      latest ??= { messageIndex, part };
      const instructions = readToolResultOwnDataProperty(activation, "instructions");
      if (instructions !== getAlreadyLoadedSkillInstructions(skillId)) {
        return { messageIndex, part };
      }
    }
  }
  return latest;
}

type SkillPromptMessage = {
  readonly role: string;
  readonly content: string | readonly unknown[];
};

type SkillPromptResult = {
  readonly type: "tool-result";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly output: { readonly type: string; readonly value: unknown };
};

/** Find the assistant message that loaded the active skill, or return -1. */
export function findActiveSkillCallIndex(prompt: readonly SkillPromptMessage[]): number {
  const active = findActiveSkill<SkillPromptResult>(
    prompt.map(({ role, content }) => ({
      role,
      parts: role === "tool" && typeof content !== "string"
        ? content as readonly SkillPromptResult[]
        : [],
    })),
    ({ toolName, output }) =>
      output.type === "json" || output.type === "text"
        ? { toolName, value: output.value }
        : undefined,
  );
  if (!active) return -1;
  for (let index = active.messageIndex - 1; index >= 0; index--) {
    const { role, content } = prompt[index]!;
    // A tool call and its result always belong to the same turn.
    if (role === "user") return -1;
    if (role !== "assistant" || typeof content === "string") continue;
    if (
      content.some((part) =>
        readToolResultOwnDataProperty(part, "type") === "tool-call" &&
        readToolResultOwnDataProperty(part, "toolCallId") === active.part.toolCallId
      )
    ) return index;
  }
  return -1;
}
