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

/** @internal Where the assistant loaded the active skill. */
export type ActiveSkillCall = { readonly index: number; readonly toolCallId: string };

/**
 * @internal Find the call that loaded the active skill. Only tool messages can come
 * between the call and its result. A provider cannot accept the pair otherwise.
 */
export function findActiveSkillCall<TPart>(
  messages: readonly SkillHistoryMessage<TPart>[],
  readResult: (part: TPart) => { toolName: string; value: unknown } | undefined,
): ActiveSkillCall | undefined {
  const active = findActiveSkill(messages, readResult);
  if (!active) return undefined;
  const toolCallId = readToolResultOwnDataProperty(active.part, "toolCallId");
  if (typeof toolCallId !== "string") return undefined;
  let index = active.messageIndex - 1;
  while (index >= 0 && messages[index]!.role === "tool") index--;
  const message = messages[index];
  if (message?.role !== "assistant") return undefined;
  for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
    const part = message.parts[partIndex];
    if (
      readToolResultOwnDataProperty(part, "type") !== "tool-result" &&
      readToolResultOwnDataProperty(part, "providerExecuted") !== true &&
      readToolResultOwnDataProperty(part, "toolCallId") === toolCallId
    ) return { index, toolCallId };
  }
  return undefined;
}

/** Find the prompt call that loaded the active skill. */
export function findActiveSkillPromptCall(
  prompt: readonly { readonly role: string; readonly content: string | readonly unknown[] }[],
): ActiveSkillCall | undefined {
  return findActiveSkillCall<unknown>(
    prompt.map(({ role, content }) => ({
      role,
      parts: typeof content === "string" ? [] : content,
    })),
    (part) => {
      const toolName = readToolResultOwnDataProperty(part, "toolName");
      const output = readToolResultOwnDataProperty(part, "output");
      const type = readToolResultOwnDataProperty(output, "type");
      return typeof toolName === "string" && (type === "json" || type === "text")
        ? { toolName, value: readToolResultOwnDataProperty(output, "value") }
        : undefined;
    },
  );
}
