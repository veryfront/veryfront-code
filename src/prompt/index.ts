/**
 * Declare and register prompts exposable over MCP. `getPrompt` reads the
 * local registry. To manage the prompts of a hosted project, use the prompts
 * operations of the Veryfront API.
 *
 * @module prompt
 *
 * @example
 * ```ts
 * import { prompt } from "veryfront/prompt";
 *
 * const summarize = prompt({
 *   id: "summarize",
 *   description: "Summarize text in a chosen style",
 *   content: "Summarize the following text in {style} style:\n\n{text}",
 * });
 *
 * const content = await summarize.getContent({
 *   style: "technical",
 *   text: "The runtime loads tools before an agent step starts.",
 * });
 * ```
 */

export type {
  Prompt,
  PromptArgument,
  PromptConfig,
  PromptGenerateFn,
  PromptMCPConfig,
  PromptRenderContext,
} from "./types.ts";
export { prompt } from "./factory.ts";
export { getAllPrompts, getPrompt, registerPrompt } from "./registry.ts";
