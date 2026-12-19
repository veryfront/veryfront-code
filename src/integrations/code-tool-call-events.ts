import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import type { CodeToolCallEventWriter } from "#veryfront/runtime/code-tool-call-writer.ts";
import { isToolResultErrorOutput } from "#veryfront/tool/result.ts";
import { logger } from "#veryfront/utils";

/**
 * Records one integration call made by workflow or task code on its run, in the
 * shape an agent's tool call has: TOOL_CALL_START, TOOL_CALL_ARGS with the
 * arguments sent, TOOL_CALL_END, then TOOL_CALL_RESULT. The events are evidence,
 * not control: a write that fails is logged once, later writes for the call are
 * skipped, and the call itself settles exactly as it would have.
 */
export interface CodeToolCallRecorder {
  start(): Promise<void>;
  /** Called with the arguments the request sends, once they are serialized. */
  arguments(argumentsJson: string): Promise<void>;
  settle(result: unknown): Promise<void>;
  fail(error: unknown): Promise<void>;
}

export function createCodeToolCallRecorder(
  write: CodeToolCallEventWriter,
  toolName: string,
): CodeToolCallRecorder {
  const toolCallId = `integration_${crypto.randomUUID()}`;
  let broken = false;
  let inputClosed = false;
  const record = async (events: Record<string, unknown>[]) => {
    if (broken) return;
    try {
      await write(events);
    } catch (error) {
      broken = true;
      logger.warn("[integrations] Integration tool call was not recorded on the run", {
        toolName,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  };
  const end = { type: "TOOL_CALL_END", toolCallId };
  const closeInput = (): Record<string, unknown>[] => {
    if (inputClosed) return [];
    inputClosed = true;
    return [end];
  };
  const result = (content: unknown, isError: boolean) =>
    record([...closeInput(), { type: "TOOL_CALL_RESULT", toolCallId, content, isError }]);
  return {
    start: () => record([{ type: "TOOL_CALL_START", toolCallId, toolCallName: toolName }]),
    arguments: (argumentsJson) => {
      inputClosed = true;
      return record([{ type: "TOOL_CALL_ARGS", toolCallId, delta: argumentsJson }, end]);
    },
    settle: (output) => result(output, isToolResultErrorOutput(output)),
    fail: (error) =>
      result({
        error: sanitizeBoundedDiagnosticText(
          error instanceof Error ? error.message : String(error),
        ),
      }, true),
  };
}
