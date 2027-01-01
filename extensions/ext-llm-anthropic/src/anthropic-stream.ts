import {
  createClassifiedProviderStreamProtocolError,
  createClassifiedStreamRangeError,
  createStreamRetentionBudget,
  mergeUsage,
  parseSseChunk,
  ProviderOutputTruncatedError,
  ProviderOverloadedError,
  ProviderRateLimitError,
  ProviderRequestError,
  readGatewayBillingMode,
  readGatewayUsageCosts,
  readRecord,
  reserveStreamRetention,
  type RuntimeUsage,
  StreamFragmentBuffer,
  type StreamRetentionBudget,
  type StreamRetentionLimits,
  stringifyJsonValue,
} from "veryfront/internal/provider/shared";
import {
  type AnthropicProviderToolNameRegistry,
  isAnthropicProviderToolResultBlockType,
  parseAnthropicProviderToolUse,
  parseAnthropicServerToolResult,
} from "./anthropic-native-content.ts";
import { normalizeAnthropicCitation } from "./anthropic-citations.ts";

export {
  AnthropicServerToolResultError,
  parseAnthropicServerToolResult,
} from "./anthropic-native-content.ts";

type AnthropicOwnedParts = Generator<unknown, void, unknown>;

const anthropicEmptyParts = (function* (): AnthropicOwnedParts {})();
const anthropicGeneratorNext = anthropicEmptyParts.next;
const anthropicGeneratorReturn = anthropicEmptyParts.return;
const anthropicGeneratorThrow = anthropicEmptyParts.throw;
const applyAnthropicGeneratorOperation = Reflect.apply;

// Private synchronous generators preserve the original suspension points without
// adding promise boundaries or consulting mutable iterator protocol methods.
function advanceAnthropicOwnedParts(parts: AnthropicOwnedParts): IteratorResult<unknown, void> {
  return applyAnthropicGeneratorOperation(anthropicGeneratorNext, parts, []);
}

function throwAnthropicOwnedParts(parts: AnthropicOwnedParts, error: unknown): never {
  applyAnthropicGeneratorOperation(anthropicGeneratorThrow, parts, [error]);
  throw error;
}

function closeAnthropicOwnedParts(parts: AnthropicOwnedParts): void {
  applyAnthropicGeneratorOperation(anthropicGeneratorReturn, parts, []);
}

// Web timers use a signed 32-bit millisecond delay across the supported
// runtimes. Validate here because this extension is published independently
// and cannot rely on a private core utility subpath.
const MAX_PORTABLE_TIMER_DELAY_MS = 2_147_483_647;

function normalizeAnthropicTimerDurationMs(
  durationMs: number,
  optionName: string,
): number {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new RangeError(
      `${optionName} must be finite and between 0 and ${MAX_PORTABLE_TIMER_DELAY_MS} milliseconds`,
    );
  }
  const normalized = Math.ceil(durationMs);
  if (normalized > MAX_PORTABLE_TIMER_DELAY_MS) {
    throw new RangeError(
      `${optionName} must be finite and between 0 and ${MAX_PORTABLE_TIMER_DELAY_MS} milliseconds`,
    );
  }
  return normalized === 0 ? 0 : normalized;
}

type AnthropicStreamToolCallState = {
  id: string;
  name: string;
  input: StreamFragmentBuffer;
  inputBudget: StreamRetentionBudget;
  providerExecuted?: boolean;
};

type AnthropicStreamReasoningState = {
  id: string;
  signature?: string;
  redactedData?: string;
};

export type AnthropicStreamCompletion = {
  finishReason: string | { unified: string; raw: string } | null;
  rawStopReason?: string;
  rawContent: unknown[];
  usage?: RuntimeUsage;
};

type AnthropicStreamOptions = {
  clientToolUseTrailingUsageGraceMs?: number;
  clientToolUseTrailingUsageTimeoutMode?: "cancel" | "drain";
  clientToolUseTrailingUsageDrainTimeoutMs?: number;
  allowPostTerminalUsage?: boolean;
  providerLabel?: string;
  providerToolNamesById?: AnthropicProviderToolNameRegistry;
  onCompletion?: (completion: AnthropicStreamCompletion) => void;
};

type AnthropicStreamReadResult =
  | { kind: "chunk"; chunk: Uint8Array }
  | { kind: "done" }
  | { kind: "timeout"; readerMode: "cancel" | "drain" };

const CLIENT_TOOL_USE_FINISH_REASON = { unified: "tool-calls", raw: "tool_use" } as const;
const DEFAULT_CLIENT_TOOL_USE_TRAILING_USAGE_GRACE_MS = 100;
const DEFAULT_CLIENT_TOOL_USE_TRAILING_USAGE_DRAIN_TIMEOUT_MS = 15_000;
const MAX_ANTHROPIC_PARTIAL_JSON_BYTES = 1_048_576;
/**
 * Zero-byte partial_json deltas accepted per tool call. Non-empty deltas are
 * bounded only by {@link MAX_ANTHROPIC_PARTIAL_JSON_BYTES}: fine-grained tool
 * streaming sends dozens of deltas per second, so counting them would fail any
 * tool input that streams for longer than a couple of minutes.
 */
const MAX_ANTHROPIC_EMPTY_PARTIAL_JSON_DELTAS = 4_096;
const ANTHROPIC_TOOL_INPUT_LIMITS: StreamRetentionLimits = {
  maxBytes: MAX_ANTHROPIC_PARTIAL_JSON_BYTES,
  maxEmptyFragments: MAX_ANTHROPIC_EMPTY_PARTIAL_JSON_DELTAS,
};
const MAX_ANTHROPIC_SSE_EVENT_BYTES = 8_388_608;
const MAX_ANTHROPIC_SSE_REMAINDER_BYTES = 8_388_608;
export const MAX_ANTHROPIC_RETAINED_CONTENT_BYTES = 16_777_216;
/**
 * Structural values (content blocks, citations) and empty text or thinking
 * deltas accepted per stream. Non-empty deltas are bounded by bytes only.
 */
export const MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS = 8_192;

function invalidAnthropicStream(
  providerLabel: string,
  issue: string,
  cause?: unknown,
) {
  return createClassifiedProviderStreamProtocolError({
    provider: "anthropic",
    status: 200,
    message: `${providerLabel} request failed: invalid successful stream (${issue})`,
    retryable: false,
    ...(cause === undefined ? {} : { cause }),
  }, issue);
}

const UNPARSABLE_TOOL_INPUT_ISSUE = "tool call arguments were not valid JSON object text";

/**
 * Build the terminal error for a response the provider cut at the output token
 * limit. Fine-grained tool streaming does not guarantee valid `partial_json`
 * when `stop_reason` is `max_tokens`, so an unparsable tool input plus that
 * stop reason is a truncation, not a malformed stream.
 */
function truncatedAnthropicOutput(providerLabel: string): ProviderOutputTruncatedError {
  return new ProviderOutputTruncatedError({
    provider: "anthropic",
    status: 200,
    message:
      `${providerLabel} request failed: provider output truncated at the max output token limit (incomplete tool_use input)`,
    retryable: false,
  });
}

function readAnthropicStreamIndex(
  record: Record<string, unknown>,
  eventType: string,
  providerLabel: string,
): number {
  if (!Number.isSafeInteger(record.index) || (record.index as number) < 0) {
    throw invalidAnthropicStream(providerLabel, `${eventType} index was malformed`);
  }
  return record.index as number;
}

function appendAnthropicToolInput(
  toolCall: AnthropicStreamToolCallState,
  delta: string,
  isPartialJsonDelta = false,
): void {
  // An absent initial input serializes to "" and is not a streamed fragment.
  if (!isPartialJsonDelta && delta.length === 0) return;
  const overflow = reserveStreamRetention(toolCall.inputBudget, delta, ANTHROPIC_TOOL_INPUT_LIMITS);
  if (overflow === "empty-fragments") {
    throw createClassifiedStreamRangeError(
      `Anthropic partial_json exceeded ${MAX_ANTHROPIC_EMPTY_PARTIAL_JSON_DELTAS} empty fragments`,
    );
  }
  if (overflow === "bytes") {
    throw createClassifiedStreamRangeError(
      `Anthropic partial_json exceeded ${MAX_ANTHROPIC_PARTIAL_JSON_BYTES} UTF-8 bytes`,
    );
  }
  toolCall.input.append(delta);
}

function joinAnthropicToolInput(toolCall: AnthropicStreamToolCallState): string {
  return toolCall.input.toString();
}

class AnthropicRetainedContentBudget {
  readonly #budget = createStreamRetentionBudget();
  #items = 0;

  /**
   * Retain a structural value (content block, citation). Each one creates
   * state, so structural values are capped by count as well as by bytes.
   */
  retainItem(value: string, issue: string): void {
    if (this.#items >= MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS) {
      throw new RangeError(
        `Anthropic retained content exceeded ${MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS} items (${issue})`,
      );
    }
    this.#reserve(value, issue);
    this.#items++;
  }

  /**
   * Retain a streamed text or thinking delta. Deltas are bounded by bytes; only
   * empty deltas count toward the item limit, because the provider chooses how
   * finely it chunks a stream.
   */
  retainDelta(value: string, issue: string): void {
    this.#reserve(value, issue);
  }

  #reserve(value: string, issue: string): void {
    const overflow = reserveStreamRetention(this.#budget, value, {
      maxBytes: MAX_ANTHROPIC_RETAINED_CONTENT_BYTES,
      maxEmptyFragments: MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS,
    });
    if (overflow === "empty-fragments") {
      throw new RangeError(
        `Anthropic retained content exceeded ${MAX_ANTHROPIC_RETAINED_CONTENT_ITEMS} empty fragments (${issue})`,
      );
    }
    if (overflow === "bytes") {
      throw new RangeError(
        `Anthropic retained content exceeded ${MAX_ANTHROPIC_RETAINED_CONTENT_BYTES} UTF-8 bytes (${issue})`,
      );
    }
  }
}

class BoundedAnthropicSseParser {
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  readonly #providerLabel: string;
  #eventContent: Uint8Array = new Uint8Array(0);
  #eventContentBytes = 0;
  #eventLineCount = 0;
  #eventBytes = 0;
  #line: Uint8Array = new Uint8Array(0);
  #lineBytes = 0;
  #skipLineFeedAfterCarriageReturn = false;

  constructor(providerLabel: string) {
    this.#providerLabel = providerLabel;
  }

  push(chunk: Uint8Array): Array<unknown | "[DONE]"> {
    const events: Array<unknown | "[DONE]"> = [];
    let offset = 0;

    while (offset < chunk.byteLength) {
      if (this.#skipLineFeedAfterCarriageReturn) {
        this.#skipLineFeedAfterCarriageReturn = false;
        if (chunk[offset] === 10) {
          offset++;
          continue;
        }
      }

      let newlineIndex = -1;
      for (let index = offset; index < chunk.byteLength; index++) {
        if (chunk[index] === 10 || chunk[index] === 13) {
          newlineIndex = index;
          break;
        }
      }
      if (newlineIndex < 0) {
        this.#appendLineBytes(chunk.subarray(offset));
        this.#addEventBytes(chunk.byteLength - offset);
        break;
      }

      this.#appendLineBytes(chunk.subarray(offset, newlineIndex));
      this.#addEventBytes(newlineIndex - offset);
      const delimiter = chunk[newlineIndex];
      this.#addEventBytes(1);
      this.#skipLineFeedAfterCarriageReturn = delimiter === 13;
      offset = newlineIndex + 1;
      events.push(...this.#completeLine());
    }
    return events;
  }

  flush(): Array<unknown | "[DONE]"> {
    const events: Array<unknown | "[DONE]"> = [];
    this.#skipLineFeedAfterCarriageReturn = false;
    if (this.#lineBytes > 0) {
      this.#appendEventLine();
      this.#resetLine();
    }
    if (this.#eventBytes > 0 || this.#eventContentBytes > 0) {
      events.push(...this.#completeEvent());
    }
    return events;
  }

  #appendLineBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    if (bytes.byteLength > MAX_ANTHROPIC_SSE_REMAINDER_BYTES - this.#lineBytes) {
      throw createClassifiedStreamRangeError(
        `Anthropic SSE remainder exceeded ${MAX_ANTHROPIC_SSE_REMAINDER_BYTES} bytes`,
      );
    }
    const requiredBytes = this.#lineBytes + bytes.byteLength;
    this.#line = this.#growBuffer(
      this.#line,
      requiredBytes,
      MAX_ANTHROPIC_SSE_REMAINDER_BYTES,
    );
    this.#line.set(bytes, this.#lineBytes);
    this.#lineBytes += bytes.byteLength;
  }

  #addEventBytes(bytes: number): void {
    if (bytes > MAX_ANTHROPIC_SSE_EVENT_BYTES - this.#eventBytes) {
      throw createClassifiedStreamRangeError(
        `Anthropic SSE event exceeded ${MAX_ANTHROPIC_SSE_EVENT_BYTES} bytes`,
      );
    }
    this.#eventBytes += bytes;
  }

  #completeLine(): Array<unknown | "[DONE]"> {
    const events = this.#lineBytes === 0 ? this.#completeEvent() : [];
    if (this.#lineBytes > 0) {
      this.#appendEventLine();
    }
    this.#resetLine();
    return events;
  }

  #appendEventLine(): void {
    const separatorBytes = this.#eventLineCount > 0 ? 1 : 0;
    const requiredBytes = this.#eventContentBytes + separatorBytes + this.#lineBytes;
    this.#eventContent = this.#growBuffer(
      this.#eventContent,
      requiredBytes,
      MAX_ANTHROPIC_SSE_EVENT_BYTES,
    );
    if (separatorBytes > 0) {
      this.#eventContent[this.#eventContentBytes++] = 10;
    }
    this.#eventContent.set(this.#line.subarray(0, this.#lineBytes), this.#eventContentBytes);
    this.#eventContentBytes += this.#lineBytes;
    this.#eventLineCount++;
  }

  #growBuffer(buffer: Uint8Array, requiredBytes: number, maximumBytes: number): Uint8Array {
    if (buffer.byteLength >= requiredBytes) return buffer;
    let capacity = Math.min(maximumBytes, Math.max(1_024, buffer.byteLength * 2));
    while (capacity < requiredBytes) {
      capacity = Math.min(maximumBytes, capacity * 2);
    }
    const grown = new Uint8Array(capacity);
    grown.set(buffer);
    return grown;
  }

  #resetLine(): void {
    this.#lineBytes = 0;
  }

  #completeEvent(): Array<unknown | "[DONE]"> {
    let block: string;
    try {
      block = this.#decoder.decode(
        this.#eventContent.subarray(0, this.#eventContentBytes),
      );
    } catch {
      throw invalidAnthropicStream(
        this.#providerLabel,
        "SSE event was not valid UTF-8",
      );
    }
    this.#eventContentBytes = 0;
    this.#eventLineCount = 0;
    this.#eventBytes = 0;
    if (block.length === 0) return [];
    try {
      return parseSseChunk(`${block}\n\n`).events;
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw invalidAnthropicStream(
          this.#providerLabel,
          "SSE event contained malformed JSON",
        );
      }
      throw error;
    }
  }
}

function malformedAnthropicProviderToolResultIssue(blockType: string): string {
  if (blockType === "web_search_tool_result") return "web-search result block was malformed";
  if (blockType === "web_fetch_tool_result") return "web-fetch result block was malformed";
  return "provider tool-result content block was malformed";
}

function anthropicSseErrorStatus(type: string): number {
  switch (type) {
    case "authentication_error":
      return 401;
    case "billing_error":
      return 402;
    case "permission_error":
      return 403;
    case "not_found_error":
      return 404;
    case "request_too_large":
      return 413;
    case "api_error":
      return 500;
    default:
      return 400;
  }
}

function buildAnthropicSseError(record: Record<string, unknown>): Error {
  const error = readRecord(record.error) ?? record;
  const type = typeof error.type === "string" ? error.type : "unknown_error";

  if (type === "overloaded_error") {
    return new ProviderOverloadedError({
      provider: "anthropic",
      status: 529,
      message: "Anthropic stream failed: provider overloaded",
      retryable: true,
    });
  }
  if (type === "rate_limit_error") {
    return new ProviderRateLimitError({
      provider: "anthropic",
      status: 429,
      message: "Anthropic stream failed: rate limit exceeded",
      retryable: true,
    });
  }

  const status = anthropicSseErrorStatus(type);
  return new ProviderRequestError({
    provider: "anthropic",
    status,
    message: `Anthropic stream failed with status ${status}`,
    retryable: type === "api_error",
  });
}

function addOptionalTokenCount(
  left: number | undefined,
  right: number | undefined,
): number | undefined {
  if (left === undefined && right === undefined) {
    return undefined;
  }
  const sum = (left ?? 0) + (right ?? 0);
  return Number.isSafeInteger(sum) && sum >= 0 ? sum : undefined;
}

function addOptionalCost(
  left: number | undefined,
  right: number | undefined,
): number | undefined {
  if (left === undefined && right === undefined) {
    return undefined;
  }
  const sum = (left ?? 0) + (right ?? 0);
  return Number.isFinite(sum) && sum >= 0 ? sum : undefined;
}

function sanitizeUsage(usage: RuntimeUsage | undefined): RuntimeUsage | undefined {
  const sanitized = mergeUsage(undefined, usage);
  return sanitized && Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function combineAnthropicUsageLabel<T extends string>(
  left: T | undefined,
  right: T | undefined,
): T | "partial" | undefined {
  if (left === undefined) return right;
  if (right === undefined || left === right) return left;
  return "partial";
}

function combineCostSource(
  left: RuntimeUsage["costSource"],
  right: RuntimeUsage["costSource"],
): RuntimeUsage["costSource"] {
  return combineAnthropicUsageLabel(left, right);
}

function combineCaptureStatus(
  left: RuntimeUsage["usageCaptureStatus"],
  right: RuntimeUsage["usageCaptureStatus"],
): RuntimeUsage["usageCaptureStatus"] {
  return combineAnthropicUsageLabel(left, right);
}

function anthropicUsageTokenFields(
  sums: Pick<
    RuntimeUsage,
    | "inputTokens"
    | "outputTokens"
    | "totalTokens"
    | "cacheCreationInputTokens"
    | "cacheCreation1hInputTokens"
    | "cacheReadInputTokens"
    | "reasoningTokens"
    | "billableInputTokens"
    | "billableOutputTokens"
  >,
): RuntimeUsage {
  return {
    ...(sums.inputTokens === undefined ? {} : { inputTokens: sums.inputTokens }),
    ...(sums.outputTokens === undefined ? {} : { outputTokens: sums.outputTokens }),
    ...(sums.totalTokens === undefined ? {} : { totalTokens: sums.totalTokens }),
    ...(sums.cacheCreationInputTokens === undefined
      ? {}
      : { cacheCreationInputTokens: sums.cacheCreationInputTokens }),
    ...(sums.cacheCreation1hInputTokens === undefined
      ? {}
      : { cacheCreation1hInputTokens: sums.cacheCreation1hInputTokens }),
    ...(sums.cacheReadInputTokens === undefined
      ? {}
      : { cacheReadInputTokens: sums.cacheReadInputTokens }),
    ...(sums.cacheReadInputTokens === undefined
      ? {}
      : { cachedInputTokens: sums.cacheReadInputTokens }),
    ...(sums.reasoningTokens === undefined ? {} : { reasoningTokens: sums.reasoningTokens }),
    ...(sums.billableInputTokens === undefined
      ? {}
      : { billableInputTokens: sums.billableInputTokens }),
    ...(sums.billableOutputTokens === undefined
      ? {}
      : { billableOutputTokens: sums.billableOutputTokens }),
  };
}

function anthropicUsageCostFields(
  sums: Pick<
    RuntimeUsage,
    | "costUsd"
    | "providerInputCostUsd"
    | "providerOutputCostUsd"
    | "providerCostUsd"
    | "veryfrontInputChargeUsd"
    | "veryfrontOutputChargeUsd"
    | "veryfrontChargeUsd"
    | "veryfrontBilledUsd"
    | "costCredits"
  >,
): RuntimeUsage {
  return {
    // These four USD fields are internal provider costs. Customer-facing usage uses costCredits.
    ...(sums.costUsd === undefined ? {} : { costUsd: sums.costUsd }),
    ...(sums.providerInputCostUsd === undefined
      ? {}
      : { providerInputCostUsd: sums.providerInputCostUsd }),
    ...(sums.providerOutputCostUsd === undefined
      ? {}
      : { providerOutputCostUsd: sums.providerOutputCostUsd }),
    ...(sums.providerCostUsd === undefined ? {} : { providerCostUsd: sums.providerCostUsd }),
    // Deprecated customer USD fields are preserved for compatibility.
    ...(sums.veryfrontInputChargeUsd === undefined
      ? {}
      : { veryfrontInputChargeUsd: sums.veryfrontInputChargeUsd }),
    ...(sums.veryfrontOutputChargeUsd === undefined
      ? {}
      : { veryfrontOutputChargeUsd: sums.veryfrontOutputChargeUsd }),
    ...(sums.veryfrontChargeUsd === undefined
      ? {}
      : { veryfrontChargeUsd: sums.veryfrontChargeUsd }),
    ...(sums.veryfrontBilledUsd === undefined
      ? {}
      : { veryfrontBilledUsd: sums.veryfrontBilledUsd }),
    ...(sums.costCredits === undefined ? {} : { costCredits: sums.costCredits }),
  };
}

/** Add independently billed Anthropic attempts, such as pause_turn continuations. */
export function addAnthropicUsage(
  current: RuntimeUsage | undefined,
  next: RuntimeUsage | undefined,
): RuntimeUsage | undefined {
  const sanitizedCurrent = sanitizeUsage(current);
  const sanitizedNext = sanitizeUsage(next);
  if (!sanitizedCurrent) return sanitizedNext;
  if (!sanitizedNext) return sanitizedCurrent;

  const costSource = combineCostSource(sanitizedCurrent.costSource, sanitizedNext.costSource);
  const usageCaptureStatus = combineCaptureStatus(
    sanitizedCurrent.usageCaptureStatus,
    sanitizedNext.usageCaptureStatus,
  );
  const billingMode = sanitizedCurrent.billingMode === "deferred" ||
      sanitizedNext.billingMode === "deferred"
    ? "deferred"
    : sanitizedCurrent.billingMode ?? sanitizedNext.billingMode;
  const inputTokens = addOptionalTokenCount(
    sanitizedCurrent.inputTokens,
    sanitizedNext.inputTokens,
  );
  const outputTokens = addOptionalTokenCount(
    sanitizedCurrent.outputTokens,
    sanitizedNext.outputTokens,
  );
  const totalTokens = addOptionalTokenCount(
    sanitizedCurrent.totalTokens,
    sanitizedNext.totalTokens,
  );
  const cacheCreationInputTokens = addOptionalTokenCount(
    sanitizedCurrent.cacheCreationInputTokens,
    sanitizedNext.cacheCreationInputTokens,
  );
  // Each sanitized share is at most its own total, so the summed share stays
  // within the summed total; it is dropped when that total is not a token count.
  const cacheCreation1hInputTokens = cacheCreationInputTokens === undefined
    ? undefined
    : addOptionalTokenCount(
      sanitizedCurrent.cacheCreation1hInputTokens,
      sanitizedNext.cacheCreation1hInputTokens,
    );
  const cacheReadInputTokens = addOptionalTokenCount(
    sanitizedCurrent.cacheReadInputTokens,
    sanitizedNext.cacheReadInputTokens,
  );
  const reasoningTokens = addOptionalTokenCount(
    sanitizedCurrent.reasoningTokens,
    sanitizedNext.reasoningTokens,
  );
  const billableInputTokens = addOptionalTokenCount(
    sanitizedCurrent.billableInputTokens,
    sanitizedNext.billableInputTokens,
  );
  const billableOutputTokens = addOptionalTokenCount(
    sanitizedCurrent.billableOutputTokens,
    sanitizedNext.billableOutputTokens,
  );
  // Sum internal provider costs in USD independently of customer charges.
  const costUsd = addOptionalCost(
    sanitizedCurrent.costUsd,
    sanitizedNext.costUsd,
  );
  const providerInputCostUsd = addOptionalCost(
    sanitizedCurrent.providerInputCostUsd,
    sanitizedNext.providerInputCostUsd,
  );
  const providerOutputCostUsd = addOptionalCost(
    sanitizedCurrent.providerOutputCostUsd,
    sanitizedNext.providerOutputCostUsd,
  );
  const providerCostUsd = addOptionalCost(
    sanitizedCurrent.providerCostUsd,
    sanitizedNext.providerCostUsd,
  );
  // Sum deprecated customer USD fields for compatibility.
  const veryfrontInputChargeUsd = addOptionalCost(
    sanitizedCurrent.veryfrontInputChargeUsd,
    sanitizedNext.veryfrontInputChargeUsd,
  );
  const veryfrontOutputChargeUsd = addOptionalCost(
    sanitizedCurrent.veryfrontOutputChargeUsd,
    sanitizedNext.veryfrontOutputChargeUsd,
  );
  const veryfrontChargeUsd = addOptionalCost(
    sanitizedCurrent.veryfrontChargeUsd,
    sanitizedNext.veryfrontChargeUsd,
  );
  const veryfrontBilledUsd = addOptionalCost(
    sanitizedCurrent.veryfrontBilledUsd,
    sanitizedNext.veryfrontBilledUsd,
  );
  const costCredits = addOptionalCost(
    sanitizedCurrent.costCredits,
    sanitizedNext.costCredits,
  );

  const aggregate: RuntimeUsage = {
    ...anthropicUsageTokenFields({
      inputTokens,
      outputTokens,
      totalTokens,
      cacheCreationInputTokens,
      cacheCreation1hInputTokens,
      cacheReadInputTokens,
      reasoningTokens,
      billableInputTokens,
      billableOutputTokens,
    }),
    ...anthropicUsageCostFields({
      costUsd,
      providerInputCostUsd,
      providerOutputCostUsd,
      providerCostUsd,
      veryfrontInputChargeUsd,
      veryfrontOutputChargeUsd,
      veryfrontChargeUsd,
      veryfrontBilledUsd,
      costCredits,
    }),
    ...(costSource === undefined ? {} : { costSource }),
    ...(billingMode === undefined ? {} : { billingMode }),
    ...(usageCaptureStatus === undefined ? {} : { usageCaptureStatus }),
  };
  return Object.keys(aggregate).length > 0 ? aggregate : undefined;
}

function isEmptyRecord(value: unknown): value is Record<string, never> {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0,
  );
}

export function normalizeAnthropicFinishReason(
  raw: unknown,
): string | { unified: string; raw: string } | null {
  if (typeof raw !== "string") {
    return null;
  }

  switch (raw) {
    case "tool_use":
      return { unified: "tool-calls", raw };
    case "end_turn":
    case "stop_sequence":
      return { unified: "stop", raw };
    case "max_tokens":
      return { unified: "length", raw };
    default:
      return raw;
  }
}

/** Reads a valid Anthropic usage cost source, or `undefined` for anything else. */
function readAnthropicUsageCostSource(
  value: unknown,
): "gateway" | "missing" | "partial" | undefined {
  return value === "gateway" || value === "missing" || value === "partial" ? value : undefined;
}

/** Reads a valid Anthropic usage capture status, or `undefined` for anything else. */
function readAnthropicUsageCaptureStatus(
  value: unknown,
): "complete" | "partial" | "missing" | undefined {
  return value === "complete" || value === "partial" || value === "missing" ? value : undefined;
}

/** Sums two optional token counts, staying `undefined` only when both are. */
function sumAnthropicTokenCounts(
  inputTokens: number | undefined,
  outputTokens: number | undefined,
): number | undefined {
  return inputTokens === undefined && outputTokens === undefined
    ? undefined
    : (inputTokens ?? 0) + (outputTokens ?? 0);
}

export function extractAnthropicUsage(payload: unknown): RuntimeUsage | undefined {
  const record = readRecord(payload);
  const usage = readRecord(record?.usage);
  if (!usage) {
    return undefined;
  }

  const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
  const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
  const cacheCreationInputTokens = usage.cache_creation_input_tokens;
  const cacheCreation1hInputTokens = readRecord(usage.cache_creation)?.ephemeral_1h_input_tokens;
  const cacheReadInputTokens = usage.cache_read_input_tokens;
  const veryfront = readRecord(usage.veryfront);
  const costSource = readAnthropicUsageCostSource(veryfront?.cost_source);
  const billingMode = readGatewayBillingMode(veryfront?.billing_mode);
  const usageCaptureStatus = readAnthropicUsageCaptureStatus(veryfront?.usage_capture_status);

  return sanitizeUsage({
    inputTokens,
    outputTokens,
    totalTokens: sumAnthropicTokenCounts(inputTokens, outputTokens),
    ...(typeof cacheCreationInputTokens === "number" ? { cacheCreationInputTokens } : {}),
    ...(typeof cacheCreation1hInputTokens === "number" ? { cacheCreation1hInputTokens } : {}),
    ...(typeof cacheReadInputTokens === "number" ? { cacheReadInputTokens } : {}),
    ...(typeof veryfront?.billable_input_tokens === "number"
      ? { billableInputTokens: veryfront.billable_input_tokens }
      : {}),
    ...(typeof veryfront?.billable_output_tokens === "number"
      ? { billableOutputTokens: veryfront.billable_output_tokens }
      : {}),
    ...readGatewayUsageCosts(veryfront),
    ...(costSource !== undefined ? { costSource } : {}),
    ...(billingMode !== undefined ? { billingMode } : {}),
    ...(usageCaptureStatus !== undefined ? { usageCaptureStatus } : {}),
  });
}

function isToolCallsFinishReason(
  finishReason: string | { unified: string; raw: string } | null,
): boolean {
  return finishReason === "tool-calls" ||
    (typeof finishReason === "object" && finishReason?.unified === "tool-calls");
}

async function readStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs?: number,
  timeoutMode: "cancel" | "drain" = "cancel",
  drainTimeoutMs = DEFAULT_CLIENT_TOOL_USE_TRAILING_USAGE_DRAIN_TIMEOUT_MS,
): Promise<AnthropicStreamReadResult> {
  if (timeoutMs === undefined) {
    const read = await reader.read();
    return read.done ? { kind: "done" } : { kind: "chunk", chunk: read.value };
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const readPromise = reader.read().then((read): AnthropicStreamReadResult =>
    read.done ? { kind: "done" } : { kind: "chunk", chunk: read.value }
  );
  const timeoutPromise = new Promise<AnthropicStreamReadResult>((resolve) => {
    timeoutId = setTimeout(
      () => resolve({ kind: "timeout", readerMode: timeoutMode }),
      timeoutMs,
    );
  });

  try {
    const result = await Promise.race([readPromise, timeoutPromise]);
    if (result.kind === "timeout") {
      if (timeoutMode === "drain") {
        void drainStreamReaderAfterTimeout(reader, readPromise, drainTimeoutMs);
      } else {
        cancelStreamReader(
          reader,
          "Timed out waiting for trailing Anthropic tool-use usage metadata",
        );
      }
    }
    return result;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

function cancelStreamReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason: string,
): void {
  try {
    // Web Streams closes pending reads immediately, but a hostile underlying
    // source may return a never-settling cancellation promise. Cleanup must
    // not keep the consumer or timeout path waiting on that source.
    void reader.cancel(reason).catch(() => {
      // The upstream body may already be closed or canceled by the runtime.
    });
  } catch {
    // The upstream body may already be closed or canceled by the runtime.
  }
}

async function drainStreamReaderAfterTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  pendingRead: Promise<AnthropicStreamReadResult>,
  timeoutMs: number,
): Promise<void> {
  const timeoutId = setTimeout(() => {
    cancelStreamReader(
      reader,
      "Timed out draining trailing Anthropic tool-use usage metadata",
    );
  }, timeoutMs);

  try {
    const firstRead = await pendingRead;
    if (firstRead.kind === "done") {
      return;
    }

    while (true) {
      const read = await reader.read();
      if (read.done) {
        return;
      }
    }
  } catch {
    // The caller has already emitted a finish event; late drain failures should
    // not fail the completed tool turn.
  } finally {
    clearTimeout(timeoutId);
    reader.releaseLock();
  }
}

function assertAnthropicTrailingUsageTimeouts(
  trailingUsageGraceMs: number,
  trailingUsageDrainTimeoutMs: number,
): void {
  if (trailingUsageGraceMs === 0 || trailingUsageDrainTimeoutMs === 0) {
    throw new RangeError(
      "Anthropic trailing usage timeouts must be greater than zero",
    );
  }
}

export async function* streamAnthropicCompatibleParts(
  stream: ReadableStream<Uint8Array>,
  options: AnthropicStreamOptions = {},
): AsyncIterable<unknown> {
  const providerLabel = options.providerLabel ?? "anthropic";
  const sseParser = new BoundedAnthropicSseParser(providerLabel);
  const trailingUsageGraceMs = normalizeAnthropicTimerDurationMs(
    options.clientToolUseTrailingUsageGraceMs ??
      DEFAULT_CLIENT_TOOL_USE_TRAILING_USAGE_GRACE_MS,
    "clientToolUseTrailingUsageGraceMs",
  );
  const trailingUsageTimeoutMode = options.clientToolUseTrailingUsageTimeoutMode ?? "cancel";
  const trailingUsageDrainTimeoutMs = normalizeAnthropicTimerDurationMs(
    options.clientToolUseTrailingUsageDrainTimeoutMs ??
      DEFAULT_CLIENT_TOOL_USE_TRAILING_USAGE_DRAIN_TIMEOUT_MS,
    "clientToolUseTrailingUsageDrainTimeoutMs",
  );
  assertAnthropicTrailingUsageTimeouts(trailingUsageGraceMs, trailingUsageDrainTimeoutMs);
  const reader = stream.getReader();
  const allowPostTerminalUsage = options.allowPostTerminalUsage === true;
  const providerToolNamesById = options.providerToolNamesById ?? new Map<string, string>();
  let readerReleased = false;
  let sourceSettled = false;
  const toolCalls = new Map<number, AnthropicStreamToolCallState>();
  const reasoningBlocks = new Map<number, AnthropicStreamReasoningState>();
  const rawContentBlocks = new Map<number, Record<string, unknown>>();
  const rawTextChunks = new Map<number, StreamFragmentBuffer>();
  const rawThinkingChunks = new Map<number, StreamFragmentBuffer>();
  const retainedContentBudget = new AnthropicRetainedContentBudget();
  const openContentBlocks = new Set<number>();
  const seenContentBlocks = new Set<number>();
  const supportedContentBlocks = new Set<number>();
  let finishReason: string | { unified: string; raw: string } | null = null;
  let rawStopReason: string | undefined;
  let usage: RuntimeUsage | undefined;
  let completedClientToolUseStep = false;
  let clientToolUseIdleDeadlineMs: number | null = null;
  let clientToolUseTerminalDeadlineMs: number | null = null;
  let sawMessageStart = false;
  let sawMessageStop = false;
  let sawDoneMarker = false;
  let sawStopReason = false;
  let completedSupportedContentBlocks = 0;
  // A tool input that failed to parse is only classifiable once `stop_reason`
  // arrives in `message_delta`, which is always later than `content_block_stop`.
  let sawUnparsableToolInput = false;

  const resolveDeferredToolInputFailure = ():
    | ProviderOutputTruncatedError
    | ProviderRequestError
    | undefined => {
    if (!sawUnparsableToolInput) return undefined;
    return rawStopReason === "max_tokens"
      ? truncatedAnthropicOutput(providerLabel)
      : invalidAnthropicStream(providerLabel, UNPARSABLE_TOOL_INPUT_ISSUE);
  };

  const mergeRecordUsage = (record: Record<string, unknown>) => {
    usage = mergeUsage(usage, extractAnthropicUsage(record));
  };

  let awaitingTruncatedToolStopReason = false;

  const assertMessageDeltaSequence = (
    delta: Record<string, unknown> | undefined,
    record: Record<string, unknown>,
  ): void => {
    if (
      !sawMessageStart || openContentBlocks.size > 0 ||
      reasoningBlocks.size > 0 || toolCalls.size > 0
    ) {
      // Vertex can omit content_block_stop when max_tokens cuts off tool input.
      // Report truncation without parsing or dispatching the unfinished tool.
      if (
        sawMessageStart && !sawStopReason && !sawMessageStop && !sawDoneMarker &&
        delta && reasoningBlocks.size === 0 &&
        openContentBlocks.size > 0 &&
        [...openContentBlocks].every((index) => toolCalls.has(index))
      ) {
        if (delta.stop_reason === "max_tokens") throw truncatedAnthropicOutput(providerLabel);
        if (Object.keys(delta).length === 0 && readRecord(record.usage)) {
          awaitingTruncatedToolStopReason = true;
          return;
        }
      }
      throw invalidAnthropicStream(providerLabel, "message_delta was out of sequence");
    }
  };

  const applyTrailingStopReason = (delta: Record<string, unknown>): void => {
    if (
      delta.stop_reason !== undefined &&
      delta.stop_reason !== null &&
      (typeof delta.stop_reason !== "string" || delta.stop_reason.length === 0)
    ) {
      throw invalidAnthropicStream(providerLabel, "message stop reason was malformed");
    }
    if (typeof delta.stop_reason === "string") {
      if (sawStopReason) {
        throw invalidAnthropicStream(providerLabel, "message stop reason was repeated");
      }
      sawStopReason = true;
      rawStopReason = delta.stop_reason;
      finishReason = normalizeAnthropicFinishReason(delta.stop_reason);
    }
  };

  const assertTrailingTerminalMarker = (messageStop: boolean): void => {
    if (
      sawDoneMarker ||
      (messageStop && sawMessageStop) ||
      !sawMessageStart ||
      !sawStopReason ||
      openContentBlocks.size > 0 ||
      reasoningBlocks.size > 0 ||
      toolCalls.size > 0
    ) {
      throw invalidAnthropicStream(
        providerLabel,
        messageStop ? "message_stop was out of sequence" : "terminal marker was out of sequence",
      );
    }
  };

  const applyTrailingLifecycleEvent = (event: unknown | "[DONE]") => {
    if (event === "[DONE]") {
      assertTrailingTerminalMarker(false);
      sawDoneMarker = true;
      return;
    }

    const record = readRecord(event);
    const eventType = typeof record?.type === "string" && record.type.length > 0
      ? record.type
      : undefined;
    if (!record || !eventType) {
      throw invalidAnthropicStream(providerLabel, "trailing event type was missing");
    }
    if (eventType === "error") {
      throw buildAnthropicSseError(record);
    }
    if (eventType === "ping") {
      return;
    }
    if (eventType === "message_stop") {
      assertTrailingTerminalMarker(true);
      sawMessageStop = true;
      return;
    }
    if (eventType !== "message_delta") {
      throw invalidAnthropicStream(
        providerLabel,
        "trailing event was not a usage-bearing lifecycle event",
      );
    }

    const delta = readRecord(record.delta);
    if (!delta) {
      throw invalidAnthropicStream(providerLabel, "message delta was malformed");
    }
    if (sawMessageStop || sawDoneMarker) {
      if (
        !allowPostTerminalUsage ||
        Object.keys(delta).length > 0 ||
        !readRecord(record.usage)
      ) {
        throw invalidAnthropicStream(
          providerLabel,
          "event followed the terminal message_stop",
        );
      }
      mergeRecordUsage(record);
      return;
    }
    assertMessageDeltaSequence(delta, record);
    applyTrailingStopReason(delta);
    mergeRecordUsage(record);
  };

  const mergeTrailingBufferUsage = () => {
    for (const event of sseParser.flush()) {
      applyTrailingLifecycleEvent(event);
    }
  };

  const getClientToolUseReadTimeoutMs = () => {
    if (
      !completedClientToolUseStep ||
      toolCalls.size > 0 ||
      reasoningBlocks.size > 0 ||
      openContentBlocks.size > 0
    ) {
      return undefined;
    }

    const deadline = isToolCallsFinishReason(finishReason)
      ? clientToolUseTerminalDeadlineMs
      : clientToolUseIdleDeadlineMs;
    return deadline === null ? undefined : Math.max(1, deadline - Date.now());
  };

  const validateCompletion = () => {
    if (!sawMessageStart) {
      throw invalidAnthropicStream(providerLabel, "stream contained no provider envelope");
    }
    const deferredToolInputFailure = resolveDeferredToolInputFailure();
    if (deferredToolInputFailure) {
      throw deferredToolInputFailure;
    }
    if (
      openContentBlocks.size > 0 ||
      reasoningBlocks.size > 0 ||
      toolCalls.size > 0
    ) {
      throw invalidAnthropicStream(providerLabel, "stream ended with unfinished content blocks");
    }
    if (completedSupportedContentBlocks === 0 && seenContentBlocks.size > 0) {
      throw invalidAnthropicStream(providerLabel, "stream contained no supported content blocks");
    }
    if (!sawStopReason && !completedClientToolUseStep) {
      throw invalidAnthropicStream(providerLabel, "stream ended before a stop reason");
    }
    if (!sawMessageStop && !sawDoneMarker && !completedClientToolUseStep) {
      throw invalidAnthropicStream(providerLabel, "stream ended before a terminal marker");
    }
  };

  const buildFinishPart = () => ({
    type: "finish",
    finishReason: finishReason ??
      (completedClientToolUseStep ? CLIENT_TOOL_USE_FINISH_REASON : null),
    ...(usage ? { usage } : {}),
  });

  const notifyCompletion = () => {
    options.onCompletion?.({
      finishReason: finishReason ??
        (completedClientToolUseStep ? CLIENT_TOOL_USE_FINISH_REASON : null),
      ...(rawStopReason === undefined ? {} : { rawStopReason }),
      rawContent: [...rawContentBlocks.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, block]) => block),
      ...(usage ? { usage } : {}),
    });
  };

  function prepareAnthropicContentStart(
    record: Record<string, unknown>,
    eventType: string,
  ): { index: number; contentBlock: Record<string, unknown>; blockType: string } {
    if (!sawMessageStart || sawStopReason) {
      throw invalidAnthropicStream(
        providerLabel,
        "content_block_start was out of sequence",
      );
    }
    const index = readAnthropicStreamIndex(record, eventType, providerLabel);
    const contentBlock = readRecord(record.content_block);
    const blockType = typeof contentBlock?.type === "string" && contentBlock.type.length > 0
      ? contentBlock.type
      : undefined;
    if (!contentBlock || !blockType) {
      throw invalidAnthropicStream(
        providerLabel,
        "content_block_start content block was malformed",
      );
    }
    if (seenContentBlocks.has(index)) {
      throw invalidAnthropicStream(providerLabel, "content block index was reused");
    }
    seenContentBlocks.add(index);
    openContentBlocks.add(index);
    clientToolUseIdleDeadlineMs = null;
    clientToolUseTerminalDeadlineMs = null;
    try {
      retainedContentBudget.retainItem(
        stringifyJsonValue(contentBlock),
        "content block",
      );
    } catch (error) {
      if (error instanceof RangeError) {
        throw invalidAnthropicStream(providerLabel, error.message, error);
      }
      throw invalidAnthropicStream(
        providerLabel,
        "content block could not be retained safely",
      );
    }
    rawContentBlocks.set(index, { ...contentBlock });

    return { index, contentBlock, blockType };
  }

  function* emitAnthropicTextStart(
    index: number,
    contentBlock: Record<string, unknown>,
  ): AnthropicOwnedParts {
    if (typeof contentBlock.text !== "string") {
      throw invalidAnthropicStream(providerLabel, "text content block was malformed");
    }
    supportedContentBlocks.add(index);
    rawTextChunks.set(index, new StreamFragmentBuffer(contentBlock.text));
    if (contentBlock.text.length > 0) {
      yield { type: "text-delta", delta: contentBlock.text };
    }
  }

  function* emitAnthropicThinkingStart(
    index: number,
    contentBlock: Record<string, unknown>,
  ): AnthropicOwnedParts {
    if (
      (contentBlock.thinking !== undefined &&
        typeof contentBlock.thinking !== "string") ||
      (contentBlock.signature !== undefined &&
        typeof contentBlock.signature !== "string")
    ) {
      throw invalidAnthropicStream(providerLabel, "thinking content block was malformed");
    }
    supportedContentBlocks.add(index);
    const reasoningId = `thinking-${index}`;
    reasoningBlocks.set(index, {
      id: reasoningId,
      ...(typeof contentBlock.signature === "string" ? { signature: contentBlock.signature } : {}),
    });
    rawThinkingChunks.set(index, new StreamFragmentBuffer(contentBlock.thinking ?? ""));
    yield {
      type: "reasoning-start",
      id: reasoningId,
    };

    if (typeof contentBlock?.thinking === "string" && contentBlock.thinking.length > 0) {
      yield {
        type: "reasoning-delta",
        id: reasoningId,
        delta: contentBlock.thinking,
      };
    }
  }

  function* emitAnthropicRedactedThinkingStart(
    index: number,
    contentBlock: Record<string, unknown>,
  ): AnthropicOwnedParts {
    if (typeof contentBlock.data !== "string" || contentBlock.data.length === 0) {
      throw invalidAnthropicStream(
        providerLabel,
        "redacted thinking content block was malformed",
      );
    }
    supportedContentBlocks.add(index);
    const reasoningId = `thinking-${index}`;
    reasoningBlocks.set(index, {
      id: reasoningId,
      redactedData: contentBlock.data,
    });
    yield {
      type: "reasoning-start",
      id: reasoningId,
    };
  }

  function* emitAnthropicToolStart(
    index: number,
    contentBlock: Record<string, unknown>,
  ): AnthropicOwnedParts {
    if (
      typeof contentBlock.id !== "string" ||
      contentBlock.id.length === 0 ||
      typeof contentBlock.name !== "string" ||
      contentBlock.name.length === 0 ||
      (contentBlock.input !== undefined && !readRecord(contentBlock.input))
    ) {
      throw invalidAnthropicStream(providerLabel, "tool-use content block was malformed");
    }
    supportedContentBlocks.add(index);
    const current: AnthropicStreamToolCallState = {
      id: contentBlock.id,
      name: contentBlock.name,
      input: new StreamFragmentBuffer(),
      inputBudget: createStreamRetentionBudget(),
    };

    toolCalls.set(index, current);
    clientToolUseIdleDeadlineMs = null;
    clientToolUseTerminalDeadlineMs = null;
    yield {
      type: "tool-input-start",
      id: current.id,
      toolName: current.name,
    };

    const initialInput = contentBlock.input;
    if (initialInput !== undefined && !isEmptyRecord(initialInput)) {
      const serializedInput = stringifyJsonValue(initialInput);
      appendAnthropicToolInput(current, serializedInput);
      yield {
        type: "tool-input-delta",
        id: current.id,
        delta: serializedInput,
      };
    }
  }

  function* emitAnthropicProviderToolStart(
    index: number,
    contentBlock: Record<string, unknown>,
  ): AnthropicOwnedParts {
    const providerToolUse = parseAnthropicProviderToolUse(contentBlock);
    if (
      !providerToolUse ||
      providerToolNamesById.has(providerToolUse.toolCallId)
    ) {
      throw invalidAnthropicStream(
        providerLabel,
        "provider tool-use content block was malformed",
      );
    }
    providerToolNamesById.set(
      providerToolUse.toolCallId,
      providerToolUse.toolName,
    );
    supportedContentBlocks.add(index);
    const current: AnthropicStreamToolCallState = {
      id: providerToolUse.toolCallId,
      name: providerToolUse.toolName,
      input: new StreamFragmentBuffer(),
      inputBudget: createStreamRetentionBudget(),
      providerExecuted: true,
    };
    toolCalls.set(index, current);
    yield {
      type: "tool-input-start",
      id: current.id,
      toolName: current.name,
      providerExecuted: true,
    };

    if (!isEmptyRecord(providerToolUse.input)) {
      const serializedInput = stringifyJsonValue(providerToolUse.input);
      appendAnthropicToolInput(current, serializedInput);
      yield {
        type: "tool-input-delta",
        id: current.id,
        delta: serializedInput,
      };
    }
  }

  function* emitAnthropicProviderToolResult(
    index: number,
    contentBlock: Record<string, unknown>,
    blockType: string,
  ): AnthropicOwnedParts {
    const parsedResult = parseAnthropicServerToolResult(
      contentBlock,
      providerToolNamesById,
    );
    if (!parsedResult) {
      const issue = malformedAnthropicProviderToolResultIssue(blockType);
      throw invalidAnthropicStream(
        providerLabel,
        issue,
      );
    }
    providerToolNamesById.delete(parsedResult.toolCallId);
    supportedContentBlocks.add(index);
    yield parsedResult.isError === true
      ? {
        type: "tool-error",
        toolCallId: parsedResult.toolCallId,
        toolName: parsedResult.toolName,
        error: parsedResult.result,
        isError: true,
        providerExecuted: true,
      }
      : {
        type: "tool-result",
        ...parsedResult,
        providerExecuted: true,
      };
  }

  function createAnthropicContentStart(
    record: Record<string, unknown>,
    eventType: string,
  ): AnthropicOwnedParts {
    const { index, contentBlock, blockType } = prepareAnthropicContentStart(record, eventType);
    if (blockType === "text") return emitAnthropicTextStart(index, contentBlock);
    if (blockType === "thinking") return emitAnthropicThinkingStart(index, contentBlock);
    if (blockType === "redacted_thinking") {
      return emitAnthropicRedactedThinkingStart(index, contentBlock);
    }
    if (blockType === "tool_use") return emitAnthropicToolStart(index, contentBlock);
    if (blockType === "server_tool_use" || blockType === "mcp_tool_use") {
      return emitAnthropicProviderToolStart(index, contentBlock);
    }
    if (isAnthropicProviderToolResultBlockType(blockType)) {
      return emitAnthropicProviderToolResult(index, contentBlock, blockType);
    }
    throw invalidAnthropicStream(providerLabel, "unsupported content block type");
  }

  function prepareAnthropicContentDelta(
    record: Record<string, unknown>,
    eventType: string,
  ): { index: number; delta: Record<string, unknown>; deltaType: string } {
    const index = readAnthropicStreamIndex(record, eventType, providerLabel);
    if (!openContentBlocks.has(index)) {
      throw invalidAnthropicStream(
        providerLabel,
        "content block delta referenced an unopened block",
      );
    }
    const delta = readRecord(record.delta);
    const deltaType = typeof delta?.type === "string" && delta.type.length > 0
      ? delta.type
      : undefined;
    if (!delta || !deltaType) {
      throw invalidAnthropicStream(providerLabel, "content block delta was malformed");
    }

    return { index, delta, deltaType };
  }

  function* emitAnthropicTextDelta(
    index: number,
    delta: Record<string, unknown>,
  ): AnthropicOwnedParts {
    if (typeof delta.text !== "string") {
      throw invalidAnthropicStream(providerLabel, "text delta was malformed");
    }
    const rawBlock = rawContentBlocks.get(index);
    if (!rawBlock || rawBlock.type !== "text") {
      throw invalidAnthropicStream(
        providerLabel,
        "text delta did not match its content block",
      );
    }
    const chunks = rawTextChunks.get(index);
    if (!chunks) {
      throw invalidAnthropicStream(
        providerLabel,
        "text delta retention state was missing",
      );
    }
    try {
      retainedContentBudget.retainDelta(delta.text, "text delta");
    } catch (error) {
      throw invalidAnthropicStream(
        providerLabel,
        error instanceof Error ? error.message : "text retention budget was exceeded",
        error,
      );
    }
    chunks.append(delta.text);
    if (delta.text.length > 0) {
      yield { type: "text-delta", delta: delta.text };
    }
  }

  function* emitAnthropicThinkingDelta(
    index: number,
    delta: Record<string, unknown>,
  ): AnthropicOwnedParts {
    if (typeof delta.thinking !== "string") {
      throw invalidAnthropicStream(providerLabel, "thinking delta was malformed");
    }
    const current = reasoningBlocks.get(index);
    if (!current) {
      throw invalidAnthropicStream(
        providerLabel,
        "thinking delta did not match its content block",
      );
    }

    const rawBlock = rawContentBlocks.get(index);
    const chunks = rawThinkingChunks.get(index);
    if (!rawBlock || !chunks) {
      throw invalidAnthropicStream(
        providerLabel,
        "thinking delta retention state was missing",
      );
    }
    try {
      retainedContentBudget.retainDelta(delta.thinking, "thinking delta");
    } catch (error) {
      throw invalidAnthropicStream(
        providerLabel,
        error instanceof Error ? error.message : "thinking retention budget was exceeded",
        error,
      );
    }
    chunks.append(delta.thinking);
    if (delta.thinking.length > 0) {
      yield {
        type: "reasoning-delta",
        id: current.id,
        delta: delta.thinking,
      };
    }
  }

  function applyAnthropicSignatureDelta(index: number, delta: Record<string, unknown>): void {
    if (typeof delta.signature !== "string") {
      throw invalidAnthropicStream(providerLabel, "signature delta was malformed");
    }
    const current = reasoningBlocks.get(index);
    if (!current) {
      throw invalidAnthropicStream(
        providerLabel,
        "signature delta did not match its content block",
      );
    }
    current.signature = delta.signature;
    const rawBlock = rawContentBlocks.get(index);
    if (rawBlock) rawBlock.signature = delta.signature;
  }

  function applyAnthropicCitationDelta(
    index: number,
    citation: Record<string, unknown> | undefined,
  ): void {
    if (!citation || !normalizeAnthropicCitation(citation)) {
      throw invalidAnthropicStream(providerLabel, "citation delta was malformed");
    }
    const rawBlock = rawContentBlocks.get(index);
    if (!rawBlock || rawBlock.type !== "text") {
      throw invalidAnthropicStream(
        providerLabel,
        "citation delta did not match its content block",
      );
    }
    const citations = Array.isArray(rawBlock.citations) ? rawBlock.citations : [];
    try {
      retainedContentBudget.retainItem(
        stringifyJsonValue(citation),
        "citation delta",
      );
    } catch (error) {
      throw invalidAnthropicStream(
        providerLabel,
        error instanceof Error ? error.message : "citation retention budget was exceeded",
        error,
      );
    }
    citations.push(citation);
    rawBlock.citations = citations;
  }

  function* emitAnthropicToolInputDelta(
    index: number,
    delta: Record<string, unknown>,
  ): AnthropicOwnedParts {
    if (typeof delta.partial_json !== "string") {
      throw invalidAnthropicStream(providerLabel, "tool-input delta was malformed");
    }
    const current = toolCalls.get(index);
    if (!current) {
      throw invalidAnthropicStream(
        providerLabel,
        "tool-input delta did not match its content block",
      );
    }

    appendAnthropicToolInput(current, delta.partial_json, true);
    yield {
      type: "tool-input-delta",
      id: current.id,
      delta: delta.partial_json,
    };
  }

  function createAnthropicContentDelta(
    record: Record<string, unknown>,
    eventType: string,
  ): AnthropicOwnedParts | undefined {
    const { index, delta, deltaType } = prepareAnthropicContentDelta(record, eventType);
    if (deltaType === "text_delta") return emitAnthropicTextDelta(index, delta);
    if (deltaType === "thinking_delta") return emitAnthropicThinkingDelta(index, delta);
    if (deltaType === "signature_delta") {
      applyAnthropicSignatureDelta(index, delta);
      return undefined;
    }
    const citation = readRecord(delta?.citation);
    if (deltaType === "citations_delta") {
      applyAnthropicCitationDelta(index, citation);
      return undefined;
    }
    if (deltaType === "input_json_delta") return emitAnthropicToolInputDelta(index, delta);
    throw invalidAnthropicStream(providerLabel, "unsupported content block delta type");
  }

  function prepareAnthropicContentStop(
    record: Record<string, unknown>,
    eventType: string,
  ): {
    index: number;
    rawBlock: Record<string, unknown> | undefined;
    reasoning: AnthropicStreamReasoningState | undefined;
  } {
    const index = readAnthropicStreamIndex(record, eventType, providerLabel);
    if (!openContentBlocks.delete(index)) {
      throw invalidAnthropicStream(
        providerLabel,
        "content block stop referenced an unopened block",
      );
    }
    if (supportedContentBlocks.delete(index)) {
      completedSupportedContentBlocks++;
    }
    const rawBlock = rawContentBlocks.get(index);
    const textChunks = rawTextChunks.get(index);
    if (rawBlock && textChunks) {
      rawBlock.text = textChunks.toString();
      rawTextChunks.delete(index);
    }
    const thinkingChunks = rawThinkingChunks.get(index);
    if (rawBlock && thinkingChunks) {
      rawBlock.thinking = thinkingChunks.toString();
      rawThinkingChunks.delete(index);
    }
    const reasoning = reasoningBlocks.get(index);

    return { index, rawBlock, reasoning };
  }

  function* emitAnthropicReasoningEnd(
    index: number,
    reasoning: AnthropicStreamReasoningState,
  ): AnthropicOwnedParts {
    yield {
      type: "reasoning-end",
      id: reasoning.id,
      ...(reasoning.signature ? { signature: reasoning.signature } : {}),
      ...(reasoning.redactedData ? { redactedData: reasoning.redactedData } : {}),
    };
    reasoningBlocks.delete(index);
  }

  function parseAnthropicStoppedToolInput(
    index: number,
    current: AnthropicStreamToolCallState,
    rawBlock: Record<string, unknown> | undefined,
  ): string | undefined {
    const input = joinAnthropicToolInput(current) || "{}";
    let parsedInput: Record<string, unknown>;
    try {
      const parsed = JSON.parse(input) as unknown;
      const parsedRecord = readRecord(parsed);
      if (!parsedRecord) {
        throw new TypeError("tool input was not an object");
      }
      parsedInput = parsedRecord;
    } catch {
      // Defer: `stop_reason` decides whether this is a truncated response
      // or a malformed stream, and it only arrives in `message_delta`.
      // Drop the block so no partial tool call reaches the caller or a
      // replay checkpoint, where a `tool_use` without a `tool_result`
      // would invalidate the next provider request.
      sawUnparsableToolInput = true;
      toolCalls.delete(index);
      rawContentBlocks.delete(index);
      return undefined;
    }

    if (rawBlock) rawBlock.input = parsedInput;

    return input;
  }

  function* emitAnthropicToolCall(
    index: number,
    current: AnthropicStreamToolCallState,
    input: string,
  ): AnthropicOwnedParts {
    yield {
      type: "tool-call",
      toolCallId: current.id,
      toolName: current.name,
      input,
      ...(current.providerExecuted ? { providerExecuted: true } : {}),
    };
    if (!current.providerExecuted) {
      completedClientToolUseStep = true;
      clientToolUseIdleDeadlineMs = null;
    }
    toolCalls.delete(index);
  }

  function createAnthropicContentStop(
    record: Record<string, unknown>,
    eventType: string,
  ): AnthropicOwnedParts | undefined {
    const { index, rawBlock, reasoning } = prepareAnthropicContentStop(record, eventType);
    if (reasoning) return emitAnthropicReasoningEnd(index, reasoning);
    const current = toolCalls.get(index);
    if (!current) {
      return undefined;
    }
    if (sawUnparsableToolInput) {
      // The stream is already going to throw once `stop_reason` arrives.
      // Before the deferral the first unparsable input threw right here,
      // so no later tool call was ever yielded; keep that guarantee so a
      // consumer can never dispatch a tool call from a doomed turn.
      toolCalls.delete(index);
      rawContentBlocks.delete(index);
      return undefined;
    }
    const input = parseAnthropicStoppedToolInput(index, current, rawBlock);
    if (input === undefined) return undefined;
    return emitAnthropicToolCall(index, current, input);
  }

  function applyAnthropicMessageStart(record: Record<string, unknown>): void {
    if (
      sawMessageStart ||
      seenContentBlocks.size > 0 ||
      sawStopReason
    ) {
      throw invalidAnthropicStream(providerLabel, "message_start was out of sequence");
    }
    const message = readRecord(record.message);
    if (!message) {
      throw invalidAnthropicStream(providerLabel, "message_start message was malformed");
    }
    sawMessageStart = true;
    mergeRecordUsage(message);
  }

  function applyAnthropicMessageDelta(record: Record<string, unknown>): void {
    const delta = readRecord(record.delta);
    assertMessageDeltaSequence(delta, record);
    if (!delta) {
      throw invalidAnthropicStream(providerLabel, "message delta was malformed");
    }
    if (
      delta.stop_reason !== undefined &&
      delta.stop_reason !== null &&
      (typeof delta.stop_reason !== "string" || delta.stop_reason.length === 0)
    ) {
      throw invalidAnthropicStream(providerLabel, "message stop reason was malformed");
    }
    if (typeof delta.stop_reason === "string") {
      if (sawStopReason) {
        throw invalidAnthropicStream(providerLabel, "message stop reason was repeated");
      }
      rawStopReason = delta.stop_reason;
      sawStopReason = true;
    }
    const normalizedFinishReason = normalizeAnthropicFinishReason(delta.stop_reason);
    if (normalizedFinishReason) {
      finishReason = normalizedFinishReason;
    }
    // Only decide once a stop reason has actually arrived. A usage-only
    // message_delta carries no stop_reason, and resolving here would
    // classify the deferred failure as a malformed stream before the
    // later delta that says max_tokens -- turning the truncation this
    // change exists to identify back into the generic error.
    if (sawStopReason) {
      const deferredToolInputFailure = resolveDeferredToolInputFailure();
      if (deferredToolInputFailure) {
        throw deferredToolInputFailure;
      }
    }
  }

  function applyAnthropicMessageStop(): void {
    if (
      !sawMessageStart ||
      !sawStopReason ||
      openContentBlocks.size > 0 ||
      reasoningBlocks.size > 0 ||
      toolCalls.size > 0
    ) {
      throw invalidAnthropicStream(providerLabel, "message_stop was out of sequence");
    }
    sawMessageStop = true;
  }

  function createAnthropicEventParts(event: unknown): AnthropicOwnedParts | undefined {
    if (event === "[DONE]") {
      applyTrailingLifecycleEvent(event);
      return undefined;
    }

    const record = readRecord(event);
    if (!record) {
      throw invalidAnthropicStream(providerLabel, "event was not an object");
    }
    const eventType = typeof record.type === "string" && record.type.length > 0
      ? record.type
      : undefined;
    if (!eventType) {
      throw invalidAnthropicStream(providerLabel, "event type was missing");
    }

    if (sawMessageStop || sawDoneMarker) {
      applyTrailingLifecycleEvent(event);
      return undefined;
    }
    if (
      awaitingTruncatedToolStopReason && eventType !== "message_delta" && eventType !== "ping" &&
      eventType !== "error"
    ) {
      throw invalidAnthropicStream(providerLabel, "content followed an open-tool usage delta");
    }
    mergeRecordUsage(record);

    if (eventType === "error") {
      throw buildAnthropicSseError(record);
    }

    if (eventType === "message_start") {
      applyAnthropicMessageStart(record);
      return undefined;
    }

    if (eventType === "content_block_start") return createAnthropicContentStart(record, eventType);

    if (eventType === "content_block_delta") return createAnthropicContentDelta(record, eventType);

    if (eventType === "content_block_stop") return createAnthropicContentStop(record, eventType);

    if (eventType === "message_delta") {
      applyAnthropicMessageDelta(record);
      return undefined;
    }

    if (eventType === "message_stop") {
      applyAnthropicMessageStop();
      return undefined;
    }

    if (eventType === "ping") {
      return undefined;
    }
    throw invalidAnthropicStream(
      providerLabel,
      "unsupported event type",
    );
  }

  function* processAnthropicEvents(events: unknown[]): AnthropicOwnedParts {
    for (const event of events) {
      const parts = createAnthropicEventParts(event);
      if (!parts) continue;
      try {
        let part = advanceAnthropicOwnedParts(parts);
        while (!part.done) {
          yield part.value;
          part = advanceAnthropicOwnedParts(parts);
        }
      } catch (error) {
        throwAnthropicOwnedParts(parts, error);
      } finally {
        closeAnthropicOwnedParts(parts);
      }
    }
  }

  function updateAnthropicClientToolDeadline(): void {
    if (
      completedClientToolUseStep &&
      toolCalls.size === 0 &&
      reasoningBlocks.size === 0 &&
      openContentBlocks.size === 0
    ) {
      if (isToolCallsFinishReason(finishReason)) {
        clientToolUseIdleDeadlineMs = null;
        clientToolUseTerminalDeadlineMs ??= Date.now() + trailingUsageGraceMs;
      } else {
        clientToolUseIdleDeadlineMs ??= Date.now() + trailingUsageGraceMs;
      }
    } else {
      clientToolUseIdleDeadlineMs = null;
      clientToolUseTerminalDeadlineMs = null;
    }
  }

  function releaseAnthropicStreamReader(): void {
    if (!readerReleased) {
      if (!sourceSettled) {
        cancelStreamReader(reader, "Anthropic stream consumer returned before completion");
      }
      reader.releaseLock();
    }
  }

  try {
    while (true) {
      const read = await readStreamChunk(
        reader,
        getClientToolUseReadTimeoutMs(),
        trailingUsageTimeoutMode,
        trailingUsageDrainTimeoutMs,
      );
      if (read.kind === "timeout") {
        sourceSettled = true;
        readerReleased = read.readerMode === "drain";
        mergeTrailingBufferUsage();
        validateCompletion();
        finishReason ??= CLIENT_TOOL_USE_FINISH_REASON;
        notifyCompletion();
        yield buildFinishPart();
        return;
      }

      const reachedEndOfStream = read.kind === "done";
      if (reachedEndOfStream) {
        sourceSettled = true;
      }

      const events = reachedEndOfStream ? sseParser.flush() : sseParser.push(read.chunk);
      const eventParts = processAnthropicEvents(events);
      try {
        let part = advanceAnthropicOwnedParts(eventParts);
        while (!part.done) {
          yield part.value;
          part = advanceAnthropicOwnedParts(eventParts);
        }
      } catch (error) {
        throwAnthropicOwnedParts(eventParts, error);
      } finally {
        closeAnthropicOwnedParts(eventParts);
      }

      updateAnthropicClientToolDeadline();
      if (reachedEndOfStream) {
        break;
      }
    }
  } finally {
    releaseAnthropicStreamReader();
  }

  mergeTrailingBufferUsage();
  validateCompletion();

  notifyCompletion();
  yield buildFinishPart();
}
