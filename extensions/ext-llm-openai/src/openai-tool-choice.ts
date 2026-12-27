/**
 * The neutral `{ type: "tool", toolName }` choice that names one tool, or
 * undefined for any other value. OpenAI's own choices pass through unchanged.
 */
function readNeutralToolName(toolChoice: unknown): string | undefined {
  if (typeof toolChoice !== "object" || toolChoice === null) return undefined;
  const record = toolChoice as Record<string, unknown>;
  return record.type === "tool" && typeof record.toolName === "string"
    ? record.toolName
    : undefined;
}

/** Whether the choice is the neutral `{ type: "tool", toolName }` that names one tool. */
export function isNeutralNamedToolChoice(toolChoice: unknown): boolean {
  return readNeutralToolName(toolChoice) !== undefined;
}

/** Chat Completions names a forced function as `{ type: "function", function: { name } }`. */
export function toOpenAIChatToolChoice(toolChoice: unknown): unknown {
  const name = readNeutralToolName(toolChoice);
  return name === undefined ? toolChoice : { type: "function", function: { name } };
}

/** The Responses API names a forced function as `{ type: "function", name }`. */
export function toOpenAIResponsesToolChoice(toolChoice: unknown): unknown {
  const name = readNeutralToolName(toolChoice);
  return name === undefined ? toolChoice : { type: "function", name };
}
