import type { AgentResponse, Message as AgentMessage } from "../schemas/index.ts";
import { MAX_STEPS_REACHED_METADATA_KEY } from "../runtime/run-step-budget.ts";
import type { ForkRuntimeStep } from "./fork-runtime-types.ts";

export interface ForkRuntimeProgress {
  steps: ForkRuntimeStep[];
  currentMessages: AgentMessage[];
  accumulatedInputTokens: number;
  accumulatedOutputTokens: number;
}

/**
 * Why the step ended. A fork step is a runtime run of one model turn, and the
 * runtime marks a run whose turn still needs its tool results answered. That
 * mark decides, not the provider's finish reason: OpenAI Responses finishes a
 * turn that calls tools with "stop".
 */
function resolveForkStepFinishReason(response: AgentResponse): string | null {
  if (response.metadata?.[MAX_STEPS_REACHED_METADATA_KEY] === true) return "tool-calls";
  const finishReason = response.metadata?.finishReason;
  return typeof finishReason === "string" ? finishReason : null;
}

/** Build a fork runtime step from an agent response. */
export function buildForkRuntimeStepFromResponse(response: AgentResponse): ForkRuntimeStep {
  const toolCalls = response.toolCalls.map((toolCall) => ({
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    input: toolCall.args,
  }));
  const toolResults = response.toolCalls.flatMap((toolCall) =>
    toolCall.status === "completed"
      ? [
        {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          input: toolCall.args,
          output: toolCall.result,
        },
      ]
      : []
  );

  return {
    text: response.text,
    messages: structuredClone(response.messages),
    toolCalls,
    toolResults,
    finishReason: resolveForkStepFinishReason(response),
  };
}

/** Should continue fork runtime step helper. */
export function shouldContinueForkRuntimeStep(
  step: ForkRuntimeStep,
  response: AgentResponse,
): boolean {
  return step.finishReason === "tool-calls" &&
    response.toolCalls.some((toolCall) => toolCall.status !== "error");
}

export function createForkRuntimeProgress(
  currentMessages: AgentMessage[],
): ForkRuntimeProgress {
  return {
    steps: [],
    currentMessages,
    accumulatedInputTokens: 0,
    accumulatedOutputTokens: 0,
  };
}

export function commitForkRuntimeStep(
  progress: ForkRuntimeProgress,
  response: AgentResponse,
): ForkRuntimeStep {
  const step = buildForkRuntimeStepFromResponse(response);
  progress.steps.push(step);
  progress.accumulatedInputTokens += response.usage?.promptTokens ?? 0;
  progress.accumulatedOutputTokens += response.usage?.completionTokens ?? 0;
  progress.currentMessages = response.messages;
  return step;
}

export function getForkRuntimeProgressUsage(
  progress: ForkRuntimeProgress,
): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens: progress.accumulatedInputTokens,
    outputTokens: progress.accumulatedOutputTokens,
  };
}
