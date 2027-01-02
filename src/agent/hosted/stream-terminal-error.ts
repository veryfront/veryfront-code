import { isRecord } from "../../chat/conversation.ts";
import { extractFinalStepTerminalError } from "../../chat/final-step-fallback.ts";
import { parseProviderError } from "../../chat/provider-errors.ts";
import { isRuntimeFramingPart } from "../ag-ui/native-run-events.ts";
import { isPersistedReasoningPart } from "../runtime/streamed-assistant-message.ts";
import { isStreamTimeoutError } from "../streaming/stream-outcome.ts";

const EMPTY_RESPONSE_TERMINAL_ERROR_CODE = "EMPTY_RESPONSE";
const EMPTY_RESPONSE_TERMINAL_ERROR_MESSAGE = "Assistant completed without producing a response";
const EXTERNAL_SERVICE_ERROR_CODE = "EXTERNAL_SERVICE_ERROR";
const EXTERNAL_SERVICE_ERROR_MESSAGE = "LLM provider service error";
const STREAM_ERROR_TERMINAL_ERROR_CODE = "STREAM_ERROR";
const STREAM_TIMEOUT_TERMINAL_ERROR_CODE = "STREAM_TIMEOUT";

function formatTimeoutDuration(input: string): string | null {
  const minuteMatch = input.match(/after\s+(\d+)\s+minutes?/i);
  if (minuteMatch) {
    const minutes = Number.parseInt(minuteMatch[1] ?? "", 10);
    if (Number.isFinite(minutes) && minutes > 0) {
      return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    }
  }

  const millisecondMatch = input.match(/after\s+(\d+)\s*ms/i);
  if (millisecondMatch) {
    const milliseconds = Number.parseInt(millisecondMatch[1] ?? "", 10);
    if (Number.isFinite(milliseconds) && milliseconds > 0) {
      const seconds = Math.round(milliseconds / 1000);
      if (seconds >= 60 && seconds % 60 === 0) {
        const minutes = seconds / 60;
        return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
      }
      return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
    }
  }

  return null;
}

function getHostedStreamTimeoutTerminalError(error: unknown): HostedStreamTerminalError | null {
  const message = getUnknownErrorMessage(error).trim();
  if (!isStreamTimeoutError(error)) {
    return null;
  }

  const duration = formatTimeoutDuration(message);
  return {
    code: STREAM_TIMEOUT_TERMINAL_ERROR_CODE,
    message: duration
      ? `This run timed out after ${duration} before the agent finished. Try again to continue, or narrow the request.`
      : "This run timed out before the agent finished. Try again to continue, or narrow the request.",
  };
}

/** Error shape for hosted stream terminal. */
export type HostedStreamTerminalError = {
  code: string;
  message: string;
};

class CodedHostedStreamError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "CodedHostedStreamError";
  }
}

function getUnknownErrorMessage(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }

  if (error instanceof Error) {
    return error.message;
  }

  if (isRecord(error) && typeof error.message === "string") {
    return error.message;
  }

  return String(error);
}

/** Preserve a canonical stream error while it crosses hosted finalization. */
export function createCodedHostedStreamError(
  error: unknown,
  code: string,
): Error {
  return new CodedHostedStreamError(getUnknownErrorMessage(error), code);
}

function getHostedStreamTerminalError(streamError: unknown): HostedStreamTerminalError | null {
  if (streamError == null) {
    return null;
  }

  if (streamError instanceof CodedHostedStreamError) {
    return { code: streamError.code, message: streamError.message };
  }

  const timeoutError = getHostedStreamTimeoutTerminalError(streamError);
  if (timeoutError) {
    return timeoutError;
  }

  const parsedError = parseProviderError(streamError);
  if (
    parsedError.code !== EXTERNAL_SERVICE_ERROR_CODE ||
    parsedError.message !== EXTERNAL_SERVICE_ERROR_MESSAGE
  ) {
    return {
      code: parsedError.code,
      message: parsedError.message,
    };
  }

  const message = getUnknownErrorMessage(streamError).trim();
  if (message.length === 0) {
    return null;
  }

  return {
    code: STREAM_ERROR_TERMINAL_ERROR_CODE,
    message,
  };
}

/** Return hosted stream error text. */
export function getHostedStreamErrorText(streamError: unknown): string {
  return getHostedStreamTerminalError(streamError)?.message ?? getUnknownErrorMessage(streamError);
}

/** Error shape for get empty hosted finalized message terminal. */
export function getEmptyHostedFinalizedMessageTerminalError(input: {
  finalStep: unknown;
  streamError?: unknown | null;
}): HostedStreamTerminalError {
  return (
    getHostedStreamTerminalError(input.streamError) ??
      extractFinalStepTerminalError(input.finalStep) ?? {
      code: EMPTY_RESPONSE_TERMINAL_ERROR_CODE,
      message: EMPTY_RESPONSE_TERMINAL_ERROR_MESSAGE,
    }
  );
}

/** Message shape for should fail empty hosted finalized. */
export function shouldFailEmptyHostedFinalizedMessage(input: {
  isAborted: boolean;
  message: { parts: ReadonlyArray<unknown> };
}): boolean {
  // Step markers, runtime metadata and blank text/reasoning are framing, not an assistant response.
  return !input.isAborted &&
    input.message.parts.every((part) =>
      isRecord(part) &&
      (isRuntimeFramingPart(part.type) || part.type === "step-start" ||
        part.type === "step-end" ||
        (part.type === "text" && typeof part.text === "string" && part.text.trim().length === 0) ||
        (part.type === "reasoning" && !isPersistedReasoningPart({
          id: "",
          text: typeof part.text === "string" ? part.text.trim() : "",
          signature: typeof part.signature === "string" ? part.signature : undefined,
          redactedData: typeof part.redactedData === "string" ? part.redactedData : undefined,
        })))
    );
}
