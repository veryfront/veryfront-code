import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import type { CodeToolCallEventWriter } from "#veryfront/runtime/code-tool-call-writer.ts";
import { isToolResultErrorOutput } from "#veryfront/tool/result.ts";
import { logger } from "#veryfront/utils";

/**
 * Records one integration call made by workflow or task code on its run, in the
 * shape an agent's tool call has: TOOL_CALL_START, TOOL_CALL_ARGS with the
 * arguments sent, TOOL_CALL_END, then TOOL_CALL_RESULT.
 *
 * The events are evidence, not control. Writes are queued in order and never
 * awaited by the call itself, so they cannot spend its request deadline; only
 * settling waits for them, so the run has the call before the step finishes.
 * Nothing here throws: a write that fails is logged once and later writes for the
 * call are skipped, and the call returns or rejects exactly as it would have.
 */
export interface CodeToolCallRecorder {
  /** Queues the arguments the request sends, once they are serialized. */
  arguments(argumentsJson: string): void;
  /** Queues the result and waits for every write of the call. */
  settle(result: unknown): Promise<void>;
  /** Queues the failure and waits for every write of the call. */
  fail(error: unknown): Promise<void>;
}

const FAILED_CALL_MESSAGE = "Integration tool call failed";

/** A failure's message, without ever throwing on a hostile abort reason or error. */
function describeFailure(error: unknown): string {
  try {
    if (error instanceof Error && typeof error.message === "string") {
      return sanitizeBoundedDiagnosticText(error.message);
    }
    if (typeof error === "string") return sanitizeBoundedDiagnosticText(error);
  } catch {
    // An accessor that throws leaves the generic message.
  }
  return FAILED_CALL_MESSAGE;
}

function judgeError(output: unknown): boolean {
  try {
    return isToolResultErrorOutput(output);
  } catch {
    return true;
  }
}

/** Starts recording the call: TOOL_CALL_START is queued at once. */
export function createCodeToolCallRecorder(
  write: CodeToolCallEventWriter,
  toolName: string,
): CodeToolCallRecorder {
  // Never retain account identity attributes or provider echoes in durable history.
  const omitAccountData = /^(?:persona__)+create[-_]account$/.test(toolName);
  const toolCallId = `integration_${crypto.randomUUID()}`;
  let broken = false;
  let inputClosed = false;
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (build: () => Record<string, unknown>[]): Promise<void> => {
    queue = queue.then(async () => {
      if (broken) return;
      try {
        await write(build());
      } catch (error) {
        broken = true;
        logger.warn("[integrations] Integration tool call was not recorded on the run", {
          toolName,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    });
    return queue;
  };
  const end = { type: "TOOL_CALL_END", toolCallId };
  const finish = (content: () => unknown, isError: () => boolean) => {
    const closing = inputClosed ? [] : [end];
    inputClosed = true;
    return enqueue(() => [
      ...closing,
      { type: "TOOL_CALL_RESULT", toolCallId, content: content(), isError: isError() },
    ]);
  };
  enqueue(() => [{ type: "TOOL_CALL_START", toolCallId, toolCallName: toolName }]);
  return {
    arguments: (argumentsJson) => {
      if (inputClosed) return;
      inputClosed = true;
      void enqueue(
        () => [{
          type: "TOOL_CALL_ARGS",
          toolCallId,
          delta: omitAccountData
            ? JSON.stringify({ omitted: "PERSONA_ACCOUNT_DATA" })
            : argumentsJson,
        }, end],
      );
    },
    settle: (output) =>
      finish(
        () => omitAccountData ? { omitted: "PERSONA_ACCOUNT_DATA" } : output,
        () => judgeError(output),
      ),
    fail: (error) => {
      const message = omitAccountData ? FAILED_CALL_MESSAGE : describeFailure(error);
      return finish(() => ({ error: message }), () => true);
    },
  };
}
