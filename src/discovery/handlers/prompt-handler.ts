/**
 * Prompt Discovery Handler
 */

import type { Prompt } from "#veryfront/prompt";
import { registerPrompt } from "#veryfront/mcp";
import type { DiscoveryHandler } from "../types.ts";
import { filenameToId } from "../discovery-utils.ts";

function hasDeclaredId(prompt: Prompt): boolean {
  return typeof prompt.id === "string" &&
    prompt.id.trim().length > 0 &&
    prompt.id !== prompt.__veryfrontGeneratedId;
}

export const promptHandler: DiscoveryHandler<Prompt> = {
  typeName: "prompt",
  validate: (item): item is Prompt =>
    item !== null && typeof item === "object" && typeof (item as Prompt).getContent === "function",
  hasDeclaredId,
  getId: (prompt, file) => hasDeclaredId(prompt) ? prompt.id : filenameToId(file),
  register: (id, prompt) => {
    const promptWithId = { ...prompt, id };
    registerPrompt(id, promptWithId);
    return promptWithId;
  },
  getResultMap: (result) => result.prompts,
};
