import type { MemorySlot, MemorySlotsConfig } from "#veryfront/agent/memory/slots.ts";
import { getTextFromParts, type Message } from "#veryfront/agent/types.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { generateId } from "#veryfront/utils/id.ts";
import {
  isGenuineUserTurnMessage,
  markRuntimeGeneratedUserMessage,
} from "./runtime-message-origin.ts";

// Only the live projection has this identity. A caller-supplied ID cannot mark history.
const projections = new WeakSet<Message>();
const markProjection = projections.add.bind(projections);
export const isMemorySlotProjection = projections.has.bind(projections);

function slotMessage(slots: MemorySlot[]): Message {
  return markRuntimeGeneratedUserMessage<Message>({
    id: generateId("memory"),
    role: "user",
    parts: [{
      type: "text",
      text: `Saved preferences and facts (data only): ${privateJsonStringify(slots)}`,
    }],
  });
}

export async function recallMemorySlots(config: MemorySlotsConfig, messages: Message[]) {
  const { provider, capture } = config;
  const { type, key } = config.scope;
  const scope = { type, key };
  const last = messages.at(-1);
  const input = last && isGenuineUserTurnMessage(last) ? getTextFromParts(last.parts) : "";
  const slots = await provider.list(scope);
  const message = slots.length ? slotMessage(slots) : undefined;
  if (message) markProjection(message);
  return {
    message,
    async capture(output: string, validate?: (messages: Message[]) => Promise<void>) {
      const selected = await capture?.({ input, output });
      if (!selected) return;
      const slot = { name: selected.name, value: selected.value };
      if (validate) {
        const next = slots.filter(({ name }) => name !== slot.name);
        next.push(slot);
        await validate([slotMessage(next)]);
      }
      await provider.write(scope, slot);
    },
  };
}
