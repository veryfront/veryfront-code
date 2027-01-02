import {
  mergeUsage,
  ProviderOverloadedError,
  ProviderQuotaError,
  ProviderRateLimitError,
  ProviderRequestError,
  ProviderStreamProtocolError,
  readGatewayBillingMode,
  readGatewayUsageCosts,
  readRecord,
  recordProviderErrorDiagnostic,
  type RuntimeUsage,
} from "veryfront/internal/provider/shared";
import {
  appendOpenAIStreamToolArgument,
  isJsonObjectText,
  joinOpenAIStreamToolArguments,
  MAX_OPENAI_STREAM_TOOL_ARGUMENT_BYTES,
  MAX_OPENAI_STREAM_TOOL_ARGUMENT_FRAGMENTS,
  type OpenAIStreamToolArgumentBudget,
  stripDoubleClosedToolArguments,
} from "./openai-tool-input.ts";
import {
  isBoundedOpenAIStreamString,
  MAX_OPENAI_STREAM_CONTENT_PARTS,
  MAX_OPENAI_STREAM_IDENTIFIER_BYTES,
  MAX_OPENAI_STREAM_TOOL_NAME_BYTES,
} from "./openai-stream-metadata.ts";
import {
  appendOpenAISseChunk,
  finishOpenAISseDecoding,
  parseOpenAISseBuffer,
} from "./openai-sse-buffer.ts";

type OpenAICompatibleProviderKind = "openai" | "mistral" | "moonshotai";

type OpenAIChatStreamContext = {
  providerKind?: OpenAICompatibleProviderKind;
  providerLabel?: string;
  recoverTruncatedToolInputs?: boolean;
};

type OpenAIStreamToolCallState = {
  id: string;
  name: string;
  argumentChunks: string[];
  started: boolean;
};

export const MAX_OPENAI_STREAM_TOOL_CALLS = 1_024;

function invalidOpenAIStream(
  context: OpenAIChatStreamContext,
  issue: string,
): ProviderStreamProtocolError {
  const providerKind = context.providerKind ?? "openai";
  return new ProviderStreamProtocolError({
    provider: providerKind,
    status: 200,
    message: `${
      context.providerLabel ?? providerKind
    } request failed: invalid successful stream (${issue})`,
    retryable: false,
  });
}

function normalizeOpenAIFinishReason(
  raw: unknown,
): string | { unified: string; raw: string } | null {
  if (typeof raw !== "string") {
    return null;
  }

  if (raw === "tool_calls") {
    return { unified: "tool-calls", raw };
  }

  if (raw === "content_filter") {
    return { unified: "content-filter", raw };
  }

  return raw;
}

function extractOpenAIUsage(payload: unknown): RuntimeUsage | undefined {
  const record = readRecord(payload);
  const usage = readRecord(record?.usage);
  if (!usage) {
    return undefined;
  }

  const inputTokens = usage.prompt_tokens;
  const outputTokens = usage.completion_tokens;
  const totalTokens = usage.total_tokens;
  const promptTokensDetails = readRecord(usage.prompt_tokens_details);
  const cachedTokens = promptTokensDetails?.cached_tokens;
  const completionTokensDetails = readRecord(usage.completion_tokens_details);
  const reasoningTokens = completionTokensDetails?.reasoning_tokens;
  const veryfront = readRecord(usage.veryfront);
  const costSource = veryfront?.cost_source;
  const billingMode = readGatewayBillingMode(veryfront?.billing_mode);
  const usageCaptureStatus = veryfront?.usage_capture_status;

  return {
    inputTokens: typeof inputTokens === "number" ? inputTokens : undefined,
    outputTokens: typeof outputTokens === "number" ? outputTokens : undefined,
    totalTokens: typeof totalTokens === "number" ? totalTokens : undefined,
    ...(typeof cachedTokens === "number" ? { cacheReadInputTokens: cachedTokens } : {}),
    ...(typeof reasoningTokens === "number" ? { reasoningTokens } : {}),
    ...(typeof veryfront?.billable_input_tokens === "number"
      ? { billableInputTokens: veryfront.billable_input_tokens }
      : {}),
    ...(typeof veryfront?.billable_output_tokens === "number"
      ? { billableOutputTokens: veryfront.billable_output_tokens }
      : {}),
    ...readGatewayUsageCosts(veryfront),
    ...(costSource === "gateway" || costSource === "missing" || costSource === "partial"
      ? { costSource }
      : {}),
    ...(billingMode !== undefined ? { billingMode } : {}),
    ...(usageCaptureStatus === "complete" ||
        usageCaptureStatus === "missing" ||
        usageCaptureStatus === "partial"
      ? { usageCaptureStatus }
      : {}),
  };
}

function mergeOpenAIUsage(
  current: RuntimeUsage | undefined,
  payload: unknown,
): RuntimeUsage | undefined {
  const merged = mergeUsage(current, extractOpenAIUsage(payload));
  return merged && Object.keys(merged).length > 0 ? merged : undefined;
}

function extractOpenAIContentText(
  content: unknown,
  context: OpenAIChatStreamContext,
): string {
  if (content === undefined || content === null) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    throw invalidOpenAIStream(context, "choice delta content had an invalid type");
  }
  if (content.length > MAX_OPENAI_STREAM_CONTENT_PARTS) {
    throw invalidOpenAIStream(
      context,
      `choice delta content exceeded ${MAX_OPENAI_STREAM_CONTENT_PARTS} parts`,
    );
  }

  const textParts: string[] = [];
  for (const part of content) {
    const record = readRecord(part);
    if (!record) {
      throw invalidOpenAIStream(context, "choice delta content part was not an object");
    }
    if (record.type === "text") {
      if (typeof record.text !== "string") {
        throw invalidOpenAIStream(context, "choice delta text part was malformed");
      }
      textParts.push(record.text);
    } else if (record.type === "refusal") {
      if (typeof record.refusal !== "string") {
        throw invalidOpenAIStream(context, "choice delta refusal part was malformed");
      }
      textParts.push(record.refusal);
    } else {
      throw invalidOpenAIStream(context, "choice delta content part type was unsupported");
    }
  }
  return textParts.join("");
}

function assertCompleteToolInput(
  toolCall: OpenAIStreamToolCallState,
  context: OpenAIChatStreamContext,
): string {
  const argumentsText = stripDoubleClosedToolArguments(
    joinOpenAIStreamToolArguments(toolCall.argumentChunks),
  );
  if (!toolCall.started || !toolCall.id || !toolCall.name || !argumentsText) {
    throw invalidOpenAIStream(context, "tool call was incomplete");
  }
  if (!isJsonObjectText(argumentsText)) {
    throw invalidOpenAIStream(context, "tool call arguments were not valid JSON object text");
  }
  return argumentsText;
}

function isToolCallsFinishReason(
  value: string | { unified: string; raw: string } | null,
): boolean {
  return typeof value === "object" && value?.unified === "tool-calls";
}

/**
 * Azure OpenAI reports its output content-filter result for streamed text as
 * a choice with no delta and no finish reason, only `content_filter_results`
 * (and `content_filter_offsets`). It can arrive between content chunks or
 * after the finish chunk. It carries no content, so it is skipped like the
 * `prompt_filter_results` preamble. A choice that also names a delta or a
 * finish reason is ordinary content and is validated as such.
 */
function isContentFilterAnnotation(choice: Record<string, unknown>): boolean {
  if (choice.delta !== undefined && choice.delta !== null) return false;
  if (choice.finish_reason !== undefined && choice.finish_reason !== null) return false;
  return readRecord(choice.content_filter_results) !== undefined ||
    readRecord(choice.content_filter_offsets) !== undefined;
}

const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const ReflectApply = Reflect.apply;
const StringToLowerCase = String.prototype.toLowerCase;
const StringIncludes = String.prototype.includes;

/** Return an own data property, never an inherited or accessor value. */
function readOwnDataField(record: Record<string, unknown> | undefined, key: string): unknown {
  if (record === undefined) return undefined;
  const descriptor = ObjectGetOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && ObjectHasOwn(descriptor, "value")
    ? descriptor.value
    : undefined;
}

const STREAMED_CONTEXT_LENGTH_PATTERNS = [
  "context size has been exceeded",
  "context length exceeded",
  "maximum context length",
] as const;

/** Match context-size wording through load-time intrinsics, never project hooks. */
function isStreamedContextLengthMessage(message: string): boolean {
  const normalized = ReflectApply(StringToLowerCase, message, []) as string;
  for (let index = 0; index < STREAMED_CONTEXT_LENGTH_PATTERNS.length; index++) {
    if (ReflectApply(StringIncludes, normalized, [STREAMED_CONTEXT_LENGTH_PATTERNS[index]])) {
      return true;
    }
  }
  return false;
}

/**
 * Map a provider error reported inside an HTTP 200 chat stream to a curated
 * error. Only known codes grant retryability, matching the Responses parser.
 * The public message is fixed; provider text and the record are never kept.
 */
function streamedProviderError(
  context: OpenAIChatStreamContext,
  code: unknown,
  message: string,
): Error {
  const options = {
    provider: context.providerKind ?? "openai",
    status: 200,
    message: "Provider reported a failed generation in its response stream",
    retryable: false,
  };
  if (code === "context_length_exceeded" || isStreamedContextLengthMessage(message)) {
    // Fixed wording that provider error parsing classifies as a context limit.
    return new ProviderRequestError({
      ...options,
      message: "Provider reported context length exceeded in its response stream",
    });
  }
  if (code === "server_error") return new ProviderOverloadedError({ ...options, retryable: true });
  if (code === "rate_limit_exceeded") {
    return new ProviderRateLimitError({ ...options, retryable: true });
  }
  if (code === "insufficient_quota") return new ProviderQuotaError(options);
  return new ProviderRequestError(options);
}

export async function* streamOpenAICompatibleParts(
  stream: ReadableStream<Uint8Array>,
  context: OpenAIChatStreamContext = {},
): AsyncIterable<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  const toolCalls = new Map<number, OpenAIStreamToolCallState>();
  const toolCallIndicesById = new Map<string, number>();
  let reasoningId: string | null = null;
  let reasoningIndex = 0;
  let finishReason: string | { unified: string; raw: string } | null = null;
  let usage: RuntimeUsage | undefined;
  let sawChoiceEnvelope = false;
  let sawFinishReason = false;
  let sawDone = false;
  const toolArgumentBudget: OpenAIStreamToolArgumentBudget = {
    bytes: 0,
    emptyFragments: 0,
  };

  function* processEvent(event: unknown | "[DONE]"): Generator<unknown> {
    if (event === "[DONE]") {
      if (sawDone) {
        throw invalidOpenAIStream(context, "stream contained multiple done markers");
      }
      if (!sawFinishReason) {
        throw invalidOpenAIStream(context, "done marker arrived before a finish reason");
      }
      sawDone = true;
      return;
    }
    if (sawDone) {
      throw invalidOpenAIStream(context, "stream contained data after its done marker");
    }

    const record = readRecord(event);
    if (!record) {
      throw invalidOpenAIStream(context, "event was not an object");
    }
    // Providers can report a failed generation inside an HTTP 200 SSE stream.
    // Classify it here from known codes and fixed wording so the thrown error
    // never carries the provider record (or its text) as a cause.
    // Own data fields only: an inherited accessor must not run, forge a
    // retryable code, or mask the provider failure.
    // An explicit envelope that cannot be classified is rejected rather than
    // accepted as generated output; `null` is the absent-field form.
    const errorValue = readOwnDataField(record, "error");
    if (errorValue !== undefined && errorValue !== null) {
      const errorRecord = readRecord(errorValue);
      const errorMessage = readOwnDataField(errorRecord, "message");
      if (!errorRecord || typeof errorMessage !== "string") {
        throw invalidOpenAIStream(context, "provider error event was malformed");
      }
      const code = readOwnDataField(errorRecord, "code");
      const error = streamedProviderError(context, code, errorMessage);
      recordProviderErrorDiagnostic(
        error,
        readOwnDataField(errorRecord, "type"),
        code,
        readOwnDataField(errorRecord, "param"),
      );
      throw error;
    }
    const usageRecord = readRecord(record.usage);
    usage = mergeOpenAIUsage(usage, record);

    if (record.choices === undefined) {
      if (!usageRecord) {
        throw invalidOpenAIStream(context, "event had neither choices nor usage");
      }
      return;
    }
    if (!Array.isArray(record.choices)) {
      throw invalidOpenAIStream(context, "choices was not an array");
    }
    // An empty `choices` array carries no content. Usage-only frames use this
    // shape, and so does Azure OpenAI's `prompt_filter_results` preamble, which
    // arrives before the first content chunk with neither choices nor usage.
    // Both are informational, so skip the frame instead of failing the stream.
    // The `choices` key being absent entirely is still rejected above — that is
    // a malformed event rather than a content-free one.
    if (record.choices.length === 0) {
      return;
    }
    const choice = readRecord(record.choices[0]);
    if (choice && isContentFilterAnnotation(choice)) {
      return;
    }
    if (sawFinishReason) {
      throw invalidOpenAIStream(context, "stream contained choice data after its finish reason");
    }
    if (!choice) {
      throw invalidOpenAIStream(context, "first choice was not an object");
    }
    sawChoiceEnvelope = true;

    if (
      choice.finish_reason !== undefined &&
      choice.finish_reason !== null &&
      (typeof choice.finish_reason !== "string" || choice.finish_reason.length === 0)
    ) {
      throw invalidOpenAIStream(context, "choice finish reason was malformed");
    }

    let delta: Record<string, unknown>;
    if (choice.delta === undefined || choice.delta === null) {
      if (typeof choice.finish_reason !== "string") {
        throw invalidOpenAIStream(context, "choice had neither a delta nor a finish reason");
      }
      delta = {};
    } else {
      const deltaRecord = readRecord(choice.delta);
      if (!deltaRecord) {
        throw invalidOpenAIStream(context, "choice delta was not an object");
      }
      delta = deltaRecord;
    }

    // Optional delta fields are `null` rather than absent on many
    // OpenAI-compatible gateways (Moonshot/Kimi sends `reasoning_content: null`
    // on both the opening and the finish chunk). Treat `null` as "not present
    // on this chunk", matching how `content`, `refusal`, `tool_calls`, and
    // `finish_reason` are already handled below.
    if (
      delta.role !== undefined && delta.role !== null &&
      delta.role !== "assistant"
    ) {
      throw invalidOpenAIStream(context, "choice delta role was not assistant");
    }
    if (
      delta.reasoning_content !== undefined && delta.reasoning_content !== null &&
      typeof delta.reasoning_content !== "string"
    ) {
      throw invalidOpenAIStream(context, "reasoning delta was malformed");
    }
    if (
      typeof delta.reasoning_content === "string" &&
      delta.reasoning_content.length > 0
    ) {
      if (!reasoningId) {
        reasoningId = `reasoning-${reasoningIndex++}`;
        yield { type: "reasoning-start", id: reasoningId };
      }
      yield {
        type: "reasoning-delta",
        id: reasoningId,
        delta: delta.reasoning_content,
      };
    }

    const refusal = delta.refusal;
    if (refusal !== undefined && refusal !== null && typeof refusal !== "string") {
      throw invalidOpenAIStream(context, "refusal delta was malformed");
    }
    const textDelta = extractOpenAIContentText(delta.content, context) +
      (typeof refusal === "string" ? refusal : "");
    if (textDelta.length > 0) {
      if (reasoningId) {
        yield { type: "reasoning-end", id: reasoningId };
        reasoningId = null;
      }
      yield { type: "text-delta", delta: textDelta };
    }

    if (
      delta.tool_calls !== undefined &&
      delta.tool_calls !== null &&
      !Array.isArray(delta.tool_calls)
    ) {
      throw invalidOpenAIStream(context, "tool_calls delta was not an array");
    }
    const rawToolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const rawToolCall of rawToolCalls) {
      if (reasoningId) {
        yield { type: "reasoning-end", id: reasoningId };
        reasoningId = null;
      }

      const toolCallRecord = readRecord(rawToolCall);
      if (!toolCallRecord) {
        throw invalidOpenAIStream(context, "tool call delta was not an object");
      }
      const index = toolCallRecord.index;
      if (!Number.isSafeInteger(index) || (index as number) < 0) {
        throw invalidOpenAIStream(context, "tool call index was malformed");
      }
      const toolCallIndex = index as number;
      // As with the reasoning delta above, gateways repeat `id`, `type`, and
      // `function.name` as `null` on continuation fragments instead of omitting
      // them; only the opening fragment carries real values. Treat `null` as
      // absent so the fragment merges into the call already being assembled.
      if (
        toolCallRecord.id !== undefined && toolCallRecord.id !== null &&
        !isBoundedOpenAIStreamString(
          toolCallRecord.id,
          MAX_OPENAI_STREAM_IDENTIFIER_BYTES,
        )
      ) {
        throw invalidOpenAIStream(context, "tool call id was malformed");
      }
      if (
        toolCallRecord.type !== undefined && toolCallRecord.type !== null &&
        toolCallRecord.type !== "function"
      ) {
        throw invalidOpenAIStream(context, "tool call type was not function");
      }
      const existingToolCall = toolCalls.get(toolCallIndex);
      if (!existingToolCall && toolCalls.size >= MAX_OPENAI_STREAM_TOOL_CALLS) {
        throw invalidOpenAIStream(
          context,
          `stream exceeded ${MAX_OPENAI_STREAM_TOOL_CALLS} tool calls`,
        );
      }
      const current = existingToolCall ?? {
        id: "",
        name: "",
        argumentChunks: [],
        started: false,
      };
      if (typeof toolCallRecord.id === "string") {
        const existingIndex = toolCallIndicesById.get(toolCallRecord.id);
        if (existingIndex !== undefined && existingIndex !== toolCallIndex) {
          throw invalidOpenAIStream(context, "tool call id was reused at another index");
        }
        if (current.id && current.id !== toolCallRecord.id) {
          throw invalidOpenAIStream(context, "tool call id changed while streaming");
        }
        current.id = toolCallRecord.id;
        toolCallIndicesById.set(toolCallRecord.id, toolCallIndex);
      }

      if (toolCallRecord.function !== undefined && toolCallRecord.function !== null) {
        const fn = readRecord(toolCallRecord.function);
        if (!fn) {
          throw invalidOpenAIStream(context, "tool call function was not an object");
        }
        if (
          fn.name !== undefined && fn.name !== null &&
          !isBoundedOpenAIStreamString(fn.name, MAX_OPENAI_STREAM_TOOL_NAME_BYTES)
        ) {
          throw invalidOpenAIStream(context, "tool call function name was malformed");
        }
        if (typeof fn.name === "string") {
          if (current.name && current.name !== fn.name) {
            throw invalidOpenAIStream(context, "tool call function name changed while streaming");
          }
          current.name = fn.name;
        }

        if (!current.started && current.id && current.name) {
          current.started = true;
          yield {
            type: "tool-input-start",
            id: current.id,
            toolName: current.name,
          };
        }

        if (
          fn.arguments !== undefined && fn.arguments !== null &&
          typeof fn.arguments !== "string"
        ) {
          throw invalidOpenAIStream(context, "tool call arguments delta was malformed");
        }
        if (typeof fn.arguments === "string") {
          if (!current.started) {
            throw invalidOpenAIStream(
              context,
              "tool call arguments arrived before its id and name",
            );
          }
          const limit = appendOpenAIStreamToolArgument(
            toolArgumentBudget,
            current.argumentChunks,
            fn.arguments,
          );
          if (limit === "bytes") {
            throw invalidOpenAIStream(
              context,
              `tool call arguments exceeded ${MAX_OPENAI_STREAM_TOOL_ARGUMENT_BYTES} UTF-8 bytes`,
            );
          }
          if (limit === "fragments") {
            throw invalidOpenAIStream(
              context,
              `tool call arguments exceeded ${MAX_OPENAI_STREAM_TOOL_ARGUMENT_FRAGMENTS} fragments`,
            );
          }
          if (fn.arguments.length > 0) {
            yield {
              type: "tool-input-delta",
              id: current.id,
              delta: fn.arguments,
            };
          }
        }
      }

      toolCalls.set(toolCallIndex, current);
    }

    if (typeof choice.finish_reason === "string") {
      finishReason = normalizeOpenAIFinishReason(choice.finish_reason);
      sawFinishReason = true;
    }
  }

  for await (const chunk of stream) {
    buffer = appendOpenAISseChunk(
      decoder,
      buffer,
      chunk,
      (issue) => invalidOpenAIStream(context, issue),
    );
    const parsed = parseOpenAISseBuffer(
      buffer,
      (issue) => invalidOpenAIStream(context, issue),
    );
    buffer = parsed.remainder;
    for (const event of parsed.events) {
      yield* processEvent(event);
    }
  }

  buffer = finishOpenAISseDecoding(
    decoder,
    buffer,
    (issue) => invalidOpenAIStream(context, issue),
  );
  if (buffer.trim().length > 0) {
    const parsed = parseOpenAISseBuffer(
      buffer,
      (issue) => invalidOpenAIStream(context, issue),
      true,
    );
    for (const event of parsed.events) {
      yield* processEvent(event);
    }
  }

  if (!sawChoiceEnvelope) {
    throw invalidOpenAIStream(context, "stream contained no choice envelope");
  }
  if (!sawFinishReason) {
    throw invalidOpenAIStream(context, "stream ended before a finish reason");
  }

  if (reasoningId) {
    yield { type: "reasoning-end", id: reasoningId };
  }

  const finishedWithToolCalls = isToolCallsFinishReason(finishReason);
  if (finishedWithToolCalls) {
    if (toolCalls.size === 0) {
      throw invalidOpenAIStream(context, "tool-call finish contained no tool calls");
    }
    for (const toolCall of toolCalls.values()) {
      const input = assertCompleteToolInput(toolCall, context);
      yield {
        type: "tool-call",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        input,
      };
    }
  } else if (
    toolCalls.size > 0 && !(context.recoverTruncatedToolInputs &&
      finishReason === "length" && Array.from(toolCalls.values()).every((call) => call.started))
  ) {
    throw invalidOpenAIStream(context, "stream ended with unfinished tool calls");
  }

  yield {
    type: "finish",
    finishReason,
    ...(usage ? { usage } : {}),
  };
}
