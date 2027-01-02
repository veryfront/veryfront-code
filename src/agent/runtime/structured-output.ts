import {
  isCheckedExternally,
  outputSchemaRejectionOf,
  type ResolvedAgentOutputSchema,
} from "../output-schema.ts";
import { getTextFromParts, type Message } from "../types.ts";

/**
 * Best-effort structured-output parse for the max-steps exit.
 *
 * The normal completion path is fail-loud, but a run cut off by the step limit
 * still returns its partial result. A parse or validation failure here must not
 * throw that result away, so the failure is captured as `outputSchemaError` for
 * the response metadata instead of being swallowed.
 *
 * A check that runs somewhere else can also end without an answer. That says nothing about the
 * output, so it is thrown as on the normal path.
 */
export type MaxStepsOutputParse =
  | {
    /** The configured schema parsed successfully, even if its transform returned undefined. */
    parsed: true;
    object: unknown;
  }
  | {
    /** No schema was configured, or the configured schema rejected the output. */
    parsed: false;
    outputSchemaError?: string;
  };

export async function parseStructuredOutput(
  outputSchema: ResolvedAgentOutputSchema,
  text: string,
): Promise<{ data: unknown; object: unknown }> {
  const data = await outputSchema.parseOutput(text);
  return { data, object: data };
}

export async function tryParseMaxStepsOutput(
  finalText: string,
  outputSchema: ResolvedAgentOutputSchema | undefined,
): Promise<MaxStepsOutputParse> {
  if (!outputSchema) return { parsed: false };
  try {
    return { parsed: true, object: await outputSchema.parseOutput(finalText) };
  } catch (error) {
    if (isCheckedExternally(outputSchema) && outputSchemaRejectionOf(error) === undefined) {
      throw error;
    }
    return {
      parsed: false,
      outputSchemaError: error instanceof Error ? error.message : String(error),
    };
  }
}

export function withCachedMaxStepsOutputParse(
  outputSchema: ResolvedAgentOutputSchema | undefined,
  parsedOutput: MaxStepsOutputParse,
  finalText: string,
): ResolvedAgentOutputSchema | undefined {
  if (!outputSchema || !parsedOutput.parsed) return outputSchema;
  return {
    declaration: outputSchema.declaration,
    responseFormat: outputSchema.responseFormat,
    enforcement: outputSchema.enforcement,
    parseOutput(text: string): Promise<unknown> {
      if (text === finalText) return Promise.resolve(parsedOutput.object);
      return outputSchema.parseOutput(text);
    },
  };
}

/** Text of the latest assistant message, or empty when no assistant turn exists. */
export function getFinalAssistantText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "assistant") {
      return getTextFromParts(message.parts);
    }
  }
  return "";
}
