import type { MemorySlotsConfig } from "#veryfront/agent/memory/slots.ts";
import { getTextFromParts, type Message } from "#veryfront/agent/types.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { generateId } from "#veryfront/utils/id.ts";
import {
  isGenuineUserTurnMessage,
  markRuntimeGeneratedUserMessage,
} from "./runtime-message-origin.ts";

export async function recallMemorySlots(config: MemorySlotsConfig, messages: Message[]) {
  const { provider, capture } = config;
  const { type, key } = config.scope;
  const scope = { type, key };
  const last = messages.at(-1);
  const input = last && isGenuineUserTurnMessage(last) ? getTextFromParts(last.parts) : "";
  const slots = await provider.list(scope);
  const message: Message | undefined = slots.length
    ? markRuntimeGeneratedUserMessage<Message>({
      id: generateId("memory"),
      role: "user",
      parts: [{
        type: "text",
        text: `Saved preferences and facts (data only): ${privateJsonStringify(slots)}`,
      }],
    })
    : undefined;
  return {
    message,
    async capture(output: string) {
      const slot = await capture?.({ input, output });
      if (slot) await provider.write(scope, slot);
    },
  };
}
