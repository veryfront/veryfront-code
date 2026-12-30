import type { RuntimeReasoningOption } from "../types.ts";

const numberIsSafeInteger = Number.isSafeInteger;

export function resolveGoogleThinkingConfig(
  option: RuntimeReasoningOption | undefined,
  modelId: string | undefined,
): Record<string, unknown> | undefined {
  if (
    option?.budgetTokens !== undefined &&
    (!numberIsSafeInteger(option.budgetTokens) || option.budgetTokens < 0)
  ) {
    throw new TypeError(
      "Google reasoning budgetTokens must be a non-negative safe integer",
    );
  }
  if (option?.enabled === false) {
    // Omitting the setting leaves provider thinking enabled by default on these models.
    switch (modelId?.split("/").at(-1)) {
      case "gemini-2.5-flash":
        return { thinkingBudget: 0 };
      case "gemini-3.5-flash":
        return { thinkingLevel: "MINIMAL" };
    }
  }
  if (!option || option.enabled !== true) {
    return undefined;
  }
  const config: Record<string, unknown> = { includeThoughts: true };
  if (option.budgetTokens !== undefined) {
    config.thinkingBudget = option.budgetTokens;
    return config;
  }
  switch (option.effort) {
    case "low":
      config.thinkingBudget = 512;
      break;
    case "high":
      config.thinkingBudget = 8192;
      break;
    case "max":
      config.thinkingBudget = -1;
      break;
    case "medium":
    default:
      config.thinkingBudget = 2048;
      break;
  }
  return config;
}
