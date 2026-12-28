import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { isErroredToolExecutionResult } from "#veryfront/tool/result.ts";
import { getRemoteToolProvenance } from "#veryfront/tool/remote-tool-provenance.ts";
import { classifyEvalModelAccessDenial, isEvalModelAccessDeniedError } from "./model-access.ts";
import { stringifyEvalError } from "./validation.ts";
import type { EvalToolAdapterContext } from "./types.ts";

export function resolveToolTargetId(target: string): string {
  return target.startsWith("tool:") ? target.slice("tool:".length) : target;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getToolExecutionErrorMessage(output: unknown): string | undefined {
  if (!isErroredToolExecutionResult(output)) return undefined;
  if (isRecord(output) && typeof output.error === "string") return output.error;
  if (isRecord(output) && isRecord(output.output) && typeof output.output.error === "string") {
    return output.output.error;
  }
  return "Tool execution returned an error result.";
}

function createEvalToolCallId(toolId: string, context: EvalToolAdapterContext): string {
  return `eval-${toolId}-${context.example.id}-${context.repetition}-${crypto.randomUUID()}`;
}

/** Execute the selected tool once per case with the caller's project context. */
export function createToolAdapter(tool: Tool, baseContext: ToolExecutionContext = {}) {
  return async (context: EvalToolAdapterContext) => {
    const started = Date.now();
    const toolCallId = createEvalToolCallId(tool.id, context);
    let output: unknown;
    try {
      output = await tool.execute(context.input, {
        ...baseContext,
        runId: context.runId,
        toolCallId,
        // The runner aborts this when the case passes --record-timeout.
        ...(context.signal ? { ...signalFields(context.signal) } : {}),
      });
    } catch (thrown) {
      // A remote tool returns its own error as a result, so whatever it throws is a
      // transport or server failure. A cancelled run or a denied model is not a tool error either.
      if (
        getRemoteToolProvenance(tool) !== undefined || context.signal?.aborted ||
        isEvalModelAccessDeniedError(thrown) || classifyEvalModelAccessDenial(thrown)
      ) {
        throw thrown;
      }
      // Throwing is how a tool signals an error, so it counts as the error outcome.
      const error = stringifyEvalError(thrown);
      return {
        output: undefined,
        toolCallId,
        durationMs: Date.now() - started,
        completed: false,
        outcome: "error" as const,
        error,
      };
    }
    const error = getToolExecutionErrorMessage(output);
    return {
      output,
      toolCallId,
      durationMs: Date.now() - started,
      completed: !error,
      ...(error ? { outcome: "error" as const } : {}),
      ...(error ? { error } : {}),
    };
  };
}
